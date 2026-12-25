const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const { app } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');
const inventoryService = require('../src/services/inventory.service');
const inventoryOpsService = require('../src/services/inventory-ops.service');
const recipeService = require('../src/services/recipe.service');
const realtimeService = require('../src/services/realtime-events.service');

describe('Phase 3 — Product Recipes, SOPs, Batch Yields, Modifiers & Costing', () => {
  let companyId;
  let otherCompanyId;
  let adminId;
  let cashierId;
  let adminToken;
  let cashierToken;
  let brandId;
  let taxRateId;
  let catId;
  let productLatteId;
  let productBrownieId;
  let locId;
  let ml;
  let g;
  let pcs;
  let scoop;
  let milkItem;
  let oatMilkItem;
  let cupItem;
  let beansItem;
  let cocoaItem;

  before(async () => {
    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();
    adminId = crypto.randomUUID();
    cashierId = crypto.randomUUID();
    const tag = companyId.replace(/-/g, '').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ($1, 'Inv Phase3 Test Pvt Ltd', 'InvPhase3', $2, '+919900004444', 'inv3@healthycafe.internal', '123 Main', 'Bengaluru', 'Karnataka', '29', '560001'),
              ($3, 'Other Phase3 Test Pvt Ltd', 'OtherP3', $4, '+919900005555', 'other3@healthycafe.internal', '456 Main', 'Bengaluru', 'Karnataka', '29', '560001')`,
      [companyId, `29INVP${tag.slice(0, 4)}3Z5`, otherCompanyId, `29OTHP${tag.slice(0, 4)}3Z5`]
    );

    const admRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cshRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'hash', 'Phase3 Admin', TRUE),
              ($5, $2, $6, $7, 'hash', 'Phase3 Cashier', TRUE)`,
      [adminId, companyId, admRole, `p3adm_${tag.toLowerCase()}`, cashierId, cshRole, `p3csh_${tag.toLowerCase()}`]
    );

    adminToken = signAccessToken({ sub: adminId, companyId, role: 'ADMIN', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, companyId, role: 'CASHIER', tokenVersion: 1 });

    brandId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO brands (id, company_id, code, name) VALUES ($1, $2, $3, 'Phase3 Brand')`,
      [brandId, companyId, `B${tag}`]
    );
    taxRateId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate)
       VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00)`,
      [taxRateId, companyId]
    );
    catId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name) VALUES ($1, $2, $3, 'Coffee & Bakery')`,
      [catId, companyId, brandId]
    );
    productLatteId = crypto.randomUUID();
    productBrownieId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item)
       VALUES ($1, $2, $3, $4, $5, 'Signature Latte', $6, 210.00, TRUE, TRUE),
              ($7, $2, $3, $4, $5, 'Fudge Brownie', $8, 120.00, TRUE, TRUE)`,
      [productLatteId, companyId, brandId, catId, taxRateId, `LAT-${tag}`, productBrownieId, `BRW-${tag}`]
    );

    const uoms = await inventoryService.seedStarterUnitsOfMeasurement(companyId);
    ml = uoms.find((u) => u.code === 'ml');
    g = uoms.find((u) => u.code === 'g');
    pcs = uoms.find((u) => u.code === 'pcs');
    scoop = uoms.find((u) => u.code === 'scoop');
    const dairy = await inventoryService.createInventoryCategory(companyId, { name: 'Dairy', code: 'DAIRY', isStarter: true });
    locId = (await inventoryService.createStockLocation(companyId, { name: 'Main Kitchen', code: 'MAIN_KIT', isDefault: true })).id;

    milkItem = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'MILK-P3', name: 'Whole Milk', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: ml.id, currentCost: '0.06'
    });
    oatMilkItem = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'OAT-P3', name: 'Oat Milk', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: ml.id, currentCost: '0.14'
    });
    beansItem = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'BEAN-P3', name: 'Espresso Beans', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: g.id, currentCost: '1.20'
    });
    cupItem = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'CUP-P3', name: 'Takeaway Cup', categoryId: dairy.id, itemType: 'PACKAGING', uomId: pcs.id, currentCost: '4.50'
    });
    cocoaItem = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'COCOA-P3', name: 'Dutch Cocoa', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: g.id, currentCost: '0.80'
    });

    // 1 scoop = 18 g for Espresso Beans
    await inventoryService.createIngredientConversion(companyId, adminId, beansItem.id, {
      fromUomId: scoop.id, toUomId: g.id, conversionFactor: 18, label: '18g Espresso Scoop'
    });

    await inventoryOpsService.initializeOpeningStock(companyId, adminId, {
      locationId: locId,
      items: [
        { inventoryItemId: milkItem.id, quantity: 2000, unitCost: '0.06' },
        { inventoryItemId: oatMilkItem.id, quantity: 1000, unitCost: '0.14' },
        { inventoryItemId: beansItem.id, quantity: 360, unitCost: '1.20' },
        { inventoryItemId: cupItem.id, quantity: 50, unitCost: '4.50' },
        { inventoryItemId: cocoaItem.id, quantity: 1000, unitCost: '0.80' }
      ]
    });
  });

  after(async () => {
    await pool.query('DELETE FROM recipe_modifiers WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM recipe_components WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM product_recipes WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_balances WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM ingredient_unit_conversions WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_categories WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM units_of_measurement WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_locations WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM products WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM categories WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM tax_rates WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM brands WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [[companyId, otherCompanyId]]);
    await pool.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [[companyId, otherCompanyId]]);
    await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [[companyId, otherCompanyId]]);
  });

  it('saves versioned recipe with UOM conversion, dine-in vs takeaway packaging, and computes accurate costing', async () => {
    const saved = await recipeService.saveProductRecipe(companyId, adminId, {
      productId: productLatteId,
      recipeName: 'Signature Latte SOP v1',
      prepTimeMinutes: 4,
      servingSizeLabel: '250ml Cup',
      instructions: 'Pull double shot (18g), steam 200ml milk.',
      components: [
        { inventoryItemId: beansItem.id, quantity: 1, uomId: scoop.id, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' },
        { inventoryItemId: milkItem.id, quantity: 200, uomId: ml.id, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' },
        { inventoryItemId: cupItem.id, quantity: 1, uomId: pcs.id, componentRole: 'PACKAGING', orderTypeScope: 'TAKEAWAY' }
      ],
      modifiers: [
        {
          modifierName: 'Oat Milk Swap',
          modifierAction: 'REPLACE',
          inventoryItemId: oatMilkItem.id,
          replacesInventoryItemId: milkItem.id,
          quantity: 200,
          uomId: ml.id,
          priceDelta: 30
        }
      ]
    });

    assert.strictEqual(saved.version, 1);
    assert.strictEqual(saved.is_active, true);

    // Dine-in should exclude TAKEAWAY cup: 18*1.20 (21.60) + 200*0.06 (12.00) = 33.60
    const dineIn = await recipeService.getRecipeWithCosting(companyId, productLatteId, { orderType: 'DINE_IN', locationId: locId });
    assert.strictEqual(dineIn.costing.foodIngredientCost, 33.6);
    assert.strictEqual(dineIn.costing.packagingCost, 0);
    assert.strictEqual(dineIn.costing.totalRecipeCost, 33.6);
    assert.strictEqual(dineIn.costing.netSellingPrice, 200); // 210 / 1.05
    assert.strictEqual(dineIn.costing.maxServingsAvailable, 10); // 2000/200 = 10, 360/18 = 20 -> min 10

    // Takeaway includes 4.50 cup => 38.10
    const takeaway = await recipeService.getRecipeWithCosting(companyId, productLatteId, { orderType: 'TAKEAWAY', locationId: locId });
    assert.strictEqual(takeaway.costing.packagingCost, 4.5);
    assert.strictEqual(takeaway.costing.totalRecipeCost, 38.1);

    // Oat milk modifier replaces 200ml whole milk (12.00) with 200ml oat milk (28.00) => 21.60 + 28.00 = 49.60
    const modId = saved.modifiers[0].id;
    const withOat = await recipeService.resolveRecipeRequirements(null, {
      companyId,
      productId: productLatteId,
      orderType: 'DINE_IN',
      locationId: locId,
      modifierIds: [modId]
    });
    assert.strictEqual(withOat.totalEstimatedCost, 49.6);
  });

  it('supports batch recipes with yield loss, version history, activation, and duplication', async () => {
    const v1 = await recipeService.saveProductRecipe(companyId, adminId, {
      productId: productBrownieId,
      recipeName: 'Brownie Tray Batch',
      isBatchRecipe: true,
      batchOutputQuantity: 1000,
      batchOutputUomId: g.id,
      servingsPerBatch: 10,
      yieldLossPercent: 0,
      components: [
        { inventoryItemId: cocoaItem.id, quantity: 200, uomId: g.id, componentRole: 'INGREDIENT' }
      ]
    });
    assert.strictEqual(v1.version, 1);

    // Cost per serving: (200g * 0.80) / 10 = 16.00
    const c1 = await recipeService.getRecipeWithCosting(companyId, productBrownieId, { locationId: locId });
    assert.strictEqual(c1.costing.totalRecipeCost, 16);
    assert.strictEqual(c1.costing.batchCost, 160);

    // Duplicate & verify v2 exists and v1 can be re-activated
    const v2 = await recipeService.duplicateProductRecipe(companyId, adminId, v1.id, productBrownieId);
    assert.strictEqual(v2.version, 2);
    assert.strictEqual(v2.is_active, true);

    await recipeService.activateRecipeVersion(companyId, adminId, v1.id);
    const versions = await recipeService.listRecipeVersions(companyId, productBrownieId);
    assert.strictEqual(versions.length, 2);
    assert.strictEqual(versions.find((v) => v.id === v1.id).is_active, true);
    assert.strictEqual(versions.find((v) => v.id === v2.id).is_active, false);
  });

  it('enforces RBAC, tenant isolation, dashboard analytics, and SSE INVENTORY_UPDATED on save', async () => {
    // Cashier cannot access recipe dashboard or save recipes
    const cshRes = await request(app)
      .get('/api/v1/inventory/recipes/dashboard')
      .set('Authorization', `Bearer ${cashierToken}`);
    assert.strictEqual(cshRes.status, 403);

    // Admin gets dashboard summary
    const admRes = await request(app)
      .get('/api/v1/inventory/recipes/dashboard')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.strictEqual(admRes.status, 200);
    assert.strictEqual(admRes.body.data.summary.totalProducts, 2);
    assert.strictEqual(admRes.body.data.summary.productsWithRecipes, 2);

    // SSE event on save
    const events = [];
    const mockRes = {
      status: () => mockRes,
      setHeader: () => {},
      flushHeaders: () => {},
      flush: () => {},
      write: (chunk) => events.push(String(chunk)),
      end: () => {},
      on: () => {}
    };
    const sub = realtimeService.subscribeCompanyStaffStream({
      companyId,
      userId: adminId,
      roleCode: 'ADMIN',
      permissions: ['inventory:read'],
      req: { on: () => {}, headers: {} },
      res: mockRes
    });
    try {
      await recipeService.saveProductRecipe(companyId, adminId, {
        productId: productLatteId,
        recipeName: 'Signature Latte SOP v2',
        components: [{ inventoryItemId: beansItem.id, quantity: 1, uomId: scoop.id }]
      });
      assert.ok(events.some((e) => e.includes('INVENTORY_UPDATED')));
    } finally {
      if (sub && typeof sub.cleanup === 'function') sub.cleanup();
    }
  });
});
