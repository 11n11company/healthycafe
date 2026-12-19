-- Migration 062: Customer CRM Directory & Profile Performance Composite Indexes
-- Backward-compatible additive indexes for sub-second Customer Directory KPIs, sorting, and profile loading.

CREATE INDEX IF NOT EXISTS idx_invoices_company_customer_paid
  ON invoices (company_id, customer_id, settled_at DESC, created_at DESC)
  WHERE is_deleted = FALSE AND payment_status = 'PAID';

CREATE INDEX IF NOT EXISTS idx_lcr_company_customer_available
  ON loyalty_customer_rewards (company_id, customer_id, expires_at)
  WHERE status = 'AVAILABLE';

CREATE INDEX IF NOT EXISTS idx_icp_company_customer_approved
  ON invoice_customer_participants (company_id, customer_id, approved_at DESC)
  WHERE approval_status = 'APPROVED';
