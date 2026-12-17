-- Migration 054: Add customizable click-to-WhatsApp quick message templates per company
-- Supports near-streak reminders (e.g. "just 1 visit away from getting a free Chai")
-- and general customer messages editable by Admin in CRM / WhatsApp Automation.

BEGIN;

ALTER TABLE whatsapp_automation_settings
    ADD COLUMN IF NOT EXISTS quick_message_near_streak_template TEXT NOT NULL
        DEFAULT 'Hi {{name}}, you are just {{remaining_visits}} {{visit_word}} away from getting {{reward_text}} at {{cafe_name}}! Visit us soon to claim it.'
        CHECK (char_length(quick_message_near_streak_template) BETWEEN 10 AND 1000),
    ADD COLUMN IF NOT EXISTS quick_message_general_template TEXT NOT NULL
        DEFAULT 'Hi {{name}}, thank you for visiting {{cafe_name}}! Ask our counter about your latest loyalty rewards on your next visit.'
        CHECK (char_length(quick_message_general_template) BETWEEN 10 AND 1000);

COMMIT;
