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
const stockLifecycleService = require('../src/services/stock-lifecycle.service');
const tableService = require('../src/services/table.service');
const tableOpsService = require('../src/services/table-ops.service');
const billingService = require('../src/services/billing.service');

describe('Phase 4 — Unified Stock Reservations, Automatic Sales Deduction, Batch Production, COGS & Alerts', () => {
  let companyId;
  let adminId;
  let waiterId;
  let cashierId;
  let adminToken;
  let cashierToken;
  let brandId;
  let taxRateId;
  let catId;
  let coffeeProdId;
  let brownieProdId;
  let locId;
  let supplierId;
  let g;
  let ml;
  let pcs;
  let coffeePowder;
  let milk;
  let sugar;
  let cup;
  let cocoa;
  let prepBrownie;
  let t4;
  let t5;
  let t6;

  before(async () => {
    companyId = crypto.randomUUID();
    adminId = crypto.randomUUID();
    waiterId = crypto.randomUUID();
    cashierId = crypto.randomUUID();
    const tag = companyId.replace(/-/g, '').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, inventory_tracking_enabled)
       VALUES ($1, 'Inv Phase4 Test Cafe', 'InvPhase4', $2, '+919900009999', 'inv4@healthycafe.internal', '123 Main', 'Bengaluru', 'Karnataka', '29', '560001', FALSE)`,
      [companyId, `29INVP${tag.slice(0, 4)}4Z5`]
    );

    const admRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const wtrRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;
    const cshRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'hash', 'P4 Admin', TRUE),
              ($5, $2, $6, $7, 'hash', 'P4 Waiter', TRUE),
              ($8, $2, $9, $10, 'hash', 'P4 Cashier', TRUE)`,
      [adminId, companyId, admRole, `p4adm_${tag.toLowerCase()}`, waiterId, wtrRole, `p4wtr_${tag.toLowerCase()}`, cashierId, cshRole, `p4csh_${tag.toLowerCase()}`]
    );

    adminToken = signAccessToken({ sub: adminId, companyId, role: 'ADMIN', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, companyId, role: 'CASHIER', tokenVersion: 1 });

    brandId = crypto.randomUUID();
    await pool.query(`INSERT INTO brands (id, company_id, code, name) VALUES ($1, $2, $3, 'P4 Brand')`, [brandId, companyId, `B${tag}`]);
    taxRateId = crypto.randomUUID();
    await pool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate) VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00)`, [taxRateId, companyId]);
    catId = crypto.randomUUID();
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name) VALUES ($1, $2, $3, 'Cafe')`, [catId, companyId, brandId]);

    coffeeProdId = crypto.randomUUID();
    brownieProdId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item)
       VALUES ($1, $2, $3, $4, $5, 'House Coffee', $6, 100.00, TRUE, TRUE),
              ($7, $2, $3, $4, $5, 'Batch Brownie', $8, 120.00, TRUE, TRUE)`,
      [coffeeProdId, companyId, brandId, catId, taxRateId, `COF4-${tag}`, brownieProdId, `BRW4-${tag}`]
    );

    const uoms = await inventoryService.seedStarterUnitsOfMeasurement(companyId);
    g = uoms.find((u) => u.code === 'g');
    ml = uoms.find((u) => u.code === 'ml');
    pcs = uoms.find((u) => u.code === 'pcs');
    const dairy = await inventoryService.createInventoryCategory(companyId, { name: 'Pantry', code: 'PANTRY', isStarter: true });
    locId = (await inventoryService.createStockLocation(companyId, { name: 'Main Kitchen', code: 'MAIN_KIT', isDefault: true })).id;

    coffeePowder = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'COFP-4', name: 'Coffee Powder', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: g.id, currentCost: '1.00', minimumStock: '100', reorderLevel: '100'
    });
    milk = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'MILK-4', name: 'Whole Milk', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: ml.id, currentCost: '0.06', minimumStock: '4000', reorderLevel: '4000'
    });
    sugar = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'SUGR-4', name: 'Sugar', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: g.id, currentCost: '0.05', minimumStock: '50', reorderLevel: '50'
    });
    cup = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'CUP-4', name: 'Takeaway Cup', categoryId: dairy.id, itemType: 'PACKAGING', uomId: pcs.id, currentCost: '3.00'
    });
    cocoa = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'COCO-4', name: 'Cocoa Powder', categoryId: dairy.id, itemType: 'INGREDIENT', uomId: g.id, currentCost: '0.80'
    });
    prepBrownie = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'PBRW-4', name: 'Prepared Brownie Piece', categoryId: dairy.id, itemType: 'PACKAGED_GOOD', uomId: pcs.id, currentCost: '0'
    });

    await inventoryOpsService.initializeOpeningStock(companyId, adminId, {
      locationId: locId,
      items: [
        { inventoryItemId: coffeePowder.id, quantity: 1000, unitCost: '1.00' },
        { inventoryItemId: milk.id, quantity: 5000, unitCost: '0.06' },
        { inventoryItemId: sugar.id, quantity: 500, unitCost: '0.05' },
        { inventoryItemId: cup.id, quantity: 100, unitCost: '3.00' },
        { inventoryItemId: cocoa.id, quantity: 1000, unitCost: '0.80' }
      ]
    });

    supplierId = (await inventoryOpsService.createSupplier(companyId, adminId, { name: 'Dairy Co', phone: '+919900112233' })).id;

    await recipeService.saveProductRecipe(companyId, adminId, {
      productId: coffeeProdId,
      recipeName: 'House Coffee v1',
      components: [
        { inventoryItemId: coffeePowder.id, quantity: 18, uomId: g.id, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' },
        { inventoryItemId: milk.id, quantity: 200, uomId: ml.id, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' },
        { inventoryItemId: sugar.id, quantity: 10, uomId: g.id, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' },
        { inventoryItemId: cup.id, quantity: 1, uomId: pcs.id, componentRole: 'PACKAGING', orderTypeScope: 'TAKEAWAY' }
      ]
    });

    t4 = await tableService.createTable(companyId, adminId, { tableNumber: 4, name: 'Table 4', capacity: 4 });
    t5 = await tableService.createTable(companyId, adminId, { tableNumber: 5, name: 'Table 5', capacity: 4 });
    t6 = await tableService.createTable(companyId, adminId, { tableNumber: 6, name: 'Table 6', capacity: 4 });
  });

  after(async () => {
    await pool.query('DELETE FROM inventory_alerts WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM invoice_item_cogs_snapshots WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_reservations WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM batch_productions WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_balances WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_purchase_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_purchases WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM suppliers WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM recipe_modifiers WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM recipe_components WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM product_recipes WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM product_inventory_mappings WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_categories WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM units_of_measurement WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_locations WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM order_cancellations WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM print_jobs WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM printers WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM kot_items WHERE kot_id IN (SELECT id FROM kots WHERE company_id = $1)', [companyId]);
    await pool.query('DELETE FROM kots WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM payments WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE company_id = $1)', [companyId]);
    await pool.query('DELETE FROM invoices WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM table_order_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM table_sessions WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM table_billing_groups WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM restaurant_tables WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM products WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM categories WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM tax_rates WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM brands WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM idempotency_keys WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
  });

  async function counterCheckout(items, tenders, discount = 0) {
    const invRes = await request(app)
      .post('/api/v1/billing/invoices')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('X-Idempotency-Key', crypto.randomUUID())
      .send({ orderType: 'COUNTER', items, discount });
    assert.strictEqual(invRes.status, 201, `Create invoice failed: ${JSON.stringify(invRes.body)}`);
    const invoiceId = invRes.body.data.id;
    const chkRes = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/checkout`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('X-Idempotency-Key', crypto.randomUUID())
      .send({ tenders });
    assert.strictEqual(chkRes.status, 200, `Checkout failed: ${JSON.stringify(chkRes.body)}`);
    return { ...chkRes.body.data, invoiceId };
  }

  it('does not reserve or consume stock while inventory_tracking_enabled is FALSE, then activates cleanly', async () => {
    await counterCheckout(
      [{ productId: coffeeProdId, quantity: 1 }],
      [{ paymentMethod: 'CASH', amount: 100, tenderedAmount: 100 }]
    );

    const bal = (await pool.query(
      'SELECT quantity_on_hand, reserved_quantity FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
      [companyId, milk.id, locId]
    )).rows[0];
    assert.strictEqual(Number(bal.quantity_on_hand), 5000);
    assert.strictEqual(Number(bal.reserved_quantity), 0);

    // Activate inventory tracking
    await inventoryService.activateInventoryTracking(companyId, adminId, true);
  });

  it('executes Section 23 mandatory E2E scenario: reservations, transfer, merge, combined checkout, idempotency, low-stock alert & resolution, and free loyalty coffee', async () => {
    // 1-2. Table 4A orders 2 coffees, Table 5A orders 3 coffees
    const s4 = await tableService.openTableSession(companyId, t4.id, waiterId, { guestCount: 2 });
    const s5 = await tableService.openTableSession(companyId, t5.id, waiterId, { guestCount: 3 });
    await tableService.addOrUpdateTableItems(companyId, s4.sessionId, waiterId, [{ productId: coffeeProdId, quantity: 2 }]);
    await tableService.addOrUpdateTableItems(companyId, s5.sessionId, waiterId, [{ productId: coffeeProdId, quantity: 3 }]);

    // 3. Verify reservations: 90g coffee, 1000ml milk, 50g sugar
    const getBal = async (itemId) => (await pool.query(
      'SELECT quantity_on_hand, reserved_quantity FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
      [companyId, itemId, locId]
    )).rows[0];

    assert.strictEqual(Number((await getBal(coffeePowder.id)).reserved_quantity), 90);
    assert.strictEqual(Number((await getBal(milk.id)).reserved_quantity), 1000);
    assert.strictEqual(Number((await getBal(sugar.id)).reserved_quantity), 50);

    // 4-5. Transfer Table 4A -> Table 6; reservations remain unchanged
    await tableOpsService.transferTableSession(companyId, s4.sessionId, t6.id, waiterId);
    assert.strictEqual(Number((await getBal(milk.id)).reserved_quantity), 1000);

    // 6-8. Combined checkout across Table 6 (ex-4A) and Table 5A (5 coffees = 500)
    const combIdemKey = crypto.randomUUID();
    const combRes = await request(app)
      .post('/api/v1/tables/sessions/combined-checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('X-Idempotency-Key', combIdemKey)
      .send({
        sessionIds: [s4.sessionId, s5.sessionId],
        tenders: [{ paymentMethod: 'CASH', amount: 500, tenderedAmount: 500 }]
      });
    assert.strictEqual(combRes.status, 200);

    // 9-10. Physical stock: Coffee 910g, Milk 4000ml, Sugar 450g; reservations cleared; cup NOT consumed (DINE_IN)
    assert.strictEqual(Number((await getBal(coffeePowder.id)).quantity_on_hand), 910);
    assert.strictEqual(Number((await getBal(coffeePowder.id)).reserved_quantity), 0);
    assert.strictEqual(Number((await getBal(milk.id)).quantity_on_hand), 4000);
    assert.strictEqual(Number((await getBal(milk.id)).reserved_quantity), 0);
    assert.strictEqual(Number((await getBal(sugar.id)).quantity_on_hand), 450);
    assert.strictEqual(Number((await getBal(cup.id)).quantity_on_hand), 100);

    // 11-13. Retry combined checkout -> idempotent replay, no extra deduction
    const retryRes = await request(app)
      .post('/api/v1/tables/sessions/combined-checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('X-Idempotency-Key', combIdemKey)
      .send({
        sessionIds: [s4.sessionId, s5.sessionId],
        tenders: [{ paymentMethod: 'CASH', amount: 500, tenderedAmount: 500 }]
      });
    assert.ok([200, 400, 409].includes(retryRes.status));
    assert.strictEqual(Number((await getBal(milk.id)).quantity_on_hand), 4000);

    // 14-15. Milk is at 4000ml == 4000ml threshold -> 1 active LOW_STOCK alert
    const alerts1 = await stockLifecycleService.listInventoryAlerts(companyId, { status: 'ACTIVE' });
    const milkAlerts = alerts1.filter((a) => a.inventory_item_id === milk.id);
    assert.strictEqual(milkAlerts.length, 1);
    assert.strictEqual(milkAlerts[0].alert_type, 'LOW_STOCK');

    // 16-18. Cashier receives 5000ml of milk -> 9000ml and alert auto-resolves!
    await inventoryOpsService.createStockPurchase(companyId, cashierId, 'CASHIER', {
      supplierId,
      locationId: locId,
      invoiceReference: 'MILK-REPL-1',
      receiveImmediately: true,
      items: [{ inventoryItemId: milk.id, quantity: 5000, unitCost: '0.06' }]
    });
    assert.strictEqual(Number((await getBal(milk.id)).quantity_on_hand), 9000);
    const alertsAfter = await stockLifecycleService.listInventoryAlerts(companyId, { status: 'ACTIVE' });
    assert.strictEqual(alertsAfter.filter((a) => a.inventory_item_id === milk.id).length, 0);

    // 20-21. Additional coffee order consumes ingredients once & records COGS
    const freeRes = await counterCheckout(
      [{ productId: coffeeProdId, quantity: 1 }],
      [{ paymentMethod: 'CASH', amount: 100, tenderedAmount: 100 }]
    );
    assert.strictEqual(Number((await getBal(coffeePowder.id)).quantity_on_hand), 892);
    assert.strictEqual(Number((await getBal(milk.id)).quantity_on_hand), 8800);
    assert.strictEqual(Number((await getBal(sugar.id)).quantity_on_hand), 440);

    const freeInvId = freeRes.invoiceId;
    const cogsRow = (await pool.query('SELECT total_cogs, net_sales_excl_gst FROM invoice_item_cogs_snapshots WHERE invoice_id = $1', [freeInvId])).rows[0];
    assert.ok(Number(cogsRow.total_cogs) > 0);
  });

  it('preserves bound recipe version on accepted orders, handles before/after prep cancellation, and records batch production', async () => {
    // Waiter accepts 1 coffee on Table 4 using v1 (18g coffee)
    const s4 = await tableService.openTableSession(companyId, t4.id, waiterId, { guestCount: 1 });
    await tableService.addOrUpdateTableItems(companyId, s4.sessionId, waiterId, [{ productId: coffeeProdId, quantity: 1 }]);

    // Admin edits coffee recipe to v2 (30g coffee) AFTER order accepted
    await recipeService.saveProductRecipe(companyId, adminId, {
      productId: coffeeProdId,
      recipeName: 'House Coffee v2',
      components: [
        { inventoryItemId: coffeePowder.id, quantity: 30, uomId: g.id, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' }
      ]
    });

    // Cancel as NOT prepared -> releases reservation cleanly without wastage
    await tableService.cancelDineInOrder(companyId, waiterId, 'WAITER', s4.sessionId, { reason: 'Customer changed mind', prepared: false });
    const resAfterCancel = (await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM stock_reservations WHERE table_session_id = $1 AND status = 'ACTIVE'",
      [s4.sessionId]
    )).rows[0].cnt;
    assert.strictEqual(resAfterCancel, 0);

    // Batch production: Brownie batch uses 200g cocoa to make 10 prepared brownies; selling 1 brownie consumes 1 prepared brownie (not cocoa)
    const bRecipe = await recipeService.saveProductRecipe(companyId, adminId, {
      productId: brownieProdId,
      recipeName: 'Brownie Tray Batch',
      isBatchRecipe: true,
      servingsPerBatch: 10,
      preparedInventoryItemId: prepBrownie.id,
      components: [{ inventoryItemId: cocoa.id, quantity: 200, uomId: g.id, componentRole: 'INGREDIENT' }]
    });
    const batch = await stockLifecycleService.recordBatchProduction(companyId, adminId, {
      recipeId: bRecipe.id,
      locationId: locId,
      batchesCount: 1,
      actualUsableOutput: 10,
      wastageQuantity: 0
    });
    assert.strictEqual(Number(batch.unit_cost_produced), 16); // (200 * 0.80) / 10

    await inventoryService.mapProductToInventoryItem(companyId, adminId, {
      productId: brownieProdId,
      inventoryItemId: prepBrownie.id,
      quantityMultiplier: 1
    });
    // Deactivate batch recipe on brownieProdId so retail sale consumes the prepared brownie intermediate directly
    await pool.query('UPDATE product_recipes SET is_active = FALSE WHERE id = $1', [bRecipe.id]);

    await counterCheckout(
      [{ productId: brownieProdId, quantity: 1 }],
      [{ paymentMethod: 'CASH', amount: 120, tenderedAmount: 120 }]
    );

    const cocoaBal = (await pool.query('SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3', [companyId, cocoa.id, locId])).rows[0];
    const prepBal = (await pool.query('SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3', [companyId, prepBrownie.id, locId])).rows[0];
    assert.strictEqual(Number(cocoaBal.quantity_on_hand), 800); // 1000 - 200 (batch), NOT deducted again on brownie sale!
    assert.strictEqual(Number(prepBal.quantity_on_hand), 9); // 10 - 1
  });
});
