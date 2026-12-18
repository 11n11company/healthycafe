-- ============================================================================
-- Rollback Migration 059: Fail closed if NEVER_RESET cycles/versions exist
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM loyalty_program_versions WHERE missed_day_policy = 'NEVER_RESET')
       OR EXISTS (SELECT 1 FROM loyalty_streak_cycles WHERE missed_day_policy = 'NEVER_RESET') THEN
        RAISE EXCEPTION 'Cannot rollback migration 059 while NEVER_RESET loyalty configurations or streak cycles exist.';
    END IF;
END $$;

ALTER TABLE loyalty_streak_cycles DROP CONSTRAINT IF EXISTS chk_lsc_missed_day_policy;
ALTER TABLE loyalty_streak_cycles
    ADD CONSTRAINT loyalty_streak_cycles_missed_day_policy_check
    CHECK (missed_day_policy IN ('RESET_STREAK', 'GRACE_1_DAY'));

ALTER TABLE loyalty_program_versions DROP CONSTRAINT IF EXISTS chk_lpv_missed_day_policy;
ALTER TABLE loyalty_program_versions
    ADD CONSTRAINT loyalty_program_versions_missed_day_policy_check
    CHECK (missed_day_policy IN ('RESET_STREAK', 'GRACE_1_DAY'));

ALTER TABLE loyalty_program_versions ALTER COLUMN missed_day_policy SET DEFAULT 'RESET_STREAK';
ALTER TABLE loyalty_program_versions ALTER COLUMN required_streak_days SET DEFAULT 5;

COMMIT;
