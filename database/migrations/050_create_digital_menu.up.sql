-- Migration 050: Administrator-Managed QR Digital Menu (Feature 11)
-- Description:
--   1. Adds digital_menu:read, digital_menu:configure, digital_menu:manage_qr permissions.
--   2. Adds composite tenant-safe unique keys on categories and restaurant_tables if absent.
--   3. Creates digital_menu_settings (disabled by default), digital_menu_category_settings,
--      digital_menu_product_settings, and digital_menu_qr_codes (GENERAL_MENU & TABLE_MENU).

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS FOR DIGITAL MENU
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000080'::uuid, 'digital_menu:read', 'catalog', 'View digital menu configuration, preview, and active QR codes'),
    ('f1a00001-0000-4000-a000-000000000081'::uuid, 'digital_menu:configure', 'catalog', 'Configure digital menu settings, category/product visibility, and publish menu'),
    ('f1a00001-0000-4000-a000-000000000082'::uuid, 'digital_menu:manage_qr', 'catalog', 'Create, activate/deactivate, and rotate general and table digital menu QR codes')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code IN ('digital_menu:read', 'digital_menu:configure', 'digital_menu:manage_qr')
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'STORE_MANAGER'
  AND p.code IN ('digital_menu:read', 'digital_menu:manage_qr')
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'CASHIER'
  AND p.code = 'digital_menu:read'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. COMPOSITE TENANT KEYS ON CATEGORIES & RESTAURANT_TABLES
-- ============================================================================
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'categories'::regclass AND conname = 'uq_categories_id_company'
    ) THEN
        ALTER TABLE categories ADD CONSTRAINT uq_categories_id_company UNIQUE (id, company_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'restaurant_tables'::regclass AND conname = 'uq_restaurant_tables_id_company'
    ) THEN
        ALTER TABLE restaurant_tables ADD CONSTRAINT uq_restaurant_tables_id_company UNIQUE (id, company_id);
    END IF;
END $$;

-- ============================================================================
-- 3. DIGITAL MENU SETTINGS (DISABLED BY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS digital_menu_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    digital_menu_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    menu_title VARCHAR(150) NOT NULL DEFAULT 'Our Menu',
    welcome_message VARCHAR(500) NOT NULL DEFAULT 'Explore our freshly prepared food and beverages.',
    accent_color VARCHAR(7) NOT NULL DEFAULT '#065F46' CHECK (accent_color ~ '^#[0-9A-Fa-f]{6}$'),
    show_sold_out_items BOOLEAN NOT NULL DEFAULT TRUE,
    menu_revision INT NOT NULL DEFAULT 1 CHECK (menu_revision >= 1),
    published_at TIMESTAMPTZ NULL,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 4. CATEGORY PRESENTATION OVERRIDES
-- ============================================================================
CREATE TABLE IF NOT EXISTS digital_menu_category_settings (
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    category_id UUID NOT NULL,
    is_visible BOOLEAN NOT NULL DEFAULT FALSE,
    display_name VARCHAR(120) NULL,
    display_order INT NOT NULL DEFAULT 0,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (company_id, category_id),
    CONSTRAINT fk_dmcs_category_company FOREIGN KEY (category_id, company_id)
        REFERENCES categories (id, company_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dmcs_company_visible_order
    ON digital_menu_category_settings (company_id, is_visible, display_order);

-- ============================================================================
-- 5. PRODUCT PRESENTATION OVERRIDES (NO PRICE/TAX/STOCK DUPLICATION)
-- ============================================================================
CREATE TABLE IF NOT EXISTS digital_menu_product_settings (
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    product_id UUID NOT NULL,
    is_visible BOOLEAN NOT NULL DEFAULT FALSE,
    public_description VARCHAR(500) NULL,
    display_order INT NOT NULL DEFAULT 0,
    is_featured BOOLEAN NOT NULL DEFAULT FALSE,
    manual_sold_out BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (company_id, product_id),
    CONSTRAINT fk_dmps_product_company FOREIGN KEY (product_id, company_id)
        REFERENCES products (id, company_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dmps_company_visible_order
    ON digital_menu_product_settings (company_id, is_visible, display_order);

-- ============================================================================
-- 6. DIGITAL MENU QR CODES (GENERAL_MENU & TABLE_MENU)
-- ============================================================================
CREATE TABLE IF NOT EXISTS digital_menu_qr_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    qr_type VARCHAR(20) NOT NULL CHECK (qr_type IN ('GENERAL_MENU', 'TABLE_MENU')),
    table_id UUID NULL,
    label VARCHAR(120) NOT NULL,
    public_token VARCHAR(80) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at TIMESTAMPTZ NULL,
    deactivated_at TIMESTAMPTZ NULL,
    rotated_at TIMESTAMPTZ NULL,
    created_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_dmqc_public_token UNIQUE (public_token),
    CONSTRAINT chk_dmqc_table_assoc CHECK (
        (qr_type = 'GENERAL_MENU' AND table_id IS NULL) OR
        (qr_type = 'TABLE_MENU' AND table_id IS NOT NULL)
    ),
    CONSTRAINT fk_dmqc_table_company FOREIGN KEY (table_id, company_id)
        REFERENCES restaurant_tables (id, company_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_dmqc_active_table_qr
    ON digital_menu_qr_codes (company_id, table_id)
    WHERE qr_type = 'TABLE_MENU' AND is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_dmqc_company_active_created
    ON digital_menu_qr_codes (company_id, is_active, created_at DESC);

COMMIT;
