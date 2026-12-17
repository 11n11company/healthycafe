-- Rollback Migration 050: Administrator-Managed QR Digital Menu

BEGIN;

DROP TABLE IF EXISTS digital_menu_qr_codes;
DROP TABLE IF EXISTS digital_menu_product_settings;
DROP TABLE IF EXISTS digital_menu_category_settings;
DROP TABLE IF EXISTS digital_menu_settings;

ALTER TABLE restaurant_tables DROP CONSTRAINT IF EXISTS uq_restaurant_tables_id_company;
ALTER TABLE categories DROP CONSTRAINT IF EXISTS uq_categories_id_company;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions
    WHERE code IN ('digital_menu:read', 'digital_menu:configure', 'digital_menu:manage_qr')
);

DELETE FROM permissions
WHERE code IN ('digital_menu:read', 'digital_menu:configure', 'digital_menu:manage_qr');

COMMIT;
