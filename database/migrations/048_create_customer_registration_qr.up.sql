-- Migration 048: Administrator-Managed QR Customer Registration & Public CRM Integration (Feature 09)
-- Description:
--   1. Adds 'customer_registration:read' (ADMIN, STORE_MANAGER) and 'customer_registration:manage' (ADMIN).
--   2. Adds phone_verification_status, phone_verified_at, phone_verification_method to customers (default UNVERIFIED).
--   3. Extends customer_consents with consent_notice_version and registration_source.
--   4. Creates customer_registration_settings (public registration disabled by default).
--   5. Creates customer_registration_qr_codes with cryptographically secure opaque public_token.
--   6. Creates customer_qr_attributions with UNIQUE (company_id, customer_id) & tenant-safe composite FKs.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS FOR QR REGISTRATION MANAGEMENT
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000060'::uuid, 'customer_registration:read', 'customers', 'View customer registration QR codes, settings, and registration metrics'),
    ('f1a00001-0000-4000-a000-000000000061'::uuid, 'customer_registration:manage', 'customers', 'Create, update, activate/deactivate, and rotate customer registration QR codes and settings')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code IN ('customer_registration:read', 'customer_registration:manage')
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'STORE_MANAGER'
  AND p.code = 'customer_registration:read'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. CUSTOMER IDENTITY VERIFICATION STATUS (DEFAULT UNVERIFIED)
-- ============================================================================
ALTER TABLE customers
    ADD COLUMN IF NOT EXISTS phone_verification_status VARCHAR(20) NOT NULL DEFAULT 'UNVERIFIED'
        CHECK (phone_verification_status IN ('UNVERIFIED', 'VERIFIED')),
    ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS phone_verification_method VARCHAR(30) NULL
        CHECK (phone_verification_method IS NULL OR phone_verification_method IN ('OTP', 'STAFF_VERIFIED', 'IMPORT'));

-- ============================================================================
-- 3. EXTEND CUSTOMER_CONSENTS WITH NOTICE VERSION & REGISTRATION SOURCE
-- ============================================================================
ALTER TABLE customer_consents
    ADD COLUMN IF NOT EXISTS consent_notice_version VARCHAR(40) NULL,
    ADD COLUMN IF NOT EXISTS registration_source VARCHAR(30) NULL;

-- ============================================================================
-- 4. COMPANY-SCOPED PUBLIC REGISTRATION SETTINGS (DISABLED BY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_registration_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    public_registration_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    default_heading VARCHAR(150) NOT NULL DEFAULT 'Join HealthyCafe Rewards',
    default_welcome_message VARCHAR(500) NOT NULL DEFAULT 'Register with your mobile number to stay updated on rewards and offers.',
    privacy_notice TEXT NOT NULL DEFAULT 'Development Notice: Your name and mobile number are stored for HealthyCafe CRM and loyalty program participation. Promotional messages are optional.',
    privacy_notice_version VARCHAR(40) NOT NULL DEFAULT 'v1.0-dev',
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 5. CUSTOMER REGISTRATION QR CODES
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_registration_qr_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    public_token VARCHAR(80) NOT NULL,
    name VARCHAR(120) NOT NULL,
    placement_label VARCHAR(120) NULL,
    heading VARCHAR(150) NOT NULL,
    welcome_message VARCHAR(500) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at TIMESTAMPTZ NULL,
    deactivated_at TIMESTAMPTZ NULL,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_crq_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_crq_public_token UNIQUE (public_token)
);

CREATE INDEX IF NOT EXISTS idx_crq_company_active_created
    ON customer_registration_qr_codes (company_id, is_active, created_at DESC);

-- ============================================================================
-- 6. CUSTOMER QR REGISTRATION ATTRIBUTION (1:1 ORIGINAL ATTRIBUTION)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_qr_attributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    qr_code_id UUID NOT NULL,
    registration_source VARCHAR(30) NOT NULL DEFAULT 'QR_REGISTRATION'
        CHECK (registration_source = 'QR_REGISTRATION'),
    registered_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_cqa_company_customer UNIQUE (company_id, customer_id),
    CONSTRAINT fk_cqa_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_cqa_qr_company FOREIGN KEY (qr_code_id, company_id)
        REFERENCES customer_registration_qr_codes (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_cqa_company_qr_registered
    ON customer_qr_attributions (company_id, qr_code_id, registered_at DESC);

COMMIT;
