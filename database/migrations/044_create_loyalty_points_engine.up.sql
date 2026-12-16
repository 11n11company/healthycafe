-- Migration 044: Loyalty Points Engine, Append-Only Ledger & Version Deletion Protection
-- Description:
--   1. Adds 'loyalty:adjust_points' RBAC permission (granted to ADMIN).
--   2. Adds uq_invoices_id_company composite uniqueness on invoices and nullable loyalty_program_version_id snapshot FK.
--   3. Extends loyalty_program_versions to support 'SCHEDULED' transitions cleanly (preventing earning gaps)
--      and adds BEFORE DELETE immutability trigger on published/scheduled/superseded/archived versions.
--   4. Creates loyalty_accounts and append-only loyalty_point_transactions ledger with durable idempotency
--      and UPDATE/DELETE immutability protection.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSION FOR MANUAL AUDITABLE POINTS ADJUSTMENT
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000057'::uuid, 'loyalty:adjust_points', 'loyalty', 'Manually adjust customer loyalty points with mandatory audit reason')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code = 'loyalty:adjust_points'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. INVOICE COMPOSITE TENANT UNIQUENESS & LOYALTY VERSION SNAPSHOT LINK
-- ============================================================================
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'uq_invoices_id_company'
          AND conrelid = 'invoices'::regclass
    ) THEN
        ALTER TABLE invoices
            ADD CONSTRAINT uq_invoices_id_company UNIQUE (id, company_id);
    END IF;
END $$;

ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS loyalty_program_version_id UUID NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'fk_invoices_loyalty_version_company'
          AND conrelid = 'invoices'::regclass
    ) THEN
        ALTER TABLE invoices
            ADD CONSTRAINT fk_invoices_loyalty_version_company
            FOREIGN KEY (loyalty_program_version_id, company_id)
            REFERENCES loyalty_program_versions (id, company_id)
            ON DELETE RESTRICT;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_invoices_company_loyalty_version
    ON invoices (company_id, loyalty_program_version_id)
    WHERE loyalty_program_version_id IS NOT NULL;

-- ============================================================================
-- 3. SCHEDULED VERSION TRANSITIONS & FULL VERSION DELETE/UPDATE IMMUTABILITY
-- ============================================================================
DO $$
DECLARE
    v_conname TEXT;
BEGIN
    FOR v_conname IN
        SELECT c.conname
        FROM pg_constraint c
        WHERE c.conrelid = 'loyalty_program_versions'::regclass
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE loyalty_program_versions DROP CONSTRAINT %I', v_conname);
    END LOOP;

    ALTER TABLE loyalty_program_versions
        ADD CONSTRAINT chk_loyalty_versions_status
        CHECK (status IN ('DRAFT', 'SCHEDULED', 'PUBLISHED', 'SUPERSEDED', 'ARCHIVED'));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalty_program_single_scheduled
    ON loyalty_program_versions (program_id)
    WHERE status = 'SCHEDULED';

CREATE OR REPLACE FUNCTION fn_loyalty_version_protect_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status IN ('SCHEDULED', 'PUBLISHED', 'SUPERSEDED', 'ARCHIVED') THEN
        IF (
            (OLD.status = 'PUBLISHED' AND NEW.status = 'SUPERSEDED')
            OR (OLD.status = 'SCHEDULED' AND NEW.status IN ('PUBLISHED', 'ARCHIVED', 'SUPERSEDED'))
        )
           AND NEW.program_name = OLD.program_name
           AND NEW.streak_enabled = OLD.streak_enabled
           AND NEW.required_streak_days = OLD.required_streak_days
           AND NEW.min_qualifying_spend = OLD.min_qualifying_spend
           AND NEW.spend_evaluation_basis = OLD.spend_evaluation_basis
           AND NEW.missed_day_policy = OLD.missed_day_policy
           AND NEW.is_repeatable = OLD.is_repeatable
           AND NEW.reward_type = OLD.reward_type
           AND NEW.reward_product_id IS NOT DISTINCT FROM OLD.reward_product_id
           AND NEW.reward_quantity = OLD.reward_quantity
           AND NEW.reward_discount_percent IS NOT DISTINCT FROM OLD.reward_discount_percent
           AND NEW.reward_discount_amount IS NOT DISTINCT FROM OLD.reward_discount_amount
           AND NEW.reward_bonus_points IS NOT DISTINCT FROM OLD.reward_bonus_points
           AND NEW.reward_validity_days = OLD.reward_validity_days
           AND NEW.points_enabled = OLD.points_enabled
           AND NEW.points_spend_amount = OLD.points_spend_amount
           AND NEW.points_earned_per_unit = OLD.points_earned_per_unit
           AND NEW.points_rounding_mode = OLD.points_rounding_mode
           AND NEW.rule_metadata = OLD.rule_metadata
           AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
           AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
           AND NEW.published_by IS NOT DISTINCT FROM OLD.published_by THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'Historical loyalty configuration version % (status: %) is immutable and cannot be modified.', OLD.id, OLD.status;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_loyalty_version_prevent_delete()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status IN ('SCHEDULED', 'PUBLISHED', 'SUPERSEDED', 'ARCHIVED') THEN
        IF current_setting('cafe.allow_test_cleanup', true) = 'on'
           AND (current_database() = 'test' OR right(current_database(), 5) = '_test') THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'Historical loyalty configuration version % (status: %) cannot be deleted.', OLD.id, OLD.status;
    END IF;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_loyalty_versions_no_delete ON loyalty_program_versions;
