-- ============================================================================
-- Migration 058: Allow customer_auth_challenges without a static Portal QR ID
-- Enables bill-QR mobile OTP challenges using existing challenge infrastructure.
-- ============================================================================

BEGIN;

ALTER TABLE customer_auth_challenges
    ALTER COLUMN portal_qr_id DROP NOT NULL;

COMMIT;
