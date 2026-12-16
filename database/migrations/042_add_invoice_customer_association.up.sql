-- Migration 042: Add Invoice Customer Association
-- Description:
--   1. Adds nullable customer_id column to invoices for optional CRM association.
--   2. Enforces company-scoped composite foreign key to customers(id, company_id).
--   3. Adds a partial index for tenant-scoped customer invoice history queries.

BEGIN;

ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS customer_id UUID NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'fk_invoices_customer_company'
          AND conrelid = 'invoices'::regclass
    ) THEN
        ALTER TABLE invoices
            ADD CONSTRAINT fk_invoices_customer_company
            FOREIGN KEY (customer_id, company_id)
            REFERENCES customers (id, company_id)
            ON DELETE RESTRICT;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_invoices_company_customer_created
    ON invoices (company_id, customer_id, created_at DESC)
    WHERE customer_id IS NOT NULL;

COMMIT;
