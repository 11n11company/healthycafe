-- Migration 046: Customizable Reward Management & Automatic Reward Issuance (Feature 07)
-- Description:
--   1. Adds 'loyalty:manage_rewards' RBAC permission (granted to ADMIN).
--   2. Extends loyalty_point_transactions with achievement_id FK and streak bonus transaction types.
--   3. Creates loyalty_customer_rewards with UNIQUE (company_id, achievement_id), composite tenant FKs,
--      and immutable reward-terms trigger.
--   4. Creates append-only loyalty_reward_events ledger with UPDATE/DELETE immutability trigger.
--   5. Creates PostgreSQL-backed loyalty_reward_issuance_queue for durable issuance recovery.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSION FOR REWARD RETRY / MANAGEMENT
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000058'::uuid, 'loyalty:manage_rewards', 'loyalty', 'Retry blocked or failed customer loyalty reward issuance')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code = 'loyalty:manage_rewards'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. EXTEND LOYALTY POINT TRANSACTIONS FOR STREAK BONUS REWARDS
-- ============================================================================
ALTER TABLE loyalty_point_transactions
    ADD COLUMN IF NOT EXISTS achievement_id UUID NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'fk_lpt_achievement_company'
          AND conrelid = 'loyalty_point_transactions'::regclass
    ) THEN
        ALTER TABLE loyalty_point_transactions
            ADD CONSTRAINT fk_lpt_achievement_company
            FOREIGN KEY (achievement_id, company_id)
            REFERENCES loyalty_streak_achievements (id, company_id)
            ON DELETE RESTRICT;
    END IF;
END $$;

DO $$
DECLARE
    v_conname TEXT;
BEGIN
    FOR v_conname IN
        SELECT c.conname
        FROM pg_constraint c
        WHERE c.conrelid = 'loyalty_point_transactions'::regclass
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%transaction_type%'
    LOOP
        EXECUTE format('ALTER TABLE loyalty_point_transactions DROP CONSTRAINT %I', v_conname);
    END LOOP;

    ALTER TABLE loyalty_point_transactions
        ADD CONSTRAINT chk_lpt_transaction_type
        CHECK (
            transaction_type IN (
                'EARN',
                'REFUND_REVERSAL',
                'CREDIT_NOTE_REVERSAL',
                'DELETE_REVERSAL',
                'VOID_REVERSAL',
                'RESTORE_CREDIT',
                'ADMIN_ADJUSTMENT',
                'STREAK_REWARD_BONUS',
                'STREAK_REWARD_BONUS_REVERSAL',
                'STREAK_REWARD_BONUS_REINSTATEMENT'
            )
        );
END $$;

