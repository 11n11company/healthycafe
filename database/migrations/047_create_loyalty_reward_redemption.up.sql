-- Migration 047: POS Reward Redemption & Financial Integration (Feature 08)
-- Description:
--   1. Adds 'loyalty:redeem_rewards' RBAC permission (granted to ADMIN, STORE_MANAGER, CASHIER).
--   2. Ensures composite tenant unique key uq_invoices_id_company on invoices(id, company_id).
--   3. Extends loyalty_customer_rewards status & redemption metadata safely.
--   4. Extends loyalty_reward_events event_type & actor_type constraints for redemption lifecycle.
--   5. Creates loyalty_reward_redemptions with partial unique constraint for single active reservation/redemption.
--   6. Extends invoices & invoice_items with loyalty reward linkage & discount/complimentary snapshots.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSION FOR CASHIER REWARD REDEMPTION
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000059'::uuid, 'loyalty:redeem_rewards', 'loyalty', 'Lookup, quote, reserve, and redeem customer loyalty rewards at POS checkout')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER')
  AND p.code = 'loyalty:redeem_rewards'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. COMPOSITE TENANT KEY ON INVOICES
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

-- ============================================================================
-- 3. EXTEND LOYALTY_CUSTOMER_REWARDS FOR RESERVED / REDEEMED STATES
-- ============================================================================
ALTER TABLE loyalty_customer_rewards
    ADD COLUMN IF NOT EXISTS redeemed_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS redeemed_invoice_id UUID NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'fk_lcr_redeemed_invoice_company'
          AND conrelid = 'loyalty_customer_rewards'::regclass
    ) THEN
        ALTER TABLE loyalty_customer_rewards
            ADD CONSTRAINT fk_lcr_redeemed_invoice_company
            FOREIGN KEY (redeemed_invoice_id, company_id)
            REFERENCES invoices (id, company_id)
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
        WHERE c.conrelid = 'loyalty_customer_rewards'::regclass
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%status%'
          AND pg_get_constraintdef(c.oid) LIKE '%PENDING%'
    LOOP
        EXECUTE format('ALTER TABLE loyalty_customer_rewards DROP CONSTRAINT %I', v_conname);
    END LOOP;

    ALTER TABLE loyalty_customer_rewards
        ADD CONSTRAINT chk_lcr_status
        CHECK (status IN ('PENDING', 'AVAILABLE', 'RESERVED', 'REDEEMED', 'FULFILLED', 'BLOCKED', 'REVOKED'));
END $$;

-- ============================================================================
-- 4. EXTEND LOYALTY_REWARD_EVENTS FOR REDEMPTION LIFECYCLE
-- ============================================================================
DO $$
DECLARE
    v_conname TEXT;
BEGIN
    FOR v_conname IN
        SELECT c.conname
        FROM pg_constraint c
        WHERE c.conrelid = 'loyalty_reward_events'::regclass
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%event_type%'
    LOOP
        EXECUTE format('ALTER TABLE loyalty_reward_events DROP CONSTRAINT %I', v_conname);
    END LOOP;

    ALTER TABLE loyalty_reward_events
        ADD CONSTRAINT chk_lre_event_type
        CHECK (
            event_type IN (
                'ISSUANCE_REQUESTED',
                'ISSUED',
                'ISSUANCE_BLOCKED',
                'EXPIRED',
                'REVOKED',
                'RESTORED',
                'BONUS_POINTS_CREDITED',
                'BONUS_POINTS_REVERSED',
                'RESERVED',
                'RESERVATION_RELEASED',
                'REDEEMED',
                'REDEMPTION_REVERSED',
                'REDEMPTION_RESTORED',
                'REDEMPTION_RECONCILIATION_REQUIRED'
            )
        );
END $$;

DO $$
DECLARE
    v_conname TEXT;
BEGIN
    FOR v_conname IN
        SELECT c.conname
        FROM pg_constraint c
        WHERE c.conrelid = 'loyalty_reward_events'::regclass
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%actor_type%'
    LOOP
        EXECUTE format('ALTER TABLE loyalty_reward_events DROP CONSTRAINT %I', v_conname);
    END LOOP;

    ALTER TABLE loyalty_reward_events
        ADD CONSTRAINT chk_lre_actor_type
        CHECK (actor_type IN ('SYSTEM', 'ADMIN', 'RECOVERY_WORKER', 'CASHIER', 'MANAGER', 'WEBHOOK'));
END $$;

