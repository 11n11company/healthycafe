-- Rollback Migration 065: Product Recipes, SOPs, Variants/Modifiers, Batch Yields, Costing & Order Binding

ALTER TABLE invoice_items
  DROP COLUMN IF EXISTS recipe_version,
  DROP COLUMN IF EXISTS recipe_id;

ALTER TABLE kot_items
  DROP COLUMN IF EXISTS recipe_version,
  DROP COLUMN IF EXISTS recipe_id;

DROP INDEX IF EXISTS idx_recipe_modifiers_recipe;
DROP TABLE IF EXISTS recipe_modifiers;

ALTER TABLE recipe_components
  DROP COLUMN IF EXISTS conversion_factor_snapshot,
  DROP COLUMN IF EXISTS variant_name,
  DROP COLUMN IF EXISTS order_type_scope,
  DROP COLUMN IF EXISTS component_role,
  DROP COLUMN IF EXISTS conversion_id;

ALTER TABLE product_recipes
  DROP COLUMN IF EXISTS updated_by,
  DROP COLUMN IF EXISTS created_by,
  DROP COLUMN IF EXISTS activated_at,
  DROP COLUMN IF EXISTS prepared_inventory_item_id,
  DROP COLUMN IF EXISTS yield_loss_percent,
  DROP COLUMN IF EXISTS servings_per_batch,
  DROP COLUMN IF EXISTS batch_output_uom_id,
  DROP COLUMN IF EXISTS batch_output_quantity,
  DROP COLUMN IF EXISTS is_batch_recipe,
  DROP COLUMN IF EXISTS serving_size_label,
  DROP COLUMN IF EXISTS prep_time_minutes,
  DROP COLUMN IF EXISTS recipe_name;
