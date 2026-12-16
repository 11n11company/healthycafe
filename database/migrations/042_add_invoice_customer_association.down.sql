-- Rollback Migration 042: Remove Invoice Customer Association

BEGIN;

DROP INDEX IF EXISTS idx_invoices_company_customer_created;

ALTER TABLE invoices
    DROP CONSTRAINT IF EXISTS fk_invoices_customer_company;

ALTER TABLE invoices
    DROP COLUMN IF EXISTS customer_id;

COMMIT;
