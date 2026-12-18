-- Rollback Migration 061: Drop additive performance indexes

BEGIN;

DROP INDEX IF EXISTS idx_loyalty_pts_company_cust_created;
DROP INDEX IF EXISTS idx_customers_company_created;
DROP INDEX IF EXISTS idx_invoices_company_paid_settled;
DROP INDEX IF EXISTS idx_invoices_company_active_created;
DROP INDEX IF EXISTS idx_table_order_items_active_session;
DROP INDEX IF EXISTS idx_qr_orders_pending_table_expires;
DROP INDEX IF EXISTS idx_qr_orders_company_status_submitted;
DROP INDEX IF EXISTS idx_revoked_tokens_hash_expires;

COMMIT;
