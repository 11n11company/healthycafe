-- Rollback Migration 046: Customizable Reward Management & Automatic Reward Issuance

BEGIN;

DROP INDEX IF EXISTS idx_lriq_company_status_retry;
DROP TABLE IF EXISTS loyalty_reward_issuance_queue;

DROP TRIGGER IF EXISTS trg_loyalty_reward_events_immutable ON loyalty_reward_events;
DROP FUNCTION IF EXISTS fn_loyalty_reward_events_immutable();
DROP INDEX IF EXISTS idx_lre_company_reward_created;
DROP TABLE IF EXISTS loyalty_reward_events;

DROP TRIGGER IF EXISTS trg_loyalty_customer_rewards_immutable ON loyalty_customer_rewards;
DROP FUNCTION IF EXISTS fn_loyalty_customer_rewards_immutable();
DROP INDEX IF EXISTS idx_lcr_company_status_created;
DROP INDEX IF EXISTS idx_lcr_company_customer_status;
DROP TABLE IF EXISTS loyalty_customer_rewards;

DELETE FROM loyalty_point_transactions
WHERE transaction_type IN (
    'STREAK_REWARD_BONUS',
    'STREAK_REWARD_BONUS_REVERSAL',
    'STREAK_REWARD_BONUS_REINSTATEMENT'
);

ALTER TABLE loyalty_point_transactions
    DROP CONSTRAINT IF EXISTS chk_lpt_transaction_type;

ALTER TABLE loyalty_point_transactions
    ADD CONSTRAINT loyalty_point_transactions_transaction_type_check
    CHECK (
        transaction_type IN (
            'EARN',
            'REFUND_REVERSAL',
            'CREDIT_NOTE_REVERSAL',
            'DELETE_REVERSAL',
            'VOID_REVERSAL',
            'RESTORE_CREDIT',
            'ADMIN_ADJUSTMENT'
        )
    );

ALTER TABLE loyalty_point_transactions
    DROP CONSTRAINT IF EXISTS fk_lpt_achievement_company;
ALTER TABLE loyalty_point_transactions
    DROP COLUMN IF EXISTS achievement_id;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions WHERE code = 'loyalty:manage_rewards'
);
DELETE FROM permissions WHERE code = 'loyalty:manage_rewards';

COMMIT;
