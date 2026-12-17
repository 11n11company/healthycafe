-- Migration 055: Add Bill-Specific OTP, Variable Time Limit, and Headcount Cap to Group Check-In
-- Prevents QR photo sharing abuse by binding public group loyalty claims to a cashier/admin-issued
-- per-bill 6-digit OTP with immediate headcount exhaustion (irrespective of remaining time) and variable expiry.

BEGIN;

ALTER TABLE group_checkin_settings
    ADD COLUMN IF NOT EXISTS require_bill_otp BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE invoice_group_checkin_sessions
    ADD COLUMN IF NOT EXISTS otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS otp_hash VARCHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS otp_max_redemptions INT NULL CHECK (otp_max_redemptions IS NULL OR otp_max_redemptions BETWEEN 1 AND 20),
    ADD COLUMN IF NOT EXISTS otp_redemptions_count INT NOT NULL DEFAULT 0 CHECK (otp_redemptions_count >= 0),
    ADD COLUMN IF NOT EXISTS otp_failed_attempts INT NOT NULL DEFAULT 0 CHECK (otp_failed_attempts >= 0),
    ADD COLUMN IF NOT EXISTS otp_locked_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS otp_exhausted_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS validity_minutes_snapshot INT NOT NULL DEFAULT 15 CHECK (validity_minutes_snapshot BETWEEN 1 AND 120);

ALTER TABLE invoice_group_checkin_claims
    ADD COLUMN IF NOT EXISTS otp_verified BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS otp_verified_at TIMESTAMPTZ NULL;

COMMIT;
