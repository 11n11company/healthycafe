-- Rollback Migration 063: Admin Expenses & Custom Expense Types

BEGIN;

DROP TABLE IF EXISTS expenses;
DROP TABLE IF EXISTS expense_categories;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions WHERE code IN ('expense:read', 'expense:manage')
);

DELETE FROM permissions
WHERE code IN ('expense:read', 'expense:manage');

COMMIT;
