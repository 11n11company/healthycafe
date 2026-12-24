/**
 * 8it Cafe Cloud POS — Inventory & Stock Management Service
 * Multi-tenant company-scoped inventory, UOM conversions, recipes (BOM),
 * atomic stock movement ledger, stock valuations, physical counts, and sales consumption.
 */

const { pool } = require('../config/database');
const { recordAuditEventTx } = require('./audit.service');
const { publishStaffDomainEvent, publishPublicMenuEvent } = require('./realtime-events.service');

class InventoryError extends Error {
  constructor(message, code = 'INVENTORY_ERROR', statusCode = 400) {
    super(message);
    this.name = 'InventoryError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Normalizes decimal numeric inputs to string with fixed scale.
 */
function toDecimalString(val, decimals = 4) {
  if (val === undefined || val === null) return Number(0).toFixed(decimals);
  const num = Number(val);
  if (Number.isNaN(num)) {
    throw new InventoryError(`Invalid numeric value: ${val}`, 'INVALID_NUMERIC_VALUE', 400);
  }
  return num.toFixed(decimals);
}

/**
 * Returns default stock location for company, creating one if not present.
 */
async function getDefaultStockLocation(client, companyId) {
  const locRes = await client.query(
    `SELECT id, name, code FROM stock_locations
     WHERE company_id = $1 AND is_default = TRUE AND is_active = TRUE
     LIMIT 1`,
    [companyId]
  );

  if (locRes.rows.length > 0) {
    return locRes.rows[0];
  }

  // Fallback to any active location
  const fallbackRes = await client.query(
    `SELECT id, name, code FROM stock_locations
     WHERE company_id = $1 AND is_active = TRUE
     ORDER BY created_at ASC LIMIT 1`,
    [companyId]
  );

  if (fallbackRes.rows.length > 0) {
    return fallbackRes.rows[0];
  }

  // Create default MAIN_STORE
  const insRes = await client.query(
    `INSERT INTO stock_locations (company_id, name, code, is_default, is_active)
     VALUES ($1, 'Main Store', 'MAIN_STORE', TRUE, TRUE)
     ON CONFLICT (company_id, code) DO UPDATE SET is_active = TRUE
     RETURNING id, name, code`,
    [companyId]
  );
  return insRes.rows[0];
}

// ============================================================================
// 1. UNITS OF MEASUREMENT (UOM)
// ============================================================================

const VALID_UOM_DIMENSIONS = ['WEIGHT', 'VOLUME', 'QUANTITY', 'PACKAGING', 'KITCHEN', 'CUSTOM'];

async function listUnitsOfMeasurement(companyId, filters = {}) {
  const conditions = ['company_id = $1'];
  const params = [companyId];
  if (filters.dimension) {
    conditions.push(`dimension = $2`);
    params.push(String(filters.dimension).trim().toUpperCase());
  }
  const res = await pool.query(
    `SELECT id, name, code, symbol, dimension, base_unit_id, conversion_factor, is_active, created_at, updated_at
     FROM units_of_measurement
     WHERE ${conditions.join(' AND ')}
     ORDER BY dimension ASC, code ASC`,
    params
  );
  return res.rows;
}

async function createUnitOfMeasurement(companyId, payload) {
  const { name, code, symbol, dimension = 'CUSTOM', baseUnitId, conversionFactor } = payload;
  if (!name || !code) {
    throw new InventoryError('Name and code are required for unit of measurement.', 'VALIDATION_ERROR', 400);
  }

  const dim = String(dimension || 'CUSTOM').trim().toUpperCase();
  if (!VALID_UOM_DIMENSIONS.includes(dim)) {
    throw new InventoryError(`Invalid measurement dimension "${dimension}".`, 'INVALID_DIMENSION', 400);
  }

  const factor = conversionFactor !== undefined && conversionFactor !== null && conversionFactor !== ''
    ? toDecimalString(conversionFactor, 6)
    : '1.000000';
  if (Number(factor) <= 0) {
    throw new InventoryError('Conversion factor must be greater than zero.', 'INVALID_CONVERSION_FACTOR', 400);
  }

  try {
    const res = await pool.query(
      `INSERT INTO units_of_measurement (company_id, name, code, symbol, dimension, base_unit_id, conversion_factor)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, code, symbol, dimension, base_unit_id, conversion_factor, is_active, created_at, updated_at`,
      [companyId, name.trim(), code.trim().toLowerCase(), (symbol || code).trim(), dim, baseUnitId || null, factor]
    );
    return res.rows[0];
  } catch (err) {
    if (err.code === '23505') {
      throw new InventoryError(`Unit code "${code}" already exists.`, 'DUPLICATE_UOM', 409);
    }
    throw err;
  }
}

async function updateUnitOfMeasurement(companyId, unitId, payload) {
  const curRes = await pool.query(
    'SELECT * FROM units_of_measurement WHERE id = $1 AND company_id = $2',
    [unitId, companyId]
  );
  if (curRes.rows.length === 0) {
    throw new InventoryError('Measurement unit not found.', 'NOT_FOUND', 404);
  }
  const current = curRes.rows[0];

  const name = payload.name !== undefined ? String(payload.name).trim() : current.name;
  const symbol = payload.symbol !== undefined ? String(payload.symbol).trim() : (current.symbol || current.code);
  const dimension = payload.dimension !== undefined
    ? String(payload.dimension).trim().toUpperCase()
    : (current.dimension || 'CUSTOM');

  if (!VALID_UOM_DIMENSIONS.includes(dimension)) {
    throw new InventoryError(`Invalid measurement dimension "${dimension}".`, 'INVALID_DIMENSION', 400);
  }

  const baseUnitId = payload.baseUnitId !== undefined ? (payload.baseUnitId || null) : current.base_unit_id;
  if (baseUnitId) {
    if (baseUnitId === unitId) {
      throw new InventoryError('A unit cannot reference itself as its base unit.', 'CIRCULAR_CONVERSION', 400);
    }
    const allUnitsRes = await pool.query(
      'SELECT id, base_unit_id FROM units_of_measurement WHERE company_id = $1',
      [companyId]
    );
    const parentMap = new Map(allUnitsRes.rows.map((r) => [r.id, r.base_unit_id]));
    let cursor = baseUnitId;
    const visited = new Set([unitId]);
    while (cursor) {
      if (visited.has(cursor)) {
        throw new InventoryError('Circular base unit conversion detected.', 'CIRCULAR_CONVERSION', 400);
      }
      visited.add(cursor);
      cursor = parentMap.get(cursor) || null;
    }
  }

  const conversionFactor = payload.conversionFactor !== undefined
    ? toDecimalString(payload.conversionFactor, 6)
    : current.conversion_factor;
  if (Number(conversionFactor) <= 0) {
    throw new InventoryError('Conversion factor must be greater than zero.', 'INVALID_CONVERSION_FACTOR', 400);
  }

  const isActive = payload.isActive !== undefined ? Boolean(payload.isActive) : current.is_active;

  const res = await pool.query(
    `UPDATE units_of_measurement
     SET name = $1, symbol = $2, dimension = $3, base_unit_id = $4,
         conversion_factor = $5, is_active = $6, updated_at = clock_timestamp()
     WHERE id = $7 AND company_id = $8
     RETURNING id, name, code, symbol, dimension, base_unit_id, conversion_factor, is_active, created_at, updated_at`,
    [name, symbol, dimension, baseUnitId, conversionFactor, isActive, unitId, companyId]
  );
  return res.rows[0];
}

async function seedStarterUnitsOfMeasurement(companyId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upsertUnit = async (name, code, symbol, dimension, baseCode, factor) => {
      let baseId = null;
      if (baseCode) {
        const bRes = await client.query(
          'SELECT id FROM units_of_measurement WHERE company_id = $1 AND LOWER(code) = LOWER($2)',
          [companyId, baseCode]
        );
        baseId = bRes.rows[0]?.id || null;
      }
      await client.query(
        `INSERT INTO units_of_measurement (company_id, name, code, symbol, dimension, base_unit_id, conversion_factor, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
         ON CONFLICT (company_id, code) DO NOTHING`,
        [companyId, name, code.toLowerCase(), symbol, dimension, baseId, toDecimalString(factor, 6)]
      );
    };

    // Weight
    await upsertUnit('Gram', 'g', 'g', 'WEIGHT', null, 1);
    await upsertUnit('Kilogram', 'kg', 'kg', 'WEIGHT', 'g', 1000);
    await upsertUnit('Milligram', 'mg', 'mg', 'WEIGHT', 'g', 0.001);

    // Volume
    await upsertUnit('Millilitre', 'ml', 'ml', 'VOLUME', null, 1);
    await upsertUnit('Litre', 'l', 'L', 'VOLUME', 'ml', 1000);

    // Quantity
    await upsertUnit('Piece', 'pcs', 'pcs', 'QUANTITY', null, 1);
    await upsertUnit('Slice', 'slice', 'slice', 'QUANTITY', 'pcs', 1);
    await upsertUnit('Dozen', 'dozen', 'doz', 'QUANTITY', 'pcs', 12);

    // Packaging
    await upsertUnit('Packet', 'pkt', 'pkt', 'PACKAGING', null, 1);
    await upsertUnit('Bag', 'bag', 'bag', 'PACKAGING', null, 1);
    await upsertUnit('Box', 'box', 'box', 'PACKAGING', null, 1);
    await upsertUnit('Carton', 'ctn', 'ctn', 'PACKAGING', null, 1);
    await upsertUnit('Bottle', 'btl', 'btl', 'PACKAGING', null, 1);
    await upsertUnit('Tray', 'tray', 'tray', 'PACKAGING', null, 1);
    await upsertUnit('Crate', 'crate', 'crate', 'PACKAGING', null, 1);

    // Kitchen
    await upsertUnit('Scoop', 'scoop', 'scoop', 'KITCHEN', null, 1);
    await upsertUnit('Spoon', 'spoon', 'spn', 'KITCHEN', null, 1);
    await upsertUnit('Cup', 'cup', 'cup', 'KITCHEN', null, 1);
    await upsertUnit('Ladle', 'ladle', 'ldl', 'KITCHEN', null, 1);
    await upsertUnit('Pinch', 'pinch', 'pnch', 'KITCHEN', null, 1);

    await client.query('COMMIT');
    return listUnitsOfMeasurement(companyId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 2. INVENTORY CATEGORIES
// ============================================================================

async function listInventoryCategories(companyId, filters = {}) {
  const conditions = ['c.company_id = $1'];
  const params = [companyId];
  if (filters.isActive !== undefined) {
    conditions.push('c.is_active = $2');
    params.push(filters.isActive === 'true' || filters.isActive === true);
  }
  const res = await pool.query(
    `SELECT c.id, c.name, c.code, c.description, c.parent_id, p.name AS parent_name,
            c.is_active, c.created_at, c.updated_at
     FROM inventory_categories c
     LEFT JOIN inventory_categories p ON p.id = c.parent_id AND p.company_id = c.company_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY c.name ASC`,
    params
  );
  return res.rows;
}

async function createInventoryCategory(companyId, payload) {
  const { name, code, description, parentId } = payload;
  if (!name || !code) {
    throw new InventoryError('Name and code are required for inventory category.', 'VALIDATION_ERROR', 400);
  }

  if (parentId) {
    const pRes = await pool.query(
      'SELECT id FROM inventory_categories WHERE id = $1 AND company_id = $2',
      [parentId, companyId]
    );
    if (pRes.rows.length === 0) {
      throw new InventoryError('Parent category not found.', 'INVALID_PARENT_CATEGORY', 404);
    }
  }

  try {
    const res = await pool.query(
      `INSERT INTO inventory_categories (company_id, name, code, description, parent_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, code, description, parent_id, is_active, created_at, updated_at`,
      [companyId, name.trim(), code.trim().toUpperCase(), description || null, parentId || null]
    );
    return res.rows[0];
  } catch (err) {
    if (err.code === '23505') {
      throw new InventoryError(`Category code "${code}" already exists.`, 'DUPLICATE_CATEGORY', 409);
    }
    throw err;
  }
}

async function updateInventoryCategory(companyId, categoryId, payload) {
  const curRes = await pool.query(
    'SELECT * FROM inventory_categories WHERE id = $1 AND company_id = $2',
    [categoryId, companyId]
  );
  if (curRes.rows.length === 0) {
    throw new InventoryError('Ingredient category not found.', 'NOT_FOUND', 404);
  }
  const current = curRes.rows[0];
  const name = payload.name !== undefined ? String(payload.name).trim() : current.name;
  const description = payload.description !== undefined ? (payload.description || null) : current.description;
  const isActive = payload.isActive !== undefined ? Boolean(payload.isActive) : current.is_active;
  const parentId = payload.parentId !== undefined ? (payload.parentId || null) : current.parent_id;

  if (parentId === categoryId) {
    throw new InventoryError('A category cannot be its own parent.', 'CIRCULAR_CATEGORY', 400);
  }
  if (parentId) {
    const pRes = await pool.query(
      'SELECT id FROM inventory_categories WHERE id = $1 AND company_id = $2',
      [parentId, companyId]
    );
    if (pRes.rows.length === 0) {
      throw new InventoryError('Parent category not found.', 'INVALID_PARENT_CATEGORY', 404);
    }
  }

  const res = await pool.query(
    `UPDATE inventory_categories
     SET name = $1, description = $2, is_active = $3, parent_id = $4, updated_at = clock_timestamp()
     WHERE id = $5 AND company_id = $6
     RETURNING id, name, code, description, parent_id, is_active, created_at, updated_at`,
    [name, description, isActive, parentId, categoryId, companyId]
  );
  return res.rows[0];
}

async function seedStarterIngredientCategories(companyId) {
  const starters = [
    { name: 'Dairy', code: 'DAIRY', description: 'Milk, cream, butter, cheese, and dairy products' },
    { name: 'Coffee & Beverages', code: 'COFFEE_BEV', description: 'Coffee beans, powder, tea, syrups, and drink bases' },
    { name: 'Bakery', code: 'BAKERY', description: 'Flour, bread, buns, pastries, and baked bases' },
    { name: 'Fruits', code: 'FRUITS', description: 'Fresh and frozen fruits' },
    { name: 'Vegetables', code: 'VEGETABLES', description: 'Fresh vegetables and salad produce' },
    { name: 'Meat', code: 'MEAT', description: 'Chicken, meat, and protein ingredients' },
    { name: 'Sauces & Syrups', code: 'SAUCES_SYRUPS', description: 'Condiments, dressings, sauces, and flavour syrups' },
    { name: 'Spices', code: 'SPICES', description: 'Spices, herbs, salt, and seasonings' },
    { name: 'Packaging', code: 'PACKAGING', description: 'Takeaway cups, lids, straws, boxes, and bags' },
    { name: 'Kitchen Consumables', code: 'CONSUMABLES', description: 'Foil, napkins, tissues, and kitchen supplies' }
  ];
  for (const cat of starters) {
    await pool.query(
      `INSERT INTO inventory_categories (company_id, name, code, description, is_active)
       VALUES ($1, $2, $3, $4, TRUE)
       ON CONFLICT (company_id, code) DO NOTHING`,
      [companyId, cat.name, cat.code, cat.description]
    );
  }
  return listInventoryCategories(companyId);
}

// ============================================================================
// 3. STOCK LOCATIONS
// ============================================================================

async function listStockLocations(companyId) {
  const res = await pool.query(
    `SELECT id, name, code, is_default, is_active, created_at
     FROM stock_locations
     WHERE company_id = $1
     ORDER BY is_default DESC, name ASC`,
    [companyId]
  );
  return res.rows;
}

async function createStockLocation(companyId, payload) {
  const { name, code, isDefault } = payload;
  if (!name || !code) {
    throw new InventoryError('Name and code are required for stock location.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (isDefault) {
      await client.query(
        'UPDATE stock_locations SET is_default = FALSE WHERE company_id = $1',
        [companyId]
      );
    }

    const res = await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, code, is_default, is_active, created_at`,
      [companyId, name.trim(), code.trim().toUpperCase(), Boolean(isDefault)]
    );
    await client.query('COMMIT');
    return res.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 4. INVENTORY ITEMS (CRUD & DEACTIVATION)
// ============================================================================

async function listInventoryItems(companyId, filters = {}) {
  const conditions = ['i.company_id = $1'];
  const params = [companyId];
  let paramIdx = 2;

  if (filters.categoryId) {
    conditions.push(`i.category_id = $${paramIdx++}`);
    params.push(filters.categoryId);
  }
  if (filters.brandId) {
    conditions.push(`i.brand_id = $${paramIdx++}`);
    params.push(filters.brandId);
  }
  if (filters.itemType) {
    conditions.push(`i.item_type = $${paramIdx++}`);
    params.push(filters.itemType);
  }
  if (filters.isActive !== undefined) {
    conditions.push(`i.is_active = $${paramIdx++}`);
    params.push(filters.isActive === 'true' || filters.isActive === true);
  }
  if (filters.search) {
    conditions.push(`(i.name ILIKE $${paramIdx} OR i.sku ILIKE $${paramIdx})`);
    params.push(`%${filters.search}%`);
    paramIdx++;
  }

  const page = parseInt(filters.page || '1', 10);
  const limit = Math.min(parseInt(filters.limit || '50', 10), 100);
  const offset = (page - 1) * limit;

  const countQuery = `
    SELECT COUNT(*)::int AS total
    FROM inventory_items i
    WHERE ${conditions.join(' AND ')}
  `;
  const countRes = await pool.query(countQuery, params);
  const total = countRes.rows[0].total;

  const dataQuery = `
    SELECT i.id, i.company_id, i.category_id, i.uom_id, i.purchase_uom_id, i.recipe_uom_id,
           i.default_location_id, i.brand_id, i.sku, i.name, i.description, i.item_type,
           i.current_cost, i.reorder_level, i.reorder_quantity, i.minimum_stock,
           i.allow_negative_stock, i.track_expiry, i.is_active, i.created_at, i.updated_at,
           c.name AS category_name, c.code AS category_code,
           u.name AS uom_name, u.code AS uom_code, u.symbol AS uom_symbol, u.dimension AS uom_dimension,
           pu.name AS purchase_uom_name, pu.code AS purchase_uom_code,
           ru.name AS recipe_uom_name, ru.code AS recipe_uom_code,
           dl.name AS default_location_name,
           b.name AS brand_name, b.code AS brand_code,
           COALESCE(SUM(sb.quantity_on_hand), 0.0000) AS total_on_hand,
           COALESCE(SUM(sb.reserved_quantity), 0.0000) AS total_reserved,
           COALESCE(SUM(sb.quantity_on_hand - sb.reserved_quantity), 0.0000) AS total_available,
           COALESCE(sb_avg.weighted_avg_cost, i.current_cost) AS valuation_cost
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    JOIN units_of_measurement u ON i.uom_id = u.id
    LEFT JOIN units_of_measurement pu ON i.purchase_uom_id = pu.id
    LEFT JOIN units_of_measurement ru ON i.recipe_uom_id = ru.id
    LEFT JOIN stock_locations dl ON i.default_location_id = dl.id
    LEFT JOIN brands b ON i.brand_id = b.id
    LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id
    LEFT JOIN (
      SELECT inventory_item_id,
             CASE WHEN SUM(quantity_on_hand) > 0
                  THEN SUM(quantity_on_hand * average_cost) / SUM(quantity_on_hand)
                  ELSE AVG(average_cost)
             END AS weighted_avg_cost
      FROM stock_balances
      GROUP BY inventory_item_id
    ) sb_avg ON sb_avg.inventory_item_id = i.id
    WHERE ${conditions.join(' AND ')}
    GROUP BY i.id, c.name, c.code, u.name, u.code, u.symbol, u.dimension,
             pu.name, pu.code, ru.name, ru.code, dl.name, b.name, b.code, sb_avg.weighted_avg_cost
    ORDER BY i.name ASC
    LIMIT $${paramIdx++} OFFSET $${paramIdx++}
  `;
  params.push(limit, offset);

  const dataRes = await pool.query(dataQuery, params);

  return {
    items: dataRes.rows,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    }
  };
}

async function getInventoryItemById(companyId, itemId) {
  const res = await pool.query(
    `SELECT i.id, i.company_id, i.category_id, i.uom_id, i.brand_id,
            i.sku, i.name, i.description, i.item_type,
            i.current_cost, i.reorder_level, i.minimum_stock,
            i.allow_negative_stock, i.is_active, i.created_at, i.updated_at,
            c.name AS category_name, c.code AS category_code,
            u.name AS uom_name, u.code AS uom_code,
            b.name AS brand_name, b.code AS brand_code,
            COALESCE(sb.quantity_on_hand, 0.0000) AS quantity_on_hand,
            COALESCE(sb.average_cost, i.current_cost) AS average_cost
     FROM inventory_items i
     LEFT JOIN inventory_categories c ON i.category_id = c.id
     JOIN units_of_measurement u ON i.uom_id = u.id
     LEFT JOIN brands b ON i.brand_id = b.id
     LEFT JOIN (
       SELECT inventory_item_id,
              SUM(quantity_on_hand) AS quantity_on_hand,
              AVG(average_cost) AS average_cost
       FROM stock_balances
       WHERE company_id = $1
       GROUP BY inventory_item_id
     ) sb ON sb.inventory_item_id = i.id
     WHERE i.id = $2 AND i.company_id = $1`,
    [companyId, itemId]
  );

  if (res.rows.length === 0) {
    throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
  }
  return res.rows[0];
}

async function createInventoryItem(companyId, userId, payload) {
  const {
    categoryId, uomId, purchaseUomId, recipeUomId, defaultLocationId, brandId, sku, name, description,
    itemType, currentCost, reorderLevel, reorderQuantity, minimumStock,
    allowNegativeStock, trackExpiry, initialStock, locationId
  } = payload;

  if (!sku || !name || !uomId || !itemType) {
    throw new InventoryError('SKU, name, uomId, and itemType are required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify UOM belongs to company
    const uomRes = await client.query(
      'SELECT id FROM units_of_measurement WHERE id = $1 AND company_id = $2',
      [uomId, companyId]
    );
    if (uomRes.rows.length === 0) {
      throw new InventoryError('Specified UOM not found under company.', 'INVALID_UOM', 404);
    }

    if (purchaseUomId) {
      const puRes = await client.query('SELECT id FROM units_of_measurement WHERE id = $1 AND company_id = $2', [purchaseUomId, companyId]);
      if (puRes.rows.length === 0) throw new InventoryError('Specified purchase UOM not found.', 'INVALID_UOM', 404);
    }
    if (recipeUomId) {
      const ruRes = await client.query('SELECT id FROM units_of_measurement WHERE id = $1 AND company_id = $2', [recipeUomId, companyId]);
      if (ruRes.rows.length === 0) throw new InventoryError('Specified recipe UOM not found.', 'INVALID_UOM', 404);
    }

    // Verify Category if specified
    if (categoryId) {
      const catRes = await client.query(
        'SELECT id FROM inventory_categories WHERE id = $1 AND company_id = $2',
        [categoryId, companyId]
      );
      if (catRes.rows.length === 0) {
        throw new InventoryError('Specified inventory category not found.', 'INVALID_CATEGORY', 404);
      }
    }

    // Verify Brand if specified
    if (brandId) {
      const brandRes = await client.query(
        'SELECT id FROM brands WHERE id = $1 AND company_id = $2',
        [brandId, companyId]
      );
      if (brandRes.rows.length === 0) {
        throw new InventoryError('Specified brand not found.', 'INVALID_BRAND', 404);
      }
    }

    const insRes = await client.query(
      `INSERT INTO inventory_items (
         company_id, category_id, uom_id, purchase_uom_id, recipe_uom_id, default_location_id,
         brand_id, sku, name, description, item_type, current_cost, reorder_level,
         reorder_quantity, minimum_stock, allow_negative_stock, track_expiry
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING *`,
      [
        companyId, categoryId || null, uomId, purchaseUomId || null, recipeUomId || null,
        defaultLocationId || null, brandId || null,
        sku.trim().toUpperCase(), name.trim(), description || null,
        itemType, toDecimalString(currentCost || 0, 4),
        toDecimalString(reorderLevel || 0, 4),
        toDecimalString(reorderQuantity || 0, 4),
        toDecimalString(minimumStock || 0, 4),
        Boolean(allowNegativeStock),
        Boolean(trackExpiry)
      ]
    );

    const item = insRes.rows[0];

    // Record initial opening stock if requested
    if (initialStock && Number(initialStock) > 0) {
      const loc = locationId
        ? { id: locationId }
        : await getDefaultStockLocation(client, companyId);

      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: item.id,
        locationId: loc.id,
        movementType: 'OPENING_STOCK',
        quantity: toDecimalString(initialStock, 4),
        unitCost: item.current_cost,
        sourceType: 'OPENING_BALANCE',
        sourceId: item.id,
        sourceReference: `INIT-${item.sku}`,
        userId,
        reason: 'Initial opening stock entry upon item creation'
      });
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVENTORY_ITEM_CREATED',
      entityType: 'INVENTORY_ITEM',
      entityId: item.id,
      newValues: { sku: item.sku, name: item.name, item_type: item.item_type }
    });

    await client.query('COMMIT');
    return item;
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw new InventoryError(`Item with SKU "${payload.sku}" already exists.`, 'DUPLICATE_SKU', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function updateInventoryItem(companyId, userId, itemId, payload) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const curRes = await client.query(
      'SELECT * FROM inventory_items WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [itemId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
    }
    const current = curRes.rows[0];

    const name = payload.name !== undefined ? payload.name.trim() : current.name;
    const categoryId = payload.categoryId !== undefined ? (payload.categoryId || null) : current.category_id;
    const brandId = payload.brandId !== undefined ? (payload.brandId || null) : current.brand_id;
    const purchaseUomId = payload.purchaseUomId !== undefined ? (payload.purchaseUomId || null) : current.purchase_uom_id;
    const recipeUomId = payload.recipeUomId !== undefined ? (payload.recipeUomId || null) : current.recipe_uom_id;
    const defaultLocationId = payload.defaultLocationId !== undefined ? (payload.defaultLocationId || null) : current.default_location_id;
    const description = payload.description !== undefined ? payload.description : current.description;
    const currentCost = payload.currentCost !== undefined ? toDecimalString(payload.currentCost, 4) : current.current_cost;
    const reorderLevel = payload.reorderLevel !== undefined ? toDecimalString(payload.reorderLevel, 4) : current.reorder_level;
    const reorderQuantity = payload.reorderQuantity !== undefined ? toDecimalString(payload.reorderQuantity, 4) : current.reorder_quantity;
    const minimumStock = payload.minimumStock !== undefined ? toDecimalString(payload.minimumStock, 4) : current.minimum_stock;
    const allowNegativeStock = payload.allowNegativeStock !== undefined ? Boolean(payload.allowNegativeStock) : current.allow_negative_stock;
    const trackExpiry = payload.trackExpiry !== undefined ? Boolean(payload.trackExpiry) : current.track_expiry;

    const upRes = await client.query(
      `UPDATE inventory_items
       SET name = $1, category_id = $2, brand_id = $3, purchase_uom_id = $4,
           recipe_uom_id = $5, default_location_id = $6, description = $7,
           current_cost = $8, reorder_level = $9, reorder_quantity = $10,
           minimum_stock = $11, allow_negative_stock = $12, track_expiry = $13,
           updated_at = clock_timestamp()
       WHERE id = $14 AND company_id = $15
       RETURNING *`,
      [
        name, categoryId, brandId, purchaseUomId,
        recipeUomId, defaultLocationId, description,
        currentCost, reorderLevel, reorderQuantity,
        minimumStock, allowNegativeStock, trackExpiry,
        itemId, companyId
      ]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVENTORY_ITEM_UPDATED',
      entityType: 'INVENTORY_ITEM',
      entityId: itemId,
      newValues: { name, currentCost, reorderLevel, minimumStock }
    });

    await client.query('COMMIT');
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function toggleInventoryItemActive(companyId, userId, itemId, isActive) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `UPDATE inventory_items
       SET is_active = $1, updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3
       RETURNING id, sku, name, is_active`,
      [Boolean(isActive), itemId, companyId]
    );

    if (res.rows.length === 0) {
      throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: isActive ? 'INVENTORY_ITEM_ACTIVATED' : 'INVENTORY_ITEM_DEACTIVATED',
      entityType: 'INVENTORY_ITEM',
      entityId: itemId,
      newValues: { is_active: Boolean(isActive) }
    });

    await client.query('COMMIT');
    return res.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 5. PRODUCT TO INVENTORY MAPPING (PACKAGED GOODS)
// ============================================================================

async function mapProductToInventoryItem(companyId, userId, payload) {
  const { productId, inventoryItemId, quantityMultiplier } = payload;
  if (!productId || !inventoryItemId) {
    throw new InventoryError('productId and inventoryItemId are required.', 'VALIDATION_ERROR', 400);
  }

  const multiplier = quantityMultiplier ? toDecimalString(quantityMultiplier, 4) : '1.0000';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify product belongs to company
    const prodRes = await client.query(
      'SELECT id, name FROM products WHERE id = $1 AND company_id = $2',
      [productId, companyId]
    );
    if (prodRes.rows.length === 0) {
      throw new InventoryError('Product not found under company.', 'INVALID_PRODUCT', 404);
    }

    // Verify inventory item belongs to company
    const itemRes = await client.query(
      'SELECT id, sku, name FROM inventory_items WHERE id = $1 AND company_id = $2',
      [inventoryItemId, companyId]
    );
    if (itemRes.rows.length === 0) {
      throw new InventoryError('Inventory item not found under company.', 'INVALID_ITEM', 404);
    }

    const res = await client.query(
      `INSERT INTO product_inventory_mappings (company_id, product_id, inventory_item_id, quantity_multiplier, is_active)
       VALUES ($1, $2, $3, $4, TRUE)
       ON CONFLICT (company_id, product_id)
       DO UPDATE SET inventory_item_id = EXCLUDED.inventory_item_id,
                     quantity_multiplier = EXCLUDED.quantity_multiplier,
                     is_active = TRUE,
                     updated_at = clock_timestamp()
       RETURNING *`,
      [companyId, productId, inventoryItemId, multiplier]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'PRODUCT_INVENTORY_MAPPED',
      entityType: 'PRODUCT_MAPPING',
      entityId: res.rows[0].id,
      newValues: { productId, inventoryItemId, multiplier }
    });

    await client.query('COMMIT');
    return res.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getProductInventoryMapping(companyId, productId) {
  const res = await pool.query(
    `SELECT m.id, m.company_id, m.product_id, m.inventory_item_id,
            m.quantity_multiplier, m.is_active,
            p.name AS product_name, p.sku AS product_sku,
            i.name AS item_name, i.sku AS item_sku,
            u.code AS uom_code
     FROM product_inventory_mappings m
     JOIN products p ON m.product_id = p.id
     JOIN inventory_items i ON m.inventory_item_id = i.id
     JOIN units_of_measurement u ON i.uom_id = u.id
     WHERE m.product_id = $1 AND m.company_id = $2`,
    [productId, companyId]
  );
  return res.rows.length > 0 ? res.rows[0] : null;
}

// ============================================================================
// 6. PRODUCT RECIPES (BOM FOR PREPARED GOODS)
// ============================================================================

async function createOrUpdateProductRecipe(companyId, userId, payload) {
  const { productId, yieldQuantity, yieldUnit, instructions, components } = payload;
  if (!productId || !components || !Array.isArray(components) || components.length === 0) {
    throw new InventoryError('productId and a non-empty components array are required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify product
    const prodRes = await client.query(
      'SELECT id, name FROM products WHERE id = $1 AND company_id = $2',
      [productId, companyId]
    );
    if (prodRes.rows.length === 0) {
      throw new InventoryError('Product not found under company.', 'INVALID_PRODUCT', 404);
    }

    // Find latest recipe version
    const latestRes = await client.query(
      `SELECT COALESCE(MAX(version), 0) AS max_version
       FROM product_recipes
       WHERE company_id = $1 AND product_id = $2`,
      [companyId, productId]
    );
    const nextVersion = latestRes.rows[0].max_version + 1;

    // Deactivate previous active recipes
    await client.query(
      `UPDATE product_recipes
       SET is_active = FALSE, updated_at = clock_timestamp()
       WHERE company_id = $1 AND product_id = $2`,
      [companyId, productId]
    );

    // Insert new active recipe version
    const recRes = await client.query(
      `INSERT INTO product_recipes (
         company_id, product_id, version, yield_quantity, yield_unit, instructions, is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING *`,
      [
        companyId, productId, nextVersion,
        toDecimalString(yieldQuantity || 1, 4),
        yieldUnit || 'portion',
        instructions || null
      ]
    );
    const recipe = recRes.rows[0];

    // Insert components
    const componentRows = [];
    for (const comp of components) {
      if (!comp.inventoryItemId || !comp.quantity) {
        throw new InventoryError('Each component requires inventoryItemId and quantity.', 'VALIDATION_ERROR', 400);
      }

      // Check item and its UOM
      const itemRes = await client.query(
        'SELECT id, uom_id, current_cost, name FROM inventory_items WHERE id = $1 AND company_id = $2',
        [comp.inventoryItemId, companyId]
      );
      if (itemRes.rows.length === 0) {
        throw new InventoryError(`Component inventory item "${comp.inventoryItemId}" not found.`, 'INVALID_ITEM', 404);
      }
      const item = itemRes.rows[0];
      const uomId = comp.uomId || item.uom_id;

      const cRes = await client.query(
        `INSERT INTO recipe_components (company_id, recipe_id, inventory_item_id, quantity, uom_id, notes)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [companyId, recipe.id, item.id, toDecimalString(comp.quantity, 6), uomId, comp.notes || null]
      );
      componentRows.push({ ...cRes.rows[0], item_name: item.name });
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'RECIPE_VERSION_CREATED',
      entityType: 'PRODUCT_RECIPE',
      entityId: recipe.id,
      newValues: { productId, version: nextVersion, componentCount: componentRows.length }
    });

    await client.query('COMMIT');
    return { ...recipe, components: componentRows };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getProductRecipe(companyId, productId, version = null) {
  const versionClause = version ? 'AND r.version = $3' : 'AND r.is_active = TRUE';
  const params = [companyId, productId];
  if (version) params.push(version);

  const recRes = await pool.query(
    `SELECT r.*, p.name AS product_name, p.sku AS product_sku
     FROM product_recipes r
     JOIN products p ON r.product_id = p.id
     WHERE r.company_id = $1 AND r.product_id = $2 ${versionClause}
     ORDER BY r.version DESC
     LIMIT 1`,
    params
  );

  if (recRes.rows.length === 0) {
    return null;
  }

  const recipe = recRes.rows[0];

  const compRes = await pool.query(
    `SELECT rc.id, rc.inventory_item_id, rc.quantity, rc.uom_id, rc.notes,
            i.name AS item_name, i.sku AS item_sku, i.current_cost,
            u.name AS uom_name, u.code AS uom_code,
            COALESCE(sb.quantity_on_hand, 0.0000) AS available_stock,
            (rc.quantity * i.current_cost) AS estimated_component_cost
     FROM recipe_components rc
     JOIN inventory_items i ON rc.inventory_item_id = i.id
     JOIN units_of_measurement u ON rc.uom_id = u.id
     LEFT JOIN (
       SELECT inventory_item_id, SUM(quantity_on_hand) AS quantity_on_hand
       FROM stock_balances
       WHERE company_id = $1
       GROUP BY inventory_item_id
     ) sb ON sb.inventory_item_id = i.id
     WHERE rc.recipe_id = $2
     ORDER BY i.name ASC`,
    [companyId, recipe.id]
  );

  const components = compRes.rows;
  const totalRecipeCost = components.reduce(
    (sum, c) => sum + Number(c.estimated_component_cost || 0),
    0
  );

  return {
    ...recipe,
    components,
    estimatedTotalCost: totalRecipeCost.toFixed(4)
  };
}

// ============================================================================
// 7. STOCK MOVEMENT ENGINE (ATOMIC LEDGER & BALANCES)
// ============================================================================

/**
 * Low-level transactional helper to update stock balances and append to ledger.
 * Manages moving average cost and negative balance protection.
 */
async function recordStockMovementTx(client, {
  companyId,
  inventoryItemId,
  locationId,
  movementType,
  quantity,
  unitCost = 0,
  sourceType = null,
  sourceId = null,
  sourceReference = null,
  recipeId = null,
  recipeVersion = null,
  userId = null,
  reason = null,
  notes = null,
  inputQuantity = null,
  inputUomId = null,
  conversionFactorSnapshot = null,
  conversionLabelSnapshot = null,
  effectiveDate = null,
  expiryDate = null,
  batchNumber = null,
  costMissing = false
}) {
  const qtyNum = Number(quantity);
  const costNum = Number(unitCost);

  // 1. Lock or initialize stock_balances row
  const balRes = await client.query(
    `SELECT id, quantity_on_hand, average_cost
     FROM stock_balances
     WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
     FOR UPDATE`,
    [companyId, inventoryItemId, locationId]
  );

  let currentQty = 0;
  let currentAvgCost = costNum;

  if (balRes.rows.length === 0) {
    const initRes = await client.query(
      `INSERT INTO stock_balances (
         company_id, inventory_item_id, location_id, quantity_on_hand, average_cost
       ) VALUES ($1, $2, $3, 0.0000, $4)
       RETURNING id, quantity_on_hand, average_cost`,
      [companyId, inventoryItemId, locationId, toDecimalString(costNum, 4)]
    );
    currentQty = 0;
    currentAvgCost = costNum;
  } else {
    currentQty = Number(balRes.rows[0].quantity_on_hand);
    currentAvgCost = Number(balRes.rows[0].average_cost);
  }

  const newQty = currentQty + qtyNum;

  // 2. Moving Average Cost Calculation for inbound stock (increases)
  let newAvgCost = currentAvgCost;
  if (qtyNum > 0 && costNum > 0) {
    if (currentQty <= 0) {
      newAvgCost = costNum;
    } else {
      const totalCurrentValuation = currentQty * currentAvgCost;
      const totalIncomingValuation = qtyNum * costNum;
      newAvgCost = (totalCurrentValuation + totalIncomingValuation) / newQty;
    }
  }

  // 3. Update stock_balances (trigger fn_stock_balances_check_negative guards against unauthorized negative balance)
  await client.query(
    `UPDATE stock_balances
     SET quantity_on_hand = $1,
         average_cost = $2,
         updated_at = clock_timestamp()
     WHERE company_id = $3 AND inventory_item_id = $4 AND location_id = $5`,
    [
      toDecimalString(newQty, 4),
      toDecimalString(newAvgCost, 4),
      companyId,
      inventoryItemId,
      locationId
    ]
  );

  // 4. Append immutable ledger row
  const totalCost = Math.abs(qtyNum) * (costNum > 0 ? costNum : currentAvgCost);

  const ledRes = await client.query(
    `INSERT INTO stock_movement_ledger (
       company_id, inventory_item_id, location_id, movement_type,
       quantity, balance_after, unit_cost, total_cost,
       source_type, source_id, source_reference,
       recipe_id, recipe_version, created_by, reason, notes,
       input_quantity, input_uom_id, conversion_factor_snapshot, conversion_label_snapshot,
       effective_date, expiry_date, batch_number, cost_missing
     ) VALUES (
       $1, $2, $3, $4,
       $5, $6, $7, $8,
       $9, $10, $11,
       $12, $13, $14, $15, $16,
       $17, $18, $19, $20,
       COALESCE($21::date, CURRENT_DATE), $22::date, $23, $24
     ) RETURNING *`,
    [
      companyId, inventoryItemId, locationId, movementType,
      toDecimalString(qtyNum, 4),
      toDecimalString(newQty, 4),
      toDecimalString(costNum > 0 ? costNum : currentAvgCost, 4),
      toDecimalString(totalCost, 4),
      sourceType, sourceId, sourceReference,
      recipeId, recipeVersion, userId, reason, notes,
      inputQuantity !== null && inputQuantity !== undefined ? toDecimalString(inputQuantity, 4) : null,
      inputUomId || null,
      conversionFactorSnapshot !== null && conversionFactorSnapshot !== undefined ? toDecimalString(conversionFactorSnapshot, 6) : null,
      conversionLabelSnapshot || null,
      effectiveDate || null,
      expiryDate || null,
      batchNumber || null,
      Boolean(costMissing)
    ]
  );

  return ledRes.rows[0];
}

// ============================================================================
// 8. STOCK OPERATIONS: OPENING, RECEIPTS, ADJUSTMENTS, WASTAGE
// ============================================================================

async function setOpeningStock(companyId, userId, payload) {
  const { inventoryItemId, locationId, quantity, unitCost, notes } = payload;
  if (!inventoryItemId || quantity === undefined) {
    throw new InventoryError('inventoryItemId and quantity are required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    const mov = await recordStockMovementTx(client, {
      companyId,
      inventoryItemId,
      locationId: loc.id,
      movementType: 'OPENING_STOCK',
      quantity: toDecimalString(quantity, 4),
      unitCost: unitCost || 0,
      sourceType: 'OPENING_BALANCE',
      sourceId: inventoryItemId,
      sourceReference: 'OPENING-STOCK',
      userId,
      reason: 'Opening stock entry',
      notes
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return mov;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function receivePurchaseStock(companyId, userId, payload) {
  const { locationId, items, supplierReference, notes } = payload;
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new InventoryError('items array is required for stock receipt.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    const movements = [];
    for (const item of items) {
      if (!item.inventoryItemId || !item.quantity || Number(item.quantity) <= 0) {
        throw new InventoryError('Valid inventoryItemId and positive quantity required.', 'VALIDATION_ERROR', 400);
      }

      const mov = await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: item.inventoryItemId,
        locationId: loc.id,
        movementType: 'PURCHASE_RECEIPT',
        quantity: toDecimalString(item.quantity, 4),
        unitCost: item.unitCost || 0,
        sourceType: 'PURCHASE_RECEIPT',
        sourceId: null,
        sourceReference: supplierReference || 'MANUAL-RECEIPT',
        userId,
        reason: 'Purchase / manual stock receipt',
        notes: item.notes || notes
      });
      movements.push(mov);
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'STOCK_PURCHASE_RECEIVED',
      entityType: 'STOCK_RECEIPT',
      entityId: loc.id,
      newValues: { count: movements.length, reference: supplierReference }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return movements;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function createStockAdjustment(companyId, userId, payload) {
  const { locationId, adjustmentType, reason, items, notes } = payload;
  if (!adjustmentType || !reason || !items || !Array.isArray(items) || items.length === 0) {
    throw new InventoryError('adjustmentType, reason, and items array are required.', 'VALIDATION_ERROR', 400);
  }

  const validTypes = ['INCREASE', 'DECREASE', 'WASTAGE', 'RETURN_RESTOCK'];
  if (!validTypes.includes(adjustmentType)) {
    throw new InventoryError(`Invalid adjustmentType: ${adjustmentType}`, 'INVALID_ADJUSTMENT_TYPE', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    // Create adjustment header
    const adjRes = await client.query(
      `INSERT INTO stock_adjustments (company_id, location_id, adjustment_type, reason, created_by, notes)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [companyId, loc.id, adjustmentType, reason.trim(), userId, notes || null]
    );
    const adjustment = adjRes.rows[0];

    const isNegativeDelta = adjustmentType === 'DECREASE' || adjustmentType === 'WASTAGE';
    const movementType = adjustmentType === 'WASTAGE' ? 'WASTAGE' :
                         adjustmentType === 'RETURN_RESTOCK' ? 'RETURN_RESTOCK' :
                         adjustmentType === 'INCREASE' ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT';

    const adjItems = [];
    for (const it of items) {
      if (!it.inventoryItemId || it.quantity === undefined || Number(it.quantity) <= 0) {
        throw new InventoryError('Each item requires inventoryItemId and positive quantity.', 'VALIDATION_ERROR', 400);
      }

      // Record adjustment item row
      const itRes = await client.query(
        `INSERT INTO stock_adjustment_items (company_id, adjustment_id, inventory_item_id, quantity, unit_cost, notes)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [companyId, adjustment.id, it.inventoryItemId, toDecimalString(it.quantity, 4), toDecimalString(it.unitCost || 0, 4), it.notes || null]
      );
      adjItems.push(itRes.rows[0]);

      // Signed delta
      const signedQty = isNegativeDelta ? -Math.abs(Number(it.quantity)) : Math.abs(Number(it.quantity));

      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: it.inventoryItemId,
        locationId: loc.id,
        movementType,
        quantity: toDecimalString(signedQty, 4),
        unitCost: it.unitCost || 0,
        sourceType: 'STOCK_ADJUSTMENT',
        sourceId: adjustment.id,
        sourceReference: `ADJ-${adjustment.id.substring(0, 8)}`,
        userId,
        reason,
        notes: it.notes || notes
      });
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: `STOCK_ADJUSTMENT_${adjustmentType}`,
      entityType: 'STOCK_ADJUSTMENT',
      entityId: adjustment.id,
      newValues: { type: adjustmentType, reason, itemCount: adjItems.length }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return { ...adjustment, items: adjItems };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 9. PHYSICAL STOCK COUNT & RECONCILIATION
// ============================================================================

async function startStockCountSession(companyId, userId, payload) {
  const { locationId, notes } = payload;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    const sessionCode = `COUNT-${Date.now().toString(36).toUpperCase()}`;

    const sessRes = await client.query(
      `INSERT INTO stock_count_sessions (company_id, location_id, session_code, created_by, notes)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [companyId, loc.id, sessionCode, userId, notes || null]
    );
    const session = sessRes.rows[0];

    // Snapshot all active inventory items and current balance
    const itemsRes = await client.query(
      `SELECT i.id, i.current_cost,
              COALESCE(sb.quantity_on_hand, 0.0000) AS system_quantity,
              COALESCE(sb.average_cost, i.current_cost) AS unit_cost
       FROM inventory_items i
       LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id AND sb.location_id = $2
       WHERE i.company_id = $1 AND i.is_active = TRUE`,
      [companyId, loc.id]
    );

    const lineRows = [];
    for (const item of itemsRes.rows) {
      const lRes = await client.query(
        `INSERT INTO stock_count_lines (
           company_id, session_id, inventory_item_id, system_quantity, counted_quantity, unit_cost
         ) VALUES ($1, $2, $3, $4, $4, $5)
         RETURNING *`,
        [companyId, session.id, item.id, item.system_quantity, item.unit_cost]
      );
      lineRows.push(lRes.rows[0]);
    }

    await client.query('COMMIT');
    return { ...session, lines: lineRows };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateStockCountLine(companyId, userId, sessionId, linePayload) {
  const { inventoryItemId, countedQuantity, notes } = linePayload;
  if (!inventoryItemId || countedQuantity === undefined) {
    throw new InventoryError('inventoryItemId and countedQuantity are required.', 'VALIDATION_ERROR', 400);
  }

  const res = await pool.query(
    `UPDATE stock_count_lines
     SET counted_quantity = $1, notes = $2
     WHERE session_id = $3 AND inventory_item_id = $4 AND company_id = $5
     RETURNING *`,
    [toDecimalString(countedQuantity, 4), notes || null, sessionId, inventoryItemId, companyId]
  );

  if (res.rows.length === 0) {
    throw new InventoryError('Stock count line not found.', 'NOT_FOUND', 404);
  }
  return res.rows[0];
}

async function reconcileStockCountSession(companyId, userId, sessionId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const sessRes = await client.query(
      `SELECT * FROM stock_count_sessions
       WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [sessionId, companyId]
    );
    if (sessRes.rows.length === 0) {
      throw new InventoryError('Stock count session not found.', 'NOT_FOUND', 404);
    }
    const session = sessRes.rows[0];
    if (session.status !== 'IN_PROGRESS') {
      throw new InventoryError(`Session cannot be reconciled in status "${session.status}".`, 'INVALID_SESSION_STATUS', 400);
    }

    const linesRes = await client.query(
      `SELECT scl.*, i.sku, i.name
       FROM stock_count_lines scl
       JOIN inventory_items i ON scl.inventory_item_id = i.id
       WHERE scl.session_id = $1 AND scl.company_id = $2`,
      [sessionId, companyId]
    );

    const reconciledMovements = [];
    for (const line of linesRes.rows) {
      const discrepancy = Number(line.discrepancy_quantity);
      if (discrepancy !== 0) {
        const mov = await recordStockMovementTx(client, {
          companyId,
          inventoryItemId: line.inventory_item_id,
          locationId: session.location_id,
          movementType: 'STOCK_COUNT',
          quantity: toDecimalString(discrepancy, 4),
          unitCost: line.unit_cost,
          sourceType: 'STOCK_COUNT',
          sourceId: session.id,
          sourceReference: session.session_code,
          userId,
          reason: `Physical count reconciliation (${session.session_code}): Discrepancy ${discrepancy >= 0 ? '+' : ''}${discrepancy}`
        });
        reconciledMovements.push(mov);
      }
    }

    await client.query(
      `UPDATE stock_count_sessions
       SET status = 'RECONCILED', reconciled_by = $1, reconciled_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3`,
      [userId, sessionId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'STOCK_COUNT_RECONCILED',
      entityType: 'STOCK_COUNT_SESSION',
      entityId: sessionId,
      newValues: { sessionCode: session.session_code, adjustmentsApplied: reconciledMovements.length }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return {
      success: true,
      sessionId,
      sessionCode: session.session_code,
      status: 'RECONCILED',
      discrepancyCount: reconciledMovements.length,
      movements: reconciledMovements
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 10. STOCK TRANSFERS
// ============================================================================

async function createStockTransfer(companyId, userId, payload) {
  const { sourceLocationId, destinationLocationId, items, notes } = payload;
  if (!sourceLocationId || !destinationLocationId || !items || !Array.isArray(items) || items.length === 0) {
    throw new InventoryError('sourceLocationId, destinationLocationId, and items array are required.', 'VALIDATION_ERROR', 400);
  }
  if (sourceLocationId === destinationLocationId) {
    throw new InventoryError('Source and destination locations cannot be identical.', 'INVALID_TRANSFER_LOCATIONS', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const transferNumber = `TRF-${Date.now().toString(36).toUpperCase()}`;

    const trfRes = await client.query(
      `INSERT INTO stock_transfers (
         company_id, transfer_number, source_location_id, destination_location_id, created_by, notes
       ) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [companyId, transferNumber, sourceLocationId, destinationLocationId, userId, notes || null]
    );
    const transfer = trfRes.rows[0];

    const transferItems = [];
    for (const it of items) {
      if (!it.inventoryItemId || !it.quantity || Number(it.quantity) <= 0) {
        throw new InventoryError('Each item requires inventoryItemId and positive quantity.', 'VALIDATION_ERROR', 400);
      }

      // Insert item
      const itemRes = await client.query(
        `INSERT INTO stock_transfer_items (company_id, transfer_id, inventory_item_id, quantity, unit_cost)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [companyId, transfer.id, it.inventoryItemId, toDecimalString(it.quantity, 4), toDecimalString(it.unitCost || 0, 4)]
      );
      transferItems.push(itemRes.rows[0]);

      // Deduct from source
      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: it.inventoryItemId,
        locationId: sourceLocationId,
        movementType: 'TRANSFER_OUT',
        quantity: toDecimalString(-Math.abs(Number(it.quantity)), 4),
        unitCost: it.unitCost || 0,
        sourceType: 'STOCK_TRANSFER',
        sourceId: transfer.id,
        sourceReference: transferNumber,
        userId,
        reason: `Transfer to destination location`
      });

      // Add to destination
      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: it.inventoryItemId,
        locationId: destinationLocationId,
        movementType: 'TRANSFER_IN',
        quantity: toDecimalString(Math.abs(Number(it.quantity)), 4),
        unitCost: it.unitCost || 0,
        sourceType: 'STOCK_TRANSFER',
        sourceId: transfer.id,
        sourceReference: transferNumber,
        userId,
        reason: `Transfer from source location`
      });
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'STOCK_TRANSFER_COMPLETED',
      entityType: 'STOCK_TRANSFER',
      entityId: transfer.id,
      newValues: { transferNumber, itemCount: transferItems.length }
    });

    await client.query('COMMIT');
    return { ...transfer, items: transferItems };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 11. SALES CONSUMPTION (INTEGRATION WITH BILLING SETTLEMENT)
// ============================================================================

/**
 * Transactionally deducts inventory for a paid invoice.
 * Called inside checkoutInvoiceTx in the same client transaction.
 * Supports:
 *   1. Packaged products (product_inventory_mappings)
 *   2. Prepared products (product_recipes & recipe_components)
 * Strict stock checking: rolls back transaction if any ingredient/item has insufficient stock.
 */
async function consumeStockForInvoiceTx(client, { companyId, invoiceId, userId }) {
  // Idempotency: verify if stock was already consumed for this invoice
  const existingMov = await client.query(
    `SELECT id FROM stock_movement_ledger
     WHERE company_id = $1 AND source_type = 'INVOICE' AND source_id = $2
     LIMIT 1`,
    [companyId, invoiceId]
  );
  if (existingMov.rows.length > 0) {
    // Already consumed (idempotent replay)
    return { consumed: false, reason: 'ALREADY_CONSUMED' };
  }

  // Fetch invoice details and items
  const invRes = await client.query(
    'SELECT invoice_number FROM invoices WHERE id = $1 AND company_id = $2',
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) {
    throw new InventoryError('Invoice not found.', 'NOT_FOUND', 404);
  }
  const invoiceNumber = invRes.rows[0].invoice_number;

  const itemsRes = await client.query(
    `SELECT id, product_id, quantity, item_name_snapshot, brand_name_snapshot
     FROM invoice_items
     WHERE invoice_id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );

  const defaultLoc = await getDefaultStockLocation(client, companyId);

  // Collect all stock requirements before deducting, aggregated by inventoryItemId
  // so duplicate products (e.g. paid + reward item sharing the same inventory item)
  // never collide on uq_stock_movement_source_item.
  const deductionMap = new Map();
  function addDeduction(entry) {
    const existing = deductionMap.get(entry.inventoryItemId);
    if (!existing) {
      deductionMap.set(entry.inventoryItemId, {
        ...entry,
        reasons: [entry.reason]
      });
      return;
    }
    existing.quantity += entry.quantity;
    existing.allowNegative = existing.allowNegative && entry.allowNegative;
    if (entry.reason && !existing.reasons.includes(entry.reason)) {
      existing.reasons.push(entry.reason);
    }
    existing.reason = existing.reasons.join('; ');
    if (existing.recipeId !== entry.recipeId) {
      existing.recipeId = existing.recipeId || entry.recipeId || null;
      existing.recipeVersion = existing.recipeVersion || entry.recipeVersion || null;
    }
  }

  for (const item of itemsRes.rows) {
    const soldQty = Number(item.quantity);

    // 1. Check direct product inventory mapping (packaged good)
    const mapRes = await client.query(
      `SELECT m.inventory_item_id, m.quantity_multiplier, i.sku, i.name, i.allow_negative_stock
       FROM product_inventory_mappings m
       JOIN inventory_items i ON m.inventory_item_id = i.id
       WHERE m.product_id = $1 AND m.company_id = $2 AND m.is_active = TRUE`,
      [item.product_id, companyId]
    );

    if (mapRes.rows.length > 0) {
      const map = mapRes.rows[0];
      const requiredQty = soldQty * Number(map.quantity_multiplier);
      addDeduction({
        inventoryItemId: map.inventory_item_id,
        sku: map.sku,
        name: map.name,
        allowNegative: map.allow_negative_stock,
        quantity: requiredQty,
        sourceType: 'INVOICE',
        sourceId: invoiceId,
        sourceReference: invoiceNumber,
        recipeId: null,
        recipeVersion: null,
        reason: `Sale of ${item.item_name_snapshot} (Qty: ${soldQty})`
      });
      continue;
    }

    // 2. Check recipe (prepared goods)
    const recRes = await client.query(
      `SELECT r.id AS recipe_id, r.version, r.yield_quantity,
              rc.inventory_item_id, rc.quantity AS component_quantity,
              i.sku, i.name, i.allow_negative_stock
       FROM product_recipes r
       JOIN recipe_components rc ON rc.recipe_id = r.id
       JOIN inventory_items i ON rc.inventory_item_id = i.id
       WHERE r.product_id = $1 AND r.company_id = $2 AND r.is_active = TRUE`,
      [item.product_id, companyId]
    );

    if (recRes.rows.length > 0) {
      for (const row of recRes.rows) {
        const yieldQty = Number(row.yield_quantity || 1);
        const compQty = Number(row.component_quantity);
        const requiredQty = (soldQty * compQty) / yieldQty;

        addDeduction({
          inventoryItemId: row.inventory_item_id,
          sku: row.sku,
          name: row.name,
          allowNegative: row.allow_negative_stock,
          quantity: requiredQty,
          sourceType: 'INVOICE',
          sourceId: invoiceId,
          sourceReference: invoiceNumber,
          recipeId: row.recipe_id,
          recipeVersion: row.version,
          reason: `Recipe consumption for ${item.item_name_snapshot} (Qty: ${soldQty})`
        });
      }
    }
  }

  const deductions = Array.from(deductionMap.values());

  // Preflight check: verify all deductions have sufficient stock
  for (const d of deductions) {
    if (!d.allowNegative) {
      const balRes = await client.query(
        `SELECT COALESCE(quantity_on_hand, 0) AS on_hand
         FROM stock_balances
         WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
         FOR UPDATE`,
        [companyId, d.inventoryItemId, defaultLoc.id]
      );

      const onHand = balRes.rows.length > 0 ? Number(balRes.rows[0].on_hand) : 0;
      if (onHand < d.quantity) {
        throw new InventoryError(
          `INSUFFICIENT_STOCK: Item "${d.name}" (SKU: ${d.sku}) has insufficient stock. Available: ${onHand.toFixed(2)}, Required: ${d.quantity.toFixed(2)}.`,
          'INSUFFICIENT_STOCK',
          400
        );
      }
    }
  }

  // Execute all stock movements
  const postedMovements = [];
  for (const d of deductions) {
    const mov = await recordStockMovementTx(client, {
      companyId,
      inventoryItemId: d.inventoryItemId,
      locationId: defaultLoc.id,
      movementType: 'SALE',
      quantity: toDecimalString(-Math.abs(d.quantity), 4),
      sourceType: d.sourceType,
      sourceId: d.sourceId,
      sourceReference: d.sourceReference,
      recipeId: d.recipeId,
      recipeVersion: d.recipeVersion,
      userId,
      reason: d.reason
    });
    postedMovements.push(mov);
  }

  return { consumed: true, count: postedMovements.length, movements: postedMovements };
}

// ============================================================================
// 12. COMPREHENSIVE INVENTORY REPORTING
// ============================================================================

async function getCurrentStockReport(companyId, filters = {}) {
  const conditions = ['i.company_id = $1'];
  const params = [companyId];
  let paramIdx = 2;

  if (filters.brandId) {
    conditions.push(`i.brand_id = $${paramIdx++}`);
    params.push(filters.brandId);
  }
  if (filters.categoryId) {
    conditions.push(`i.category_id = $${paramIdx++}`);
    params.push(filters.categoryId);
  }
  if (filters.locationId) {
    conditions.push(`sb.location_id = $${paramIdx++}`);
    params.push(filters.locationId);
  }

  const query = `
    SELECT i.id, i.sku, i.name, i.item_type,
           c.name AS category_name,
           b.name AS brand_name,
           u.code AS uom_code,
           COALESCE(sb.quantity_on_hand, 0.0000) AS quantity_on_hand,
           i.reorder_level, i.minimum_stock,
           COALESCE(sb.average_cost, i.current_cost) AS unit_cost,
           (COALESCE(sb.quantity_on_hand, 0.0000) * COALESCE(sb.average_cost, i.current_cost)) AS total_valuation,
           sl.name AS location_name
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    LEFT JOIN brands b ON i.brand_id = b.id
    JOIN units_of_measurement u ON i.uom_id = u.id
    LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id
    LEFT JOIN stock_locations sl ON sb.location_id = sl.id
    WHERE ${conditions.join(' AND ')} AND i.is_active = TRUE
    ORDER BY b.name NULLS LAST, i.name ASC
  `;

  const res = await pool.query(query, params);
  return res.rows;
}

async function getLowStockReport(companyId) {
  const query = `
    SELECT i.id, i.sku, i.name, i.item_type,
           b.name AS brand_name,
           u.code AS uom_code,
           COALESCE(sb.quantity_on_hand, 0.0000) AS quantity_on_hand,
           i.reorder_level, i.minimum_stock,
           COALESCE(sb.average_cost, i.current_cost) AS unit_cost
    FROM inventory_items i
    LEFT JOIN brands b ON i.brand_id = b.id
    JOIN units_of_measurement u ON i.uom_id = u.id
    LEFT JOIN (
      SELECT inventory_item_id, SUM(quantity_on_hand) AS quantity_on_hand, AVG(average_cost) AS average_cost
      FROM stock_balances
      WHERE company_id = $1
      GROUP BY inventory_item_id
    ) sb ON sb.inventory_item_id = i.id
    WHERE i.company_id = $1 AND i.is_active = TRUE
      AND COALESCE(sb.quantity_on_hand, 0.0000) <= i.reorder_level
      AND i.reorder_level > 0
    ORDER BY (COALESCE(sb.quantity_on_hand, 0.0000) - i.minimum_stock) ASC
  `;

  const res = await pool.query(query, [companyId]);
  return res.rows;
}

async function getOutOfStockReport(companyId) {
  const query = `
    SELECT i.id, i.sku, i.name, i.item_type,
           b.name AS brand_name,
           u.code AS uom_code,
           COALESCE(sb.quantity_on_hand, 0.0000) AS quantity_on_hand,
           i.minimum_stock
    FROM inventory_items i
    LEFT JOIN brands b ON i.brand_id = b.id
    JOIN units_of_measurement u ON i.uom_id = u.id
    LEFT JOIN (
      SELECT inventory_item_id, SUM(quantity_on_hand) AS quantity_on_hand
      FROM stock_balances
      WHERE company_id = $1
      GROUP BY inventory_item_id
    ) sb ON sb.inventory_item_id = i.id
    WHERE i.company_id = $1 AND i.is_active = TRUE
      AND COALESCE(sb.quantity_on_hand, 0.0000) <= 0
    ORDER BY i.name ASC
  `;

  const res = await pool.query(query, [companyId]);
  return res.rows;
}

async function getStockMovementReport(companyId, filters = {}) {
  const conditions = ['m.company_id = $1'];
  const params = [companyId];
  let paramIdx = 2;

  if (filters.inventoryItemId) {
    conditions.push(`m.inventory_item_id = $${paramIdx++}`);
    params.push(filters.inventoryItemId);
  }
  if (filters.movementType) {
    conditions.push(`m.movement_type = $${paramIdx++}`);
    params.push(filters.movementType);
  }
  if (filters.fromDate) {
    conditions.push(`m.created_at >= $${paramIdx++}`);
    params.push(filters.fromDate);
  }
  if (filters.toDate) {
    conditions.push(`m.created_at <= $${paramIdx++}`);
    params.push(filters.toDate);
  }

  const page = parseInt(filters.page || '1', 10);
  const limit = Math.min(parseInt(filters.limit || '50', 10), 100);
  const offset = (page - 1) * limit;

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total FROM stock_movement_ledger m WHERE ${conditions.join(' AND ')}`,
    params
  );
  const total = countRes.rows[0].total;

  const dataQuery = `
    SELECT m.id, m.created_at, m.movement_type, m.quantity, m.balance_after,
           m.unit_cost, m.total_cost, m.source_type, m.source_reference,
           m.reason, m.notes,
           i.sku AS item_sku, i.name AS item_name,
           u.code AS uom_code,
           sl.name AS location_name,
           usr.full_name AS created_by_name
    FROM stock_movement_ledger m
    JOIN inventory_items i ON m.inventory_item_id = i.id
    JOIN units_of_measurement u ON i.uom_id = u.id
    JOIN stock_locations sl ON m.location_id = sl.id
    LEFT JOIN users usr ON m.created_by = usr.id
    WHERE ${conditions.join(' AND ')}
    ORDER BY m.created_at DESC
    LIMIT $${paramIdx++} OFFSET $${paramIdx++}
  `;
  params.push(limit, offset);

  const dataRes = await pool.query(dataQuery, params);

  return {
    movements: dataRes.rows,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
  };
}

async function getWastageReport(companyId, filters = {}) {
  const conditions = ["m.company_id = $1 AND m.movement_type = 'WASTAGE'"];
  const params = [companyId];
  let paramIdx = 2;

  if (filters.fromDate) {
    conditions.push(`m.created_at >= $${paramIdx++}`);
    params.push(filters.fromDate);
  }
  if (filters.toDate) {
    conditions.push(`m.created_at <= $${paramIdx++}`);
    params.push(filters.toDate);
  }

  const query = `
    SELECT m.id, m.created_at, m.quantity, m.unit_cost, m.total_cost, m.reason,
           i.sku AS item_sku, i.name AS item_name,
           u.code AS uom_code,
           b.name AS brand_name,
           usr.full_name AS reported_by
    FROM stock_movement_ledger m
    JOIN inventory_items i ON m.inventory_item_id = i.id
    JOIN units_of_measurement u ON i.uom_id = u.id
    LEFT JOIN brands b ON i.brand_id = b.id
    LEFT JOIN users usr ON m.created_by = usr.id
    WHERE ${conditions.join(' AND ')}
    ORDER BY m.created_at DESC
  `;

  const res = await pool.query(query, params);
  const totalWastageCost = res.rows.reduce((sum, r) => sum + Number(r.total_cost || 0), 0);

  return {
    items: res.rows,
    summary: {
      totalRecords: res.rows.length,
      totalWastageCost: totalWastageCost.toFixed(4)
    }
  };
}

async function getInventoryValuationReport(companyId) {
  const query = `
    SELECT i.id, i.sku, i.name, i.item_type,
           c.name AS category_name,
           b.name AS brand_name,
           u.code AS uom_code,
           COALESCE(SUM(sb.quantity_on_hand), 0.0000) AS quantity_on_hand,
           COALESCE(AVG(sb.average_cost), i.current_cost) AS average_unit_cost,
           COALESCE(SUM(sb.quantity_on_hand * sb.average_cost), 0.0000) AS total_valuation
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    LEFT JOIN brands b ON i.brand_id = b.id
    JOIN units_of_measurement u ON i.uom_id = u.id
    LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id
    WHERE i.company_id = $1 AND i.is_active = TRUE
    GROUP BY i.id, c.name, b.name, u.code
    ORDER BY total_valuation DESC
  `;

  const res = await pool.query(query, [companyId]);
  const totalValuation = res.rows.reduce((sum, r) => sum + Number(r.total_valuation || 0), 0);

  return {
    valuationMethod: 'MOVING_AVERAGE_COST',
    totalValuation: totalValuation.toFixed(4),
    itemCount: res.rows.length,
    items: res.rows
  };
}

async function getBrandWiseInventoryReport(companyId) {
  const query = `
    SELECT COALESCE(b.name, 'Shared Company Inventory') AS brand_name,
           COALESCE(b.code, 'SHARED') AS brand_code,
           COUNT(DISTINCT i.id) AS item_count,
           COALESCE(SUM(sb.quantity_on_hand), 0.0000) AS total_units_on_hand,
           COALESCE(SUM(sb.quantity_on_hand * sb.average_cost), 0.0000) AS total_valuation,
           COALESCE(SUM(CASE WHEN m.movement_type = 'SALE' THEN ABS(m.quantity) ELSE 0 END), 0.0000) AS total_units_sold_consumed,
           COALESCE(SUM(CASE WHEN m.movement_type = 'WASTAGE' THEN ABS(m.total_cost) ELSE 0 END), 0.0000) AS total_wastage_cost
    FROM inventory_items i
    LEFT JOIN brands b ON i.brand_id = b.id
    LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id
    LEFT JOIN stock_movement_ledger m ON m.inventory_item_id = i.id
    WHERE i.company_id = $1
    GROUP BY b.id, b.name, b.code
    ORDER BY total_valuation DESC
  `;

  const res = await pool.query(query, [companyId]);
  return res.rows;
}

async function getConsolidatedCompanyReport(companyId) {
  const valRes = await getInventoryValuationReport(companyId);
  const lowRes = await getLowStockReport(companyId);
  const outRes = await getOutOfStockReport(companyId);
  const brandRes = await getBrandWiseInventoryReport(companyId);

  return {
    companyId,
    timestamp: new Date().toISOString(),
    valuation: {
      method: valRes.valuationMethod,
      totalValuation: valRes.totalValuation,
      totalActiveItems: valRes.itemCount
    },
    alerts: {
      lowStockItemCount: lowRes.length,
      outOfStockItemCount: outRes.length
    },
    brandBreakdown: brandRes
  };
}

// ============================================================================
// 9. INGREDIENT-SPECIFIC PACKAGING & KITCHEN CONVERSIONS
// ============================================================================

async function resolveUomFactorToTarget(client, companyId, fromUomId, targetUomId) {
  if (fromUomId === targetUomId) return 1;

  const uomRes = await client.query(
    `SELECT id, code, dimension, base_unit_id, conversion_factor
     FROM units_of_measurement
     WHERE company_id = $1`,
    [companyId]
  );
  const uomMap = new Map(uomRes.rows.map((u) => [u.id, u]));

  const computeToRoot = (uomId) => {
    let curId = uomId;
    let factor = 1;
    const seen = new Set();
    while (curId) {
      if (seen.has(curId)) {
        throw new InventoryError('Circular unit conversion chain detected.', 'CIRCULAR_CONVERSION', 400);
      }
      seen.add(curId);
      const u = uomMap.get(curId);
      if (!u) break;
      if (!u.base_unit_id) {
        return { rootId: u.id, dimension: u.dimension, factorToRoot: factor };
      }
      factor *= Number(u.conversion_factor || 1);
      curId = u.base_unit_id;
    }
    return { rootId: curId, dimension: uomMap.get(curId)?.dimension || 'CUSTOM', factorToRoot: factor };
  };

  const fromRoot = computeToRoot(fromUomId);
  const targetRoot = computeToRoot(targetUomId);

  if (fromRoot.rootId === targetRoot.rootId) {
    return fromRoot.factorToRoot / targetRoot.factorToRoot;
  }

  return null;
}

async function resolveConversionToBaseFactor(client, companyId, inventoryItemId, fromUomId, conversionId = null) {
  const itemRes = await client.query(
    `SELECT i.id, i.uom_id, u.code AS base_uom_code, u.dimension AS base_dimension
     FROM inventory_items i
     JOIN units_of_measurement u ON i.uom_id = u.id
     WHERE i.id = $1 AND i.company_id = $2`,
    [inventoryItemId, companyId]
  );
  if (itemRes.rows.length === 0) {
    throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
  }
  const item = itemRes.rows[0];

  if (!conversionId && (!fromUomId || fromUomId === item.uom_id)) {
    return { factor: 1, label: null, conversionId: null, baseUomId: item.uom_id, baseUomCode: item.base_uom_code };
  }

  const convRes = await client.query(
    `SELECT id, from_uom_id, to_uom_id, to_conversion_id, conversion_factor, label, is_active
     FROM ingredient_unit_conversions
     WHERE company_id = $1 AND inventory_item_id = $2 AND is_active = TRUE`,
    [companyId, inventoryItemId]
  );
  const convList = convRes.rows;
  const convById = new Map(convList.map((c) => [c.id, c]));

  const resolveConvChain = async (conv) => {
    let cur = conv;
    let totalFactor = 1;
    const seen = new Set();
    while (cur) {
      if (seen.has(cur.id)) {
        throw new InventoryError('Circular ingredient conversion detected.', 'CIRCULAR_CONVERSION', 400);
      }
      seen.add(cur.id);
      totalFactor *= Number(cur.conversion_factor);
      if (cur.to_conversion_id) {
        cur = convById.get(cur.to_conversion_id);
        if (!cur) {
          throw new InventoryError('Referenced parent conversion is inactive or missing.', 'INVALID_CONVERSION', 400);
        }
      } else {
        const tailFactor = await resolveUomFactorToTarget(client, companyId, cur.to_uom_id, item.uom_id);
        if (tailFactor === null) {
          throw new InventoryError(
            'Ingredient conversion target unit is incompatible with the ingredient base unit.',
            'INCOMPATIBLE_CONVERSION',
            400
          );
        }
        return totalFactor * tailFactor;
      }
    }
    return totalFactor;
  };

  if (conversionId) {
    const conv = convById.get(conversionId);
    if (!conv) {
      throw new InventoryError('Ingredient conversion not found.', 'INVALID_CONVERSION', 404);
    }
    const factor = await resolveConvChain(conv);
    return {
      factor,
      label: conv.label || null,
      conversionId: conv.id,
      baseUomId: item.uom_id,
      baseUomCode: item.base_uom_code
    };
  }

  const matching = convList.filter((c) => c.from_uom_id === fromUomId);
  if (matching.length > 0) {
    const factor = await resolveConvChain(matching[0]);
    return {
      factor,
      label: matching[0].label || null,
      conversionId: matching[0].id,
      baseUomId: item.uom_id,
      baseUomCode: item.base_uom_code
    };
  }

  const stdFactor = await resolveUomFactorToTarget(client, companyId, fromUomId, item.uom_id);
  if (stdFactor !== null) {
    return {
      factor: stdFactor,
      label: null,
      conversionId: null,
      baseUomId: item.uom_id,
      baseUomCode: item.base_uom_code
    };
  }

  throw new InventoryError(
    'No valid conversion found between the selected unit and this ingredient\'s base unit. Configure an ingredient-specific conversion first.',
    'INCOMPATIBLE_CONVERSION',
    400
  );
}

async function listIngredientConversions(companyId, inventoryItemId) {
  const client = await pool.connect();
  try {
    const itemRes = await client.query(
      `SELECT i.id, i.uom_id, u.code AS base_uom_code, u.name AS base_uom_name
       FROM inventory_items i
       JOIN units_of_measurement u ON i.uom_id = u.id
       WHERE i.id = $1 AND i.company_id = $2`,
      [inventoryItemId, companyId]
    );
    if (itemRes.rows.length === 0) {
      throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
    }

    const res = await client.query(
      `SELECT c.id, c.inventory_item_id, c.from_uom_id, fu.name AS from_uom_name, fu.code AS from_uom_code,
              c.to_uom_id, tu.name AS to_uom_name, tu.code AS to_uom_code,
              c.to_conversion_id, pc.label AS to_conversion_label,
              c.conversion_factor, c.label, c.is_purchase_default, c.is_recipe_default,
              c.is_active, c.created_at, c.updated_at
       FROM ingredient_unit_conversions c
       JOIN units_of_measurement fu ON c.from_uom_id = fu.id
       JOIN units_of_measurement tu ON c.to_uom_id = tu.id
       LEFT JOIN ingredient_unit_conversions pc ON c.to_conversion_id = pc.id
       WHERE c.company_id = $1 AND c.inventory_item_id = $2
       ORDER BY c.is_active DESC, c.created_at ASC`,
      [companyId, inventoryItemId]
    );

    const enriched = [];
    for (const row of res.rows) {
      let resolvedBaseFactor = null;
      if (row.is_active) {
        try {
          const resolved = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, row.from_uom_id, row.id);
          resolvedBaseFactor = toDecimalString(resolved.factor, 6);
        } catch (_e) {
          resolvedBaseFactor = null;
        }
      }
      enriched.push({
        ...row,
        base_uom_id: itemRes.rows[0].uom_id,
        base_uom_code: itemRes.rows[0].base_uom_code,
        base_uom_name: itemRes.rows[0].base_uom_name,
        resolved_base_factor: resolvedBaseFactor
      });
    }
    return enriched;
  } finally {
    client.release();
  }
}

async function createIngredientConversion(companyId, userId, inventoryItemId, payload) {
  const { fromUomId, toUomId, toConversionId, conversionFactor, label, isPurchaseDefault, isRecipeDefault } = payload;

  if (!fromUomId || (!toUomId && !toConversionId) || !conversionFactor) {
    throw new InventoryError('fromUomId, target unit/conversion, and conversionFactor are required.', 'VALIDATION_ERROR', 400);
  }
  if (Number(conversionFactor) <= 0) {
    throw new InventoryError('Conversion factor must be greater than zero.', 'INVALID_CONVERSION_FACTOR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const itemRes = await client.query(
      'SELECT id, uom_id FROM inventory_items WHERE id = $1 AND company_id = $2',
      [inventoryItemId, companyId]
    );
    if (itemRes.rows.length === 0) {
      throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
    }

    const fromRes = await client.query(
      'SELECT id, dimension FROM units_of_measurement WHERE id = $1 AND company_id = $2',
      [fromUomId, companyId]
    );
    if (fromRes.rows.length === 0) {
      throw new InventoryError('Source unit of measurement not found.', 'INVALID_UOM', 404);
    }

    let resolvedToUomId = toUomId || null;
    if (toConversionId) {
      const parentRes = await client.query(
        'SELECT id, from_uom_id, to_uom_id, inventory_item_id FROM ingredient_unit_conversions WHERE id = $1 AND company_id = $2',
        [toConversionId, companyId]
      );
      if (parentRes.rows.length === 0 || parentRes.rows[0].inventory_item_id !== inventoryItemId) {
        throw new InventoryError('Target parent conversion not found for this ingredient.', 'INVALID_CONVERSION', 404);
      }
      resolvedToUomId = parentRes.rows[0].from_uom_id;
    } else {
      const toRes = await client.query(
        'SELECT id, dimension FROM units_of_measurement WHERE id = $1 AND company_id = $2',
        [resolvedToUomId, companyId]
      );
      if (toRes.rows.length === 0) {
        throw new InventoryError('Target unit of measurement not found.', 'INVALID_UOM', 404);
      }
      if (fromUomId === resolvedToUomId) {
        throw new InventoryError('Source and target units cannot be identical.', 'CIRCULAR_CONVERSION', 400);
      }
    }

    if (isPurchaseDefault) {
      await client.query(
        'UPDATE ingredient_unit_conversions SET is_purchase_default = FALSE WHERE company_id = $1 AND inventory_item_id = $2',
        [companyId, inventoryItemId]
      );
    }
    if (isRecipeDefault) {
      await client.query(
        'UPDATE ingredient_unit_conversions SET is_recipe_default = FALSE WHERE company_id = $1 AND inventory_item_id = $2',
        [companyId, inventoryItemId]
      );
    }

    const insRes = await client.query(
      `INSERT INTO ingredient_unit_conversions (
         company_id, inventory_item_id, from_uom_id, to_uom_id, to_conversion_id,
         conversion_factor, label, is_purchase_default, is_recipe_default, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        companyId, inventoryItemId, fromUomId, resolvedToUomId, toConversionId || null,
        toDecimalString(conversionFactor, 6), label ? String(label).trim() : null,
        Boolean(isPurchaseDefault), Boolean(isRecipeDefault), userId
      ]
    );

    const created = insRes.rows[0];
    const resolved = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, created.from_uom_id, created.id);

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INGREDIENT_CONVERSION_CREATED',
      entityType: 'INGREDIENT_CONVERSION',
      entityId: created.id,
      newValues: { inventoryItemId, label: created.label, conversionFactor: created.conversion_factor, resolvedBaseFactor: resolved.factor }
    });

    await client.query('COMMIT');
    return { ...created, resolved_base_factor: toDecimalString(resolved.factor, 6) };
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw new InventoryError('A conversion with this unit and package label already exists for this ingredient.', 'DUPLICATE_CONVERSION', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function updateIngredientConversion(companyId, userId, conversionId, payload) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      'SELECT * FROM ingredient_unit_conversions WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [conversionId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new InventoryError('Ingredient conversion not found.', 'NOT_FOUND', 404);
    }
    const current = curRes.rows[0];

    const conversionFactor = payload.conversionFactor !== undefined
      ? toDecimalString(payload.conversionFactor, 6)
      : current.conversion_factor;
    if (Number(conversionFactor) <= 0) {
      throw new InventoryError('Conversion factor must be greater than zero.', 'INVALID_CONVERSION_FACTOR', 400);
    }
    const label = payload.label !== undefined ? (payload.label ? String(payload.label).trim() : null) : current.label;
    const isActive = payload.isActive !== undefined ? Boolean(payload.isActive) : current.is_active;
    const isPurchaseDefault = payload.isPurchaseDefault !== undefined ? Boolean(payload.isPurchaseDefault) : current.is_purchase_default;
    const isRecipeDefault = payload.isRecipeDefault !== undefined ? Boolean(payload.isRecipeDefault) : current.is_recipe_default;

    if (isPurchaseDefault) {
      await client.query(
        'UPDATE ingredient_unit_conversions SET is_purchase_default = FALSE WHERE company_id = $1 AND inventory_item_id = $2 AND id <> $3',
        [companyId, current.inventory_item_id, conversionId]
      );
    }
    if (isRecipeDefault) {
      await client.query(
        'UPDATE ingredient_unit_conversions SET is_recipe_default = FALSE WHERE company_id = $1 AND inventory_item_id = $2 AND id <> $3',
        [companyId, current.inventory_item_id, conversionId]
      );
    }

    const upRes = await client.query(
      `UPDATE ingredient_unit_conversions
       SET conversion_factor = $1, label = $2, is_active = $3,
           is_purchase_default = $4, is_recipe_default = $5, updated_at = clock_timestamp()
       WHERE id = $6 AND company_id = $7
       RETURNING *`,
      [conversionFactor, label, isActive, isPurchaseDefault, isRecipeDefault, conversionId, companyId]
    );

    await client.query('COMMIT');
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function deleteIngredientConversion(companyId, userId, conversionId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const childRes = await client.query(
      'SELECT id FROM ingredient_unit_conversions WHERE company_id = $1 AND to_conversion_id = $2 AND is_active = TRUE',
      [companyId, conversionId]
    );
    if (childRes.rows.length > 0) {
      throw new InventoryError('Cannot remove conversion while nested package conversions reference it.', 'CONVERSION_IN_USE', 409);
    }

    const res = await client.query(
      'DELETE FROM ingredient_unit_conversions WHERE id = $1 AND company_id = $2 RETURNING id',
      [conversionId, companyId]
    );
    if (res.rows.length === 0) {
      throw new InventoryError('Ingredient conversion not found.', 'NOT_FOUND', 404);
    }
    await client.query('COMMIT');
    return { deleted: true, id: conversionId };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function previewIngredientConversion(companyId, inventoryItemId, payload) {
  const { quantity = 1, fromUomId, conversionId } = payload || {};
  if (Number(quantity) <= 0) {
    throw new InventoryError('Preview quantity must be greater than zero.', 'VALIDATION_ERROR', 400);
  }
  const client = await pool.connect();
  try {
    const resolved = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, fromUomId, conversionId || null);
    const baseQty = Number(quantity) * resolved.factor;
    return {
      inputQuantity: toDecimalString(quantity, 4),
      conversionFactor: toDecimalString(resolved.factor, 6),
      baseQuantity: toDecimalString(baseQty, 4),
      baseUomId: resolved.baseUomId,
      baseUomCode: resolved.baseUomCode,
      label: resolved.label
    };
  } finally {
    client.release();
  }
}

// ============================================================================
// 10. INITIAL INVENTORY SETUP WIZARD & SAFE DELETES
// ============================================================================

async function getInventorySetupStatus(companyId) {
  const [
    compRes,
    uomRes,
    catRes,
    locRes,
    itemRes,
    convRes,
    openingRes,
    recipeRes,
    lowStockRes,
    supCheck
  ] = await Promise.all([
    pool.query('SELECT inventory_tracking_enabled, inventory_activated_at FROM companies WHERE id = $1', [companyId]),
    pool.query('SELECT COUNT(*)::int AS cnt FROM units_of_measurement WHERE company_id = $1 AND is_active = TRUE', [companyId]),
    pool.query('SELECT COUNT(*)::int AS cnt FROM inventory_categories WHERE company_id = $1 AND is_active = TRUE', [companyId]),
    pool.query('SELECT COUNT(*)::int AS cnt FROM stock_locations WHERE company_id = $1 AND is_active = TRUE', [companyId]),
    pool.query('SELECT COUNT(*)::int AS cnt FROM inventory_items WHERE company_id = $1 AND is_active = TRUE', [companyId]),
    pool.query('SELECT COUNT(*)::int AS cnt FROM ingredient_unit_conversions WHERE company_id = $1 AND is_active = TRUE', [companyId]),
    pool.query("SELECT COUNT(*)::int AS cnt FROM stock_movement_ledger WHERE company_id = $1 AND movement_type = 'OPENING_STOCK'", [companyId]),
    pool.query('SELECT COUNT(*)::int AS cnt FROM product_recipes WHERE company_id = $1 AND is_active = TRUE', [companyId]),
    pool.query('SELECT COUNT(*)::int AS cnt FROM inventory_items WHERE company_id = $1 AND is_active = TRUE AND (minimum_stock > 0 OR reorder_level > 0)', [companyId]),
    pool.query(`SELECT to_regclass('public.suppliers') AS tbl`)
  ]);

  let suppliersCount = 0;
  if (supCheck.rows[0]?.tbl) {
    const sRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM suppliers WHERE company_id = $1 AND is_active = TRUE', [companyId]);
    suppliersCount = sRes.rows[0]?.cnt || 0;
  }

  const company = compRes.rows[0] || { inventory_tracking_enabled: false, inventory_activated_at: null };
  const steps = [
    { key: 'measurement_units', step: 1, title: 'Measurement units', completed: uomRes.rows[0].cnt > 0, count: uomRes.rows[0].cnt, requiredForActivation: true },
    { key: 'ingredient_categories', step: 2, title: 'Ingredient categories', completed: catRes.rows[0].cnt > 0, count: catRes.rows[0].cnt, requiredForActivation: true },
    { key: 'stock_locations', step: 3, title: 'Stock locations', completed: locRes.rows[0].cnt > 0, count: locRes.rows[0].cnt, requiredForActivation: true },
    { key: 'ingredients', step: 4, title: 'Ingredient creation', completed: itemRes.rows[0].cnt > 0, count: itemRes.rows[0].cnt, requiredForActivation: true },
    { key: 'packaging_conversions', step: 5, title: 'Purchase & kitchen conversions', completed: convRes.rows[0].cnt > 0, count: convRes.rows[0].cnt, requiredForActivation: false },
    { key: 'suppliers', step: 6, title: 'Suppliers', completed: suppliersCount > 0, count: suppliersCount, requiredForActivation: false },
    { key: 'opening_stock', step: 7, title: 'Opening stock', completed: openingRes.rows[0].cnt > 0, count: openingRes.rows[0].cnt, requiredForActivation: true },
    { key: 'product_recipes', step: 8, title: 'Product recipes & SOPs', completed: recipeRes.rows[0].cnt > 0, count: recipeRes.rows[0].cnt, requiredForActivation: false },
    { key: 'low_stock_levels', step: 9, title: 'Low-stock thresholds', completed: lowStockRes.rows[0].cnt > 0, count: lowStockRes.rows[0].cnt, requiredForActivation: false },
    { key: 'activate_tracking', step: 10, title: 'Inventory activation', completed: Boolean(company.inventory_tracking_enabled), count: company.inventory_tracking_enabled ? 1 : 0, requiredForActivation: false }
  ];

  const completedCount = steps.filter((s) => s.completed).length;
  const missingRequirements = steps.filter((s) => !s.completed).map((s) => s.title);
  const readyToActivate = steps.filter((s) => s.requiredForActivation).every((s) => s.completed);

  return {
    inventoryTrackingEnabled: Boolean(company.inventory_tracking_enabled),
    inventoryActivatedAt: company.inventory_activated_at,
    completedSteps: completedCount,
    totalSteps: steps.length,
    progressPercent: Math.round((completedCount / steps.length) * 100),
    readyToActivate,
    missingRequirements,
    steps
  };
}

async function activateInventoryTracking(companyId, userId, enabled = true) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (enabled) {
      const status = await getInventorySetupStatus(companyId);
      if (!status.readyToActivate) {
        throw new InventoryError(
          'Cannot activate automatic inventory tracking until measurement units, ingredient categories, stock locations, at least one ingredient, and opening stock are configured.',
          'SETUP_INCOMPLETE',
          400
        );
      }
    }

    const res = await client.query(
      `UPDATE companies
       SET inventory_tracking_enabled = $1,
           inventory_activated_at = CASE WHEN $1 THEN COALESCE(inventory_activated_at, clock_timestamp()) ELSE NULL END,
           inventory_activated_by = CASE WHEN $1 THEN $2::uuid ELSE NULL END
       WHERE id = $3
       RETURNING id, inventory_tracking_enabled, inventory_activated_at`,
      [Boolean(enabled), userId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: enabled ? 'INVENTORY_TRACKING_ACTIVATED' : 'INVENTORY_TRACKING_DEACTIVATED',
      entityType: 'COMPANY',
      entityId: companyId,
      newValues: { inventory_tracking_enabled: Boolean(enabled) }
    });

    await client.query('COMMIT');
    return res.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function deleteUnitOfMeasurement(companyId, unitId) {
  const curRes = await pool.query(
    'SELECT id, name, code FROM units_of_measurement WHERE id = $1 AND company_id = $2',
    [unitId, companyId]
  );
  if (curRes.rows.length === 0) {
    throw new InventoryError('Measurement unit not found.', 'NOT_FOUND', 404);
  }
  const current = curRes.rows[0];

  const depRes = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM inventory_items WHERE uom_id = $1 AND company_id = $2) AS item_count,
       (SELECT COUNT(*)::int FROM units_of_measurement WHERE base_unit_id = $1 AND company_id = $2) AS child_uom_count`,
    [unitId, companyId]
  );
  const { item_count: itemCount, child_uom_count: childUomCount } = depRes.rows[0];
  if (itemCount > 0 || childUomCount > 0) {
    throw new InventoryError(
      `Cannot delete measurement unit "${current.name}". It is used by ${itemCount} ingredient(s) and ${childUomCount} derived unit(s). Deactivate it instead.`,
      'UOM_IN_USE',
      409
    );
  }

  try {
    await pool.query('DELETE FROM units_of_measurement WHERE id = $1 AND company_id = $2', [unitId, companyId]);
  } catch (fkErr) {
    if (fkErr.code === '23503') {
      throw new InventoryError(
        `Cannot delete measurement unit "${current.name}" because it is referenced by recipes, conversions, or stock movements. Deactivate it instead.`,
        'UOM_IN_USE',
        409
      );
    }
    throw fkErr;
  }

  return { id: unitId, deleted: true };
}

async function deleteInventoryCategory(companyId, categoryId) {
  const curRes = await pool.query(
    'SELECT id, name FROM inventory_categories WHERE id = $1 AND company_id = $2',
    [categoryId, companyId]
  );
  if (curRes.rows.length === 0) {
    throw new InventoryError('Ingredient category not found.', 'NOT_FOUND', 404);
  }
  const current = curRes.rows[0];

  const depRes = await pool.query(
    'SELECT COUNT(*)::int AS count FROM inventory_items WHERE category_id = $1 AND company_id = $2',
    [categoryId, companyId]
  );
  if ((depRes.rows[0]?.count || 0) > 0) {
    throw new InventoryError(
      `Cannot delete ingredient category "${current.name}". It contains ${depRes.rows[0].count} ingredient(s). Reassign or deactivate it instead.`,
      'CATEGORY_IN_USE',
      409
    );
  }

  try {
    await pool.query('DELETE FROM inventory_categories WHERE id = $1 AND company_id = $2', [categoryId, companyId]);
  } catch (fkErr) {
    if (fkErr.code === '23503') {
      throw new InventoryError(
        `Cannot delete ingredient category "${current.name}" because it is referenced by inventory records. Deactivate it instead.`,
        'CATEGORY_IN_USE',
        409
      );
    }
    throw fkErr;
  }

  return { id: categoryId, deleted: true };
}

module.exports = {
  InventoryError,
  toDecimalString,
  recordAuditEventTx,
  listUnitsOfMeasurement,
  createUnitOfMeasurement,
  updateUnitOfMeasurement,
  deleteUnitOfMeasurement,
  seedStarterUnitsOfMeasurement,
  listInventoryCategories,
  createInventoryCategory,
  updateInventoryCategory,
  deleteInventoryCategory,
  seedStarterIngredientCategories,
  listStockLocations,
  createStockLocation,
  getDefaultStockLocation,
  listInventoryItems,
  getInventoryItemById,
  createInventoryItem,
  updateInventoryItem,
  toggleInventoryItemActive,
  mapProductToInventoryItem,
  getProductInventoryMapping,
  createOrUpdateProductRecipe,
  getProductRecipe,
  recordStockMovementTx,
  setOpeningStock,
  receivePurchaseStock,
  createStockAdjustment,
  startStockCountSession,
  updateStockCountLine,
  reconcileStockCountSession,
  createStockTransfer,
  consumeStockForInvoiceTx,
  getCurrentStockReport,
  getLowStockReport,
  getOutOfStockReport,
  getStockMovementReport,
  getWastageReport,
  getInventoryValuationReport,
  getBrandWiseInventoryReport,
  getConsolidatedCompanyReport,
  resolveUomFactorToTarget,
  resolveConversionToBaseFactor,
  listIngredientConversions,
  createIngredientConversion,
  updateIngredientConversion,
  deleteIngredientConversion,
  previewIngredientConversion,
  getInventorySetupStatus,
  activateInventoryTracking
};
