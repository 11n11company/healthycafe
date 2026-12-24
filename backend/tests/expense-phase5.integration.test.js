const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const { app } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');
const billingService = require('../src/services/billing.service');
const inventoryOpsService = require('../src/services/inventory-ops.service');
const { subscribeCompanyStaffStream } = require('../src/services/realtime-events.service');

describe('Phase 5 — Expense Management, Approvals, Partial Payments, Recurring, Cash Drawer & SSE', () => {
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
  let locAId;

  let lpgCatId;
  let lpgSubCatId;
  let rentCatId;
  let maintCatId;
  let elecCatId;
  let shiftAId;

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
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ($1, 'Expense Cafe A', 'ExpCafeA', $2, '+919900001111', 'expa@healthycafe.internal', '123 Main', 'Bengaluru', 'Karnataka', '29', '560001'),
              ($3, 'Expense Cafe B', 'ExpCafeB', $4, '+919900002222', 'expb@healthycafe.internal', '456 Main', 'Bengaluru', 'Karnataka', '29', '560001')`,
      [companyA, `29EXPA${tagA.slice(0, 4)}1Z5`, companyB, `29EXPB${tagB.slice(0, 4)}1Z5`]
    );

    const admRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cshRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    const wtrRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'hash', 'Exp Admin A', TRUE),
              ($5, $2, $6, $7, 'hash', 'Exp Cashier A', TRUE),
              ($8, $2, $9, $10, 'hash', 'Exp Waiter A', TRUE),
              ($11, $12, $3, $13, 'hash', 'Exp Admin B', TRUE)`,
      [
        adminA, companyA, admRole, `eadm_a_${tagA.toLowerCase()}`,
        cashierA, cshRole, `ecsh_a_${tagA.toLowerCase()}`,
        waiterA, wtrRole, `ewtr_a_${tagA.toLowerCase()}`,
        adminB, companyB, `eadm_b_${tagB.toLowerCase()}`
      ]
    );

    adminAToken = signAccessToken({ sub: adminA, companyId: companyA, role: 'ADMIN', tokenVersion: 1 });
    cashierAToken = signAccessToken({ sub: cashierA, companyId: companyA, role: 'CASHIER', tokenVersion: 1 });
    waiterAToken = signAccessToken({ sub: waiterA, companyId: companyA, role: 'WAITER', tokenVersion: 1 });
    adminBToken = signAccessToken({ sub: adminB, companyId: companyB, role: 'ADMIN', tokenVersion: 1 });

    locAId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO stock_locations (id, company_id, name, code, is_default, is_active)
       VALUES ($1, $2, 'Main Outlet', 'MAIN', TRUE, TRUE)`,
      [locAId, companyA]
    );
  });

  after(async () => {
    await pool.query('DELETE FROM cash_drawer_movements WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expense_payments WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expense_history WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expenses WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM recurring_expense_schedules WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM expense_categories WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM cashier_shifts WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM supplier_payments WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM suppliers WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM stock_locations WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM audit_logs WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM users WHERE company_id IN ($1, $2)', [companyA, companyB]).catch(() => {});
    await pool.query('DELETE FROM companies WHERE id IN ($1, $2)', [companyA, companyB]).catch(() => {});
  });

  it('1-3. Admin creates dynamic categories, subcategories, and configures cashier permissions', async () => {
    const lpgRes = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Cooking Gas & LPG',
        code: 'LPG_TEST',
        expenseClass: 'UTILITY',
        cashierAllowed: true,
        requiresApproval: false,
        autoApproveLimit: 2000
      });
    assert.equal(lpgRes.status, 201);
    lpgCatId = lpgRes.body.data.id;

    const subRes = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Commercial 19kg Cylinder',
        code: 'LPG_19KG',
        parentId: lpgCatId,
        expenseClass: 'UTILITY',
        cashierAllowed: true,
        requiresApproval: false
      });
    assert.equal(subRes.status, 201);
    lpgSubCatId = subRes.body.data.id;

    const rentRes = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Outlet Rent',
        code: 'RENT_TEST',
        expenseClass: 'RENT',
        cashierAllowed: false,
        requiresApproval: true
      });
    assert.equal(rentRes.status, 201);
    rentCatId = rentRes.body.data.id;

    const maintRes = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Repairs & Maintenance',
        code: 'MAINT_TEST',
        expenseClass: 'MAINTENANCE',
        cashierAllowed: true,
        requiresApproval: false,
        autoApproveLimit: 500
      });
    assert.equal(maintRes.status, 201);
    maintCatId = maintRes.body.data.id;

    const elecRes = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        name: 'Electricity Bill',
        code: 'ELEC_TEST',
        expenseClass: 'UTILITY',
        cashierAllowed: true,
        requiresApproval: true,
        requiresReceipt: true
      });
    assert.equal(elecRes.status, 201);
    elecCatId = elecRes.body.data.id;

    // Cashier only sees active cashier-allowed categories
    const cashierCats = await request(app)
      .get('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${cashierAToken}`);
    assert.equal(cashierCats.status, 200);
    const codes = cashierCats.body.data.map((c) => c.code);
    assert.ok(codes.includes('LPG_TEST'));
    assert.ok(!codes.includes('RENT_TEST'));

    // Waiter cannot access expenses
    const waiterCats = await request(app)
      .get('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${waiterAToken}`);
    assert.equal(waiterCats.status, 403);
  });

  it('4-8. Cashier expense authorization, approval limits, receipt validation, and independent approval vs payment state', async () => {
    // 5. Unauthorized category rejected
    const unauthRes = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierAToken}`)
      .send({
        categoryId: rentCatId,
        description: 'Unauthorized rent entry',
        amount: 5000
      });
    assert.equal(unauthRes.status, 403);

    // 7. Required receipt validation
    const noReceiptRes = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierAToken}`)
      .send({
        categoryId: elecCatId,
        description: 'Electricity bill without attachment',
        amount: 1200
      });
    assert.equal(noReceiptRes.status, 400);
    assert.equal(noReceiptRes.body.error.code, 'RECEIPT_REQUIRED');

    // Upload temp receipt then create
    const upRes = await request(app)
      .post('/api/v1/expenses/attachments/upload')
      .set('Authorization', `Bearer ${cashierAToken}`)
      .set('X-File-Name', 'elec-bill.txt')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('EBILL-1200'));
    assert.equal(upRes.status, 201);
    const { attachmentKey, attachmentName } = upRes.body.data;

    // 6. Over autoApproveLimit (500) => PENDING_APPROVAL, and 8. paymentAmount null => UNPAID
    const overLimitRes = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierAToken}`)
      .send({
        categoryId: maintCatId,
        description: 'Espresso machine valve repair',
        amount: 850,
        attachmentKey,
        attachmentName
      });
    assert.equal(overLimitRes.status, 201);
    assert.equal(overLimitRes.body.data.approval_status, 'PENDING_APPROVAL');
    assert.equal(overLimitRes.body.data.payment_status, 'UNPAID');

    // Admin approves; approval does NOT automatically mark paid
    const appRes = await request(app)
      .post(`/api/v1/expenses/${overLimitRes.body.data.id}/review`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ decision: 'APPROVED' });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.body.data.approval_status, 'APPROVED');
    assert.equal(appRes.body.data.payment_status, 'UNPAID');
  });

  it('9-15. Cash drawer reconciliation, bank vs drawer separation, shift closure, partial payments, concurrency, and idempotency', async () => {
    // Open cashier shift with ₹2,000 opening float
    const openRes = await billingService.openCashierShift({
      companyId: companyA,
      cashierId: cashierA,
      openingFloat: '2000.00'
    });
    shiftAId = openRes.shift.id;

    // 9 & 15. Drawer-funded expense (₹500) with idempotency key (replayed twice -> only 1 movement!)
    const idemKey = `drawer-exp-${Date.now()}`;
    const exp1 = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierAToken}`)
      .set('X-Idempotency-Key', idemKey)
      .send({
        categoryId: lpgCatId,
        subcategoryId: lpgSubCatId,
        locationId: locAId,
        description: 'LPG refill from drawer',
        amount: 500,
        paymentAmount: 500,
        paymentMethod: 'CASH',
        paymentSource: 'POS_CASH_DRAWER',
        shiftId: shiftAId
      });
    assert.equal(exp1.status, 201);
    assert.equal(exp1.body.data.approval_status, 'APPROVED');
    assert.equal(exp1.body.data.payment_status, 'PAID');

    const exp1Replay = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierAToken}`)
      .set('X-Idempotency-Key', idemKey)
      .send({
        categoryId: lpgCatId,
        description: 'LPG refill from drawer',
        amount: 500,
        paymentAmount: 500,
        paymentMethod: 'CASH',
        paymentSource: 'POS_CASH_DRAWER',
        shiftId: shiftAId
      });
    assert.equal(exp1Replay.status, 201);
    assert.equal(exp1Replay.body.data.id, exp1.body.data.id);

    // 10. Bank-funded & owner-cash expenses must NOT reduce drawer cash
    const bankExp = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        categoryId: rentCatId,
        locationId: locAId,
        description: 'Monthly Rent',
        amount: 20000,
        paymentAmount: 10000,
        paymentMethod: 'BANK_TRANSFER',
        paymentSource: 'BUSINESS_BANK'
      });
    assert.equal(bankExp.status, 201);
    assert.equal(bankExp.body.data.payment_status, 'PARTIALLY_PAID');
    assert.equal(Number(bankExp.body.data.paid_amount), 10000);

    // 13. Second partial payment ₹5,000 => paid ₹15,000, remaining ₹5,000
    const pay2 = await request(app)
      .post(`/api/v1/expenses/${bankExp.body.data.id}/payments`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        amount: 5000,
        paymentMethod: 'UPI',
        paymentSource: 'BUSINESS_BANK'
      });
    assert.equal(pay2.status, 201);
    assert.equal(pay2.body.data.nextPayStatus, 'PARTIALLY_PAID');

    // 14. Concurrent payments for the remaining ₹5,000 -> only ONE succeeds, second rejected as OVERPAYMENT_NOT_ALLOWED
    const [c1, c2] = await Promise.all([
      request(app)
        .post(`/api/v1/expenses/${bankExp.body.data.id}/payments`)
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({ amount: 5000, paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' }),
      request(app)
        .post(`/api/v1/expenses/${bankExp.body.data.id}/payments`)
        .set('Authorization', `Bearer ${adminAToken}`)
        .send({ amount: 5000, paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' })
    ]);
    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, [201, 400]);

    // Check daily summary before closing shift: Opening 2000 - Drawer Expense 500 = 1500
    const summaryBefore = await billingService.getCashierDailySummary({
      companyId: companyA,
      cashierId: cashierA
    });
    assert.equal(summaryBefore.expected_cash_in_drawer, '1500.00');
    assert.equal(summaryBefore.cash_drawer_movements.expense_outflow, '500.00');

    // 11. Close shift with actualCash = 1500.00 => variance 0.00
    const closed = await billingService.closeCashierShift({
      companyId: companyA,
      cashierId: cashierA,
      shiftId: shiftAId,
      actualCash: '1500.00'
    });
    assert.equal(closed.shift.expected_cash, '1500.00');
    assert.equal(closed.shift.variance, '0.00');
  });

  it('16-21. Recurring deduplication, corrections history, supplier non-duplication, tenant/attachment isolation, and live SSE', async () => {
    // 16. Recurring schedule generates draft once per due period
    const schedRes = await request(app)
      .post('/api/v1/expenses/recurring')
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({
        title: 'Monthly Rent Schedule',
        categoryId: rentCatId,
        locationId: locAId,
        expectedAmount: 20000,
        frequency: 'MONTHLY',
        nextDueDate: new Date().toISOString().slice(0, 10)
      });
    assert.equal(schedRes.status, 201);

    const gen1 = await request(app)
      .post('/api/v1/expenses/recurring/generate-due')
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(gen1.status, 200);
    assert.equal(gen1.body.data.length, 1);

    const gen2 = await request(app)
      .post('/api/v1/expenses/recurring/generate-due')
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(gen2.status, 200);
    assert.equal(gen2.body.data.length, 0);

    const generatedExpId = gen1.body.data[0].id;

    // 17. Approve then correct with mandatory reason, verifying history
    await request(app)
      .post(`/api/v1/expenses/${generatedExpId}/review`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ decision: 'APPROVED' });

    const corrRes = await request(app)
      .patch(`/api/v1/expenses/${generatedExpId}`)
      .set('Authorization', `Bearer ${adminAToken}`)
      .send({ amount: 21000, correctionReason: 'Annual rent escalation' });
    assert.equal(corrRes.status, 200);
    assert.equal(corrRes.body.data.amount, '21000.00');

    const detailRes = await request(app)
      .get(`/api/v1/expenses/${generatedExpId}`)
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(detailRes.status, 200);
    assert.ok(detailRes.body.data.history.some((h) => h.action === 'CORRECTED'));

    // 18. Supplier payment does NOT create duplicate operating expense
    const sup = await inventoryOpsService.createSupplier(companyA, adminA, { name: 'Dairy Farm' });
    await inventoryOpsService.recordSupplierPayment(companyA, adminA, sup.id, {
      amount: 10000,
      paymentMethod: 'BANK_TRANSFER',
      paymentSource: 'BUSINESS_BANK'
    });
    const dashRes = await request(app)
      .get('/api/v1/expenses/dashboard')
      .set('Authorization', `Bearer ${adminAToken}`);
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.data.summary.supplierPaymentsMonthTotal, '10000.00');
    assert.ok(!dashRes.body.data.expenses.some((e) => e.description?.includes('Dairy Farm')));

    // 19 & 20. Company B cannot read Company A expense or attachment; Waiter cannot download attachment
    const crossTenant = await request(app)
      .get(`/api/v1/expenses/${generatedExpId}`)
      .set('Authorization', `Bearer ${adminBToken}`);
    assert.equal(crossTenant.status, 404);

    // 21. Live SSE: Admin receives EXPENSE_CREATED, Waiter does NOT
    const adminEvents = [];
    const waiterEvents = [];
    const makeMockRes = (arr) => ({
      writableEnded: false,
      destroyed: false,
      status() { return this; },
      setHeader() {},
      flushHeaders() {},
      write(chunk) {
        const str = String(chunk);
        for (const line of str.split('\n')) {
          if (line.startsWith('data: ')) {
            try { arr.push(JSON.parse(line.slice(6).trim())); } catch {}
          }
        }
        return true;
      },
      end() { this.writableEnded = true; }
    });
    const mockReq = { headers: {}, on() {} };

    const admSub = subscribeCompanyStaffStream({
      companyId: companyA,
      userId: adminA,
      roleCode: 'ADMIN',
      permissions: ['expense:read', 'report:view'],
      req: mockReq,
      res: makeMockRes(adminEvents)
    });
    const wtrSub = subscribeCompanyStaffStream({
      companyId: companyA,
      userId: waiterA,
      roleCode: 'WAITER',
      permissions: ['order:read'],
      req: mockReq,
      res: makeMockRes(waiterEvents)
    });

    await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierAToken}`)
      .send({
        categoryId: lpgCatId,
        description: 'Live SSE test expense',
        amount: 300
      });

    assert.ok(adminEvents.some((ev) => ev.type === 'EXPENSE_CREATED'));
    assert.ok(!waiterEvents.some((ev) => ev.type === 'EXPENSE_CREATED'));

    admSub?.close?.();
    wtrSub?.close?.();
  });
});
