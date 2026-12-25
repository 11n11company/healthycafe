-- Migration 064: Suppliers, Stock Purchases & Partial Receipts, Opening Stock,
-- Physical Stock Count & Wastage Approval Workflows, and Cashier Stock Ops RBAC

-- 1. Outlet-level tracking flag
ALTER TABLE stock_locations
  ADD COLUMN IF NOT EXISTS inventory_tracking_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- 2. Suppliers Master & Supplier-Ingredient Links
CREATE TABLE IF NOT EXISTS suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name VARCHAR(150) NOT NULL,
  code VARCHAR(50),
  contact_person VARCHAR(150),
  phone VARCHAR(40),
  email VARCHAR(150),
  address TEXT,
  gstin VARCHAR(30),
  payment_terms VARCHAR(100),
  notes TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_suppliers_company_name UNIQUE (company_id, name)
);

CREATE INDEX IF NOT EXISTS idx_suppliers_company ON suppliers(company_id, is_active);

CREATE TABLE IF NOT EXISTS supplier_ingredients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  preferred_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE SET NULL,
  last_unit_cost NUMERIC(12,4),
  is_preferred BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_supplier_ingredient UNIQUE (company_id, supplier_id, inventory_item_id)
);

CREATE INDEX IF NOT EXISTS idx_supplier_ingredients_item ON supplier_ingredients(company_id, inventory_item_id);

-- 3. Stock Purchases & Goods Receipts (supports ORDERED, PARTIAL, RECEIVED, CANCELLED)
CREATE TABLE IF NOT EXISTS stock_purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
  supplier_id UUID REFERENCES suppliers(id) ON DELETE SET NULL,
  purchase_number VARCHAR(60) NOT NULL,
  invoice_reference VARCHAR(100),
  purchase_date DATE NOT NULL DEFAULT CURRENT_DATE,
  received_date TIMESTAMPTZ,
  status VARCHAR(20) NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('ORDERED', 'PARTIAL', 'RECEIVED', 'CANCELLED')),
  payment_status VARCHAR(20) NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID', 'PARTIAL', 'PAID')),
  payment_method VARCHAR(40),
  subtotal NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  discount_amount NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  tax_amount NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  total_amount NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  paid_amount NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  costing_incomplete BOOLEAN NOT NULL DEFAULT FALSE,
  supporting_receipt_url TEXT,
  idempotency_key VARCHAR(120),
  notes TEXT,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  received_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_stock_purchase_number UNIQUE (company_id, purchase_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_purchase_supplier_invoice
  ON stock_purchases(company_id, supplier_id, LOWER(invoice_reference))
  WHERE supplier_id IS NOT NULL AND invoice_reference IS NOT NULL AND status <> 'CANCELLED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_purchase_idempotency
  ON stock_purchases(company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stock_purchases_company ON stock_purchases(company_id, purchase_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_purchases_supplier ON stock_purchases(company_id, supplier_id);

CREATE TABLE IF NOT EXISTS stock_purchase_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  purchase_id UUID NOT NULL REFERENCES stock_purchases(id) ON DELETE CASCADE,
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  input_quantity NUMERIC(14,4) NOT NULL CHECK (input_quantity > 0),
  received_input_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000 CHECK (received_input_quantity >= 0),
  input_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE SET NULL,
  conversion_id UUID REFERENCES ingredient_unit_conversions(id) ON DELETE SET NULL,
  conversion_factor_snapshot NUMERIC(18,6) NOT NULL DEFAULT 1.000000,
  base_quantity NUMERIC(14,4) NOT NULL CHECK (base_quantity > 0),
  received_base_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000 CHECK (received_base_quantity >= 0),
  unit_cost NUMERIC(12,4),
  base_unit_cost NUMERIC(12,4),
  total_cost NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  cost_missing BOOLEAN NOT NULL DEFAULT FALSE,
  expiry_date DATE,
  batch_number VARCHAR(100),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_stock_purchase_items_purchase ON stock_purchase_items(purchase_id);
CREATE INDEX IF NOT EXISTS idx_stock_purchase_items_item ON stock_purchase_items(company_id, inventory_item_id);

-- 4. Supplier Payments (decoupled from stock receiving)
CREATE TABLE IF NOT EXISTS supplier_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_id UUID REFERENCES stock_purchases(id) ON DELETE SET NULL,
  payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
  amount NUMERIC(14,4) NOT NULL CHECK (amount > 0),
  payment_method VARCHAR(40) NOT NULL DEFAULT 'CASH',
  reference_number VARCHAR(100),
  notes TEXT,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_supplier_payments_company ON supplier_payments(company_id, supplier_id, payment_date DESC);

-- 5. Extend stock_count_sessions, stock_count_lines, stock_adjustments, stock_adjustment_items & ledger
ALTER TABLE stock_count_sessions
  ADD COLUMN IF NOT EXISTS count_type VARCHAR(20) NOT NULL DEFAULT 'PERIODIC'
    CHECK (count_type IN ('DAILY', 'PERIODIC', 'FULL')),
  ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'AUTO_APPROVED'
    CHECK (approval_status IN ('AUTO_APPROVED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS review_notes TEXT;

ALTER TABLE stock_count_lines
  ADD COLUMN IF NOT EXISTS reason TEXT,
  ADD COLUMN IF NOT EXISTS input_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS input_counted_quantity NUMERIC(14,4);

ALTER TABLE stock_adjustments
  ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'APPROVED'
    CHECK (approval_status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS responsible_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS review_notes TEXT;

ALTER TABLE stock_adjustment_items
  ADD COLUMN IF NOT EXISTS input_quantity NUMERIC(14,4),
  ADD COLUMN IF NOT EXISTS input_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS conversion_factor_snapshot NUMERIC(18,6);

ALTER TABLE stock_movement_ledger
  ADD COLUMN IF NOT EXISTS effective_date DATE DEFAULT CURRENT_DATE,
  ADD COLUMN IF NOT EXISTS expiry_date DATE,
  ADD COLUMN IF NOT EXISTS batch_number VARCHAR(100),
  ADD COLUMN IF NOT EXISTS cost_missing BOOLEAN NOT NULL DEFAULT FALSE;
