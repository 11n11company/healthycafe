-- Rollback Migration 047: POS Reward Redemption & Financial Integration

BEGIN;

ALTER TABLE invoice_items
    DROP CONSTRAINT IF EXISTS fk_inv_item_loyalty_redemption_company,
    DROP CONSTRAINT IF EXISTS fk_inv_item_loyalty_reward_company,
    DROP COLUMN IF EXISTS catalog_unit_price_snapshot,
    DROP COLUMN IF EXISTS loyalty_discount_amount,
    DROP COLUMN IF EXISTS loyalty_redemption_id,
    DROP COLUMN IF EXISTS loyalty_reward_id,
    DROP COLUMN IF EXISTS is_loyalty_reward;

ALTER TABLE invoices
    DROP CONSTRAINT IF EXISTS fk_inv_loyalty_redemption_company,
    DROP CONSTRAINT IF EXISTS fk_inv_loyalty_reward_company,
    DROP COLUMN IF EXISTS loyalty_reward_snapshot,
    DROP COLUMN IF EXISTS loyalty_reward_discount_amount,
    DROP COLUMN IF EXISTS loyalty_redemption_id,
    DROP COLUMN IF EXISTS loyalty_reward_id;

ALTER TABLE loyalty_customer_rewards
    DROP CONSTRAINT IF EXISTS fk_lcr_redeemed_invoice_company,
    DROP COLUMN IF EXISTS redeemed_invoice_id,
    DROP COLUMN IF EXISTS redeemed_at;

DROP TABLE IF EXISTS loyalty_reward_redemptions;

UPDATE loyalty_customer_rewards
SET status = 'AVAILABLE'
WHERE status IN ('RESERVED', 'REDEEMED');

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
        ADD CONSTRAINT loyalty_customer_rewards_status_check
        CHECK (status IN ('PENDING', 'AVAILABLE', 'FULFILLED', 'BLOCKED', 'REVOKED'));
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
          AND pg_get_constraintdef(c.oid) LIKE '%event_type%'
    LOOP
        EXECUTE format('ALTER TABLE loyalty_reward_events DROP CONSTRAINT %I', v_conname);
    END LOOP;

    ALTER TABLE loyalty_reward_events
        ADD CONSTRAINT loyalty_reward_events_event_type_check
        CHECK (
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
        ) NOT VALID;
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
        ADD CONSTRAINT loyalty_reward_events_actor_type_check
        CHECK (actor_type IN ('SYSTEM', 'ADMIN', 'RECOVERY_WORKER')) NOT VALID;
END $$;

DELETE FROM role_permissions
WHERE permission_id IN (SELECT id FROM permissions WHERE code = 'loyalty:redeem_rewards');

DELETE FROM permissions WHERE code = 'loyalty:redeem_rewards';

COMMIT;