-- ============================================================================
-- 3. LOYALTY CUSTOMER REWARDS (1:1 DURABLE RECORD PER ACHIEVEMENT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_customer_rewards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    achievement_id UUID NOT NULL,
    cycle_id UUID NOT NULL,
    program_id UUID NOT NULL,
    program_version_id UUID NOT NULL,
    reward_type VARCHAR(30) NOT NULL CHECK (reward_type IN ('FREE_PRODUCT', 'PERCENT_DISCOUNT', 'FIXED_DISCOUNT', 'BONUS_POINTS')),
    reward_product_id UUID NULL,
    reward_product_name_snapshot VARCHAR(200) NULL,
    reward_quantity INT NOT NULL DEFAULT 1 CHECK (reward_quantity BETWEEN 1 AND 100),
    reward_discount_percent NUMERIC(5, 2) NULL CHECK (reward_discount_percent IS NULL OR (reward_discount_percent > 0 AND reward_discount_percent <= 100)),
    reward_discount_amount NUMERIC(12, 2) NULL CHECK (reward_discount_amount IS NULL OR reward_discount_amount > 0),
    reward_bonus_points INT NULL CHECK (reward_bonus_points IS NULL OR reward_bonus_points > 0),
    currency_code VARCHAR(10) NOT NULL DEFAULT 'INR',
    reward_validity_days INT NOT NULL CHECK (reward_validity_days BETWEEN 1 AND 365),
    achievement_completed_at TIMESTAMPTZ NOT NULL,
    issued_at TIMESTAMPTZ NULL,
    expires_at TIMESTAMPTZ NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'AVAILABLE', 'FULFILLED', 'BLOCKED', 'REVOKED')),
    blocked_reason VARCHAR(300) NULL,
    revoked_reason VARCHAR(300) NULL,
    revoked_at TIMESTAMPTZ NULL,
    bonus_transition_seq INT NOT NULL DEFAULT 0 CHECK (bonus_transition_seq >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_lcr_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_lcr_company_achievement UNIQUE (company_id, achievement_id),
    CONSTRAINT fk_lcr_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lcr_achievement_company FOREIGN KEY (achievement_id, company_id)
        REFERENCES loyalty_streak_achievements (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lcr_cycle_company FOREIGN KEY (cycle_id, company_id)
        REFERENCES loyalty_streak_cycles (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lcr_program_company FOREIGN KEY (program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lcr_version_company FOREIGN KEY (program_version_id, company_id)
        REFERENCES loyalty_program_versions (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lcr_product_company FOREIGN KEY (reward_product_id, company_id)
        REFERENCES products (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_lcr_company_customer_status
    ON loyalty_customer_rewards (company_id, customer_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_lcr_company_status_created
    ON loyalty_customer_rewards (company_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION fn_loyalty_customer_rewards_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF current_setting('cafe.allow_test_cleanup', true) = 'on'
           AND (current_database() = 'test' OR right(current_database(), 5) = '_test') THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'Customer loyalty reward % cannot be deleted.', OLD.id;
    END IF;

    IF NEW.company_id = OLD.company_id
       AND NEW.customer_id = OLD.customer_id
       AND NEW.achievement_id = OLD.achievement_id
       AND NEW.cycle_id = OLD.cycle_id
       AND NEW.program_id = OLD.program_id
       AND NEW.program_version_id = OLD.program_version_id
       AND NEW.reward_type = OLD.reward_type
       AND NEW.reward_product_id IS NOT DISTINCT FROM OLD.reward_product_id
       AND NEW.reward_product_name_snapshot IS NOT DISTINCT FROM OLD.reward_product_name_snapshot
       AND NEW.reward_quantity = OLD.reward_quantity
       AND NEW.reward_discount_percent IS NOT DISTINCT FROM OLD.reward_discount_percent
       AND NEW.reward_discount_amount IS NOT DISTINCT FROM OLD.reward_discount_amount
       AND NEW.reward_bonus_points IS NOT DISTINCT FROM OLD.reward_bonus_points
       AND NEW.currency_code = OLD.currency_code
       AND NEW.reward_validity_days = OLD.reward_validity_days
       AND NEW.achievement_completed_at = OLD.achievement_completed_at
       AND (OLD.expires_at IS NULL OR NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at)
       AND (OLD.issued_at IS NULL OR NEW.issued_at IS NOT DISTINCT FROM OLD.issued_at) THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Immutable reward terms on loyalty_customer_rewards % cannot be altered.', OLD.id;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_loyalty_customer_rewards_immutable ON loyalty_customer_rewards;
CREATE TRIGGER trg_loyalty_customer_rewards_immutable
    BEFORE UPDATE OR DELETE ON loyalty_customer_rewards
    FOR EACH ROW
    EXECUTE FUNCTION fn_loyalty_customer_rewards_immutable();

-- ============================================================================
-- 4. APPEND-ONLY LOYALTY REWARD LIFECYCLE EVENTS
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_reward_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    reward_id UUID NOT NULL,
    achievement_id UUID NOT NULL,
    customer_id UUID NOT NULL,
    event_type VARCHAR(40) NOT NULL CHECK (
        event_type IN (
            'ISSUANCE_REQUESTED',
            'ISSUED',
            'ISSUANCE_BLOCKED',
            'EXPIRED',
            'REVOKED',
            'RESTORED',
            'BONUS_POINTS_CREDITED',
            'BONUS_POINTS_REVERSED'
        )
    ),
    reason VARCHAR(300) NULL,
    actor_type VARCHAR(30) NOT NULL DEFAULT 'SYSTEM' CHECK (actor_type IN ('SYSTEM', 'ADMIN', 'RECOVERY_WORKER')),
    actor_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_lre_reward_company FOREIGN KEY (reward_id, company_id)
        REFERENCES loyalty_customer_rewards (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lre_achievement_company FOREIGN KEY (achievement_id, company_id)
        REFERENCES loyalty_streak_achievements (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lre_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_lre_company_reward_created
    ON loyalty_reward_events (company_id, reward_id, created_at ASC, id ASC);

CREATE OR REPLACE FUNCTION fn_loyalty_reward_events_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF current_setting('cafe.allow_test_cleanup', true) = 'on'
           AND (current_database() = 'test' OR right(current_database(), 5) = '_test') THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'Loyalty reward lifecycle event % is append-only and cannot be deleted.', OLD.id;
    END IF;
    RAISE EXCEPTION 'Loyalty reward lifecycle event % is append-only and cannot be updated.', OLD.id;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_loyalty_reward_events_immutable ON loyalty_reward_events;
CREATE TRIGGER trg_loyalty_reward_events_immutable
    BEFORE UPDATE OR DELETE ON loyalty_reward_events
    FOR EACH ROW
    EXECUTE FUNCTION fn_loyalty_reward_events_immutable();

-- ============================================================================
-- 5. DURABLE REWARD ISSUANCE RECOVERY QUEUE
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_reward_issuance_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    achievement_id UUID NOT NULL,
    customer_id UUID NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'COMPLETED', 'FAILED_RETRYABLE', 'FAILED_PERMANENT', 'CANCELLED')
    ),
    attempt_count INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_retry_at TIMESTAMPTZ NULL,
    error_code VARCHAR(60) NULL,
    idempotency_key VARCHAR(160) NOT NULL,
    processed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_lriq_company_achievement UNIQUE (company_id, achievement_id),
    CONSTRAINT uq_lriq_company_idempotency UNIQUE (company_id, idempotency_key),
    CONSTRAINT fk_lriq_achievement_company FOREIGN KEY (achievement_id, company_id)
        REFERENCES loyalty_streak_achievements (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lriq_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_lriq_company_status_retry
    ON loyalty_reward_issuance_queue (company_id, status, next_retry_at ASC, created_at ASC)
    WHERE status IN ('PENDING', 'FAILED_RETRYABLE');

COMMIT;
