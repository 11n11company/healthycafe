-- Rollback Migration 064: Suppliers, Stock Purchases & Approvals

ALTER TABLE stock_movement_ledger
  DROP COLUMN IF EXISTS cost_missing,
  DROP COLUMN IF EXISTS batch_number,
  DROP COLUMN IF EXISTS expiry_date,
  DROP COLUMN IF EXISTS effective_date;

ALTER TABLE stock_adjustment_items
  DROP COLUMN IF EXISTS conversion_factor_snapshot,
  DROP COLUMN IF EXISTS input_uom_id,
  DROP COLUMN IF EXISTS input_quantity;

ALTER TABLE stock_adjustments
  DROP COLUMN IF EXISTS review_notes,
  DROP COLUMN IF EXISTS responsible_user_id,
  DROP COLUMN IF EXISTS approved_at,
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS approval_status;

ALTER TABLE stock_count_lines
  DROP COLUMN IF EXISTS input_counted_quantity,
  DROP COLUMN IF EXISTS input_uom_id,
  DROP COLUMN IF EXISTS reason;

ALTER TABLE stock_count_sessions
  DROP COLUMN IF EXISTS review_notes,
  DROP COLUMN IF EXISTS approved_at,
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS approval_status,
  DROP COLUMN IF EXISTS count_type;

DROP TABLE IF EXISTS supplier_payments;
DROP TABLE IF EXISTS stock_purchase_items;
DROP TABLE IF EXISTS stock_purchases;
DROP TABLE IF EXISTS supplier_ingredients;
DROP TABLE IF EXISTS suppliers;

ALTER TABLE stock_locations
  DROP COLUMN IF EXISTS inventory_tracking_enabled;
