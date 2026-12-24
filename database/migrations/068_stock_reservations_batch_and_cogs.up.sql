-- Migration 067: Stock Reservations, Batch Production, Shortage Policies, Alerts & COGS Snapshots

-- 1. Configurable stock shortage policy (DISABLED | WARNING_ONLY | BLOCK_ORDER)
ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS stock_shortage_policy VARCHAR(20) NOT NULL DEFAULT 'WARNING_ONLY'
    CHECK (stock_shortage_policy IN ('DISABLED', 'WARNING_ONLY', 'BLOCK_ORDER'));

ALTER TABLE stock_locations
  ADD COLUMN IF NOT EXISTS stock_shortage_policy VARCHAR(20)
    CHECK (stock_shortage_policy IN ('DISABLED', 'WARNING_ONLY', 'BLOCK_ORDER'));

-- 2. Order-line recipe binding & variant/modifier snapshots
ALTER TABLE table_order_items
  ADD COLUMN IF NOT EXISTS recipe_id UUID REFERENCES product_recipes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS recipe_version INTEGER,
  ADD COLUMN IF NOT EXISTS variant_name VARCHAR(100),
  ADD COLUMN IF NOT EXISTS modifier_ids JSONB;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'parcel_order_items') THEN
    ALTER TABLE parcel_order_items
      ADD COLUMN IF NOT EXISTS recipe_id UUID REFERENCES product_recipes(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS recipe_version INTEGER,
      ADD COLUMN IF NOT EXISTS variant_name VARCHAR(100),
      ADD COLUMN IF NOT EXISTS modifier_ids JSONB;
  END IF;
END;
$$;

-- 3. Stock Reservations (Order-line scoped, multi-group isolated)
CREATE TABLE IF NOT EXISTS stock_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  source_type VARCHAR(30) NOT NULL CHECK (source_type IN ('TABLE_ORDER_ITEM', 'PARCEL_ORDER_ITEM', 'KOT_ITEM', 'INVOICE_ITEM')),
  source_id UUID NOT NULL,
  table_session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL,
  billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE SET NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  recipe_id UUID REFERENCES product_recipes(id) ON DELETE SET NULL,
  recipe_version INTEGER,
  component_role VARCHAR(30) NOT NULL DEFAULT 'INGREDIENT',
  reserved_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000 CHECK (reserved_quantity >= 0),
  consumed_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000 CHECK (consumed_quantity >= 0),
  released_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000 CHECK (released_quantity >= 0),
  unit_cost_snapshot NUMERIC(12,4) NOT NULL DEFAULT 0.0000,
  cost_missing BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CONSUMED', 'RELEASED', 'WASTED')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_stock_reservation_source_item UNIQUE (company_id, source_type, source_id, inventory_item_id, component_role)
);

CREATE INDEX IF NOT EXISTS idx_stock_res_company_status ON stock_reservations(company_id, status, location_id);
CREATE INDEX IF NOT EXISTS idx_stock_res_session ON stock_reservations(table_session_id, status);

-- 4. Batch Productions (Prepared intermediates)
CREATE TABLE IF NOT EXISTS batch_productions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
  recipe_id UUID NOT NULL REFERENCES product_recipes(id) ON DELETE RESTRICT,
  recipe_version INTEGER NOT NULL,
  prepared_inventory_item_id UUID REFERENCES inventory_items(id) ON DELETE SET NULL,
  batch_number VARCHAR(60) NOT NULL,
  planned_servings NUMERIC(14,4) NOT NULL DEFAULT 1.0000,
  actual_usable_output NUMERIC(14,4) NOT NULL CHECK (actual_usable_output > 0),
  wastage_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  total_raw_cost NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  unit_cost_produced NUMERIC(12,4) NOT NULL DEFAULT 0.0000,
  notes TEXT,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_batch_production_number UNIQUE (company_id, batch_number)
);

CREATE INDEX IF NOT EXISTS idx_batch_prod_company ON batch_productions(company_id, created_at DESC);

-- 5. Invoice Item COGS Snapshots (for Phase 6 Profitability Reporting)
CREATE TABLE IF NOT EXISTS invoice_item_cogs_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  invoice_item_id UUID NOT NULL REFERENCES invoice_items(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  location_id UUID REFERENCES stock_locations(id) ON DELETE SET NULL,
  recipe_id UUID REFERENCES product_recipes(id) ON DELETE SET NULL,
  recipe_version INTEGER,
  quantity_sold NUMERIC(14,4) NOT NULL,
  gross_amount NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  discount_allocated NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  net_sales_excl_gst NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  ingredient_cost NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  packaging_cost NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  total_cogs NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  cost_incomplete BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_cogs_snapshot_invoice_item UNIQUE (company_id, invoice_item_id)
);

CREATE INDEX IF NOT EXISTS idx_cogs_invoice ON invoice_item_cogs_snapshots(company_id, invoice_id);

-- 6. Automatic Low-Stock & Out-of-Stock Alert Lifecycle (deduplicated per company/location/item)
CREATE TABLE IF NOT EXISTS inventory_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  alert_type VARCHAR(20) NOT NULL CHECK (alert_type IN ('LOW_STOCK', 'OUT_OF_STOCK')),
  severity VARCHAR(20) NOT NULL DEFAULT 'WARNING' CHECK (severity IN ('WARNING', 'CRITICAL')),
  physical_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  reserved_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  available_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  threshold_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RESOLVED')),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_inventory_alert
  ON inventory_alerts (company_id, location_id, inventory_item_id)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_inventory_alerts_company_status
  ON inventory_alerts (company_id, status, updated_at DESC);

-- 7. Extend stock_movement_ledger movement_type constraint for batch production
ALTER TABLE stock_movement_ledger
  DROP CONSTRAINT IF EXISTS stock_movement_ledger_movement_type_check;

ALTER TABLE stock_movement_ledger
  ADD CONSTRAINT stock_movement_ledger_movement_type_check CHECK (
    movement_type IN (
      'OPENING_STOCK', 'PURCHASE_RECEIPT', 'SALE', 'WASTAGE',
      'ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'STOCK_COUNT',
      'TRANSFER_IN', 'TRANSFER_OUT', 'RETURN_RESTOCK',
      'BATCH_PRODUCTION_IN', 'BATCH_PRODUCTION_OUT'
    )
  );
