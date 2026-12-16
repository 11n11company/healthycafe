-- Rollback Migration 045: Daily Streak Progression Engine & Durable Gateway Loyalty Recovery

BEGIN;

DROP TRIGGER IF EXISTS trg_loyalty_streak_achievements_immutable ON loyalty_streak_achievements;
DROP FUNCTION IF EXISTS fn_loyalty_streak_achievements_immutable();

DROP INDEX IF EXISTS idx_lsr_company_status_created;
DROP TABLE IF EXISTS loyalty_settlement_recoveries;

DROP INDEX IF EXISTS idx_lsa_company_customer_achieved;
DROP TABLE IF EXISTS loyalty_streak_achievements;

DROP INDEX IF EXISTS idx_lsdl_company_cycle_date;
DROP TABLE IF EXISTS loyalty_streak_day_logs;

DROP INDEX IF EXISTS uq_loyalty_streak_active_cycle;
DROP INDEX IF EXISTS idx_lsc_company_customer_created;
DROP TABLE IF EXISTS loyalty_streak_cycles;

COMMIT;
