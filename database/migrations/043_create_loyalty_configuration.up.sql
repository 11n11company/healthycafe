-- Migration 043: Admin Loyalty Program Customization & Versioning Foundation
-- Description:
--   1. Adds granular loyalty RBAC permissions (loyalty:read, loyalty:configure, loyalty:publish).
--   2. Adds uq_products_id_company on products to enforce company-scoped reward product FKs.
--   3. Creates loyalty_programs, loyalty_program_versions, and loyalty_settings tables.
--   4. Enforces single published version and single active draft per program via partial unique indexes.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS & ROLE GRANTS
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000054'::uuid, 'loyalty:read', 'loyalty', 'View loyalty program configuration and version history'),
    ('f1a00001-0000-4000-a000-000000000055'::uuid, 'loyalty:configure', 'loyalty', 'Create and update draft loyalty program configurations'),
    ('f1a00001-0000-4000-a000-000000000056'::uuid, 'loyalty:publish', 'loyalty', 'Publish, enable, or disable loyalty program configurations')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

-- ADMIN: full loyalty configuration permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code IN ('loyalty:read', 'loyalty:configure', 'loyalty:publish')
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- STORE_MANAGER: read-only access by default
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'STORE_MANAGER'
  AND p.code IN ('loyalty:read')
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. COMPOSITE TENANT UNIQUENESS ON PRODUCTS (FOR REWARD PRODUCT FK)
-- ============================================================================
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'uq_products_id_company'
          AND conrelid = 'products'::regclass
    ) THEN
        ALTER TABLE products
            ADD CONSTRAINT uq_products_id_company UNIQUE (id, company_id);
    END IF;
END $$;

-- ============================================================================
-- 3. LOYALTY PROGRAMS (STABLE PROGRAM IDENTITY PER COMPANY)
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_programs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    code VARCHAR(50) NOT NULL DEFAULT 'DEFAULT',
    name VARCHAR(120) NOT NULL,
    is_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    current_published_version_id UUID NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_loyalty_programs_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_loyalty_programs_company_code UNIQUE (company_id, code)
);

CREATE INDEX IF NOT EXISTS idx_loyalty_programs_company_created
    ON loyalty_programs (company_id, created_at DESC);

