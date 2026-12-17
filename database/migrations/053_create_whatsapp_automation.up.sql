-- Migration 053: Configurable WhatsApp Automation & Reliable Delivery Infrastructure (Feature 14)
-- Description:
--   1. Adds whatsapp:* RBAC permissions for ADMIN and STORE_MANAGER.
--   2. Creates whatsapp_automation_settings (disabled by default, no plaintext tokens).
--   3. Creates whatsapp_message_templates and whatsapp_automation_rules.
--   4. Creates whatsapp_message_outbox, whatsapp_message_attempts, and whatsapp_delivery_events.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS FOR WHATSAPP AUTOMATION
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-00000000009b'::uuid, 'whatsapp:read', 'customers', 'View WhatsApp automation settings, templates, and rules'),
    ('f1a00001-0000-4000-a000-00000000009c'::uuid, 'whatsapp:configure', 'customers', 'Configure WhatsApp automation settings, quiet hours, and caps'),
    ('f1a00001-0000-4000-a000-00000000009d'::uuid, 'whatsapp:manage_templates', 'customers', 'Manage Meta WhatsApp template mappings and parameter schemas'),
    ('f1a00001-0000-4000-a000-00000000009e'::uuid, 'whatsapp:manage_rules', 'customers', 'Configure WhatsApp automation event rules and thresholds'),
    ('f1a00001-0000-4000-a000-00000000009f'::uuid, 'whatsapp:monitor', 'customers', 'Monitor WhatsApp outbox queue, delivery statuses, and summaries'),
    ('f1a00001-0000-4000-a000-0000000000a0'::uuid, 'whatsapp:retry', 'customers', 'Retry failed or suppressed WhatsApp outbox messages'),
    ('f1a00001-0000-4000-a000-0000000000a1'::uuid, 'whatsapp:cancel', 'customers', 'Cancel queued WhatsApp outbox messages')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code IN (
    'whatsapp:read',
    'whatsapp:configure',
    'whatsapp:manage_templates',
    'whatsapp:manage_rules',
    'whatsapp:monitor',
    'whatsapp:retry',
    'whatsapp:cancel'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'STORE_MANAGER'
  AND p.code IN (
    'whatsapp:read',
    'whatsapp:monitor',
    'whatsapp:retry',
    'whatsapp:cancel'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. WHATSAPP AUTOMATION SETTINGS (DISABLED BY DEFAULT, NO PLAINTEXT SECRETS)
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_automation_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    provider_config_ref VARCHAR(80) NOT NULL DEFAULT 'ENV_DEFAULT',
    business_phone_number_id VARCHAR(64) NULL,
    display_phone_number VARCHAR(32) NULL,
    default_language VARCHAR(16) NOT NULL DEFAULT 'en_US',
    timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    quiet_hours_start TIME NOT NULL DEFAULT '22:00:00',
    quiet_hours_end TIME NOT NULL DEFAULT '08:00:00',
    max_messages_per_customer_per_day INT NOT NULL DEFAULT 2 CHECK (max_messages_per_customer_per_day BETWEEN 1 AND 10),
    max_messages_per_customer_per_week INT NOT NULL DEFAULT 5 CHECK (max_messages_per_customer_per_week BETWEEN 1 AND 30),
    tenant_daily_cap INT NULL CHECK (tenant_daily_cap IS NULL OR tenant_daily_cap BETWEEN 1 AND 100000),
    tenant_monthly_cap INT NULL CHECK (tenant_monthly_cap IS NULL OR tenant_monthly_cap BETWEEN 1 AND 3000000),
    max_retry_attempts INT NOT NULL DEFAULT 3 CHECK (max_retry_attempts BETWEEN 0 AND 10),
    retry_base_delay_seconds INT NOT NULL DEFAULT 60 CHECK (retry_base_delay_seconds BETWEEN 10 AND 3600),
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_was_business_phone_id
    ON whatsapp_automation_settings (business_phone_number_id)
    WHERE business_phone_number_id IS NOT NULL;

-- ============================================================================
-- 3. WHATSAPP MESSAGE TEMPLATES
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_message_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    event_type VARCHAR(40) NOT NULL CHECK (
        event_type IN (
            'CUSTOMER_WELCOME',
            'POINTS_EARNED',
            'STREAK_PROGRESS',
            'STREAK_NEAR_REWARD',
            'STREAK_REMINDER',
            'REWARD_UNLOCKED',
            'REWARD_EXPIRY_REMINDER',
            'REWARD_REDEEMED',
            'CUSTOMER_REENGAGEMENT'
        )
    ),
    meta_template_name VARCHAR(120) NOT NULL,
    language_code VARCHAR(16) NOT NULL DEFAULT 'en_US',
    category VARCHAR(24) NOT NULL CHECK (category IN ('MARKETING', 'UTILITY', 'AUTHENTICATION')),
    provider_approval_status VARCHAR(24) NOT NULL DEFAULT 'UNVERIFIED'
        CHECK (provider_approval_status IN ('UNVERIFIED', 'PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED')),
    verification_source VARCHAR(32) NOT NULL DEFAULT 'ADMIN_DECLARED'
        CHECK (verification_source IN ('ADMIN_DECLARED', 'MOCK_VERIFIED', 'META_API_VERIFIED')),
    provider_verified_at TIMESTAMPTZ NULL,
    provider_template_id VARCHAR(128) NULL,
    last_sync_error VARCHAR(160) NULL,
    parameter_schema JSONB NOT NULL DEFAULT '[]'::jsonb,
    button_config JSONB NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    revision INT NOT NULL DEFAULT 1,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_wmt_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_wmt_company_name_lang UNIQUE (company_id, meta_template_name, language_code)
);

-- ============================================================================
-- 4. WHATSAPP AUTOMATION RULES (STRICT VALIDATION, DISABLED BY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_automation_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    event_type VARCHAR(40) NOT NULL CHECK (
        event_type IN (
            'CUSTOMER_WELCOME',
            'POINTS_EARNED',
            'STREAK_PROGRESS',
            'STREAK_NEAR_REWARD',
            'STREAK_REMINDER',
            'REWARD_UNLOCKED',
            'REWARD_EXPIRY_REMINDER',
            'REWARD_REDEEMED',
            'CUSTOMER_REENGAGEMENT'
        )
    ),
    is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    template_id UUID NULL,
    trigger_config JSONB NOT NULL DEFAULT '{}'::jsonb,
    priority INT NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 1000),
    min_interval_minutes INT NOT NULL DEFAULT 0 CHECK (min_interval_minutes BETWEEN 0 AND 43200),
    max_customer_per_day INT NULL CHECK (max_customer_per_day IS NULL OR max_customer_per_day BETWEEN 1 AND 10),
    max_customer_per_week INT NULL CHECK (max_customer_per_week IS NULL OR max_customer_per_week BETWEEN 1 AND 30),
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_war_company_event UNIQUE (company_id, event_type),
    CONSTRAINT fk_war_template_company FOREIGN KEY (template_id, company_id)
        REFERENCES whatsapp_message_templates (id, company_id) ON DELETE RESTRICT
);

