-- ============================================================================
-- Migration 057: Unified Bill QR Defaults & Retention Reminder Settings
-- Additive only; preserves historical migrations 001-056 and ledger evidence.
-- ============================================================================

BEGIN;

ALTER TABLE group_checkin_settings
    ADD COLUMN IF NOT EXISTS auto_generate_bill_qr BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE group_checkin_settings
    ALTER COLUMN qr_validity_minutes SET DEFAULT 5;

UPDATE group_checkin_settings
SET qr_validity_minutes = 5
WHERE updated_by IS NULL AND qr_validity_minutes = 15;

ALTER TABLE invoice_group_checkin_sessions
    ALTER COLUMN validity_minutes_snapshot SET DEFAULT 5;

ALTER TABLE whatsapp_automation_settings
    ADD COLUMN IF NOT EXISTS unused_reward_reminder_days INT NOT NULL DEFAULT 7
        CHECK (unused_reward_reminder_days BETWEEN 1 AND 90);

COMMIT;