-- ============================================================================
-- 4. LOYALTY PROGRAM CONFIGURATION VERSIONS (IMMUTABLE ONCE PUBLISHED)
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_program_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    program_id UUID NOT NULL,
    version_number INT NOT NULL CHECK (version_number >= 1),
    status VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED', 'ARCHIVED')),
    program_name VARCHAR(120) NOT NULL,

    -- Daily streak rules
    streak_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    required_streak_days INT NOT NULL DEFAULT 5 CHECK (required_streak_days BETWEEN 2 AND 365),
    min_qualifying_spend NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (min_qualifying_spend >= 0),
    spend_evaluation_basis VARCHAR(30) NOT NULL DEFAULT 'PER_INVOICE' CHECK (spend_evaluation_basis IN ('PER_INVOICE', 'DAILY_CUMULATIVE')),
    missed_day_policy VARCHAR(30) NOT NULL DEFAULT 'RESET_STREAK' CHECK (missed_day_policy IN ('RESET_STREAK', 'GRACE_1_DAY')),
    is_repeatable BOOLEAN NOT NULL DEFAULT TRUE,

    -- Reward rules
    reward_type VARCHAR(30) NOT NULL DEFAULT 'FREE_PRODUCT' CHECK (reward_type IN ('FREE_PRODUCT', 'PERCENT_DISCOUNT', 'FIXED_DISCOUNT', 'BONUS_POINTS')),
    reward_product_id UUID NULL,
    reward_quantity INT NOT NULL DEFAULT 1 CHECK (reward_quantity BETWEEN 1 AND 100),
    reward_discount_percent NUMERIC(5, 2) NULL CHECK (reward_discount_percent IS NULL OR (reward_discount_percent > 0 AND reward_discount_percent <= 100)),
    reward_discount_amount NUMERIC(12, 2) NULL CHECK (reward_discount_amount IS NULL OR reward_discount_amount > 0),
    reward_bonus_points INT NULL CHECK (reward_bonus_points IS NULL OR reward_bonus_points > 0),
    reward_validity_days INT NOT NULL DEFAULT 30 CHECK (reward_validity_days BETWEEN 1 AND 365),

    -- Purchase points rules
    points_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    points_spend_amount NUMERIC(12, 2) NOT NULL DEFAULT 100.00 CHECK (points_spend_amount > 0),
    points_earned_per_unit INT NOT NULL DEFAULT 10 CHECK (points_earned_per_unit > 0),
    points_rounding_mode VARCHAR(20) NOT NULL DEFAULT 'FLOOR' CHECK (points_rounding_mode IN ('FLOOR', 'ROUND_HALF_UP', 'CEIL')),

    -- Future extensibility (QR eligibility flags, notes)
    rule_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

    effective_from TIMESTAMPTZ NULL,
    published_at TIMESTAMPTZ NULL,
    superseded_at TIMESTAMPTZ NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    published_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_loyalty_versions_program_company FOREIGN KEY (program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE CASCADE,
    CONSTRAINT fk_loyalty_versions_reward_product_company FOREIGN KEY (reward_product_id, company_id)
        REFERENCES products (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT uq_loyalty_version_program_num UNIQUE (program_id, version_number),
    CONSTRAINT uq_loyalty_versions_id_company UNIQUE (id, company_id)
);

-- Guarantees at most one active PUBLISHED version and one DRAFT version per program
CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalty_program_single_published
    ON loyalty_program_versions (program_id)
    WHERE status = 'PUBLISHED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalty_program_single_draft
    ON loyalty_program_versions (program_id)
    WHERE status = 'DRAFT';

CREATE INDEX IF NOT EXISTS idx_loyalty_versions_lookup
    ON loyalty_program_versions (company_id, program_id, status, version_number DESC);

-- ============================================================================
-- 5. COMPANY GLOBAL LOYALTY SETTINGS (DISABLED BY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS loyalty_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    is_loyalty_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    active_program_id UUID NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_loyalty_settings_program_company FOREIGN KEY (active_program_id, company_id)
        REFERENCES loyalty_programs (id, company_id) ON DELETE SET NULL
);

-- ============================================================================
-- 6. DATABASE-LEVEL IMMUTABILITY GUARD ON PUBLISHED/SUPERSEDED VERSIONS
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_loyalty_version_protect_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status IN ('PUBLISHED', 'SUPERSEDED', 'ARCHIVED') THEN
        -- Allow ONLY status transition PUBLISHED -> SUPERSEDED with all rule fields intact
        IF OLD.status = 'PUBLISHED'
           AND NEW.status = 'SUPERSEDED'
           AND NEW.program_name = OLD.program_name
           AND NEW.streak_enabled = OLD.streak_enabled
           AND NEW.required_streak_days = OLD.required_streak_days
           AND NEW.min_qualifying_spend = OLD.min_qualifying_spend
           AND NEW.spend_evaluation_basis = OLD.spend_evaluation_basis
           AND NEW.missed_day_policy = OLD.missed_day_policy
           AND NEW.is_repeatable = OLD.is_repeatable
           AND NEW.reward_type = OLD.reward_type
           AND NEW.reward_product_id IS NOT DISTINCT FROM OLD.reward_product_id
           AND NEW.reward_quantity = OLD.reward_quantity
           AND NEW.reward_discount_percent IS NOT DISTINCT FROM OLD.reward_discount_percent
           AND NEW.reward_discount_amount IS NOT DISTINCT FROM OLD.reward_discount_amount
           AND NEW.reward_bonus_points IS NOT DISTINCT FROM OLD.reward_bonus_points
           AND NEW.reward_validity_days = OLD.reward_validity_days
           AND NEW.points_enabled = OLD.points_enabled
           AND NEW.points_spend_amount = OLD.points_spend_amount
           AND NEW.points_earned_per_unit = OLD.points_earned_per_unit
           AND NEW.points_rounding_mode = OLD.points_rounding_mode
           AND NEW.rule_metadata = OLD.rule_metadata
           AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
           AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
           AND NEW.published_by IS NOT DISTINCT FROM OLD.published_by THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'Historical loyalty configuration version % (status: %) is immutable and cannot be modified.', OLD.id, OLD.status;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_loyalty_versions_immutable ON loyalty_program_versions;
CREATE TRIGGER trg_loyalty_versions_immutable
    BEFORE UPDATE ON loyalty_program_versions
    FOR EACH ROW
    EXECUTE FUNCTION fn_loyalty_version_protect_immutable();

COMMIT;
