-- Rollback Migration 063: Inventory Foundation & Conversions

ALTER TABLE companies
  DROP COLUMN IF EXISTS inventory_activated_by,
  DROP COLUMN IF EXISTS inventory_activated_at,
  DROP COLUMN IF EXISTS inventory_tracking_enabled;

ALTER TABLE stock_movement_ledger
  DROP COLUMN IF EXISTS conversion_label_snapshot,
  DROP COLUMN IF EXISTS conversion_factor_snapshot,
  DROP COLUMN IF EXISTS input_uom_id,
  DROP COLUMN IF EXISTS input_quantity;

DROP TABLE IF EXISTS ingredient_unit_conversions;

ALTER TABLE inventory_items
  DROP COLUMN IF EXISTS track_expiry,
  DROP COLUMN IF EXISTS default_location_id,
  DROP COLUMN IF EXISTS reorder_quantity,
  DROP COLUMN IF EXISTS recipe_uom_id,
  DROP COLUMN IF EXISTS purchase_uom_id;

DROP INDEX IF EXISTS idx_inv_cat_parent;
ALTER TABLE inventory_categories
  DROP COLUMN IF EXISTS parent_id;

ALTER TABLE units_of_measurement
  DROP COLUMN IF EXISTS symbol,
  DROP COLUMN IF EXISTS dimension;
