const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pool } = require('../src/config/database');
const inventoryService = require('../src/services/inventory.service');

describe('Phase 1 — Inventory Foundation, Categories, Units, Nested Conversions & Setup Wizard', () => {
  let companyId;
  let userId;

  before(async () => {
    companyId = crypto.randomUUID();
    userId = crypto.randomUUID();
    const tag = companyId.replace(/-/g, '').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ($1, 'Inv Phase1 Test Pvt Ltd', 'InvPhase1', $2, '+919900001111', 'inv1@healthycafe.internal', '123 Main', 'Bengaluru', 'Karnataka', '29', '560001')`,
      [companyId, `29INVP${tag.slice(0, 4)}1Z5`]
    );

    const roleRes = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'hash', 'Phase1 Admin', TRUE)`,
      [userId, companyId, roleRes.rows[0].id, `invp1_${tag.toLowerCase()}`]
    );
  });

  after(async () => {
    await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_balances WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM ingredient_unit_conversions WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_categories WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM units_of_measurement WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_locations WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
  });

  it('starts with inventory_tracking_enabled = FALSE and blocks premature activation', async () => {
    const status = await inventoryService.getInventorySetupStatus(companyId);
    assert.strictEqual(status.inventoryTrackingEnabled, false);
    assert.strictEqual(status.readyToActivate, false);

    await assert.rejects(
      () => inventoryService.activateInventoryTracking(companyId, userId, true),
      (err) => err.code === 'SETUP_INCOMPLETE'
    );
  });

  it('seeds starter UOMs, supports custom units, and prevents circular base-unit chains', async () => {
    const uoms = await inventoryService.seedStarterUnitsOfMeasurement(companyId);
    assert.ok(uoms.some((u) => u.code === 'g' && u.dimension === 'WEIGHT'));
    assert.ok(uoms.some((u) => u.code === 'ml' && u.dimension === 'VOLUME'));
    assert.ok(uoms.some((u) => u.code === 'pkt' && u.dimension === 'PACKAGING'));
    assert.ok(uoms.some((u) => u.code === 'scoop' && u.dimension === 'KITCHEN'));

    const custom = await inventoryService.createUnitOfMeasurement(companyId, {
      name: 'Small Packet',
      code: 'sm_pkt',
      symbol: 'sm-pkt',
      dimension: 'PACKAGING'
    });
    assert.strictEqual(custom.dimension, 'PACKAGING');

    await assert.rejects(
      () => inventoryService.updateUnitOfMeasurement(companyId, custom.id, { baseUnitId: custom.id }),
      (err) => err.code === 'CIRCULAR_CONVERSION'
    );
  });

  it('supports starter categories, custom categories, and subcategories', async () => {
    const cats = await inventoryService.seedStarterIngredientCategories(companyId);
    const dairy = cats.find((c) => c.code === 'DAIRY');
    assert.ok(dairy);

    const sub = await inventoryService.createInventoryCategory(companyId, {
      name: 'Specialty Milk',
      code: 'SPEC_MILK',
      parentId: dairy.id
    });
    assert.strictEqual(sub.parent_id, dairy.id);

    const updated = await inventoryService.updateInventoryCategory(companyId, sub.id, { isActive: false });
    assert.strictEqual(updated.is_active, false);
  });

  it('resolves nested ingredient-specific conversions and blocks incompatible cross-dimension conversions', async () => {
    const uoms = await inventoryService.listUnitsOfMeasurement(companyId);
    const cats = await inventoryService.listInventoryCategories(companyId);
    const ml = uoms.find((u) => u.code === 'ml');
    const g = uoms.find((u) => u.code === 'g');
    const smPkt = uoms.find((u) => u.code === 'sm_pkt');
    const crate = uoms.find((u) => u.code === 'crate');
    const dairy = cats.find((c) => c.code === 'DAIRY');

    const milk = await inventoryService.createInventoryItem(companyId, userId, {
      sku: 'MILK-001',
      name: 'Whole Milk',
      categoryId: dairy.id,
      itemType: 'INGREDIENT',
      uomId: ml.id,
      purchaseUomId: crate.id,
      recipeUomId: ml.id,
      currentCost: '0.06',
      minimumStock: '2000',
      reorderLevel: '3000',
      trackExpiry: true
    });
    assert.strictEqual(milk.track_expiry, true);

    // 1 small packet = 500 ml
    const pktConv = await inventoryService.createIngredientConversion(companyId, userId, milk.id, {
      fromUomId: smPkt.id,
      toUomId: ml.id,
      conversionFactor: 500,
      label: 'Small Packet (500ml)'
    });
    assert.strictEqual(Number(pktConv.resolved_base_factor), 500);

    // 1 crate = 20 small packets = 10,000 ml
    const crateConv = await inventoryService.createIngredientConversion(companyId, userId, milk.id, {
      fromUomId: crate.id,
      toConversionId: pktConv.id,
      conversionFactor: 20,
      label: 'Crate (20 Small Packets)',
      isPurchaseDefault: true
    });
    assert.strictEqual(Number(crateConv.resolved_base_factor), 10000);

    const preview = await inventoryService.previewIngredientConversion(companyId, milk.id, {
      quantity: 2,
      conversionId: crateConv.id
    });
    assert.strictEqual(Number(preview.baseQuantity), 20000);
    assert.strictEqual(preview.baseUomCode, 'ml');

    // Cross-dimension g -> ml without explicit conversion must reject
    await assert.rejects(
      () => inventoryService.previewIngredientConversion(companyId, milk.id, {
        quantity: 100,
        fromUomId: g.id
      }),
      (err) => err.code === 'INCOMPATIBLE_CONVERSION'
    );
  });

  it('activates inventory tracking once required setup steps are completed', async () => {
    const itemsRes = await inventoryService.listInventoryItems(companyId);
    const milk = itemsRes.items.find((i) => i.sku === 'MILK-001');
    await inventoryService.setOpeningStock(companyId, userId, {
      inventoryItemId: milk.id,
      quantity: 5000,
      unitCost: 0.06,
      notes: 'Phase 1 opening stock for activation gate'
    });

    const status = await inventoryService.getInventorySetupStatus(companyId);
    assert.strictEqual(status.readyToActivate, true);

    const activated = await inventoryService.activateInventoryTracking(companyId, userId, true);
    assert.strictEqual(activated.inventory_tracking_enabled, true);
    assert.ok(activated.inventory_activated_at);
  });
});
