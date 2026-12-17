-- Rollback Migration 055: Remove bill-specific group check-in OTP columns
-- Policy: Fail-closed rollback guard. Never silently removes historical OTP authorization,
-- brute-force lockout, exhaustion, or verified claim evidence.

BEGIN;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM invoice_group_checkin_claims
        WHERE otp_verified = TRUE OR otp_verified_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Cannot roll back Migration 055: historical verified bill OTP claims exist. Rollback blocked to preserve OTP authorization evidence.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM invoice_group_checkin_sessions
        WHERE otp_required = TRUE
           OR otp_hash IS NOT NULL
           OR otp_redemptions_count > 0
           OR otp_failed_attempts > 0
           OR otp_locked_at IS NOT NULL
           OR otp_exhausted_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Cannot roll back Migration 055: historical bill OTP session records exist. Rollback blocked to preserve OTP security and capacity evidence.';
    END IF;
END $$;

ALTER TABLE invoice_group_checkin_claims
    DROP COLUMN IF EXISTS otp_verified_at,
    DROP COLUMN IF EXISTS otp_verified;

ALTER TABLE invoice_group_checkin_sessions
    DROP COLUMN IF EXISTS validity_minutes_snapshot,
    DROP COLUMN IF EXISTS otp_exhausted_at,
    DROP COLUMN IF EXISTS otp_locked_at,
    DROP COLUMN IF EXISTS otp_failed_attempts,
    DROP COLUMN IF EXISTS otp_redemptions_count,
    DROP COLUMN IF EXISTS otp_max_redemptions,
    DROP COLUMN IF EXISTS otp_hash,
    DROP COLUMN IF EXISTS otp_required;

ALTER TABLE group_checkin_settings
    DROP COLUMN IF EXISTS require_bill_otp;

COMMIT;
