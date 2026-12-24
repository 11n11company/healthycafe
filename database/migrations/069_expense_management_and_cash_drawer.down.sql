-- Rollback Migration 069: Expense Management & Cash Drawer Reconciliation (preserves 063 tables)

BEGIN;

DROP TABLE IF EXISTS expense_history CASCADE;
DROP TABLE IF EXISTS cash_drawer_movements CASCADE;
DROP TABLE IF EXISTS expense_payments CASCADE;
DROP TABLE IF EXISTS recurring_expense_schedules CASCADE;

DROP INDEX IF EXISTS idx_expenses_approval;
DROP INDEX IF EXISTS idx_expenses_company_incurred_date;
DROP INDEX IF EXISTS uq_expense_recurrence_period;
DROP INDEX IF EXISTS uq_expenses_company_number;
DROP INDEX IF EXISTS idx_expense_cat_company;
DROP INDEX IF EXISTS uq_expense_cat_company_code;

COMMIT;
