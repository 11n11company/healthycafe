/**
 * HealthyCafe Cloud POS — Phase 3 Product Recipe, SOP & Costing Service
 * Provides prospective versioned recipes, dine-in/takeaway packaging scopes,
 * batch yields, variants & modifiers, decimal-safe costing, dashboard analytics,
 * and the reusable Phase 4 recipe requirement resolver.
 */

const crypto = require('node:crypto');
const { pool } = require('../config/database');
const {
  InventoryError,
  toDecimalString,
  recordAuditEventTx,
  resolveConversionToBaseFactor
} = require('./inventory.service');
const { publishStaffDomainEvent } = require('./realtime-events.service');

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
}

/**
 * Reusable Phase 4 Recipe & Mapping Requirement Resolver.
 * Pure calculation — does NOT mutate stock balances.
 */
async function resolveRecipeRequirements(dbClient, {
  companyId,
  productId,
  quantity = 1,
  recipeVersion = null,
  locationId = null,
  orderType = 'DINE_IN',
  variantName = null,
  modifierIds = []
}) {
  const client = dbClient || pool;
  const soldQty = Number(quantity || 1);
  const normalizedOrderType = String(orderType || 'DINE_IN').toUpperCase();
  const isTakeaway = normalizedOrderType === 'PARCEL' || normalizedOrderType === 'TAKEAWAY';

  // 1. Check active or requested recipe version first
  const versionClause = recipeVersion ? 'AND r.version = $3' : 'AND r.is_active = TRUE';
  const recParams = recipeVersion ? [companyId, productId, recipeVersion] : [companyId, productId];
  const recRes = await client.query(
    `SELECT r.*
     FROM product_recipes r
     WHERE r.company_id = $1 AND r.product_id = $2 ${versionClause}
     ORDER BY r.version DESC
     LIMIT 1`,
    recParams
  );

  if (recRes.rows.length === 0) {
    // 2. Fallback to direct packaged product mapping
    const mapRes = await client.query(
      `SELECT m.inventory_item_id, m.quantity_multiplier,
              i.sku, i.name, i.uom_id, i.current_cost, i.allow_negative_stock,
              u.code AS base_uom_code,
              COALESCE(sb.avg_cost, i.current_cost) AS valuation_cost,
              COALESCE(sb.on_hand, 0) AS on_hand
       FROM product_inventory_mappings m
       JOIN inventory_items i ON m.inventory_item_id = i.id
       JOIN units_of_measurement u ON i.uom_id = u.id
       LEFT JOIN (
         SELECT inventory_item_id,
                SUM(quantity_on_hand) AS on_hand,
                CASE WHEN SUM(quantity_on_hand) > 0
                     THEN SUM(quantity_on_hand * average_cost) / SUM(quantity_on_hand)
                     ELSE AVG(average_cost)
                END AS avg_cost
         FROM stock_balances
         WHERE company_id = $1 ${locationId ? 'AND location_id = $3' : ''}
         GROUP BY inventory_item_id
       ) sb ON sb.inventory_item_id = i.id
       WHERE m.product_id = $2 AND m.company_id = $1 AND m.is_active = TRUE`,
      locationId ? [companyId, productId, locationId] : [companyId, productId]
    );

    if (mapRes.rows.length === 0) {
      return {
        hasRecipe: false,
        isDirectMapping: false,
        recipeId: null,
        recipeVersion: null,
        requirements: [],
        foodCost: 0,
        packagingCost: 0,
        totalEstimatedCost: 0,
        costIncomplete: false
      };
    }

    const m = mapRes.rows[0];
    const reqQty = round4(soldQty * Number(m.quantity_multiplier || 1));
    const unitCost = Number(m.valuation_cost || m.current_cost || 0);
    const costMissing = unitCost <= 0;
    const lineCost = round4(reqQty * unitCost);

    return {
      hasRecipe: false,
      isDirectMapping: true,
      recipeId: null,
      recipeVersion: null,
      requirements: [{
        inventoryItemId: m.inventory_item_id,
        sku: m.sku,
        name: m.name,
        componentRole: 'PACKAGED_GOOD',
        baseUomId: m.uom_id,
        baseUomCode: m.base_uom_code,
        requiredBaseQuantity: reqQty,
        unitCost: round4(unitCost),
        totalCost: lineCost,
        costMissing,
        availableStock: Number(m.on_hand || 0),
        allowNegativeStock: Boolean(m.allow_negative_stock)
      }],
      foodCost: lineCost,
      packagingCost: 0,
      totalEstimatedCost: lineCost,
      costIncomplete: costMissing
    };
  }

  const recipe = recRes.rows[0];

  // Load recipe components
  const compRes = await client.query(
    `SELECT rc.*, i.sku, i.name, i.uom_id AS base_uom_id, i.current_cost, i.allow_negative_stock,
            bu.code AS base_uom_code, cu.code AS input_uom_code,
            COALESCE(sb.avg_cost, i.current_cost) AS valuation_cost,
            COALESCE(sb.on_hand, 0) AS on_hand
     FROM recipe_components rc
     JOIN inventory_items i ON rc.inventory_item_id = i.id
     JOIN units_of_measurement bu ON i.uom_id = bu.id
     JOIN units_of_measurement cu ON rc.uom_id = cu.id
     LEFT JOIN (
       SELECT inventory_item_id,
              SUM(quantity_on_hand) AS on_hand,
              CASE WHEN SUM(quantity_on_hand) > 0
                   THEN SUM(quantity_on_hand * average_cost) / SUM(quantity_on_hand)
                   ELSE AVG(average_cost)
              END AS avg_cost
       FROM stock_balances
       WHERE company_id = $1 ${locationId ? 'AND location_id = $3' : ''}
       GROUP BY inventory_item_id
     ) sb ON sb.inventory_item_id = i.id
     WHERE rc.recipe_id = $2
     ORDER BY rc.created_at ASC`,
    locationId ? [companyId, recipe.id, locationId] : [companyId, recipe.id]
  );

  // Batch divisor: servings_per_batch * (1 - yield_loss_percent / 100) for batch recipes, else yield_quantity
  let servingDivisor = Number(recipe.yield_quantity || 1);
  if (recipe.is_batch_recipe) {
    const rawServings = Number(recipe.servings_per_batch || recipe.yield_quantity || 1);
    const lossPct = Number(recipe.yield_loss_percent || 0);
    servingDivisor = Math.max(rawServings * (1 - lossPct / 100), 0.0001);
  }

  // Filter components by orderType and variantName
  const applicableComponents = compRes.rows.filter((c) => {
    const scope = String(c.order_type_scope || 'ALL').toUpperCase();
    const orderMatch =
      scope === 'ALL' ||
      (isTakeaway && (scope === 'TAKEAWAY' || scope === 'PARCEL')) ||
      (!isTakeaway && scope === 'DINE_IN');
    if (!orderMatch) return false;

    if (!c.variant_name) return true;
    return variantName && String(c.variant_name).trim().toLowerCase() === String(variantName).trim().toLowerCase();
  });

  // Aggregate per inventoryItemId + role
  const reqMap = new Map();
  const addReq = async ({ inventoryItemId, sku, name, componentRole, inputQty, uomId, conversionId, baseUomId, baseUomCode, unitCost, availableStock, allowNegativeStock, factorSnapshot }) => {
    let factor = factorSnapshot ? Number(factorSnapshot) : null;
    if (!factor) {
      const resolved = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, uomId, conversionId || null);
      factor = resolved.factor;
    }
    const baseQty = round4((Number(inputQty) * factor * soldQty) / servingDivisor);
    const key = `${inventoryItemId}:${componentRole}`;
    const existing = reqMap.get(key);
    if (existing) {
      existing.requiredBaseQuantity = round4(existing.requiredBaseQuantity + baseQty);
      existing.totalCost = round4(existing.requiredBaseQuantity * existing.unitCost);
    } else {
      const costNum = Number(unitCost || 0);
      reqMap.set(key, {
        inventoryItemId,
        sku,
        name,
        componentRole,
        baseUomId,
        baseUomCode,
        requiredBaseQuantity: baseQty,
        unitCost: round4(costNum),
        totalCost: round4(baseQty * costNum),
        costMissing: costNum <= 0,
        availableStock: Number(availableStock || 0),
        allowNegativeStock: Boolean(allowNegativeStock)
      });
    }
  };

  for (const c of applicableComponents) {
    await addReq({
      inventoryItemId: c.inventory_item_id,
      sku: c.sku,
      name: c.name,
      componentRole: c.component_role || 'INGREDIENT',
      inputQty: c.quantity,
      uomId: c.uom_id,
      conversionId: c.conversion_id,
      baseUomId: c.base_uom_id,
      baseUomCode: c.base_uom_code,
      unitCost: c.valuation_cost || c.current_cost || 0,
      availableStock: c.on_hand,
      allowNegativeStock: c.allow_negative_stock,
      factorSnapshot: c.conversion_factor_snapshot
    });
  }

  // Apply modifiers if selected
  if (Array.isArray(modifierIds) && modifierIds.length > 0) {
    const modRes = await client.query(
      `SELECT rm.*, i.sku, i.name, i.uom_id AS base_uom_id, i.current_cost, i.allow_negative_stock,
              bu.code AS base_uom_code,
              COALESCE(sb.avg_cost, i.current_cost) AS valuation_cost,
              COALESCE(sb.on_hand, 0) AS on_hand
       FROM recipe_modifiers rm
       JOIN inventory_items i ON rm.inventory_item_id = i.id
       JOIN units_of_measurement bu ON i.uom_id = bu.id
       LEFT JOIN (
         SELECT inventory_item_id,
                SUM(quantity_on_hand) AS on_hand,
                CASE WHEN SUM(quantity_on_hand) > 0
                     THEN SUM(quantity_on_hand * average_cost) / SUM(quantity_on_hand)
                     ELSE AVG(average_cost)
                END AS avg_cost
         FROM stock_balances
         WHERE company_id = $1 ${locationId ? 'AND location_id = $3' : ''}
         GROUP BY inventory_item_id
       ) sb ON sb.inventory_item_id = i.id
       WHERE rm.recipe_id = $2 AND rm.id = ANY($${locationId ? 4 : 3}::uuid[]) AND rm.is_active = TRUE`,
      locationId ? [companyId, recipe.id, locationId, modifierIds] : [companyId, recipe.id, modifierIds]
    );

    for (const m of modRes.rows) {
      if (m.modifier_action === 'REMOVE' || m.modifier_action === 'REPLACE') {
        const targetId = m.replaces_inventory_item_id || m.inventory_item_id;
        for (const [k] of reqMap.entries()) {
          if (k.startsWith(`${targetId}:`)) {
            reqMap.delete(k);
          }
        }
      }
      if (m.modifier_action === 'ADD' || m.modifier_action === 'REPLACE') {
        await addReq({
          inventoryItemId: m.inventory_item_id,
          sku: m.sku,
          name: m.name,
          componentRole: 'INGREDIENT',
          inputQty: m.quantity,
          uomId: m.uom_id,
          conversionId: m.conversion_id,
          baseUomId: m.base_uom_id,
          baseUomCode: m.base_uom_code,
          unitCost: m.valuation_cost || m.current_cost || 0,
          availableStock: m.on_hand,
          allowNegativeStock: m.allow_negative_stock,
          factorSnapshot: null
        });
      }
    }
  }

  const requirements = Array.from(reqMap.values());
  let foodCost = 0;
  let packagingCost = 0;
  let costIncomplete = false;

  for (const r of requirements) {
    if (r.costMissing) costIncomplete = true;
    if (r.componentRole === 'PACKAGING') packagingCost += r.totalCost;
    else foodCost += r.totalCost;
  }

  return {
    hasRecipe: true,
    isDirectMapping: false,
    recipeId: recipe.id,
    recipeVersion: recipe.version,
    isBatchRecipe: Boolean(recipe.is_batch_recipe),
    requirements,
    foodCost: round4(foodCost),
    packagingCost: round4(packagingCost),
    totalEstimatedCost: round4(foodCost + packagingCost),
    costIncomplete
  };
}

