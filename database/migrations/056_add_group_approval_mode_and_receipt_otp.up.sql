-- Migration 056: Configurable Group Check-In Approval Mode, Guest-Slot Snapshot & Thermal Receipt OTP Inclusion
-- Adds MANUAL_APPROVAL (safe default) / AUTOMATIC_APPROVAL switch, thermal receipt inclusion toggle,
-- and invoice additional guest-slot capacity snapshot.

BEGIN;

ALTER TABLE group_checkin_settings
    DROP CONSTRAINT IF EXISTS group_checkin_settings_require_cashier_approval_check;

ALTER TABLE group_checkin_settings
    ADD COLUMN IF NOT EXISTS approval_mode VARCHAR(30) NOT NULL DEFAULT 'MANUAL_APPROVAL'
        CHECK (approval_mode IN ('MANUAL_APPROVAL', 'AUTOMATIC_APPROVAL')),
    ADD COLUMN IF NOT EXISTS include_otp_on_thermal_receipt BOOLEAN NOT NULL DEFAULT TRUE;

UPDATE group_checkin_settings
SET approval_mode = CASE WHEN require_cashier_approval THEN 'MANUAL_APPROVAL' ELSE 'AUTOMATIC_APPROVAL' END;

ALTER TABLE group_checkin_settings
    DROP CONSTRAINT IF EXISTS chk_gcs_approval_mode_sync;

ALTER TABLE group_checkin_settings
    ADD CONSTRAINT chk_gcs_approval_mode_sync CHECK (
        (approval_mode = 'MANUAL_APPROVAL' AND require_cashier_approval = TRUE) OR
        (approval_mode = 'AUTOMATIC_APPROVAL' AND require_cashier_approval = FALSE)
    );

ALTER TABLE invoice_group_checkin_sessions
    ADD COLUMN IF NOT EXISTS approval_mode_snapshot VARCHAR(30) NOT NULL DEFAULT 'MANUAL_APPROVAL'
        CHECK (approval_mode_snapshot IN ('MANUAL_APPROVAL', 'AUTOMATIC_APPROVAL')),
    ADD COLUMN IF NOT EXISTS max_additional_guests_snapshot INT NULL
        CHECK (max_additional_guests_snapshot IS NULL OR max_additional_guests_snapshot BETWEEN 1 AND 20);

COMMIT;
