-- Migration 061: Performance Optimization Composite & Partial Indexes
-- Additive indexes targeting measured hot queries in POS billing, table sessions,
-- QR ordering, token revocation, customer CRM, loyalty ledger, and WhatsApp outbox.

BEGIN;

-- 1. Token revocation lookup (eliminates sequential scans on revoked_tokens)
CREATE INDEX IF NOT EXISTS idx_revoked_tokens_hash_expires
  ON revoked_tokens (token_hash, expires_at);

-- 2. QR self-ordering (eliminates sequential scans on qr_customer_orders)
CREATE INDEX IF NOT EXISTS idx_qr_orders_company_status_submitted
  ON qr_customer_orders (company_id, status, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_qr_orders_pending_table_expires
  ON qr_customer_orders (company_id, table_id, expires_at)
  WHERE status = 'PENDING';

-- 3. Active table order items (matches listTables, getSessionItems, checkoutTableSession)
CREATE INDEX IF NOT EXISTS idx_table_order_items_active_session
  ON table_order_items (session_id, company_id, created_at ASC)
  WHERE kot_status != 'CANCELLED';

-- 4. Invoices dashboard, reporting & history listing
CREATE INDEX IF NOT EXISTS idx_invoices_company_active_created
  ON invoices (company_id, created_at DESC)
  WHERE COALESCE(is_deleted, FALSE) = FALSE;

CREATE INDEX IF NOT EXISTS idx_invoices_company_paid_settled
  ON invoices (company_id, payment_status, settled_at DESC)
  WHERE COALESCE(is_deleted, FALSE) = FALSE;

-- 5. Customers directory pagination
CREATE INDEX IF NOT EXISTS idx_customers_company_created
  ON customers (company_id, created_at DESC);

-- 6. Loyalty point transactions history
CREATE INDEX IF NOT EXISTS idx_loyalty_pts_company_cust_created
  ON loyalty_point_transactions (company_id, customer_id, created_at DESC);

COMMIT;
