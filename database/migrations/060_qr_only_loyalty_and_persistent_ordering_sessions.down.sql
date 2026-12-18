-- Rollback Migration 060: Fail closed if persistent customer ordering session records exist

BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM qr_table_ordering_sessions) THEN
        RAISE EXCEPTION 'Cannot rollback Migration 060 while qr_table_ordering_sessions records exist.';
    END IF;
END $$;

DROP INDEX IF EXISTS idx_qco_company_ordering_session;
ALTER TABLE qr_customer_orders DROP CONSTRAINT IF EXISTS fk_qco_ordering_session_company;
ALTER TABLE qr_customer_orders DROP COLUMN IF EXISTS customer_ordering_session_id;

DROP TABLE IF EXISTS qr_table_ordering_sessions;

ALTER TABLE invoice_group_checkin_sessions ALTER COLUMN otp_required SET DEFAULT FALSE;
ALTER TABLE group_checkin_settings ALTER COLUMN require_bill_otp SET DEFAULT FALSE;

DROP INDEX IF EXISTS uq_igcs_public_token_hash;
ALTER TABLE invoice_group_checkin_sessions DROP COLUMN IF EXISTS public_token_hash;

COMMIT;