-- ============================================================================
-- 5. LOYALTY REWARD REDEMPTIONS TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_reward_redemptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    reward_id UUID NOT NULL,
    customer_id UUID NOT NULL,
    invoice_id UUID NULL,
    table_session_id UUID NULL,
    parcel_order_number VARCHAR(60) NULL,
    reward_type VARCHAR(30) NOT NULL CHECK (reward_type IN ('FREE_PRODUCT', 'PERCENT_DISCOUNT', 'FIXED_DISCOUNT')),
    reward_product_id UUID NULL,
    reward_product_name_snapshot VARCHAR(200) NULL,
    reward_quantity INT NOT NULL DEFAULT 1 CHECK (reward_quantity BETWEEN 1 AND 100),
    configured_discount_percent NUMERIC(5, 2) NULL,
    configured_discount_amount NUMERIC(12, 2) NULL,
    applied_benefit_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (applied_benefit_amount >= 0),
    currency_code VARCHAR(10) NOT NULL DEFAULT 'INR',
    status VARCHAR(40) NOT NULL DEFAULT 'RESERVED' CHECK (
        status IN ('RESERVED', 'REDEEMED', 'RELEASED', 'REVERSED', 'RECONCILIATION_REQUIRED')
    ),
    reserved_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reservation_expires_at TIMESTAMPTZ NOT NULL,
    settled_at TIMESTAMPTZ NULL,
    released_at TIMESTAMPTZ NULL,
    reversed_at TIMESTAMPTZ NULL,
    reversal_reason VARCHAR(300) NULL,
    reconciliation_reason VARCHAR(300) NULL,
    idempotency_key VARCHAR(160) NULL,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_lrr_id_company UNIQUE (id, company_id),
    CONSTRAINT fk_lrr_reward_company FOREIGN KEY (reward_id, company_id)
        REFERENCES loyalty_customer_rewards (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lrr_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lrr_invoice_company FOREIGN KEY (invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_lrr_product_company FOREIGN KEY (reward_product_id, company_id)
        REFERENCES products (id, company_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_lrr_active_reward
    ON loyalty_reward_redemptions (company_id, reward_id)
    WHERE status IN ('RESERVED', 'REDEEMED', 'RECONCILIATION_REQUIRED');

CREATE UNIQUE INDEX IF NOT EXISTS uq_lrr_company_idempotency
    ON loyalty_reward_redemptions (company_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lrr_company_invoice
    ON loyalty_reward_redemptions (company_id, invoice_id)
    WHERE invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lrr_company_status_expires
    ON loyalty_reward_redemptions (company_id, status, reservation_expires_at ASC)
    WHERE status = 'RESERVED';

-- ============================================================================
-- 6. EXTEND INVOICES & INVOICE_ITEMS FOR REWARD LINKAGE
-- ============================================================================
ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS loyalty_reward_id UUID NULL,
    ADD COLUMN IF NOT EXISTS loyalty_redemption_id UUID NULL,
    ADD COLUMN IF NOT EXISTS loyalty_reward_discount_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS loyalty_reward_snapshot JSONB NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_inv_loyalty_reward_company' AND conrelid = 'invoices'::regclass
    ) THEN
        ALTER TABLE invoices
            ADD CONSTRAINT fk_inv_loyalty_reward_company
            FOREIGN KEY (loyalty_reward_id, company_id)
            REFERENCES loyalty_customer_rewards (id, company_id)
            ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_inv_loyalty_redemption_company' AND conrelid = 'invoices'::regclass
    ) THEN
        ALTER TABLE invoices
            ADD CONSTRAINT fk_inv_loyalty_redemption_company
            FOREIGN KEY (loyalty_redemption_id, company_id)
            REFERENCES loyalty_reward_redemptions (id, company_id)
            ON DELETE RESTRICT;
    END IF;
END $$;

ALTER TABLE invoice_items
    ADD COLUMN IF NOT EXISTS is_loyalty_reward BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS loyalty_reward_id UUID NULL,
    ADD COLUMN IF NOT EXISTS loyalty_redemption_id UUID NULL,
    ADD COLUMN IF NOT EXISTS loyalty_discount_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS catalog_unit_price_snapshot NUMERIC(12, 2) NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_inv_item_loyalty_reward_company' AND conrelid = 'invoice_items'::regclass
    ) THEN
        ALTER TABLE invoice_items
            ADD CONSTRAINT fk_inv_item_loyalty_reward_company
            FOREIGN KEY (loyalty_reward_id, company_id)
            REFERENCES loyalty_customer_rewards (id, company_id)
            ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_inv_item_loyalty_redemption_company' AND conrelid = 'invoice_items'::regclass
    ) THEN
        ALTER TABLE invoice_items
            ADD CONSTRAINT fk_inv_item_loyalty_redemption_company
            FOREIGN KEY (loyalty_redemption_id, company_id)
            REFERENCES loyalty_reward_redemptions (id, company_id)
            ON DELETE RESTRICT;
    END IF;
END $$;

COMMIT;
