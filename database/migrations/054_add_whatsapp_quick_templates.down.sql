-- Rollback Migration 054: Remove click-to-WhatsApp quick message template columns

BEGIN;

ALTER TABLE whatsapp_automation_settings
    DROP COLUMN IF EXISTS quick_message_general_template,
    DROP COLUMN IF EXISTS quick_message_near_streak_template;

COMMIT;
