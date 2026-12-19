-- Rollback Migration 062: Drop Customer CRM performance composite indexes

DROP INDEX IF EXISTS idx_icp_company_customer_approved;
DROP INDEX IF EXISTS idx_lcr_company_customer_available;
DROP INDEX IF EXISTS idx_invoices_company_customer_paid;
