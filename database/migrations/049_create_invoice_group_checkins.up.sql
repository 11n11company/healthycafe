-- Migration 049: Multiple Customers per Bill, Secure Group Check-In & Shared Loyalty Participation (Feature 10)
-- Description:
--   1. Adds group_checkin:read, group_checkin:configure, group_checkin:manage, group_checkin:approve permissions.
--   2. Creates group_checkin_settings (company-scoped, disabled by default, cashier approval mandatory).
--   3. Creates invoice_group_checkin_sessions (1 OPEN session per invoice, opaque public_token, config snapshots).
--   4. Creates invoice_group_checkin_claims (public PENDING claims; avoids creating CRM records for rejected/abandoned claims).
--   5. Creates invoice_customer_participants (authoritative approved participants + durable streak eligibility/recovery state).

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS FOR GROUP CHECK-IN
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000070'::uuid, 'group_checkin:read', 'customers', 'View group check-in settings, sessions, and participation records'),
    ('f1a00001-0000-4000-a000-000000000071'::uuid, 'group_checkin:configure', 'customers', 'Configure company group check-in rules and limits'),
    ('f1a00001-0000-4000-a000-000000000072'::uuid, 'group_checkin:manage', 'customers', 'Create, rotate, and close bill-linked group check-in QR sessions and add participants'),
    ('f1a00001-0000-4000-a000-000000000073'::uuid, 'group_checkin:approve', 'customers', 'Approve or reject pending group check-in claims')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code IN ('group_checkin:read', 'group_checkin:configure', 'group_checkin:manage', 'group_checkin:approve')
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('STORE_MANAGER', 'CASHIER')
  AND p.code IN ('group_checkin:read', 'group_checkin:manage', 'group_checkin:approve')
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. COMPANY-SCOPED GROUP CHECK-IN SETTINGS (DISABLED BY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS group_checkin_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    group_checkin_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    max_participants_per_invoice INT NOT NULL DEFAULT 4 CHECK (max_participants_per_invoice BETWEEN 2 AND 20),
    qr_validity_minutes INT NOT NULL DEFAULT 15 CHECK (qr_validity_minutes BETWEEN 1 AND 120),
    min_qualifying_bill_amount NUMERIC(14, 2) NOT NULL DEFAULT 0.00 CHECK (min_qualifying_bill_amount >= 0),
    guest_streak_eligible BOOLEAN NOT NULL DEFAULT FALSE,
    allow_new_customer_registration BOOLEAN NOT NULL DEFAULT TRUE,
    allow_cashier_manual_add BOOLEAN NOT NULL DEFAULT TRUE,
    require_cashier_approval BOOLEAN NOT NULL DEFAULT TRUE CHECK (require_cashier_approval = TRUE),
    checkin_instructions VARCHAR(500) NOT NULL DEFAULT 'Enter your name and mobile number to check in on this bill. Ask the cashier to confirm your participation.',
    privacy_notice TEXT NOT NULL DEFAULT 'Development Notice: Your name and mobile number are used to record your participation on this HealthyCafe bill. Promotional WhatsApp messages are optional.',
    privacy_notice_version VARCHAR(40) NOT NULL DEFAULT 'v1.0-dev',
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 3. INVOICE GROUP CHECK-IN SESSIONS
-- ============================================================================
CREATE TABLE IF NOT EXISTS invoice_group_checkin_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL,
    public_token VARCHAR(80) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'EXPIRED', 'REVOKED')),
    max_participants_snapshot INT NOT NULL CHECK (max_participants_snapshot BETWEEN 2 AND 20),
    min_qualifying_bill_snapshot NUMERIC(14, 2) NOT NULL DEFAULT 0.00 CHECK (min_qualifying_bill_snapshot >= 0),
    guest_streak_eligible_snapshot BOOLEAN NOT NULL DEFAULT FALSE,
    allow_new_registration_snapshot BOOLEAN NOT NULL DEFAULT TRUE,
    checkin_instructions_snapshot VARCHAR(500) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    closed_at TIMESTAMPTZ NULL,
    revoked_at TIMESTAMPTZ NULL,
    revoke_reason VARCHAR(200) NULL,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    closed_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_igcs_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_igcs_public_token UNIQUE (public_token),
    CONSTRAINT fk_igcs_invoice_company FOREIGN KEY (invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_igcs_one_open_per_invoice
    ON invoice_group_checkin_sessions (company_id, invoice_id)
    WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_igcs_company_invoice_created
    ON invoice_group_checkin_sessions (company_id, invoice_id, created_at DESC);

-- ============================================================================
-- 4. PUBLIC PENDING CLAIMS (BEFORE STAFF APPROVAL)
-- ============================================================================
CREATE TABLE IF NOT EXISTS invoice_group_checkin_claims (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL,
    session_id UUID NOT NULL,
    existing_customer_id UUID NULL,
    submitted_name VARCHAR(150) NOT NULL,
    phone_e164 VARCHAR(20) NOT NULL,
    loyalty_consent BOOLEAN NOT NULL DEFAULT FALSE,
    whatsapp_consent BOOLEAN NOT NULL DEFAULT FALSE,
    privacy_acknowledged BOOLEAN NOT NULL DEFAULT TRUE,
    consent_notice_version VARCHAR(40) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED')),
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMPTZ NULL,
    reviewed_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    rejection_reason VARCHAR(300) NULL,

    CONSTRAINT uq_igcc_id_company UNIQUE (id, company_id),
    CONSTRAINT fk_igcc_invoice_company FOREIGN KEY (invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_igcc_session_company FOREIGN KEY (session_id, company_id)
        REFERENCES invoice_group_checkin_sessions (id, company_id) ON DELETE CASCADE,
    CONSTRAINT fk_igcc_customer_company FOREIGN KEY (existing_customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_igcc_pending_phone_per_invoice
    ON invoice_group_checkin_claims (company_id, invoice_id, phone_e164)
    WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_igcc_session_status
    ON invoice_group_checkin_claims (company_id, session_id, status, submitted_at ASC);

-- ============================================================================
-- 5. INVOICE CUSTOMER PARTICIPANTS & DURABLE STREAK EVIDENCE
-- ============================================================================
CREATE TABLE IF NOT EXISTS invoice_customer_participants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL,
    customer_id UUID NOT NULL,
    session_id UUID NULL,
    claim_id UUID NULL,
    participant_role VARCHAR(30) NOT NULL CHECK (participant_role IN ('PRIMARY', 'GROUP_PARTICIPANT')),
    submission_source VARCHAR(30) NOT NULL CHECK (submission_source IN ('POS_CHECKOUT', 'BILL_QR', 'CASHIER_MANUAL')),
    approval_status VARCHAR(20) NOT NULL CHECK (approval_status IN ('APPROVED', 'REJECTED', 'REVOKED')),
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    approved_at TIMESTAMPTZ NULL,
    approved_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    revoked_at TIMESTAMPTZ NULL,
    revoked_reason VARCHAR(300) NULL,
    is_streak_eligible BOOLEAN NOT NULL DEFAULT FALSE,
    eligibility_status VARCHAR(30) NOT NULL DEFAULT 'INELIGIBLE' CHECK (eligibility_status IN ('ELIGIBLE', 'INELIGIBLE', 'REVOKED', 'INEFFECTIVE')),
    settlement_business_date DATE NULL,
    program_id UUID NULL,
    program_version_id UUID NULL,
    loyalty_processing_status VARCHAR(30) NOT NULL DEFAULT 'NOT_APPLICABLE'
        CHECK (loyalty_processing_status IN ('NOT_APPLICABLE', 'PENDING', 'COMPLETED', 'FAILED_RETRYABLE', 'FAILED_PERMANENT')),
    loyalty_attempt_count INT NOT NULL DEFAULT 0 CHECK (loyalty_attempt_count >= 0),
    loyalty_next_retry_at TIMESTAMPTZ NULL,
    loyalty_last_error TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_icp_company_invoice_customer UNIQUE (company_id, invoice_id, customer_id),
    CONSTRAINT fk_icp_invoice_company FOREIGN KEY (invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_icp_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_icp_session_company FOREIGN KEY (session_id, company_id)
        REFERENCES invoice_group_checkin_sessions (id, company_id) ON DELETE SET NULL,
    CONSTRAINT fk_icp_claim_company FOREIGN KEY (claim_id, company_id)
        REFERENCES invoice_group_checkin_claims (id, company_id) ON DELETE SET NULL,
    CONSTRAINT fk_icp_program_company FOREIGN KEY (program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_icp_version_company FOREIGN KEY (program_version_id, company_id)
        REFERENCES loyalty_program_versions (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_icp_company_cust_date_elig
    ON invoice_customer_participants (company_id, customer_id, settlement_business_date)
    WHERE approval_status = 'APPROVED' AND is_streak_eligible = TRUE AND eligibility_status = 'ELIGIBLE';

CREATE INDEX IF NOT EXISTS idx_icp_recovery_pending
    ON invoice_customer_participants (loyalty_processing_status, loyalty_next_retry_at)
    WHERE loyalty_processing_status IN ('PENDING', 'FAILED_RETRYABLE');

-- ============================================================================
-- 6. ALLOW 'GROUP_CHECKIN' IN CUSTOMER REGISTRATION & CONSENT SOURCES
-- ============================================================================
ALTER TABLE customers DROP CONSTRAINT IF EXISTS chk_customers_registration_source;
ALTER TABLE customers ADD CONSTRAINT chk_customers_registration_source CHECK (
    registration_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'GROUP_CHECKIN', 'IMPORT')
);

ALTER TABLE customer_consents DROP CONSTRAINT IF EXISTS chk_customer_consents_source;
ALTER TABLE customer_consents ADD CONSTRAINT chk_customer_consents_source CHECK (
    collection_source IN ('ADMIN', 'CASHIER', 'POS_CHECKOUT', 'QR_REGISTRATION', 'GROUP_CHECKIN', 'WHATSAPP_WEBHOOK', 'IMPORT')
);

COMMIT;
