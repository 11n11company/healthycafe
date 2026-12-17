-- Migration 052: Secure Customer Loyalty Portal & Mobile Identity Verification (Feature 13)
-- Description:
--   1. Adds customer_portal:* RBAC permissions.
--   2. Extends customers.registration_source check constraint with 'LOYALTY_PORTAL'.
--   3. Creates customer_portal_settings, customer_portal_qr_codes, customer_auth_challenges,
--      customer_portal_sessions, and customer_identification_tokens.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS FOR CUSTOMER LOYALTY PORTAL
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000096'::uuid, 'customer_portal:read', 'customers', 'View customer loyalty portal settings, QR codes, and session status'),
    ('f1a00001-0000-4000-a000-000000000097'::uuid, 'customer_portal:configure', 'customers', 'Configure customer loyalty portal settings and visibility'),
    ('f1a00001-0000-4000-a000-000000000098'::uuid, 'customer_portal:manage_qr', 'customers', 'Create, activate, deactivate, and rotate customer portal entry QR codes'),
    ('f1a00001-0000-4000-a000-000000000099'::uuid, 'customer_portal:revoke_sessions', 'customers', 'Revoke active customer portal sessions'),
    ('f1a00001-0000-4000-a000-00000000009a'::uuid, 'customer_portal:identify_customer', 'customers', 'Resolve short-lived customer identification QR tokens at POS')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code IN (
    'customer_portal:read',
    'customer_portal:configure',
    'customer_portal:manage_qr',
    'customer_portal:revoke_sessions',
    'customer_portal:identify_customer'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'STORE_MANAGER'
  AND p.code IN (
    'customer_portal:read',
    'customer_portal:manage_qr',
    'customer_portal:revoke_sessions',
    'customer_portal:identify_customer'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'CASHIER'
  AND p.code IN ('customer_portal:read', 'customer_portal:identify_customer')
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. EXTEND CUSTOMER REGISTRATION & CONSENT SOURCE CONSTRAINTS
-- ============================================================================
ALTER TABLE customers DROP CONSTRAINT IF EXISTS chk_customers_registration_source;
ALTER TABLE customers ADD CONSTRAINT chk_customers_registration_source CHECK (
    registration_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'GROUP_CHECKIN', 'LOYALTY_PORTAL', 'IMPORT')
);

ALTER TABLE customer_consents DROP CONSTRAINT IF EXISTS chk_customer_consents_source;
ALTER TABLE customer_consents ADD CONSTRAINT chk_customer_consents_source CHECK (
    collection_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'GROUP_CHECKIN', 'LOYALTY_PORTAL', 'WHATSAPP_WEBHOOK', 'IMPORT')
);

-- ============================================================================
-- 3. CUSTOMER PORTAL SETTINGS (DISABLED BY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_portal_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    portal_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    portal_title VARCHAR(100) NOT NULL DEFAULT 'Loyalty & Rewards',
    welcome_message VARCHAR(300) NOT NULL DEFAULT 'Check your points, streak progress, and rewards.',
    accent_color VARCHAR(7) NOT NULL DEFAULT '#065F46' CHECK (accent_color ~ '^#[0-9A-Fa-f]{6}$'),
    show_points BOOLEAN NOT NULL DEFAULT TRUE,
    show_streak BOOLEAN NOT NULL DEFAULT TRUE,
    show_rewards BOOLEAN NOT NULL DEFAULT TRUE,
    show_purchase_history BOOLEAN NOT NULL DEFAULT TRUE,
    show_group_history BOOLEAN NOT NULL DEFAULT TRUE,
    show_digital_menu BOOLEAN NOT NULL DEFAULT TRUE,
    identification_qr_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    self_registration_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 4. CUSTOMER PORTAL ENTRY QR CODES (PUBLIC CONTEXT ONLY, NEVER AUTHENTICATES)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_portal_qr_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    public_token VARCHAR(80) NOT NULL UNIQUE,
    display_name VARCHAR(100) NOT NULL,
    placement_label VARCHAR(120) NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at TIMESTAMPTZ NULL,
    deactivated_at TIMESTAMPTZ NULL,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_cpqc_id_company UNIQUE (id, company_id)
);

CREATE INDEX IF NOT EXISTS idx_cpqc_company_active
    ON customer_portal_qr_codes (company_id, is_active, created_at DESC);

-- ============================================================================
-- 5. BOUNDED OTP AUTHENTICATION CHALLENGES (NO PLAINTEXT OTP)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_auth_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    portal_qr_id UUID NOT NULL,
    customer_id UUID NULL,
    phone_hash VARCHAR(64) NOT NULL,
    phone_masked VARCHAR(24) NOT NULL,
    otp_hash VARCHAR(128) NOT NULL,
    provider_name VARCHAR(40) NOT NULL,
    channel VARCHAR(20) NOT NULL DEFAULT 'SMS' CHECK (channel IN ('SMS', 'WHATSAPP', 'MOCK')),
    challenge_purpose VARCHAR(30) NOT NULL DEFAULT 'PORTAL_LOGIN'
        CHECK (challenge_purpose IN ('PORTAL_LOGIN', 'REGISTER_COMPLETE')),
    delivery_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (delivery_status IN ('PENDING', 'SENT', 'FAILED')),
    attempt_count INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INT NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ NULL,
    invalidated_at TIMESTAMPTZ NULL,
    failure_reason VARCHAR(160) NULL,
    registration_token_hash VARCHAR(64) NULL,
    registration_expires_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_cac_qr_company FOREIGN KEY (portal_qr_id, company_id)
        REFERENCES customer_portal_qr_codes (id, company_id) ON DELETE CASCADE,
    CONSTRAINT fk_cac_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_cac_company_phone_created
    ON customer_auth_challenges (company_id, phone_hash, created_at DESC);

-- ============================================================================
-- 6. SERVER-SIDE CUSTOMER PORTAL SESSIONS (REVOCABLE, HASHED TOKEN ONLY)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_portal_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    challenge_id UUID NULL REFERENCES customer_auth_challenges(id) ON DELETE SET NULL,
    session_token_hash VARCHAR(64) NOT NULL UNIQUE,
    csrf_token_hash VARCHAR(64) NOT NULL,
    phone_e164_snapshot VARCHAR(20) NOT NULL,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_activity_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    idle_expires_at TIMESTAMPTZ NOT NULL,
    absolute_expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NULL,
    revocation_reason VARCHAR(120) NULL,

    CONSTRAINT uq_cps_id_company UNIQUE (id, company_id),
    CONSTRAINT fk_cps_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_cps_company_customer_active
    ON customer_portal_sessions (company_id, customer_id, revoked_at);

-- ============================================================================
-- 7. SHORT-LIVED CUSTOMER IDENTIFICATION QR TOKENS
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_identification_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    session_id UUID NOT NULL,
    token_hash VARCHAR(64) NOT NULL UNIQUE,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ NULL,
    last_resolved_at TIMESTAMPTZ NULL,
    last_resolved_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,

    CONSTRAINT fk_cit_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_cit_session_company FOREIGN KEY (session_id, company_id)
        REFERENCES customer_portal_sessions (id, company_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cit_company_customer_exp
    ON customer_identification_tokens (company_id, customer_id, expires_at DESC);

COMMIT;
