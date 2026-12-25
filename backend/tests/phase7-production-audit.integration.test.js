const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const fs = require('fs');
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
const expenseService = require('../src/services/expense.service');
const billingService = require('../src/services/billing.service');
const { savePrivateAttachment, readPrivateAttachment } = require('../src/services/storage.service');

describe('Phase 7 — Production Audit: Full Operating Day E2E, Shortage Policies, Historical Ledger Valuation, R2 Private Bucket & Performance', () => {
  let companyId;
  let adminId;
  let cashierId;
  let waiterId;
  let adminToken;
  let cashierToken;
  let waiterToken;

  let brandId;
  let taxRateId;
  let prodCatId;
  let coffeeId;
  let locId;
  let gId;
  let beansId;
  let supId;
  let t1;
  let t2;
  let t3;
  let expCatId;

  before(async () => {
    companyId = crypto.randomUUID();
    adminId = crypto.randomUUID();
    cashierId = crypto.randomUUID();
    waiterId = crypto.randomUUID();
    const tag = companyId.replace(/-/g, '').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, inventory_tracking_enabled)
       VALUES ($1, 'Phase7 Audit Cafe', 'P7Cafe', $2, '+919900007777', 'p7@healthycafe.internal', '123 Main', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)`,
      [companyId, `29P7AU${tag.slice(0, 4)}1Z5`]
    );

    const admRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cshRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    const wtrRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'hash', 'P7 Admin', TRUE),
              ($5, $2, $6, $7, 'hash', 'P7 Cashier', TRUE),
              ($8, $2, $9, $10, 'hash', 'P7 Waiter', TRUE)`,
      [adminId, companyId, admRole, `p7a_${tag.toLowerCase()}`, cashierId, cshRole, `p7c_${tag.toLowerCase()}`, waiterId, wtrRole, `p7w_${tag.toLowerCase()}`]
    );

    adminToken = signAccessToken({ sub: adminId, companyId, role: 'ADMIN', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, companyId, role: 'CASHIER', tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterId, companyId, role: 'WAITER', tokenVersion: 1 });

    brandId = crypto.randomUUID();
    await pool.query(`INSERT INTO brands (id, company_id, code, name) VALUES ($1, $2, $3, 'P7 Brand')`, [brandId, companyId, `P7${tag}`]);
    taxRateId = crypto.randomUUID();
    await pool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate) VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00)`, [taxRateId, companyId]);
    prodCatId = crypto.randomUUID();
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name) VALUES ($1, $2, $3, 'Beverages')`, [prodCatId, companyId, brandId]);

    coffeeId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_active, is_tax_inclusive, is_kitchen_item)
       VALUES ($1, $2, $3, $4, $5, 'Filter Coffee', $6, 100.00, TRUE, FALSE, TRUE)`,
      [coffeeId, companyId, brandId, prodCatId, taxRateId, `FC-${tag}`]
    );

    locId = crypto.randomUUID();
    await pool.query(`INSERT INTO stock_locations (id, company_id, name, code, is_default, is_active) VALUES ($1, $2, 'Main Cafe', 'MAIN', TRUE, TRUE)`, [locId, companyId]);

    const uoms = await inventoryService.seedStarterUnitsOfMeasurement(companyId);
    gId = uoms.find((u) => u.code === 'g').id;

    beansId = (await inventoryService.createInventoryItem(companyId, adminId, {
      name: 'Coffee Beans', sku: `BNS-${tag}`, itemType: 'INGREDIENT', uomId: gId, currentCost: 1.00, minimumStock: '50', reorderLevel: '50'
    })).id;

    await recipeService.saveProductRecipe(companyId, adminId, {
      productId: coffeeId,
      yieldQuantity: 1,
      components: [{ inventoryItemId: beansId, quantity: 20, uomId: gId, componentRole: 'INGREDIENT' }]
    });

    supId = (await inventoryOpsService.createSupplier(companyId, adminId, { name: 'P7 Roasters' })).id;

    await inventoryOpsService.initializeOpeningStock(companyId, adminId, {
      locationId: locId,
      items: [{ inventoryItemId: beansId, quantity: 100, uomId: gId, unitCost: '1.00' }]
    });

    t1 = (await tableService.createTable(companyId, adminId, { tableNumber: 71, tableName: 'Table 71', capacity: 4 })).id;
    t2 = (await tableService.createTable(companyId, adminId, { tableNumber: 72, tableName: 'Table 72', capacity: 4 })).id;
    t3 = (await tableService.createTable(companyId, adminId, { tableNumber: 73, tableName: 'Table 73', capacity: 4 })).id;

    expCatId = (await expenseService.createExpenseCategory(companyId, adminId, {
      name: 'Daily Ops', code: `OPS_${tag}`, expenseClass: 'OPERATING', cashierAllowed: true
    })).id;
  });

  after(async () => {
    await pool.query('DELETE FROM inventory_alerts WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM stock_reservations WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM invoice_item_cogs_snapshots WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM cash_drawer_movements WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM expense_payments WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM expense_history WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM expenses WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM expense_categories WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM stock_balances WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM supplier_payments WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM stock_purchase_items WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM stock_purchases WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM suppliers WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM recipe_components WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM product_recipes WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM inventory_items WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM units_of_measurement WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM kot_items WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM kots WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM table_order_items WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM table_sessions WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM restaurant_tables WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM invoice_items WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM invoices WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM cashier_shifts WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM stock_locations WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM products WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM categories WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM tax_rates WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM brands WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM companies WHERE id = $1', [companyId]).catch(() => {});
  });

  it('Full Operating Day E2E: Opening -> BLOCK_ORDER Shortage -> Table Transfer & Merge -> Checkout -> Expenses -> Shift Close -> Historical Valuation & P&L', async () => {
    // 1. Open cashier shift with ₹1,000 float
    const sh = await billingService.openCashierShift({ companyId, cashierId, openingFloat: '1000.00' });

    // 2. Test BLOCK_ORDER shortage policy (100g available, ordering 6 coffees = 120g must fail!)
    await stockLifecycleService.updateStockShortagePolicy(companyId, adminId, { policy: 'BLOCK_ORDER' });
    const s1 = await tableService.openTableSession(companyId, t1, waiterId, { guestCount: 2 });
    await assert.rejects(
      () => tableService.addOrUpdateTableItems(companyId, s1.sessionId, waiterId, [{ productId: coffeeId, quantity: 6 }]),
      (err) => err.code === 'INSUFFICIENT_STOCK' || err.statusCode === 409
    );

    // 3. Switch to WARNING_ONLY and order 3 coffees (60g reserved, 40g available -> LOW_STOCK alert!)
    await stockLifecycleService.updateStockShortagePolicy(companyId, adminId, { policy: 'WARNING_ONLY' });
    await tableService.addOrUpdateTableItems(companyId, s1.sessionId, waiterId, [{ productId: coffeeId, quantity: 3 }]);
    const alerts1 = await stockLifecycleService.listInventoryAlerts(companyId, { status: 'ACTIVE' });
    assert.equal(alerts1.length, 1);

    // 4. Transfer Table 71 -> Table 72 and merge Table 73 into the group
    await tableOpsService.transferTableSession(companyId, s1.sessionId, t2, waiterId);
    const xferRow = await pool.query('SELECT table_id FROM table_sessions WHERE id = $1', [s1.sessionId]);
    assert.equal(xferRow.rows[0].table_id, t2);
    const s3 = await tableService.openTableSession(companyId, t3, waiterId, { guestCount: 2 });
    await tableOpsService.mergeTableSessions(companyId, s1.sessionId, [s3.sessionId], cashierId);

    // 5. Settle via Cashier checkout (₹300 + ₹15 GST = ₹315.00 Cash)
    await tableService.checkoutTableSession(companyId, s1.sessionId, cashierId, {
      tenders: [{ paymentMethod: 'CASH', amount: 315.00, tenderedAmount: 315.00 }],
      idempotencyKey: `p7-chk-${Date.now()}`
    });

    // Verify beans physical stock = 100 - 60 = 40g (deducted once!)
    const bal = await pool.query('SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2', [companyId, beansId]);
    assert.equal(Number(bal.rows[0].quantity_on_hand), 40);

    // 6. Replenish 100g beans -> LOW_STOCK alert auto-resolves!
    await inventoryOpsService.createStockPurchase(companyId, cashierId, 'CASHIER', {
      supplierId: supId, locationId: locId, receiveImmediately: true,
      items: [{ inventoryItemId: beansId, quantity: 100, uomId: gId, unitCost: 1.00 }]
    });
    const alerts2 = await stockLifecycleService.listInventoryAlerts(companyId, { status: 'ACTIVE' });
    assert.equal(alerts2.length, 0);

    // 7. Cashier records ₹100 drawer expense -> Expected cash = 1000 + 315 - 100 = 1215.00
    await expenseService.createExpense(companyId, cashierId, 'CASHIER', {
      categoryId: expCatId, locationId: locId, description: 'Ice cubes', amount: 100,
      paymentAmount: 100, paymentMethod: 'CASH', paymentSource: 'POS_CASH_DRAWER', shiftId: sh.shift.id
    });
    const closed = await billingService.closeCashierShift({ companyId, cashierId, shiftId: sh.shift.id, actualCash: '1215.00' });
    assert.equal(closed.shift.expected_cash, '1215.00');
    assert.equal(closed.shift.variance, '0.00');

    // 8. Verify P&L and Historical Inventory Valuation at date boundaries
    const pnl = await request(app).get('/api/v1/reports/profitability?preset=today').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(pnl.status, 200);
    assert.equal(pnl.body.data.summary.netRevenueExclTax, '300.00');
    assert.equal(pnl.body.data.summary.cogsTotal, '60.00');
    assert.equal(pnl.body.data.summary.operatingExpensesTotal, '100.00');
    assert.equal(pnl.body.data.summary.estimatedOperatingProfit, '140.00');

    const invFin = await request(app).get('/api/v1/reports/inventory-financial?preset=today').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(invFin.status, 200);
    assert.equal(invFin.body.data.summary.closingValuationAtEnd, '140.00');
  });

  it('Receipt Storage R2 Private Bucket Adapter & Security + Performance Latency Benchmark', async () => {
    // 1. Test R2 private bucket isolation via mock R2 client
    const sent = [];
    const mockR2 = {
      async send(cmd) {
        sent.push(cmd.input);
        if (cmd.constructor.name === 'GetObjectCommand') {
          return {
            ContentType: 'application/pdf',
            Body: (async function* () { yield Buffer.from('%PDF-PRIVATE-TEST'); })()
          };
        }
        return {};
      }
    };
    const r2Cfg = {
      driver: 'r2',
      r2: { accountId: 'acc', accessKeyId: 'ak', secretAccessKey: 'sk', mediaBucket: 'pub-bucket', privateBucket: 'priv-bucket' }
    };
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-p7-priv-'));
    try {
      await savePrivateAttachment({
        buffer: Buffer.from('%PDF-PRIVATE-TEST'),
        companyId,
        fileName: '../../evil.pdf',
        contentType: 'application/pdf',
        localRoot: tmpRoot,
        storageConfig: r2Cfg,
        r2Client: mockR2
      });
      assert.equal(sent[0].Bucket, 'priv-bucket');
      assert.equal(sent[0].Key, `expense-attachments/${companyId}/evil.pdf`);
      assert.equal(sent[0].CacheControl, 'private, no-store');

      const readRes = await readPrivateAttachment({
        companyId,
        fileName: 'evil.pdf',
        localRoot: tmpRoot,
        storageConfig: r2Cfg,
        r2Client: mockR2
      });
      assert.equal(readRes.buffer.toString(), '%PDF-PRIVATE-TEST');
      assert.equal(sent[1].Bucket, 'priv-bucket');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 2. Performance benchmark: 5 sequential/concurrent report reads < 500ms p95
    const times = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r = await request(app).get('/api/v1/reports/profitability?preset=today').set('Authorization', `Bearer ${adminToken}`);
      assert.equal(r.status, 200);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
    assert.ok(p95 < 500, `Expected p95 < 500ms, got ${p95.toFixed(1)}ms`);
  });
});