/**
 * Create a new prospective recipe version for a product (preserves historical versions).
 */
async function saveProductRecipe(companyId, userId, payload) {
  const {
    productId,
    recipeName,
    yieldQuantity = 1,
    yieldUnit = 'portion',
    instructions = null,
    prepTimeMinutes = 0,
    servingSizeLabel = null,
    isBatchRecipe = false,
    batchOutputQuantity = null,
    batchOutputUomId = null,
    servingsPerBatch = 1,
    yieldLossPercent = 0,
    preparedInventoryItemId = null,
    activateImmediately = true,
    components = [],
    modifiers = []
  } = payload || {};

  if (!productId || !Array.isArray(components) || components.length === 0) {
    throw new InventoryError('productId and a non-empty components array are required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const lockHash = crypto.createHash('sha256').update(`${companyId}:recipe:${productId}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockHash]);

    const prodRes = await client.query(
      'SELECT id, name FROM products WHERE id = $1 AND company_id = $2',
      [productId, companyId]
    );
    if (prodRes.rows.length === 0) {
      throw new InventoryError('Product not found under company.', 'INVALID_PRODUCT', 404);
    }

    const latestRes = await client.query(
      'SELECT COALESCE(MAX(version), 0) AS max_version FROM product_recipes WHERE company_id = $1 AND product_id = $2',
      [companyId, productId]
    );
    const nextVersion = Number(latestRes.rows[0].max_version || 0) + 1;

    if (activateImmediately) {
      await client.query(
        'UPDATE product_recipes SET is_active = FALSE, updated_at = clock_timestamp() WHERE company_id = $1 AND product_id = $2',
        [companyId, productId]
      );
    }

    const activatedAt = activateImmediately ? new Date() : null;
    const recRes = await client.query(
      `INSERT INTO product_recipes (
         company_id, product_id, version, recipe_name, yield_quantity, yield_unit, instructions,
         prep_time_minutes, serving_size_label, is_batch_recipe, batch_output_quantity, batch_output_uom_id,
         servings_per_batch, yield_loss_percent, prepared_inventory_item_id,
         is_active, activated_at, created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18)
       RETURNING *`,
      [
        companyId, productId, nextVersion,
        recipeName ? String(recipeName).trim() : `${prodRes.rows[0].name} SOP`,
        toDecimalString(yieldQuantity || 1, 4),
        yieldUnit || 'portion',
        instructions || null,
        Number(prepTimeMinutes || 0),
        servingSizeLabel || null,
        Boolean(isBatchRecipe),
        batchOutputQuantity ? toDecimalString(batchOutputQuantity, 4) : null,
        batchOutputUomId || null,
        toDecimalString(servingsPerBatch || yieldQuantity || 1, 4),
        toDecimalString(yieldLossPercent || 0, 2),
        preparedInventoryItemId || null,
        Boolean(activateImmediately),
        activatedAt,
        userId
      ]
    );
    const recipe = recRes.rows[0];

    const insertedComponents = [];
    for (const comp of components) {
      if (!comp.inventoryItemId || !comp.quantity || Number(comp.quantity) <= 0) {
        throw new InventoryError('Each recipe component requires inventoryItemId and positive quantity.', 'VALIDATION_ERROR', 400);
      }
      const itemRes = await client.query(
        'SELECT id, uom_id, name FROM inventory_items WHERE id = $1 AND company_id = $2',
        [comp.inventoryItemId, companyId]
      );
      if (itemRes.rows.length === 0) {
        throw new InventoryError('Component inventory item not found.', 'INVALID_ITEM', 404);
      }
      const uomId = comp.uomId || itemRes.rows[0].uom_id;
      const resolved = await resolveConversionToBaseFactor(client, companyId, comp.inventoryItemId, uomId, comp.conversionId || null);

      const cRes = await client.query(
        `INSERT INTO recipe_components (
           company_id, recipe_id, inventory_item_id, quantity, uom_id, conversion_id,
           component_role, order_type_scope, variant_name, conversion_factor_snapshot, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          companyId, recipe.id, comp.inventoryItemId,
          toDecimalString(comp.quantity, 6), uomId, resolved.conversionId,
          comp.componentRole || 'INGREDIENT',
          comp.orderTypeScope || 'ALL',
          comp.variantName ? String(comp.variantName).trim() : null,
          toDecimalString(resolved.factor, 6),
          comp.notes || null
        ]
      );
      insertedComponents.push({ ...cRes.rows[0], item_name: itemRes.rows[0].name });
    }

    const insertedModifiers = [];
    for (const mod of modifiers || []) {
      if (!mod.modifierName || !mod.inventoryItemId) continue;
      const modItemRes = await client.query(
        'SELECT id, uom_id FROM inventory_items WHERE id = $1 AND company_id = $2',
        [mod.inventoryItemId, companyId]
      );
      if (modItemRes.rows.length === 0) {
        throw new InventoryError('Modifier inventory item not found.', 'INVALID_ITEM', 404);
      }
      const modUomId = mod.uomId || modItemRes.rows[0].uom_id;
      await resolveConversionToBaseFactor(client, companyId, mod.inventoryItemId, modUomId, mod.conversionId || null);

      const mRes = await client.query(
        `INSERT INTO recipe_modifiers (
           company_id, recipe_id, modifier_name, modifier_action, inventory_item_id,
           quantity, uom_id, conversion_id, replaces_inventory_item_id, price_delta
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          companyId, recipe.id, String(mod.modifierName).trim(),
          mod.modifierAction || 'ADD', mod.inventoryItemId,
          toDecimalString(mod.quantity || 0, 6), modUomId, mod.conversionId || null,
          mod.replacesInventoryItemId || null, toDecimalString(mod.priceDelta || 0, 2)
        ]
      );
      insertedModifiers.push(mRes.rows[0]);
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'RECIPE_VERSION_CREATED',
      entityType: 'PRODUCT_RECIPE',
      entityId: recipe.id,
      newValues: { productId, version: nextVersion, isBatchRecipe: Boolean(isBatchRecipe), componentCount: insertedComponents.length }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { productId, recipeId: recipe.id, version: nextVersion });
    return { ...recipe, components: insertedComponents, modifiers: insertedModifiers };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function activateRecipeVersion(companyId, userId, recipeId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rRes = await client.query(
      'SELECT * FROM product_recipes WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [recipeId, companyId]
    );
    if (rRes.rows.length === 0) {
      throw new InventoryError('Recipe version not found.', 'NOT_FOUND', 404);
    }
    const target = rRes.rows[0];

    await client.query(
      'UPDATE product_recipes SET is_active = FALSE, updated_at = clock_timestamp() WHERE company_id = $1 AND product_id = $2',
      [companyId, target.product_id]
    );
    const upRes = await client.query(
      `UPDATE product_recipes
       SET is_active = TRUE, activated_at = clock_timestamp(), updated_by = $1, updated_at = clock_timestamp()
       WHERE id = $2
       RETURNING *`,
      [userId, recipeId]
    );
    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { productId: target.product_id, recipeId });
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function listRecipeVersions(companyId, productId) {
  const res = await pool.query(
    `SELECT r.id, r.version, r.recipe_name, r.is_active, r.is_batch_recipe, r.yield_quantity,
            r.servings_per_batch, r.yield_loss_percent, r.activated_at, r.created_at,
            u.full_name AS created_by_name
     FROM product_recipes r
     LEFT JOIN users u ON r.created_by = u.id
     WHERE r.company_id = $1 AND r.product_id = $2
     ORDER BY r.version DESC`,
    [companyId, productId]
  );
  return res.rows;
}

async function duplicateProductRecipe(companyId, userId, sourceRecipeId, targetProductId) {
  const srcRes = await pool.query(
    'SELECT * FROM product_recipes WHERE id = $1 AND company_id = $2',
    [sourceRecipeId, companyId]
  );
  if (srcRes.rows.length === 0) {
    throw new InventoryError('Source recipe not found.', 'NOT_FOUND', 404);
  }
  const src = srcRes.rows[0];
  const compRes = await pool.query('SELECT * FROM recipe_components WHERE recipe_id = $1', [sourceRecipeId]);
  const modRes = await pool.query('SELECT * FROM recipe_modifiers WHERE recipe_id = $1 AND is_active = TRUE', [sourceRecipeId]);

  return await saveProductRecipe(companyId, userId, {
    productId: targetProductId || src.product_id,
    recipeName: `${src.recipe_name || 'Recipe'} (Copy)`,
    yieldQuantity: src.yield_quantity,
    yieldUnit: src.yield_unit,
    instructions: src.instructions,
    prepTimeMinutes: src.prep_time_minutes,
    servingSizeLabel: src.serving_size_label,
    isBatchRecipe: src.is_batch_recipe,
    batchOutputQuantity: src.batch_output_quantity,
    batchOutputUomId: src.batch_output_uom_id,
    servingsPerBatch: src.servings_per_batch,
    yieldLossPercent: src.yield_loss_percent,
    preparedInventoryItemId: src.prepared_inventory_item_id,
    activateImmediately: true,
    components: compRes.rows.map((c) => ({
      inventoryItemId: c.inventory_item_id,
      quantity: c.quantity,
      uomId: c.uom_id,
      conversionId: c.conversion_id,
      componentRole: c.component_role,
      orderTypeScope: c.order_type_scope,
      variantName: c.variant_name,
      notes: c.notes
    })),
    modifiers: modRes.rows.map((m) => ({
      modifierName: m.modifier_name,
      modifierAction: m.modifier_action,
      inventoryItemId: m.inventory_item_id,
      quantity: m.quantity,
      uomId: m.uom_id,
      conversionId: m.conversion_id,
      replacesInventoryItemId: m.replaces_inventory_item_id,
      priceDelta: m.price_delta
    }))
  });
}

async function getRecipeWithCosting(companyId, productId, options = {}) {
  const { version = null, locationId = null, orderType = 'DINE_IN', variantName = null, modifierIds = [], quantity = 1 } = options;

  const prodRes = await pool.query(
    `SELECT p.id, p.name, p.sku, p.base_price, p.is_tax_inclusive,
            COALESCE(tr.rate_percentage, 0) AS tax_rate_percent
     FROM products p
     LEFT JOIN tax_rates tr ON p.tax_rate_id = tr.id
     WHERE p.id = $1 AND p.company_id = $2`,
    [productId, companyId]
  );
  if (prodRes.rows.length === 0) {
    throw new InventoryError('Product not found.', 'NOT_FOUND', 404);
  }
  const prod = prodRes.rows[0];
  const basePrice = Number(prod.base_price || 0);
  const taxPct = Number(prod.tax_rate_percent || 0);
  const netSellingPrice = prod.is_tax_inclusive && taxPct > 0
    ? round2(basePrice / (1 + taxPct / 100))
    : round2(basePrice);

  const versionClause = version ? 'AND r.version = $3' : 'AND r.is_active = TRUE';
  const recParams = version ? [companyId, productId, version] : [companyId, productId];
  const recRes = await pool.query(
    `SELECT r.*
     FROM product_recipes r
     WHERE r.company_id = $1 AND r.product_id = $2 ${versionClause}
     ORDER BY r.version DESC
     LIMIT 1`,
    recParams
  );

  const recipe = recRes.rows[0] || null;
  const resolved = await resolveRecipeRequirements(pool, {
    companyId,
    productId,
    quantity,
    recipeVersion: version,
    locationId,
    orderType,
    variantName,
    modifierIds
  });

  let components = [];
  let modifiers = [];
  if (recipe) {
    const cRes = await pool.query(
      `SELECT rc.*, i.name AS item_name, i.sku AS item_sku, u.code AS uom_code, bu.code AS base_uom_code,
              c.label AS conversion_label
       FROM recipe_components rc
       JOIN inventory_items i ON rc.inventory_item_id = i.id
       JOIN units_of_measurement u ON rc.uom_id = u.id
       JOIN units_of_measurement bu ON i.uom_id = bu.id
       LEFT JOIN ingredient_unit_conversions c ON rc.conversion_id = c.id
       WHERE rc.recipe_id = $1
       ORDER BY rc.created_at ASC`,
      [recipe.id]
    );
    components = cRes.rows;

    const mRes = await pool.query(
      `SELECT rm.*, i.name AS item_name, u.code AS uom_code
       FROM recipe_modifiers rm
       JOIN inventory_items i ON rm.inventory_item_id = i.id
       JOIN units_of_measurement u ON rm.uom_id = u.id
       WHERE rm.recipe_id = $1 AND rm.is_active = TRUE
       ORDER BY rm.created_at ASC`,
      [recipe.id]
    );
    modifiers = mRes.rows;
  }

  const totalRecipeCost = round2(resolved.totalEstimatedCost);
  const foodCostPct = netSellingPrice > 0 ? round2((totalRecipeCost / netSellingPrice) * 100) : 0;
  const estimatedGrossProfit = round2(netSellingPrice - totalRecipeCost);
  const estimatedGrossMarginPct = netSellingPrice > 0 ? round2((estimatedGrossProfit / netSellingPrice) * 100) : 0;

  let maxServingsAvailable = null;
  if (resolved.requirements.length > 0) {
    const perUnit = await resolveRecipeRequirements(pool, {
      companyId, productId, quantity: 1, recipeVersion: version, locationId, orderType, variantName, modifierIds
    });
    const limits = perUnit.requirements
      .filter((r) => r.requiredBaseQuantity > 0 && !r.allowNegativeStock)
      .map((r) => Math.floor(r.availableStock / r.requiredBaseQuantity));
    maxServingsAvailable = limits.length > 0 ? Math.max(Math.min(...limits), 0) : null;
  }

  // Batch totals if batch recipe
  let batchCost = null;
  if (recipe?.is_batch_recipe) {
    const effectiveServings = Math.max(Number(recipe.servings_per_batch || recipe.yield_quantity || 1) * (1 - Number(recipe.yield_loss_percent || 0) / 100), 0.0001);
    batchCost = round2(totalRecipeCost * effectiveServings);
  }

  return {
    product: {
      id: prod.id,
      name: prod.name,
      sku: prod.sku,
      grossPrice: basePrice,
      netSellingPrice,
      taxRatePercent: taxPct
    },
    recipe,
    components,
    modifiers,
    costing: {
      foodIngredientCost: round2(resolved.foodCost),
      packagingCost: round2(resolved.packagingCost),
      totalRecipeCost,
      batchCost,
      netSellingPrice,
      foodCostPercentage: foodCostPct,
      estimatedGrossProfit,
      estimatedGrossMarginPercentage: estimatedGrossMarginPct,
      costIncomplete: resolved.costIncomplete,
      isEstimate: true,
      maxServingsAvailable,
      requirements: resolved.requirements
    }
  };
}

async function getRecipeDashboard(companyId, filters = {}) {
  const { locationId = null, search = '', categoryId = '' } = filters || {};
  const conditions = ['p.company_id = $1', 'p.is_active = TRUE'];
  const params = [companyId];
  let idx = 2;

  if (categoryId) {
    conditions.push(`p.category_id = $${idx++}`);
    params.push(categoryId);
  }
  if (search) {
    conditions.push(`(p.name ILIKE $${idx} OR p.sku ILIKE $${idx})`);
    params.push(`%${search}%`);
    idx++;
  }

  const prodRes = await pool.query(
    `SELECT p.id, p.name, p.sku, p.base_price, p.is_tax_inclusive, c.name AS category_name,
            COALESCE(tr.rate_percentage, 0) AS tax_rate_percent,
            EXISTS(SELECT 1 FROM product_recipes r WHERE r.product_id = p.id AND r.is_active = TRUE) AS has_active_recipe,
            EXISTS(SELECT 1 FROM product_recipes r WHERE r.product_id = p.id) AS has_any_recipe,
            EXISTS(SELECT 1 FROM product_inventory_mappings m WHERE m.product_id = p.id AND m.is_active = TRUE) AS has_direct_mapping
     FROM products p
     LEFT JOIN categories c ON p.category_id = c.id
     LEFT JOIN tax_rates tr ON p.tax_rate_id = tr.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY p.name ASC`,
    params
  );

  const rows = [];
  let productsWithRecipes = 0;
  let productsWithDirectMapping = 0;
  let productsWithoutRecipes = 0;
  let productsWithIncompleteCosts = 0;
  let productsWithInactiveRecipes = 0;

  for (const p of prodRes.rows) {
    if (p.has_active_recipe) productsWithRecipes++;
    else if (p.has_direct_mapping) productsWithDirectMapping++;
    else {
      productsWithoutRecipes++;
      if (p.has_any_recipe) productsWithInactiveRecipes++;
    }

    let costing = null;
    if (p.has_active_recipe || p.has_direct_mapping) {
      const detail = await getRecipeWithCosting(companyId, p.id, { locationId });
      costing = detail.costing;
      if (costing.costIncomplete) productsWithIncompleteCosts++;
    }

    const netPrice = p.is_tax_inclusive && Number(p.tax_rate_percent) > 0
      ? round2(Number(p.base_price) / (1 + Number(p.tax_rate_percent) / 100))
      : round2(Number(p.base_price));

    rows.push({
      id: p.id,
      name: p.name,
      sku: p.sku,
      categoryName: p.category_name,
      netSellingPrice: netPrice,
      hasActiveRecipe: p.has_active_recipe,
      hasDirectMapping: p.has_direct_mapping,
      hasInactiveRecipe: !p.has_active_recipe && p.has_any_recipe,
      totalRecipeCost: costing ? costing.totalRecipeCost : null,
      foodCostPercentage: costing ? costing.foodCostPercentage : null,
      estimatedGrossMarginPercentage: costing ? costing.estimatedGrossMarginPercentage : null,
      costIncomplete: costing ? costing.costIncomplete : false,
      maxServingsAvailable: costing ? costing.maxServingsAvailable : null
    });
  }

  return {
    summary: {
      totalProducts: prodRes.rows.length,
      productsWithRecipes,
      productsWithDirectMapping,
      productsWithoutRecipes,
      productsWithIncompleteCosts,
      productsWithInactiveRecipes
    },
    products: rows
  };
}

module.exports = {
  resolveRecipeRequirements,
  saveProductRecipe,
  activateRecipeVersion,
  listRecipeVersions,
  duplicateProductRecipe,
  getRecipeWithCosting,
  getRecipeDashboard
};
