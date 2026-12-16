-- Migration 045: Daily Streak Progression Engine & Durable Gateway Loyalty Recovery (Feature 06)
-- Description:
--   1. Creates loyalty_streak_cycles with locked per-cycle program_version_id and single active cycle constraint.
--   2. Creates loyalty_streak_day_logs enforcing max 1 qualifying day per (company_id, customer_id, business_date).
--   3. Creates loyalty_streak_achievements recording streak completions without issuing redeemable rewards.
--   4. Creates loyalty_settlement_recoveries for durable, idempotent gateway settlement loyalty recovery.

BEGIN;

-- ============================================================================
-- 1. LOYALTY STREAK CYCLES
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_streak_cycles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    program_id UUID NOT NULL,
    program_version_id UUID NOT NULL,
    required_streak_days INT NOT NULL CHECK (required_streak_days BETWEEN 2 AND 365),
    min_qualifying_spend NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (min_qualifying_spend >= 0),
    spend_evaluation_basis VARCHAR(30) NOT NULL CHECK (spend_evaluation_basis IN ('PER_INVOICE', 'DAILY_CUMULATIVE')),
    missed_day_policy VARCHAR(30) NOT NULL CHECK (missed_day_policy IN ('RESET_STREAK', 'GRACE_1_DAY')),
    is_repeatable BOOLEAN NOT NULL DEFAULT TRUE,
    completed_days INT NOT NULL DEFAULT 0 CHECK (completed_days >= 0),
    grace_days_used INT NOT NULL DEFAULT 0 CHECK (grace_days_used >= 0),
    status VARCHAR(20) NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'RESET', 'REVOKED')),
    started_at_date DATE NULL,
    last_qualifying_date DATE NULL,
    completed_at TIMESTAMPTZ NULL,
    reset_at TIMESTAMPTZ NULL,
    reset_reason VARCHAR(200) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_loyalty_streak_cycles_id_company UNIQUE (id, company_id),
    CONSTRAINT fk_lsc_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsc_program_company FOREIGN KEY (program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsc_version_company FOREIGN KEY (program_version_id, company_id)
        REFERENCES loyalty_program_versions (id, company_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalty_streak_active_cycle
    ON loyalty_streak_cycles (company_id, customer_id)
    WHERE status = 'IN_PROGRESS';

CREATE INDEX IF NOT EXISTS idx_lsc_company_customer_created
    ON loyalty_streak_cycles (company_id, customer_id, created_at DESC);

-- ============================================================================
-- 2. LOYALTY STREAK DAY LOGS (MAX 1 QUALIFYING DAY PER BUSINESS DATE)
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_streak_day_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    cycle_id UUID NULL,
    program_version_id UUID NULL,
    business_date DATE NOT NULL,
    qualifying_spend NUMERIC(14, 2) NOT NULL DEFAULT 0.00 CHECK (qualifying_spend >= 0),
    is_qualified BOOLEAN NOT NULL DEFAULT FALSE,
    triggering_invoice_id UUID NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_lsdl_company_customer_date UNIQUE (company_id, customer_id, business_date),
    CONSTRAINT fk_lsdl_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsdl_cycle_company FOREIGN KEY (cycle_id, company_id)
        REFERENCES loyalty_streak_cycles (id, company_id) ON DELETE SET NULL,
    CONSTRAINT fk_lsdl_version_company FOREIGN KEY (program_version_id, company_id)
        REFERENCES loyalty_program_versions (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsdl_invoice_company FOREIGN KEY (triggering_invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_lsdl_company_cycle_date
    ON loyalty_streak_day_logs (company_id, cycle_id, business_date ASC)
    WHERE is_qualified = TRUE;

-- ============================================================================
-- 3. LOYALTY STREAK ACHIEVEMENTS (NO REWARD ISSUANCE YET)
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_streak_achievements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    cycle_id UUID NOT NULL,
    program_id UUID NOT NULL,
    program_version_id UUID NOT NULL,
    achieved_business_date DATE NOT NULL,
    required_streak_days INT NOT NULL CHECK (required_streak_days BETWEEN 2 AND 365),
    reward_type VARCHAR(30) NOT NULL CHECK (reward_type IN ('FREE_PRODUCT', 'PERCENT_DISCOUNT', 'FIXED_DISCOUNT', 'BONUS_POINTS')),
    reward_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(20) NOT NULL DEFAULT 'RECORDED' CHECK (status IN ('RECORDED', 'REVOKED')),
    revoked_at TIMESTAMPTZ NULL,
    revoked_reason VARCHAR(300) NULL,
    achieved_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_lsa_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_lsa_company_cycle UNIQUE (company_id, cycle_id),
    CONSTRAINT fk_lsa_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsa_cycle_company FOREIGN KEY (cycle_id, company_id)
        REFERENCES loyalty_streak_cycles (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsa_program_company FOREIGN KEY (program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsa_version_company FOREIGN KEY (program_version_id, company_id)
        REFERENCES loyalty_program_versions (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_lsa_company_customer_achieved
    ON loyalty_streak_achievements (company_id, customer_id, achieved_at DESC);

-- ============================================================================
-- 4. DURABLE GATEWAY SETTLEMENT LOYALTY RECOVERY QUEUE
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_settlement_recoveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL,
    customer_id UUID NOT NULL,
    source VARCHAR(40) NOT NULL DEFAULT 'GATEWAY_WEBHOOK',
    settled_at TIMESTAMPTZ NOT NULL,
    eligible_amount NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    loyalty_enabled_snapshot BOOLEAN NOT NULL DEFAULT FALSE,
    loyalty_consent_snapshot BOOLEAN NOT NULL DEFAULT FALSE,
    program_id UUID NULL,
    program_version_id UUID NULL,
    points_enabled_snapshot BOOLEAN NOT NULL DEFAULT FALSE,
    streak_enabled_snapshot BOOLEAN NOT NULL DEFAULT FALSE,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'SKIPPED_INELIGIBLE', 'FAILED_RETRYABLE', 'FAILED_PERMANENT')),
    attempt_count INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_retry_at TIMESTAMPTZ NULL,
    last_error TEXT NULL,
    processed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_lsr_company_invoice UNIQUE (company_id, invoice_id),
    CONSTRAINT fk_lsr_invoice_company FOREIGN KEY (invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsr_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsr_program_company FOREIGN KEY (program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lsr_version_company FOREIGN KEY (program_version_id, company_id)
        REFERENCES loyalty_program_versions (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_lsr_company_status_created
    ON loyalty_settlement_recoveries (company_id, status, created_at ASC)
    WHERE status IN ('PENDING', 'FAILED_RETRYABLE');

-- ============================================================================
-- 5. ACHIEVEMENT IMMUTABILITY GUARD (ONLY RECORDED <-> REVOKED ALLOWED)
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_loyalty_streak_achievements_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF current_setting('cafe.allow_test_cleanup', true) = 'on'
           AND (current_database() = 'test' OR right(current_database(), 5) = '_test') THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'Loyalty streak achievement % is immutable and cannot be deleted.', OLD.id;
    END IF;

    IF NEW.company_id = OLD.company_id
       AND NEW.customer_id = OLD.customer_id
       AND NEW.cycle_id = OLD.cycle_id
       AND NEW.program_id = OLD.program_id
       AND NEW.program_version_id = OLD.program_version_id
       AND NEW.achieved_business_date = OLD.achieved_business_date
       AND NEW.required_streak_days = OLD.required_streak_days
       AND NEW.reward_type = OLD.reward_type
       AND NEW.reward_snapshot = OLD.reward_snapshot
       AND NEW.achieved_at = OLD.achieved_at
       AND NEW.status IN ('RECORDED', 'REVOKED') THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Loyalty streak achievement % metadata is immutable and cannot be altered.', OLD.id;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_loyalty_streak_achievements_immutable ON loyalty_streak_achievements;
CREATE TRIGGER trg_loyalty_streak_achievements_immutable
    BEFORE UPDATE OR DELETE ON loyalty_streak_achievements
    FOR EACH ROW
    EXECUTE FUNCTION fn_loyalty_streak_achievements_immutable();

COMMIT;