CREATE TRIGGER trg_loyalty_versions_no_delete
    BEFORE DELETE ON loyalty_program_versions
    FOR EACH ROW
    EXECUTE FUNCTION fn_loyalty_version_prevent_delete();

-- ============================================================================
-- 4. LOYALTY ACCOUNTS (ONE TENANT-SCOPED ACCOUNT PER CUSTOMER)
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    points_balance BIGINT NOT NULL DEFAULT 0,
    lifetime_points_earned BIGINT NOT NULL DEFAULT 0 CHECK (lifetime_points_earned >= 0),
    lifetime_points_reversed BIGINT NOT NULL DEFAULT 0 CHECK (lifetime_points_reversed >= 0),
    last_earned_at TIMESTAMPTZ NULL,
    last_transaction_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_loyalty_accounts_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT uq_loyalty_accounts_company_customer UNIQUE (company_id, customer_id),
    CONSTRAINT uq_loyalty_accounts_id_company UNIQUE (id, company_id)
);

CREATE INDEX IF NOT EXISTS idx_loyalty_accounts_company_balance
    ON loyalty_accounts (company_id, points_balance DESC, customer_id);

-- ============================================================================
-- 5. APPEND-ONLY LOYALTY POINT TRANSACTIONS LEDGER
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_point_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    loyalty_account_id UUID NOT NULL,
    customer_id UUID NOT NULL,
    program_id UUID NULL,
    program_version_id UUID NULL,
    invoice_id UUID NULL,
    refund_voucher_id UUID NULL REFERENCES refund_vouchers(id) ON DELETE RESTRICT,
    credit_note_id UUID NULL REFERENCES gst_credit_notes(id) ON DELETE RESTRICT,
    transaction_type VARCHAR(40) NOT NULL CHECK (
        transaction_type IN (
            'EARN',
            'REFUND_REVERSAL',
            'CREDIT_NOTE_REVERSAL',
            'DELETE_REVERSAL',
            'VOID_REVERSAL',
            'RESTORE_CREDIT',
            'ADMIN_ADJUSTMENT'
        )
    ),
    points_delta BIGINT NOT NULL CHECK (points_delta <> 0),
    balance_after BIGINT NOT NULL,
    eligible_amount NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    idempotency_key VARCHAR(160) NOT NULL,
    reason VARCHAR(300) NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_lpt_account_company FOREIGN KEY (loyalty_account_id, company_id)
        REFERENCES loyalty_accounts (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lpt_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lpt_program_company FOREIGN KEY (program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lpt_version_company FOREIGN KEY (program_version_id, company_id)
        REFERENCES loyalty_program_versions (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lpt_invoice_company FOREIGN KEY (invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT uq_lpt_company_idempotency UNIQUE (company_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_lpt_company_customer_created
    ON loyalty_point_transactions (company_id, customer_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_lpt_company_invoice_created
    ON loyalty_point_transactions (company_id, invoice_id, created_at ASC)
    WHERE invoice_id IS NOT NULL;

-- ============================================================================
-- 6. DATABASE-LEVEL APPEND-ONLY IMMUTABILITY GUARD ON POINT TRANSACTIONS
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_loyalty_point_transactions_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF current_setting('cafe.allow_test_cleanup', true) = 'on'
           AND (current_database() = 'test' OR right(current_database(), 5) = '_test') THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'Loyalty point transaction % is append-only and cannot be deleted.', OLD.id;
    END IF;
    RAISE EXCEPTION 'Loyalty point transaction % is append-only and cannot be updated.', OLD.id;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_loyalty_point_transactions_immutable_update ON loyalty_point_transactions;
CREATE TRIGGER trg_loyalty_point_transactions_immutable_update
    BEFORE UPDATE ON loyalty_point_transactions
    FOR EACH ROW
    EXECUTE FUNCTION fn_loyalty_point_transactions_immutable();

DROP TRIGGER IF EXISTS trg_loyalty_point_transactions_immutable_delete ON loyalty_point_transactions;
CREATE TRIGGER trg_loyalty_point_transactions_immutable_delete
    BEFORE DELETE ON loyalty_point_transactions
    FOR EACH ROW
    EXECUTE FUNCTION fn_loyalty_point_transactions_immutable();

COMMIT;
