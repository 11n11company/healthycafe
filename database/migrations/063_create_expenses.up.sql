-- Migration 063: Admin Expenses & Custom Expense Types (Categories)
-- Description:
--   1. Adds expense:read and expense:manage RBAC permissions for ADMIN and STORE_MANAGER.
--   2. Creates expense_categories table for admin-defined expense types.
--   3. Creates expenses table for recording and filtering business expenses.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS FOR EXPENSES
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-0000000000a2'::uuid, 'expense:read', 'reports', 'View expense entries, summaries, and expense types'),
    ('f1a00001-0000-4000-a000-0000000000a3'::uuid, 'expense:manage', 'reports', 'Create, edit, and delete expense entries and expense types')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('ADMIN', 'STORE_MANAGER')
  AND p.code IN ('expense:read', 'expense:manage')
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. EXPENSE CATEGORIES (TYPES)
-- ============================================================================
CREATE TABLE IF NOT EXISTS expense_categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    description TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_categories_company_name
    ON expense_categories (company_id, LOWER(name));

CREATE INDEX IF NOT EXISTS idx_expense_categories_company_active
    ON expense_categories (company_id, is_active);

-- ============================================================================
-- 3. EXPENSES LEDGER
-- ============================================================================
CREATE TABLE IF NOT EXISTS expenses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    brand_id UUID REFERENCES brands(id) ON DELETE SET NULL,
    category_id UUID NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
    title VARCHAR(160) NOT NULL,
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
    expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
    payment_mode VARCHAR(30) NOT NULL DEFAULT 'CASH'
        CHECK (payment_mode IN ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'OTHER')),
    vendor_name VARCHAR(150),
    reference_number VARCHAR(100),
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_expenses_company_date
    ON expenses (company_id, expense_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_expenses_company_category
    ON expenses (company_id, category_id);

COMMIT;
