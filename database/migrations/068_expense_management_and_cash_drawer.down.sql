-- Rollback Migration 068: Expense Management & Cash Drawer Reconciliation (Phase 5)

BEGIN;

DROP TABLE IF EXISTS expense_history CASCADE;
DROP TABLE IF EXISTS cash_drawer_movements CASCADE;
DROP TABLE IF EXISTS expense_payments CASCADE;
DROP TABLE IF EXISTS expenses CASCADE;
DROP TABLE IF EXISTS recurring_expense_schedules CASCADE;
DROP TABLE IF EXISTS expense_categories CASCADE;

COMMIT;
