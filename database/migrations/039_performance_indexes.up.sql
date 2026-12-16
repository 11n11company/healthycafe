-- Migration 039: Performance Indexes for Cashier Reports, Parcel Orders, KOTs & Table Sessions
-- Note: database/migrate.js executes migrations inside a transaction block, so standard
--       CREATE INDEX IF NOT EXISTS is used (CREATE INDEX CONCURRENTLY cannot run inside a tx).
--       refund_vouchers(invoice_id, status) is intentionally omitted as idx_refund_vouchers_invoice
--       already exists in migration 017.

BEGIN;

-- 1. Cashier-wise sales & detail reports (matches COALESCE(is_deleted, FALSE) = FALSE predicate)
CREATE INDEX IF NOT EXISTS idx_invoices_company_cashier_created
  ON invoices (company_id, cashier_id, created_at DESC)
  WHERE COALESCE(is_deleted, FALSE) = FALSE;

-- 2. Refund aggregation by issue date (matches ref_agg in getCashierWiseSalesReport)
CREATE INDEX IF NOT EXISTS idx_refund_vouchers_company_status_created
  ON refund_vouchers (company_id, status, created_at);

-- 3. Parcel orders chronological listing across all statuses
CREATE INDEX IF NOT EXISTS idx_parcel_orders_company_created
  ON parcel_orders (company_id, created_at DESC);

-- 4. Partial index for unbilled standalone parcel KOTs (invoice_id IS NULL)
CREATE INDEX IF NOT EXISTS idx_kots_parcel_unbilled
  ON kots (company_id, order_type, created_at DESC)
  WHERE invoice_id IS NULL;

-- 5. Partial index for active open table sessions per company/table
CREATE INDEX IF NOT EXISTS idx_table_sessions_company_open
  ON table_sessions (company_id, table_id)
  WHERE closed_at IS NULL;

COMMIT;
