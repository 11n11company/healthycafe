-- ============================================================================
-- Migration 059: Support Non-Consecutive Qualifying Visits (NEVER_RESET)
-- and Default 4 Paid Visits -> 5th Visit Free Reward
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_conname TEXT;
BEGIN
    SELECT c.conname INTO v_conname
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    WHERE t.relname = 'loyalty_program_versions'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%missed_day_policy%';

    IF v_conname IS NOT NULL THEN
        EXECUTE format('ALTER TABLE loyalty_program_versions DROP CONSTRAINT %I', v_conname);
    END IF;
END $$;

ALTER TABLE loyalty_program_versions
    ADD CONSTRAINT chk_lpv_missed_day_policy
    CHECK (missed_day_policy IN ('RESET_STREAK', 'GRACE_1_DAY', 'NEVER_RESET'));

ALTER TABLE loyalty_program_versions
    ALTER COLUMN required_streak_days SET DEFAULT 4;

ALTER TABLE loyalty_program_versions
    ALTER COLUMN missed_day_policy SET DEFAULT 'NEVER_RESET';

DO $$
DECLARE
    v_conname TEXT;
BEGIN
    SELECT c.conname INTO v_conname
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    WHERE t.relname = 'loyalty_streak_cycles'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%missed_day_policy%';

    IF v_conname IS NOT NULL THEN
        EXECUTE format('ALTER TABLE loyalty_streak_cycles DROP CONSTRAINT %I', v_conname);
    END IF;
END $$;

ALTER TABLE loyalty_streak_cycles
    ADD CONSTRAINT chk_lsc_missed_day_policy
    CHECK (missed_day_policy IN ('RESET_STREAK', 'GRACE_1_DAY', 'NEVER_RESET'));

COMMIT;
