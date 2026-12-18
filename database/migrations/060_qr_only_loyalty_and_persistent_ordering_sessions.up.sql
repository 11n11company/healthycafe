-- Migration 060: QR-Only Bill Loyalty (Deprecate Bill OTP + Hash Public Tokens) & Persistent Customer Table Ordering Sessions
-- Description:
--   1. Adds sha256 public_token_hash to invoice_group_checkin_sessions and deprecates cashier Bill OTP defaults
--      while preserving historical columns and print payload compatibility.
--   2. Creates qr_table_ordering_sessions for cookie-backed persistent customer table ordering across scans/reloads
--      until the dining session is settled and closed.
--   3. Links qr_customer_orders to customer_ordering_session_id cleanly with composite tenant FK.

BEGIN;

-- ============================================================================
-- 1. BILL QR TOKEN HASHING & SAFE BILL OTP DEPRECATION
-- ============================================================================
ALTER TABLE invoice_group_checkin_sessions
    ADD COLUMN IF NOT EXISTS public_token_hash VARCHAR(64) NULL;

UPDATE invoice_group_checkin_sessions
SET public_token_hash = encode(sha256(convert_to(public_token, 'UTF8')), 'hex')
WHERE public_token_hash IS NULL
  AND public_token IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_igcs_public_token_hash
    ON invoice_group_checkin_sessions (public_token_hash)
    WHERE public_token_hash IS NOT NULL;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'group_checkin_settings' AND column_name = 'require_bill_otp'
    ) THEN
        ALTER TABLE group_checkin_settings
            ALTER COLUMN require_bill_otp SET DEFAULT FALSE;
        UPDATE group_checkin_settings
        SET require_bill_otp = FALSE
        WHERE require_bill_otp = TRUE;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'invoice_group_checkin_sessions' AND column_name = 'otp_required'
    ) THEN
        ALTER TABLE invoice_group_checkin_sessions
            ALTER COLUMN otp_required SET DEFAULT FALSE;
    END IF;
END $$;

-- ============================================================================
-- 2. PERSISTENT CUSTOMER TABLE ORDERING SESSIONS
-- ============================================================================
CREATE TABLE IF NOT EXISTS qr_table_ordering_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    table_id UUID NOT NULL,
    qr_code_id UUID NOT NULL,
    table_session_id UUID NULL,
    cookie_token_hash VARCHAR(64) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CLOSED')),
    draft_cart_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    closed_reason VARCHAR(160) NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_qtos_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_qtos_cookie_hash UNIQUE (cookie_token_hash),
    CONSTRAINT fk_qtos_table_company FOREIGN KEY (table_id, company_id)
        REFERENCES restaurant_tables (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_qtos_qr_company FOREIGN KEY (qr_code_id, company_id)
        REFERENCES digital_menu_qr_codes (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_qtos_table_session_company FOREIGN KEY (table_session_id, company_id)
        REFERENCES table_sessions (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_qtos_company_table_status
    ON qr_table_ordering_sessions (company_id, table_id, status);

CREATE INDEX IF NOT EXISTS idx_qtos_company_table_session
    ON qr_table_ordering_sessions (company_id, table_session_id)
    WHERE table_session_id IS NOT NULL;

ALTER TABLE qr_customer_orders
    ADD COLUMN IF NOT EXISTS customer_ordering_session_id UUID NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'qr_customer_orders'::regclass
          AND conname = 'fk_qco_ordering_session_company'
    ) THEN
        ALTER TABLE qr_customer_orders
            ADD CONSTRAINT fk_qco_ordering_session_company
            FOREIGN KEY (customer_ordering_session_id, company_id)
            REFERENCES qr_table_ordering_sessions (id, company_id) ON DELETE RESTRICT;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_qco_company_ordering_session
    ON qr_customer_orders (company_id, customer_ordering_session_id, submitted_at ASC)
    WHERE customer_ordering_session_id IS NOT NULL;

COMMIT;
