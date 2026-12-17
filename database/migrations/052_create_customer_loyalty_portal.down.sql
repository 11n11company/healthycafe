-- Rollback Migration 052: Secure Customer Loyalty Portal
-- Policy: Fail-closed if LOYALTY_PORTAL customers or verified portal sessions/challenges exist.

BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM customers WHERE registration_source = 'LOYALTY_PORTAL' OR phone_verification_method = 'OTP')
       OR EXISTS (SELECT 1 FROM customer_consents WHERE collection_source = 'LOYALTY_PORTAL' OR registration_source = 'LOYALTY_PORTAL')
       OR EXISTS (SELECT 1 FROM customer_portal_sessions)
       OR EXISTS (SELECT 1 FROM customer_auth_challenges WHERE consumed_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot roll back Migration 052: customer portal identity or session evidence exists.';
    END IF;
END $$;

DROP TABLE IF EXISTS customer_identification_tokens;
DROP TABLE IF EXISTS customer_portal_sessions;
DROP TABLE IF EXISTS customer_auth_challenges;
DROP TABLE IF EXISTS customer_portal_qr_codes;
DROP TABLE IF EXISTS customer_portal_settings;

ALTER TABLE customer_consents DROP CONSTRAINT IF EXISTS chk_customer_consents_source;
ALTER TABLE customer_consents ADD CONSTRAINT chk_customer_consents_source CHECK (
    collection_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'GROUP_CHECKIN', 'WHATSAPP_WEBHOOK', 'IMPORT')
);

ALTER TABLE customers DROP CONSTRAINT IF EXISTS chk_customers_registration_source;
ALTER TABLE customers ADD CONSTRAINT chk_customers_registration_source CHECK (
    registration_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'GROUP_CHECKIN', 'IMPORT')
);

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions
    WHERE code IN (
        'customer_portal:read',
        'customer_portal:configure',
        'customer_portal:manage_qr',
        'customer_portal:revoke_sessions',
        'customer_portal:identify_customer'
    )
);

DELETE FROM permissions
WHERE code IN (
    'customer_portal:read',
    'customer_portal:configure',
    'customer_portal:manage_qr',
    'customer_portal:revoke_sessions',
    'customer_portal:identify_customer'
);

COMMIT;
