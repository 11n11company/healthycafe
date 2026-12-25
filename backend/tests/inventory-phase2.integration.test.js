const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const { app } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');
const inventoryService = require('../src/services/inventory.service');
const inventoryOpsService = require('../src/services/inventory-ops.service');
const realtimeService = require('../src/services/realtime-events.service');

describe('Phase 2 — Suppliers, Opening Stock, Purchases, Partial Receipts, Counts, Wastage & Cashier Ops', () => {
  let companyId;
  let adminId;
  let cashierId;
  let adminToken;
  let cashierToken;
  let loc1;
  let loc2;
  let milk;
  let ml;
  let pkt;
  let supplier;

  before(async () => {
    companyId = crypto.randomUUID();
    adminId = crypto.randomUUID();
    cashierId = crypto.randomUUID();
    const tag = companyId.replace(/-/g, '').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ($1, 'Inv Phase2 Test Pvt Ltd', 'InvPhase2', $2, '+919900002222', 'inv2@healthycafe.internal', '456 Main', 'Bengaluru', 'Karnataka', '29', '560001')`,
      [companyId, `29INVP${tag.slice(0, 4)}2Z5`]
    );

    const adminRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cashierRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES
         ($1, $3, $4, $6, 'hash', 'Phase2 Admin', TRUE),
         ($2, $3, $5, $7, 'hash', 'Phase2 Cashier', TRUE)`,
      [adminId, cashierId, companyId, adminRole, cashierRole, `p2adm_${tag.toLowerCase()}`, `p2csh_${tag.toLowerCase()}`]
    );

    adminToken = signAccessToken({ sub: adminId, companyId, role: 'ADMIN', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, companyId, role: 'CASHIER', tokenVersion: 1 });

    const uoms = await inventoryService.seedStarterUnitsOfMeasurement(companyId);
    ml = uoms.find((u) => u.code === 'ml');
    pkt = uoms.find((u) => u.code === 'pkt');

    const cats = await inventoryService.seedStarterIngredientCategories(companyId);
    const dairy = cats.find((c) => c.code === 'DAIRY');

    loc1 = await inventoryService.createStockLocation(companyId, { name: 'Main Kitchen', code: 'MAIN_KIT', isDefault: true });
    loc2 = await inventoryService.createStockLocation(companyId, { name: 'Express Kiosk', code: 'EXP_KIOSK', isDefault: false });

    milk = await inventoryService.createInventoryItem(companyId, adminId, {
      sku: 'MILK-P2',
      name: 'Fresh Milk',
      categoryId: dairy.id,
      itemType: 'INGREDIENT',
      uomId: ml.id,
      currentCost: '0.06',
      minimumStock: '4000',
      reorderLevel: '4000'
    });

    // 1 packet = 500 ml
    await inventoryService.createIngredientConversion(companyId, adminId, milk.id, {
      fromUomId: pkt.id,
      toUomId: ml.id,
      conversionFactor: 500,
      label: '500ml Packet'
    });
  });

  after(async () => {
    await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_balances WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_count_lines WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_count_sessions WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_adjustment_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_adjustments WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM supplier_payments WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_purchase_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_purchases WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM supplier_ingredients WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM suppliers WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM ingredient_unit_conversions WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_items WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM inventory_categories WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM units_of_measurement WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM stock_locations WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]);
    await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
  });

  it('initializes opening stock with custom conversions, blocks duplicates, and flags missing cost', async () => {
    const res = await inventoryOpsService.initializeOpeningStock(companyId, adminId, {
      locationId: loc1.id,
      items: [{ inventoryItemId: milk.id, quantity: 6, uomId: pkt.id }] // 6 pkts = 3000 ml, no cost
    });
    assert.strictEqual(Number(res.entries[0].quantity), 3000);
    assert.strictEqual(res.entries[0].cost_missing, true);

    await assert.rejects(
      () => inventoryOpsService.initializeOpeningStock(companyId, adminId, {
        locationId: loc1.id,
        items: [{ inventoryItemId: milk.id, quantity: 2, uomId: pkt.id }]
      }),
      (err) => err.code === 'DUPLICATE_OPENING_STOCK'
    );
  });

  it('enforces RBAC: cashier cannot create suppliers or initialize opening stock', async () => {
    const rSup = await request(app)
      .post('/api/v1/inventory/suppliers')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ name: 'Unauthorized Dairy' });
    assert.strictEqual(rSup.status, 403);

    const rOpen = await request(app)
      .post('/api/v1/inventory/opening-stock/initialize')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ items: [{ inventoryItemId: milk.id, quantity: 1 }] });
    assert.strictEqual(rOpen.status, 403);
  });

  it('creates supplier, supports ordered -> partial -> full receiving, prevents duplicate invoice refs, and records decoupled payments', async () => {
    supplier = await inventoryOpsService.createSupplier(companyId, adminId, {
      name: 'Nandini Dairy Co',
      code: 'NANDINI',
      contactPerson: 'Ramesh',
      phone: '9880011223'
    });

    // Order 10 packets (5000 ml) — stock must NOT increase yet
    const po = await inventoryOpsService.createStockPurchase(companyId, adminId, 'ADMIN', {
      supplierId: supplier.id,
      locationId: loc1.id,
      invoiceReference: 'INV-ND-100',
      status: 'ORDERED',
      idempotencyKey: 'idem-po-100',
      items: [{ inventoryItemId: milk.id, quantity: 10, uomId: pkt.id, unitCost: 30 }]
    });
    assert.strictEqual(po.status, 'ORDERED');

    let dash = await inventoryOpsService.getOutletInventoryDashboard(companyId, { locationId: loc1.id });
    assert.strictEqual(Number(dash.items[0].quantity_on_hand), 3000);
    assert.strictEqual(dash.items[0].stock_status, 'LOW_STOCK'); // 3000 <= 4000 threshold

    // Duplicate supplier invoice reference rejected
    await assert.rejects(
      () => inventoryOpsService.createStockPurchase(companyId, adminId, 'ADMIN', {
        supplierId: supplier.id,
        locationId: loc1.id,
        invoiceReference: 'inv-nd-100',
        status: 'RECEIVED',
        items: [{ inventoryItemId: milk.id, quantity: 2, uomId: pkt.id, unitCost: 30 }]
      }),
      (err) => err.code === 'DUPLICATE_PURCHASE_INVOICE'
    );

    // Partial receive: 4 packets = 2000 ml -> balance becomes 5000 ml (NORMAL, alert resolved!)
    const partial = await inventoryOpsService.receivePurchaseOrder(companyId, cashierId, po.id, {
      items: [{ purchaseItemId: po.items[0].id, receiveQuantity: 4 }]
    });
    assert.strictEqual(partial.status, 'PARTIAL');

    dash = await inventoryOpsService.getOutletInventoryDashboard(companyId, { locationId: loc1.id });
    assert.strictEqual(Number(dash.items[0].quantity_on_hand), 5000);
    assert.strictEqual(dash.items[0].stock_status, 'NORMAL');

    // Receive remaining 6 packets = 3000 ml -> balance becomes 8000 ml
    const full = await inventoryOpsService.receivePurchaseOrder(companyId, cashierId, po.id, {});
    assert.strictEqual(full.status, 'RECEIVED');

    // Decoupled supplier payment
    await inventoryOpsService.recordSupplierPayment(companyId, adminId, supplier.id, {
      purchaseId: po.id,
      amount: 100,
      paymentMethod: 'UPI',
      referenceNumber: 'UTR-1'
    });
    const supDetail = await inventoryOpsService.getSupplierById(companyId, supplier.id);
    assert.strictEqual(Number(supDetail.total_purchased), 300);
    assert.strictEqual(Number(supDetail.total_paid), 100);
    assert.strictEqual(Number(supDetail.outstanding_balance), 200);
  });

  it('requires admin approval for cashier physical stock count discrepancies and sensitive adjustments, while allowing immediate wastage', async () => {
    // Cashier submits physical count: actual 7500 ml vs expected 8000 ml
    const countSess = await inventoryOpsService.submitStockCount(companyId, cashierId, 'CASHIER', {
      locationId: loc1.id,
      countType: 'DAILY',
      lines: [{ inventoryItemId: milk.id, countedQuantity: 7500, reason: 'Evening dipstick check' }]
    });
    assert.strictEqual(countSess.approval_status, 'PENDING_APPROVAL');

    // Cashier cannot approve own count
    const rRev = await request(app)
      .post(`/api/v1/inventory/stock-counts/${countSess.id}/review`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ decision: 'APPROVE' });
    assert.strictEqual(rRev.status, 403);

    // Admin approves -> balance updates to 7500 ml
    const approved = await inventoryOpsService.reviewStockCountSession(companyId, adminId, countSess.id, { decision: 'APPROVE' });
    assert.strictEqual(approved.approval_status, 'APPROVED');

    // Cashier records 500 ml wastage (immediate) -> balance updates to 7000 ml
    const waste = await inventoryOpsService.submitWastageOrAdjustment(companyId, cashierId, 'CASHIER', {
      locationId: loc1.id,
      adjustmentType: 'WASTAGE',
      reason: 'Spilled milk pitcher',
      items: [{ inventoryItemId: milk.id, quantity: 1, uomId: pkt.id }]
    });
    assert.strictEqual(waste.approval_status, 'APPROVED');

    // Cashier submits INCREASE adjustment -> PENDING_APPROVAL until admin approves
    const adj = await inventoryOpsService.submitWastageOrAdjustment(companyId, cashierId, 'CASHIER', {
      locationId: loc1.id,
      adjustmentType: 'INCREASE',
      reason: 'Found extra packet',
      items: [{ inventoryItemId: milk.id, quantity: 1, uomId: pkt.id }]
    });
    assert.strictEqual(adj.approval_status, 'PENDING_APPROVAL');

    await inventoryOpsService.reviewStockAdjustment(companyId, adminId, adj.id, { decision: 'APPROVE' });

    const dash = await inventoryOpsService.getOutletInventoryDashboard(companyId, { locationId: loc1.id });
    assert.strictEqual(Number(dash.items[0].quantity_on_hand), 7500);
  });

  it('maintains outlet isolation, handles concurrent movements, and masks sensitive costs from cashier context', async () => {
    // Concurrent wastage calls on loc1
    await Promise.all([
      inventoryOpsService.submitWastageOrAdjustment(companyId, cashierId, 'CASHIER', {
        locationId: loc1.id, adjustmentType: 'WASTAGE', reason: 'Spill A',
        items: [{ inventoryItemId: milk.id, quantity: 100 }]
      }),
      inventoryOpsService.submitWastageOrAdjustment(companyId, cashierId, 'CASHIER', {
        locationId: loc1.id, adjustmentType: 'WASTAGE', reason: 'Spill B',
        items: [{ inventoryItemId: milk.id, quantity: 200 }]
      })
    ]);

    const dashLoc1 = await inventoryOpsService.getOutletInventoryDashboard(companyId, { locationId: loc1.id });
    const dashLoc2 = await inventoryOpsService.getOutletInventoryDashboard(companyId, { locationId: loc2.id });
    assert.strictEqual(Number(dashLoc1.items[0].quantity_on_hand), 7200);
    assert.strictEqual(Number(dashLoc2.items[0].quantity_on_hand), 0);

    const cashierRes = await request(app)
      .get('/api/v1/inventory/cashier/context')
      .set('Authorization', `Bearer ${cashierToken}`);
    assert.strictEqual(cashierRes.status, 200);
    assert.strictEqual(cashierRes.body.data.items[0].current_cost, undefined);
    assert.strictEqual(cashierRes.body.data.items[0].valuation_amount, undefined);
  });

  it('publishes SSE inventory domain events only after commit', async () => {
    const events = [];
    const mockRes = {
      status: () => mockRes,
      setHeader: () => {},
      flushHeaders: () => {},
      flush: () => {},
      writeHead: () => {},
      write: (chunk) => { events.push(String(chunk)); },
      end: () => {},
      on: () => {}
    };
    const mockReq = { on: () => {}, headers: {} };
    const sub = realtimeService.subscribeCompanyStaffStream({
      companyId,
      userId: adminId,
      roleCode: 'ADMIN',
      permissions: ['inventory:read'],
      req: mockReq,
      res: mockRes
    });

    try {
      await inventoryOpsService.submitWastageOrAdjustment(companyId, cashierId, 'CASHIER', {
        locationId: loc1.id,
        adjustmentType: 'WASTAGE',
        reason: 'SSE test spill',
        items: [{ inventoryItemId: milk.id, quantity: 50 }]
      });

      assert.ok(
        events.some((e) => e.includes('INVENTORY_UPDATED')),
        `Expected INVENTORY_UPDATED in SSE events, got: ${JSON.stringify(events)}`
      );
    } finally {
      if (sub && typeof sub.cleanup === 'function') sub.cleanup();
    }
  });
});
