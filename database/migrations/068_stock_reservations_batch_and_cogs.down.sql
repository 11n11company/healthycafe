-- Rollback Migration 067: Stock Reservations, Batch Production, Shortage Policies, Alerts & COGS Snapshots

DROP INDEX IF EXISTS idx_inventory_alerts_company_status;
DROP INDEX IF EXISTS uq_active_inventory_alert;
DROP TABLE IF EXISTS inventory_alerts;

DROP INDEX IF EXISTS idx_cogs_invoice;
DROP TABLE IF EXISTS invoice_item_cogs_snapshots;

DROP INDEX IF EXISTS idx_batch_prod_company;
DROP TABLE IF EXISTS batch_productions;

DROP INDEX IF EXISTS idx_stock_res_session;
DROP INDEX IF EXISTS idx_stock_res_company_status;
DROP TABLE IF EXISTS stock_reservations;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'parcel_order_items') THEN
    ALTER TABLE parcel_order_items
      DROP COLUMN IF EXISTS modifier_ids,
      DROP COLUMN IF EXISTS variant_name,
      DROP COLUMN IF EXISTS recipe_version,
      DROP COLUMN IF EXISTS recipe_id;
  END IF;
END;
$$;

ALTER TABLE table_order_items
  DROP COLUMN IF EXISTS modifier_ids,
  DROP COLUMN IF EXISTS variant_name,
  DROP COLUMN IF EXISTS recipe_version,
  DROP COLUMN IF EXISTS recipe_id;

ALTER TABLE stock_locations
  DROP COLUMN IF EXISTS stock_shortage_policy;

ALTER TABLE companies
  DROP COLUMN IF EXISTS stock_shortage_policy;
