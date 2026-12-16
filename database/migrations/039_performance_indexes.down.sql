-- Down Migration 039: Drop performance indexes added in 039_performance_indexes.up.sql

BEGIN;

DROP INDEX IF EXISTS idx_table_sessions_company_open;
DROP INDEX IF EXISTS idx_kots_parcel_unbilled;
DROP INDEX IF EXISTS idx_parcel_orders_company_created;
DROP INDEX IF EXISTS idx_refund_vouchers_company_status_created;
DROP INDEX IF EXISTS idx_invoices_company_cashier_created;

COMMIT;
