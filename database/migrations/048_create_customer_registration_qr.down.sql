-- Rollback Migration 048: Administrator-Managed QR Customer Registration & Public CRM Integration

BEGIN;

DROP TABLE IF EXISTS customer_qr_attributions;
DROP TABLE IF EXISTS customer_registration_qr_codes;
DROP TABLE IF EXISTS customer_registration_settings;

ALTER TABLE customer_consents
    DROP COLUMN IF EXISTS registration_source,
    DROP COLUMN IF EXISTS consent_notice_version;

ALTER TABLE customers
    DROP COLUMN IF EXISTS phone_verification_method,
    DROP COLUMN IF EXISTS phone_verified_at,
    DROP COLUMN IF EXISTS phone_verification_status;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions WHERE code IN ('customer_registration:read', 'customer_registration:manage')
);

DELETE FROM permissions
WHERE code IN ('customer_registration:read', 'customer_registration:manage');

COMMIT;
