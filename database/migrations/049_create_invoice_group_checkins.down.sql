-- Rollback Migration 049: Multiple Customers per Bill, Secure Group Check-In & Shared Loyalty Participation
-- Policy: Fail-closed rollback guard. Never deletes legitimate customer records or rewrites
-- historical consent evidence. Once GROUP_CHECKIN customer or consent records exist in a
-- persistent database, Migration 049 is forward-only unless those records are archived/handled
-- by an explicit data-migration plan.

BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM customers WHERE registration_source = 'GROUP_CHECKIN') THEN
        RAISE EXCEPTION 'Cannot roll back Migration 049: historical GROUP_CHECKIN customer records exist. Rollback is blocked to preserve CRM and consent integrity.';
    END IF;
    IF EXISTS (SELECT 1 FROM customer_consents WHERE collection_source = 'GROUP_CHECKIN') THEN
        RAISE EXCEPTION 'Cannot roll back Migration 049: historical GROUP_CHECKIN consent records exist. Rollback is blocked to preserve consent evidence.';
    END IF;
END $$;

ALTER TABLE customer_consents DROP CONSTRAINT IF EXISTS chk_customer_consents_source;
ALTER TABLE customer_consents ADD CONSTRAINT chk_customer_consents_source CHECK (
    collection_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'WHATSAPP_WEBHOOK', 'IMPORT')
);

ALTER TABLE customers DROP CONSTRAINT IF EXISTS chk_customers_registration_source;
ALTER TABLE customers ADD CONSTRAINT chk_customers_registration_source CHECK (
    registration_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'IMPORT')
);

DROP TABLE IF EXISTS invoice_customer_participants;
DROP TABLE IF EXISTS invoice_group_checkin_claims;
DROP TABLE IF EXISTS invoice_group_checkin_sessions;
DROP TABLE IF EXISTS group_checkin_settings;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions
    WHERE code IN ('group_checkin:read', 'group_checkin:configure', 'group_checkin:manage', 'group_checkin:approve')
);

DELETE FROM permissions
WHERE code IN ('group_checkin:read', 'group_checkin:configure', 'group_checkin:manage', 'group_checkin:approve');

COMMIT;
