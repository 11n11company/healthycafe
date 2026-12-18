-- ============================================================================
-- Rollback Migration 057: Restore prior defaults and drop additive columns
-- ============================================================================

BEGIN;

ALTER TABLE whatsapp_automation_settings
    DROP COLUMN IF EXISTS unused_reward_reminder_days;

ALTER TABLE invoice_group_checkin_sessions
    ALTER COLUMN validity_minutes_snapshot SET DEFAULT 15;

ALTER TABLE group_checkin_settings
    ALTER COLUMN qr_validity_minutes SET DEFAULT 15;

ALTER TABLE group_checkin_settings
    DROP COLUMN IF EXISTS auto_generate_bill_qr;

COMMIT;
