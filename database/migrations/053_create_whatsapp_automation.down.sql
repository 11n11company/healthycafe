-- Rollback Migration 053: Configurable WhatsApp Automation
-- Policy: Fail-closed if provider-accepted, sent, delivered, read, or ambiguous WhatsApp outbox records exist.

BEGIN;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM whatsapp_message_outbox
        WHERE status IN ('PROVIDER_ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'DELIVERY_UNKNOWN')
           OR provider_message_id IS NOT NULL
    ) OR EXISTS (
        SELECT 1 FROM whatsapp_delivery_events
    ) OR EXISTS (
        SELECT 1 FROM whatsapp_recipient_authorizations
    ) OR EXISTS (
        SELECT 1 FROM whatsapp_outbox_recovery_queue
        WHERE status IN ('PENDING', 'FAILED_RETRYABLE', 'FAILED_PERMANENT')
    ) OR EXISTS (
        SELECT 1 FROM whatsapp_automation_settings WHERE enabled = TRUE
    ) THEN
        RAISE EXCEPTION 'Cannot roll back Migration 053: historical WhatsApp delivery, authorization, recovery, or active configuration evidence exists.';
    END IF;
END $$;

DROP TABLE IF EXISTS whatsapp_outbox_recovery_queue;
DROP TABLE IF EXISTS whatsapp_recipient_authorizations;
DROP TABLE IF EXISTS whatsapp_authorization_tokens;
DROP TABLE IF EXISTS whatsapp_delivery_events;
DROP TABLE IF EXISTS whatsapp_message_attempts;
DROP TABLE IF EXISTS whatsapp_message_outbox;
DROP TABLE IF EXISTS whatsapp_automation_rules;
DROP TABLE IF EXISTS whatsapp_message_templates;
DROP TABLE IF EXISTS whatsapp_automation_settings;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions
    WHERE code IN (
        'whatsapp:read',
        'whatsapp:configure',
        'whatsapp:manage_templates',
        'whatsapp:manage_rules',
        'whatsapp:monitor',
        'whatsapp:retry',
        'whatsapp:cancel'
    )
);

DELETE FROM permissions
WHERE code IN (
    'whatsapp:read',
    'whatsapp:configure',
    'whatsapp:manage_templates',
    'whatsapp:manage_rules',
    'whatsapp:monitor',
    'whatsapp:retry',
    'whatsapp:cancel'
);

COMMIT;
