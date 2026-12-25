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
const expenseService = require('../src/services/expense.service');
const billingService = require('../src/services/billing.service');

describe('Phase 6 — Integrated Financial Reporting, Historical COGS, P&L, Loyalty, Cash Movements & Security', () => {
  let companyA;
  let companyB;
  let adminA;
  let cashierA;
  let waiterA;
  let adminB;
  let adminAToken;
  let cashierAToken;
  let waiterAToken;
  let adminBToken;

  let brandId;
  let taxRateId;
  let prodCatId;
  let latteId;
  let cookieId;
  let locId;
  let gId;
  let milkIngId;
  let expCatId;
  let supId;
  let invAId;
  let invItemAId;
  let expAId;

  before(async () => {
    companyA = crypto.randomUUID();
    companyB = crypto.randomUUID();
    adminA = crypto.randomUUID();
    cashierA = crypto.randomUUID();
    waiterA = crypto.randomUUID();
    adminB = crypto.randomUUID();
    const tagA = companyA.replace(/-/g, '').slice(0, 6).toUpperCase();
    const tagB = companyB.replace(/-/g, '').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, inventory_tracking_enabled)
       VALUES ($1, 'Fin Phase6 Cafe A', 'Fin6A', $2, '+919900006661', 'fin6a@healthycafe.internal', '123 Main', 'Bengaluru', 'Karnataka', '29', '560001', TRUE),
              ($3, 'Fin Phase6 Cafe B', 'Fin6B', $4, '+919900006662', 'fin6b@healthycafe.internal', '456 Main', 'Bengaluru', 'Karnataka', '29', '560001', FALSE)`,
      [companyA, `29FINA${tagA.slice(0, 4)}1Z5`, companyB, `29FINB${tagB.slice(0, 4)}1Z5`]
    );

    const admRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cshRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    const wtrRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'hash', 'F6 Admin A', TRUE),
              ($5, $2, $6, $7, 'hash', 'F6 Cashier A', TRUE),
              ($8, $2, $9, $10, 'hash', 'F6 Waiter A', TRUE),
              ($11, $12, $3, $13, 'hash', 'F6 Admin B', TRUE)`,
      [
        adminA, companyA, admRole, `f6adm_a_${tagA.toLowerCase()}`,
        cashierA, cshRole, `f6csh_a_${tagA.toLowerCase()}`,
        waiterA, wtrRole, `f6wtr_a_${tagA.toLowerCase()}`,
        adminB, companyB, `f6adm_b_${tagB.toLowerCase()}`
      ]
    );

    adminAToken = signAccessToken({ sub: adminA, companyId: companyA, role: 'ADMIN', tokenVersion: 1 });
    cashierAToken = signAccessToken({ sub: cashierA, companyId: companyA, role: 'CASHIER', tokenVersion: 1 });
    waiterAToken = signAccessToken({ sub: waiterA, companyId: companyA, role: 'WAITER', tokenVersion: 1 });
    adminBToken = signAccessToken({ sub: adminB, companyId: companyB, role: 'ADMIN', tokenVersion: 1 });

    brandId = crypto.randomUUID();
    await pool.query(`INSERT INTO brands (id, company_id, code, name) VALUES ($1, $2, $3, 'F6 Brand')`, [brandId, companyA, `F6${tagA}`]);
    taxRateId = crypto.randomUUID();
    await pool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate) VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00)`, [taxRateId, companyA]);
    prodCatId = crypto.randomUUID();
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name) VALUES ($1, $2, $3, 'Beverages')`, [prodCatId, companyA, brandId]);

    latteId = crypto.randomUUID();
    cookieId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_active, is_tax_inclusive)
       VALUES ($1, $2, $3, $4, $5, 'Signature Latte', $7, 250.00, TRUE, FALSE),
              ($6, $2, $3, $4, $5, 'Butter Cookie', $8, 100.00, TRUE, FALSE)`,
      [latteId, companyA, brandId, prodCatId, taxRateId, cookieId, `LAT-${tagA}`, `CKI-${tagA}`]
    );

    locId = crypto.randomUUID();
    await pool.query(`INSERT INTO stock_locations (id, company_id, name, code, is_default, is_active) VALUES ($1, $2, 'Main Cafe', 'MAIN', TRUE, TRUE)`, [locId, companyA]);

    const uoms = await inventoryService.seedStarterUnitsOfMeasurement(companyA);
    gId = uoms.find((u) => u.code === 'g').id;
    milkIngId = (await inventoryService.createInventoryItem(companyA, adminA, {
      name: 'Organic Milk Mix', sku: `MLK-${tagA}`, itemType: 'INGREDIENT', uomId: gId, currentCost: 0.40
    })).id;

    await recipeService.saveProductRecipe(companyA, adminA, {
      productId: latteId,
      yieldQuantity: 1,
      components: [{ inventoryItemId: milkIngId, quantity: 200, uomId: gId, componentRole: 'INGREDIENT' }]
    });

    const expCat = await expenseService.createExpenseCategory(companyA, adminA, {
      name: 'Utilities', code: `UTIL_${tagA}`, expenseClass: 'UTILITY', cashierAllowed: true
    });
    expCatId = expCat.id;

    const sup = await inventoryOpsService.createSupplier(companyA, adminA, { name: 'F6 Dairy Supplier' });
    supId = sup.id;
  });

  after(async () => {
    await pool.query('DELETE FROM cash_drawer_movements WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expense_payments WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expense_history WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expenses WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expense_categories WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM invoice_item_cogs_snapshots WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM stock_movement_ledger WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM stock_balances WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM supplier_payments WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM stock_purchase_items WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM stock_purchases WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM suppliers WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM recipe_components WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM product_recipes WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM inventory_items WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM units_of_measurement WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM gst_credit_notes WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM invoice_items WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM invoices WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM cashier_shifts WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM stock_locations WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM products WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM categories WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM tax_rates WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM brands WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM audit_logs WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM users WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM companies WHERE id IN ($1, $2)', [companyA, companyB]).catch(() => {});
  });

  it('Section 21 Mandatory Acceptance: ₹25,000 net sales, ₹8,000 COGS, ₹4,000 expenses, ₹500 wastage, ₹10,000 purchases -> ₹17,000 GP (68%) & ₹12,500 Operating Profit (50%) + partial payment & recipe change invariance', async () => {
    // 1. Inventory purchase ₹10,000 (must NOT be deducted from Operating Profit!)
    await inventoryOpsService.createStockPurchase(companyA, adminA, 'ADMIN', {
      supplierId: supId,
      locationId: locId,
      receiveImmediately: true,
      items: [{ inventoryItemId: milkIngId, quantity: 25000, uomId: gId, unitCost: 0.40 }]
    });

    // 2. Settled Invoice: Net sales excl GST = ₹25,000, GST = ₹1,250, Grand total = ₹26,250
    invAId = crypto.randomUUID();
    invItemAId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO invoices (
         id, company_id, cashier_id, invoice_number, financial_year, counter_code,
         company_legal_name_snapshot, company_gstin_snapshot, company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
         subtotal_gross, total_discount_amount, total_taxable_amount,
         total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
         grand_total, payment_status, order_type
       ) VALUES (
         $1, $2, $3, 'INV-F6-001', '2026-27', 'C1',
         'Fin Phase6 Cafe A', '29FINA00001Z5', '123 Main, Bengaluru', '29', 'F6 Cashier A',
         25000.00, 0.00, 25000.00,
         625.00, 625.00, 0.00, 0.00,
         26250.00, 'PAID', 'DINE_IN'
       )`,
      [invAId, companyA, cashierA]
    );
    await pool.query(
      `INSERT INTO invoice_items (
         id, invoice_id, company_id, brand_id, product_id,
         brand_name_snapshot, brand_code_snapshot, item_name_snapshot, hsn_sac_code_snapshot, is_kitchen_item_snapshot,
         quantity, unit_price, gross_amount, discount_amount, taxable_value,
         tax_rate_percentage, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount, line_total
       ) VALUES (
         $1, $2, $3, $4, $5,
         'F6 Brand', 'F6B', 'Signature Latte', '996331', TRUE,
         100, 250.00, 25000.00, 0.00, 25000.00,
         5.00, 2.50, 625.00, 2.50, 625.00, 0.00, 0.00, 26250.00
       )`,
      [invItemAId, invAId, companyA, brandId, latteId]
    );
    await pool.query(
      `INSERT INTO invoice_item_cogs_snapshots (
         company_id, invoice_id, invoice_item_id, product_id, location_id, recipe_version,
         quantity_sold, gross_amount, discount_allocated, net_sales_excl_gst,
         ingredient_cost, packaging_cost, total_cogs, cost_incomplete
       ) VALUES ($1, $2, $3, $4, $5, 1, 100, 25000, 0, 25000, 7500, 500, 8000, FALSE)`,
      [companyA, invAId, invItemAId, latteId, locId]
    );

    // 3. Approved operating expense ₹4,000 (unpaid initially)
    const exp = await expenseService.createExpense(companyA, adminA, 'ADMIN', {
      categoryId: expCatId,
      locationId: locId,
      description: 'Electricity & Water Bill',
      amount: 4000
    });
    expAId = exp.id;

    // 4. Additional wastage ₹500
    await pool.query(
      `INSERT INTO stock_movement_ledger (
         company_id, inventory_item_id, location_id, movement_type, quantity, balance_after, unit_cost, total_cost,
         source_type, source_id, reason, created_by
       ) VALUES ($1, $2, $3, 'WASTAGE', -1250, 23750, 0.40, -500.00, 'WASTAGE', $4, 'Spillage', $5)`,
      [companyA, milkIngId, locId, crypto.randomUUID(), adminA]
    );

    // Verify P&L calculations
    const res1 = await request(app)
      .get('/api/v1/reports/profitability?preset=this_month')
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(res1.status, 200);
    const sum1 = res1.body.data.summary;
    assert.equal(sum1.netRevenueExclTax, '25000.00');
    assert.equal(sum1.cogsTotal, '8000.00');
    assert.equal(sum1.grossProfit, '17000.00');
    assert.equal(sum1.grossMarginPct, '68.00');
    assert.equal(sum1.operatingExpensesTotal, '4000.00');
    assert.equal(sum1.wastageCost, '500.00');
    assert.equal(sum1.estimatedOperatingProfit, '12500.00');
    assert.equal(sum1.estimatedOperatingMarginPct, '50.00');
    assert.equal(sum1.completenessStatus, 'COMPLETE');

    // 5. Partial expense payment ₹1,500 -> Operating profit stays ₹12,500, cash outflow updates to ₹1,500, outstanding = ₹2,500
    await expenseService.recordExpensePayment(companyA, adminA, expAId, {
      amount: 1500,
      paymentMethod: 'BANK_TRANSFER',
      paymentSource: 'BUSINESS_BANK'
    });

    // 6. Change ingredient cost & publish v2 recipe -> Historical COGS stays ₹8,000, Operating profit stays ₹12,500!
    await pool.query('UPDATE inventory_items SET current_cost = 0.90 WHERE id = $1', [milkIngId]);
    await recipeService.saveProductRecipe(companyA, adminA, {
      productId: latteId,
      yieldQuantity: 1,
      components: [{ inventoryItemId: milkIngId, quantity: 250, uomId: gId, componentRole: 'INGREDIENT' }]
    });

    const res2 = await request(app)
      .get('/api/v1/reports/profitability?preset=this_month')
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(res2.status, 200);
    const sum2 = res2.body.data.summary;
    assert.equal(sum2.cogsTotal, '8000.00');
    assert.equal(sum2.estimatedOperatingProfit, '12500.00');
    assert.equal(sum2.outstandingExpensePayables, '2500.00');
    assert.equal(res2.body.data.cashFlow.cashOutflowExpenses, '1500.00');
  });

  it('Section 22: Missing COGS warning, Product drill-down, Loyalty/Supplier/Inventory/Cash reports, Negative drawer balance, Private receipt security & RBAC', async () => {
    // 1. Add sale without COGS snapshot -> completeness warning & missingCostOnly filter
    const inv2Id = crypto.randomUUID();
    const item2Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO invoices (
         id, company_id, cashier_id, invoice_number, financial_year, counter_code,
         company_legal_name_snapshot, company_gstin_snapshot, company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
         subtotal_gross, total_discount_amount, total_taxable_amount,
         total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
         grand_total, payment_status, order_type
       ) VALUES (
         $1, $2, $3, 'INV-F6-002', '2026-27', 'C1',
         'Fin Phase6 Cafe A', '29FINA00001Z5', '123 Main, Bengaluru', '29', 'F6 Cashier A',
         100.00, 0.00, 100.00, 2.50, 2.50, 0.00, 0.00, 105.00, 'PAID', 'PARCEL'
       )`,
      [inv2Id, companyA, cashierA]
    );
    await pool.query(
      `INSERT INTO invoice_items (
         id, invoice_id, company_id, brand_id, product_id,
         brand_name_snapshot, brand_code_snapshot, item_name_snapshot, hsn_sac_code_snapshot, is_kitchen_item_snapshot,
         quantity, unit_price, gross_amount, discount_amount, taxable_value,
         tax_rate_percentage, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount, line_total
       ) VALUES (
         $1, $2, $3, $4, $5,
         'F6 Brand', 'F6B', 'Butter Cookie', '996331', FALSE,
         1, 100.00, 100.00, 0.00, 100.00,
         5.00, 2.50, 2.50, 2.50, 2.50, 0.00, 0.00, 105.00
       )`,
      [item2Id, inv2Id, companyA, brandId, cookieId]
    );

    const pnlInc = await request(app)
      .get('/api/v1/reports/profitability?preset=this_month')
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(pnlInc.status, 200);
    assert.equal(pnlInc.body.data.summary.completenessStatus, 'PARTIAL');
    assert.ok(pnlInc.body.data.summary.completenessWarning.includes('Estimated profit is incomplete'));

    const ppRes = await request(app)
      .get('/api/v1/reports/product-profitability?preset=this_month&missingCostOnly=true')
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(ppRes.status, 200);
    assert.ok(ppRes.body.data.items.some((x) => x.productId === cookieId && x.costStatus === 'UNAVAILABLE'));

    const drillRes = await request(app)
      .get(`/api/v1/reports/product-profitability/${latteId}/sales?preset=this_month`)
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(drillRes.status, 200);
    assert.equal(drillRes.body.data.sales.length, 1);
    assert.equal(drillRes.body.data.sales[0].recipe_version, 1);

    // 2. Loyalty, Supplier, Inventory Financial & Cash Movements endpoints
    const [loyRes, supRes, invFinRes, cashRes] = await Promise.all([
      request(app).get('/api/v1/reports/loyalty-performance?preset=this_month').set('Authorization', `Bearer ${adminAToken}`),
      request(app).get('/api/v1/reports/suppliers?preset=this_month').set('Authorization', `Bearer ${adminAToken}`),
      request(app).get('/api/v1/reports/inventory-financial?preset=this_month').set('Authorization', `Bearer ${adminAToken}`),
      request(app).get('/api/v1/reports/cash-movements?preset=this_month').set('Authorization', `Bearer ${adminAToken}`)
    ]);
    assert.equal(loyRes.status, 200);
    assert.equal(supRes.status, 200);
    assert.equal(supRes.body.data.summary.totalOutstandingBalance, '10000.00');
    assert.equal(invFinRes.status, 200);
    assert.equal(cashRes.status, 200);

    // 3. Negative calculated cash drawer balance must NOT be hidden by Math.max(0, ...)
    const sh = await billingService.openCashierShift({ companyId: companyA, cashierId: cashierA, openingFloat: '100.00' });
    await expenseService.recordExpensePayment(companyA, cashierA, expAId, {
      amount: 250,
      paymentMethod: 'CASH',
      paymentSource: 'POS_CASH_DRAWER',
      shiftId: sh.shift.id
    });
    const drawerSummary = await billingService.getCashierDailySummary({ companyId: companyA, cashierId: cashierA });
    assert.equal(drawerSummary.expected_cash_in_drawer, '-150.00');

    // 4. Private expense attachment security + size check
    const attUp = await request(app)
      .post(`/api/v1/expenses/${expAId}/attachment`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .set('X-File-Name', 'receipt.txt')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('PRIVATE-RECEIPT-DATA'));
    assert.equal(attUp.status, 200);

    const wtrAtt = await request(app).get(`/api/v1/expenses/${expAId}/attachment`).set('Authorization', `Bearer ${waiterAToken}`);
    assert.equal(wtrAtt.status, 403);
    const crossAtt = await request(app).get(`/api/v1/expenses/${expAId}/attachment`).set('Authorization', `Bearer ${adminBToken}`);
    assert.equal(crossAtt.status, 404);
    const admAtt = await request(app).get(`/api/v1/expenses/${expAId}/attachment`).set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(admAtt.status, 200);
    assert.equal(admAtt.headers['cache-control'], 'private, no-store');

    // 5. RBAC & Tenant Isolation on Phase 6 endpoints
    for (const tok of [cashierAToken, waiterAToken]) {
      const r = await request(app).get('/api/v1/reports/profitability').set('Authorization', `Bearer ${tok}`);
      assert.equal(r.status, 403);
    }
    const compBRes = await request(app).get('/api/v1/reports/profitability').set('Authorization', `Bearer ${adminBToken}`);
    assert.equal(compBRes.status, 200);
    assert.equal(compBRes.body.data.summary.netRevenueExclTax, '0.00');
  });
});
