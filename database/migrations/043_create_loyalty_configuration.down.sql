-- Rollback Migration 043: Remove Admin Loyalty Program Customization Tables & Permissions

BEGIN;

DROP TRIGGER IF EXISTS trg_loyalty_versions_immutable ON loyalty_program_versions;
DROP FUNCTION IF EXISTS fn_loyalty_version_protect_immutable();

DROP TABLE IF EXISTS loyalty_settings;

DROP INDEX IF EXISTS idx_loyalty_versions_lookup;
DROP INDEX IF EXISTS uq_loyalty_program_single_draft;
DROP INDEX IF EXISTS uq_loyalty_program_single_published;
DROP TABLE IF EXISTS loyalty_program_versions;

DROP INDEX IF EXISTS idx_loyalty_programs_company_created;
DROP TABLE IF EXISTS loyalty_programs;

ALTER TABLE products
    DROP CONSTRAINT IF EXISTS uq_products_id_company;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions WHERE code IN ('loyalty:read', 'loyalty:configure', 'loyalty:publish')
);

DELETE FROM permissions
WHERE code IN ('loyalty:read', 'loyalty:configure', 'loyalty:publish');

COMMIT;
