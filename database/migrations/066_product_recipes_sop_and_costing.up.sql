-- Migration 065: Product Recipes, SOPs, Variants/Modifiers, Batch Yields, Costing & Order Binding

-- 1. Extend product_recipes
ALTER TABLE product_recipes
  ADD COLUMN IF NOT EXISTS recipe_name VARCHAR(150),
  ADD COLUMN IF NOT EXISTS prep_time_minutes INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS serving_size_label VARCHAR(100),
  ADD COLUMN IF NOT EXISTS is_batch_recipe BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS batch_output_quantity NUMERIC(14,4),
  ADD COLUMN IF NOT EXISTS batch_output_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS servings_per_batch NUMERIC(14,4) NOT NULL DEFAULT 1.0000,
  ADD COLUMN IF NOT EXISTS yield_loss_percent NUMERIC(5,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS prepared_inventory_item_id UUID REFERENCES inventory_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_by UUID REFERENCES users(id) ON DELETE SET NULL;

UPDATE product_recipes
SET activated_at = created_at
WHERE is_active = TRUE AND activated_at IS NULL;

-- 2. Extend recipe_components
ALTER TABLE recipe_components
  ADD COLUMN IF NOT EXISTS conversion_id UUID REFERENCES ingredient_unit_conversions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS component_role VARCHAR(30) NOT NULL DEFAULT 'INGREDIENT'
    CHECK (component_role IN ('INGREDIENT', 'PACKAGING', 'GARNISH')),
  ADD COLUMN IF NOT EXISTS order_type_scope VARCHAR(20) NOT NULL DEFAULT 'ALL'
    CHECK (order_type_scope IN ('ALL', 'DINE_IN', 'TAKEAWAY', 'PARCEL')),
  ADD COLUMN IF NOT EXISTS variant_name VARCHAR(100),
  ADD COLUMN IF NOT EXISTS conversion_factor_snapshot NUMERIC(18,6);

-- 3. Recipe Modifiers (e.g., Extra Espresso Shot, Alternative Milk, No Sugar)
CREATE TABLE IF NOT EXISTS recipe_modifiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  recipe_id UUID NOT NULL REFERENCES product_recipes(id) ON DELETE CASCADE,
  modifier_name VARCHAR(100) NOT NULL,
  modifier_action VARCHAR(20) NOT NULL DEFAULT 'ADD' CHECK (modifier_action IN ('ADD', 'REPLACE', 'REMOVE')),
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
  quantity NUMERIC(14,6) NOT NULL DEFAULT 0,
  uom_id UUID NOT NULL REFERENCES units_of_measurement(id) ON DELETE RESTRICT,
  conversion_id UUID REFERENCES ingredient_unit_conversions(id) ON DELETE SET NULL,
  replaces_inventory_item_id UUID REFERENCES inventory_items(id) ON DELETE SET NULL,
  price_delta NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_recipe_modifiers_recipe ON recipe_modifiers(recipe_id, is_active);

-- 4. Prepare order-item recipe version binding for Phase 4
ALTER TABLE kot_items
  ADD COLUMN IF NOT EXISTS recipe_id UUID REFERENCES product_recipes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS recipe_version INTEGER;

ALTER TABLE invoice_items
  ADD COLUMN IF NOT EXISTS recipe_id UUID REFERENCES product_recipes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS recipe_version INTEGER;