-- ============================================================================
-- 5. TRANSACTIONAL WHATSAPP MESSAGE OUTBOX
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_message_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    event_type VARCHAR(40) NOT NULL,
    source_event_ref VARCHAR(120) NULL,
    source_entity_id UUID NULL,
    template_id UUID NULL,
    template_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    recipient_phone_hash VARCHAR(64) NOT NULL,
    recipient_masked VARCHAR(24) NOT NULL,
    idempotency_key VARCHAR(160) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN (
            'QUEUED',
            'PROCESSING',
            'RETRY_SCHEDULED',
            'PROVIDER_ACCEPTED',
            'SENT',
            'DELIVERED',
            'READ',
            'FAILED_PERMANENT',
            'SUPPRESSED',
            'CANCELLED',
            'DELIVERY_UNKNOWN'
        )),
    scheduled_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lease_expires_at TIMESTAMPTZ NULL,
    cap_slot_reserved_at TIMESTAMPTZ NULL,
    dispatch_started_at TIMESTAMPTZ NULL,
    next_retry_at TIMESTAMPTZ NULL,
    attempt_count INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    provider_message_id VARCHAR(128) NULL,
    accepted_at TIMESTAMPTZ NULL,
    sent_at TIMESTAMPTZ NULL,
    delivered_at TIMESTAMPTZ NULL,
    read_at TIMESTAMPTZ NULL,
    safe_error_code VARCHAR(80) NULL,
    suppression_reason VARCHAR(160) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_wmo_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_wmo_company_idem UNIQUE (company_id, idempotency_key),
    CONSTRAINT fk_wmo_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_wmo_template_company FOREIGN KEY (template_id, company_id)
        REFERENCES whatsapp_message_templates (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_wmo_worker_claim
    ON whatsapp_message_outbox (status, scheduled_at, next_retry_at)
    WHERE status IN ('QUEUED', 'RETRY_SCHEDULED', 'PROCESSING');

CREATE INDEX IF NOT EXISTS idx_wmo_company_customer_created
    ON whatsapp_message_outbox (company_id, customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wmo_company_provider_msg
    ON whatsapp_message_outbox (company_id, provider_message_id)
    WHERE provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wmo_company_status_created
    ON whatsapp_message_outbox (company_id, status, created_at DESC);

-- ============================================================================
-- 6. WHATSAPP DISPATCH ATTEMPTS & DEDUPLICATED DELIVERY EVENTS
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_message_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    outbox_message_id UUID NOT NULL,
    attempt_number INT NOT NULL CHECK (attempt_number > 0),
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMPTZ NULL,
    outcome VARCHAR(32) NOT NULL CHECK (
        outcome IN ('ACCEPTED', 'TRANSIENT_FAILURE', 'RATE_LIMITED', 'PERMANENT_FAILURE', 'AMBIGUOUS_TIMEOUT', 'SUPPRESSED')
    ),
    safe_error_code VARCHAR(80) NULL,
    provider_message_id VARCHAR(128) NULL,

    CONSTRAINT fk_wma_outbox_company FOREIGN KEY (outbox_message_id, company_id)
        REFERENCES whatsapp_message_outbox (id, company_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS whatsapp_delivery_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    outbox_message_id UUID NULL,
    provider_message_id VARCHAR(128) NOT NULL,
    biz_opaque_callback_data VARCHAR(128) NULL,
    event_fingerprint VARCHAR(64) NOT NULL,
    delivery_status VARCHAR(24) NOT NULL CHECK (delivery_status IN ('sent', 'delivered', 'read', 'failed')),
    provider_event_at TIMESTAMPTZ NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reconciled BOOLEAN NOT NULL DEFAULT FALSE,
    safe_error_code VARCHAR(80) NULL,

    CONSTRAINT uq_wde_company_fingerprint UNIQUE (company_id, event_fingerprint),
    CONSTRAINT fk_wde_outbox_company FOREIGN KEY (outbox_message_id, company_id)
        REFERENCES whatsapp_message_outbox (id, company_id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_wde_company_received
    ON whatsapp_delivery_events (company_id, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_wde_unreconciled_provider_msg
    ON whatsapp_delivery_events (company_id, provider_message_id)
    WHERE reconciled = FALSE;

-- ============================================================================
-- 7. OTP-INDEPENDENT WHATSAPP AUTHORIZATION TOKENS & RECIPIENT PROOF
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_authorization_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    phone_hash VARCHAR(64) NOT NULL,
    token_hash VARCHAR(64) NOT NULL,
    source_context VARCHAR(32) NOT NULL DEFAULT 'QR_REGISTRATION'
        CHECK (source_context IN ('QR_REGISTRATION', 'ADMIN_CRM', 'POS_CHECKOUT', 'GROUP_CHECKIN', 'PORTAL_LINK')),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ NULL,
    invalidated_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_wat_token_hash UNIQUE (token_hash),
    CONSTRAINT fk_wat_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_wat_customer_active
    ON whatsapp_authorization_tokens (company_id, customer_id, expires_at DESC)
    WHERE consumed_at IS NULL AND invalidated_at IS NULL;

CREATE TABLE IF NOT EXISTS whatsapp_recipient_authorizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    phone_hash VARCHAR(64) NOT NULL,
    collection_source VARCHAR(32) NOT NULL DEFAULT 'WHATSAPP_WEBHOOK'
        CHECK (collection_source IN ('WHATSAPP_WEBHOOK', 'LOYALTY_PORTAL')),
    authorization_token_id UUID NULL REFERENCES whatsapp_authorization_tokens(id) ON DELETE SET NULL,
    inbound_wamid VARCHAR(128) NULL,
    authorized_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at TIMESTAMPTZ NULL,
    revoked_reason VARCHAR(160) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_wra_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_wra_active_customer_phone
    ON whatsapp_recipient_authorizations (company_id, customer_id, phone_hash)
    WHERE revoked_at IS NULL;

-- ============================================================================
-- 8. DURABLE TRANSACTIONAL OUTBOX ENQUEUE RECOVERY QUEUE
-- ============================================================================
CREATE TABLE IF NOT EXISTS whatsapp_outbox_recovery_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL,
    event_type VARCHAR(40) NOT NULL,
    source_event_ref VARCHAR(120) NULL,
    source_entity_id UUID NULL,
    idempotency_key VARCHAR(160) NOT NULL,
    variables_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    scheduled_at TIMESTAMPTZ NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'FAILED_RETRYABLE', 'RECOVERED', 'SKIPPED_INELIGIBLE', 'FAILED_PERMANENT')),
    attempt_count INT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_retry_at TIMESTAMPTZ NULL,
    last_error VARCHAR(200) NULL,
    processed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_worq_company_idem UNIQUE (company_id, idempotency_key),
    CONSTRAINT fk_worq_customer_company FOREIGN KEY (customer_id, company_id)
        REFERENCES customers (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_worq_pending
    ON whatsapp_outbox_recovery_queue (status, next_retry_at, created_at)
    WHERE status IN ('PENDING', 'FAILED_RETRYABLE');

COMMIT;
