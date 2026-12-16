-- Migration 041: Customer CRM Foundation & Consent Management
-- Description:
--   1. Adds granular RBAC permissions for customer CRM and assigns them to system roles.
--   2. Creates the centralized `customers` table with company-scoped E.164 phone uniqueness.
--   3. Creates the `customer_consents` table for independent loyalty and WhatsApp consent history.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS & ROLE GRANTS
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000048'::uuid, 'customer:read', 'customers', 'View and search customer CRM profiles'),
    ('f1a00001-0000-4000-a000-000000000049'::uuid, 'customer:create', 'customers', 'Register new customer profiles'),
    ('f1a00001-0000-4000-a000-000000000050'::uuid, 'customer:update', 'customers', 'Edit customer profile details'),
    ('f1a00001-0000-4000-a000-000000000051'::uuid, 'customer:manage_status', 'customers', 'Activate or deactivate customer profiles'),
    ('f1a00001-0000-4000-a000-000000000052'::uuid, 'customer:manage_consent', 'customers', 'Record or withdraw customer loyalty and communication consents'),
    ('f1a00001-0000-4000-a000-000000000053'::uuid, 'customer:lookup', 'customers', 'Look up a single customer by normalized mobile number')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

-- ADMIN & STORE_MANAGER: full customer CRM permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('ADMIN', 'STORE_MANAGER')
  AND p.code IN (
    'customer:read',
    'customer:lookup',
    'customer:create',
    'customer:update',
    'customer:manage_status',
    'customer:manage_consent'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- CASHIER: restricted mobile lookup and registration only (no full CRM list/history)
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'CASHIER'
  AND p.code IN (
    'customer:lookup',
    'customer:create'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. CENTRALIZED CUSTOMERS TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS customers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    full_name VARCHAR(150) NOT NULL,
    phone_e164 VARCHAR(20) NOT NULL,
    email VARCHAR(150),
    registration_source VARCHAR(40) NOT NULL DEFAULT 'ADMIN',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    loyalty_consent BOOLEAN NOT NULL DEFAULT FALSE,
    whatsapp_consent BOOLEAN NOT NULL DEFAULT FALSE,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_customers_company_phone UNIQUE (company_id, phone_e164),
    CONSTRAINT uq_customers_id_company UNIQUE (id, company_id),
    CONSTRAINT chk_customers_registration_source CHECK (
        registration_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'IMPORT')
    )
);

CREATE INDEX IF NOT EXISTS idx_customers_company_active_created
    ON customers (company_id, is_active, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customers_company_name
    ON customers (company_id, LOWER(full_name));

-- ============================================================================
-- 3. CUSTOMER CONSENT HISTORY TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_consents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    consent_type VARCHAR(30) NOT NULL,
    is_granted BOOLEAN NOT NULL,
    collection_source VARCHAR(40) NOT NULL DEFAULT 'ADMIN',
    granted_at TIMESTAMPTZ,
    withdrawn_at TIMESTAMPTZ,
    recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
    notes VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_customer_consents_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers(id, company_id) ON DELETE CASCADE,

    CONSTRAINT chk_customer_consents_type CHECK (
        consent_type IN ('LOYALTY', 'WHATSAPP_PROMOTIONAL')
    ),
    CONSTRAINT chk_customer_consents_source CHECK (
        collection_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'WHATSAPP_WEBHOOK', 'IMPORT')
    )
);

CREATE INDEX IF NOT EXISTS idx_customer_consents_lookup
    ON customer_consents (company_id, customer_id, consent_type, created_at DESC);

COMMIT;
