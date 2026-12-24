-- Migration 068: Expense Categories, Expenses, Partial Payments, Cash Drawer Movements,
-- Recurring Expense Schedules, and Expense Approval/Correction History (Phase 5)

BEGIN;

-- 1. Dynamic Expense Categories & Subcategories
CREATE TABLE IF NOT EXISTS expense_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  location_id UUID REFERENCES stock_locations(id) ON DELETE SET NULL,
  parent_id UUID REFERENCES expense_categories(id) ON DELETE RESTRICT,
  name VARCHAR(120) NOT NULL,
  code VARCHAR(50) NOT NULL,
  description TEXT,
  expense_class VARCHAR(30) NOT NULL DEFAULT 'OPERATING'
    CHECK (expense_class IN ('OPERATING', 'UTILITY', 'PAYROLL', 'RENT', 'MAINTENANCE', 'MARKETING', 'CAPITAL', 'OTHER')),
  cashier_allowed BOOLEAN NOT NULL DEFAULT TRUE,
  requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
  auto_approve_limit NUMERIC(14,2),
  requires_receipt BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_payment_methods JSONB NOT NULL DEFAULT '["CASH","UPI","CARD","BANK_TRANSFER","CHEQUE","CREDIT"]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_cat_company_code
  ON expense_categories(company_id, UPPER(code));

CREATE INDEX IF NOT EXISTS idx_expense_cat_company
  ON expense_categories(company_id, is_active, parent_id);

-- 2. Recurring Expense Schedules
CREATE TABLE IF NOT EXISTS recurring_expense_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  location_id UUID REFERENCES stock_locations(id) ON DELETE SET NULL,
  category_id UUID NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
  subcategory_id UUID REFERENCES expense_categories(id) ON DELETE SET NULL,
  title VARCHAR(150) NOT NULL,
  description TEXT,
  vendor_payee VARCHAR(150),
  expected_amount NUMERIC(14,2) NOT NULL CHECK (expected_amount > 0),
  frequency VARCHAR(20) NOT NULL DEFAULT 'MONTHLY'
    CHECK (frequency IN ('DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY')),
  next_due_date DATE NOT NULL,
  reminder_days_before INTEGER NOT NULL DEFAULT 3,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_generated_period VARCHAR(40),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_recurring_exp_company
  ON recurring_expense_schedules(company_id, is_active, next_due_date);

-- 3. Expenses Ledger (independent approval_status and payment_status)
CREATE TABLE IF NOT EXISTS expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  location_id UUID REFERENCES stock_locations(id) ON DELETE RESTRICT,
  expense_number VARCHAR(60) NOT NULL,
  category_id UUID NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
  category_name_snapshot VARCHAR(120) NOT NULL,
  subcategory_id UUID REFERENCES expense_categories(id) ON DELETE SET NULL,
  subcategory_name_snapshot VARCHAR(120),
  expense_class_snapshot VARCHAR(30) NOT NULL DEFAULT 'OPERATING',
  description TEXT NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  paid_amount NUMERIC(14,2) NOT NULL DEFAULT 0.00 CHECK (paid_amount >= 0),
  incurred_date DATE NOT NULL DEFAULT CURRENT_DATE,
  vendor_payee VARCHAR(150),
  reference_number VARCHAR(100),
  notes TEXT,
  attachment_key TEXT,
  attachment_name VARCHAR(255),
  approval_status VARCHAR(20) NOT NULL DEFAULT 'APPROVED'
    CHECK (approval_status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED')),
  payment_status VARCHAR(20) NOT NULL DEFAULT 'UNPAID'
    CHECK (payment_status IN ('UNPAID', 'PARTIALLY_PAID', 'PAID')),
  recurring_schedule_id UUID REFERENCES recurring_expense_schedules(id) ON DELETE SET NULL,
  recurrence_period_key VARCHAR(40),
  recorded_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ,
  rejection_reason TEXT,
  correction_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_expenses_company_number UNIQUE (company_id, expense_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_recurrence_period
  ON expenses(company_id, recurring_schedule_id, recurrence_period_key)
  WHERE recurring_schedule_id IS NOT NULL AND recurrence_period_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_expenses_company_date
  ON expenses(company_id, incurred_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_expenses_approval
  ON expenses(company_id, approval_status, payment_status);

-- 4. Expense Payments (supports partial, delayed, and multi-source payments)
CREATE TABLE IF NOT EXISTS expense_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  expense_id UUID NOT NULL REFERENCES expenses(id) ON DELETE RESTRICT,
  payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  payment_method VARCHAR(30) NOT NULL
    CHECK (payment_method IN ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT', 'OTHER')),
  payment_source VARCHAR(30) NOT NULL
    CHECK (payment_source IN ('POS_CASH_DRAWER', 'OWNER_CASH', 'BUSINESS_BANK', 'PETTY_CASH', 'OTHER')),
  shift_id UUID REFERENCES cashier_shifts(id) ON DELETE RESTRICT,
  reference_number VARCHAR(100),
  notes TEXT,
  idempotency_key VARCHAR(120),
  status VARCHAR(20) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
  reversed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reversed_at TIMESTAMPTZ,
  reversal_reason TEXT,
  recorded_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_payment_idempotency
  ON expense_payments(company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_expense_payments_expense
  ON expense_payments(company_id, expense_id, status);

-- 5. Cash Drawer Movements (immutable shift-linked outflows & reversals)
CREATE TABLE IF NOT EXISTS cash_drawer_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  shift_id UUID NOT NULL REFERENCES cashier_shifts(id) ON DELETE RESTRICT,
  movement_type VARCHAR(30) NOT NULL
    CHECK (movement_type IN ('EXPENSE_OUTFLOW', 'EXPENSE_REVERSAL_INFLOW', 'SUPPLIER_OUTFLOW', 'PETTY_CASH_OUT', 'ADJUSTMENT')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  source_type VARCHAR(40) NOT NULL,
  source_id UUID NOT NULL,
  reference_number VARCHAR(100),
  notes TEXT,
  recorded_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_cash_drawer_source UNIQUE (company_id, source_type, source_id)
);

CREATE INDEX IF NOT EXISTS idx_cash_drawer_shift
  ON cash_drawer_movements(company_id, shift_id, created_at DESC);

-- 6. Expense Approval & Correction History
CREATE TABLE IF NOT EXISTS expense_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  expense_id UUID NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  action VARCHAR(40) NOT NULL,
  previous_status VARCHAR(30),
  new_status VARCHAR(30),
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  changes_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_expense_history_expense
  ON expense_history(company_id, expense_id, created_at DESC);

COMMIT;
