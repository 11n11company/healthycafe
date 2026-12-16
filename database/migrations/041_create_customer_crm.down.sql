-- Rollback Migration 041: Customer CRM Foundation & Consent Management

BEGIN;

DROP TABLE IF EXISTS customer_consents;
DROP TABLE IF EXISTS customers;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions WHERE code IN (
        'customer:read',
        'customer:create',
        'customer:update',
        'customer:manage_status',
        'customer:manage_consent',
        'customer:lookup'
    )
);

DELETE FROM permissions
WHERE code IN (
    'customer:read',
    'customer:create',
    'customer:update',
    'customer:manage_status',
    'customer:manage_consent',
    'customer:lookup'
);

COMMIT;
