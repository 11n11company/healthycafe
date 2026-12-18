-- ============================================================================
-- Rollback Migration 058: Fail closed if bill-QR OTP challenges exist
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM customer_auth_challenges WHERE portal_qr_id IS NULL) THEN
        RAISE EXCEPTION 'Cannot rollback migration 058 while bill-QR mobile OTP challenges exist.';
    END IF;
END $$;

ALTER TABLE customer_auth_challenges
    ALTER COLUMN portal_qr_id SET NOT NULL;

COMMIT;
