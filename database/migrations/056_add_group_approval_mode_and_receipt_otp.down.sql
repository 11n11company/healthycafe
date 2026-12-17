-- Rollback Migration 056: Configurable Group Check-In Approval Mode & Thermal Receipt OTP Inclusion
-- Fail-closed if AUTOMATIC_APPROVAL configurations or sessions exist.

BEGIN;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM group_checkin_settings
        WHERE approval_mode = 'AUTOMATIC_APPROVAL' OR require_cashier_approval = FALSE
    ) THEN
        RAISE EXCEPTION 'Cannot roll back Migration 056: AUTOMATIC_APPROVAL group check-in settings exist.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM invoice_group_checkin_sessions
        WHERE approval_mode_snapshot = 'AUTOMATIC_APPROVAL'
    ) THEN
        RAISE EXCEPTION 'Cannot roll back Migration 056: AUTOMATIC_APPROVAL historical group sessions exist.';
    END IF;
END $$;

ALTER TABLE invoice_group_checkin_sessions
    DROP COLUMN IF EXISTS max_additional_guests_snapshot,
    DROP COLUMN IF EXISTS approval_mode_snapshot;

ALTER TABLE group_checkin_settings
    DROP CONSTRAINT IF EXISTS chk_gcs_approval_mode_sync,
    DROP COLUMN IF EXISTS include_otp_on_thermal_receipt,
    DROP COLUMN IF EXISTS approval_mode;

ALTER TABLE group_checkin_settings
    ADD CONSTRAINT group_checkin_settings_require_cashier_approval_check CHECK (require_cashier_approval = TRUE);

COMMIT;
