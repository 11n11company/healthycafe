const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const { app } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');
const tableService = require('../src/services/table.service');
const tableOpsService = require('../src/services/table-ops.service');
const realtimeService = require('../src/services/realtime-events.service');

describe('Phase 3A — Advanced Table Management (Billing Groups, Transfers, Merging & Combined Billing)', () => {
  let companyId;
  let adminId;
  let waiterId;
  let cashierId;
  let waiterToken;
  let cashierToken;
  let brandId;
  let taxRateId;
  let catId;
  let prodId;
  let tables = [];

  before(async () => {
    companyId = crypto.randomUUID();
    adminId = crypto.randomUUID();
    waiterId = crypto.randomUUID();
    cashierId = crypto.randomUUID();
    const tag = companyId.replace(/-/g, '').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ($1, 'Table Phase3A Test Cafe', 'TableP3A', $2, '+919900007777', 't3a@healthycafe.internal', '123 Main', 'Bengaluru', 'Karnataka', '29', '560001')`,
      [companyId, `29TBLP${tag.slice(0, 4)}3Z5`]
    );

    const admRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const wtrRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;
    const cshRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'hash', 'P3A Admin', TRUE),
              ($5, $2, $6, $7, 'hash', 'P3A Waiter', TRUE),
              ($8, $2, $9, $10, 'hash', 'P3A Cashier', TRUE)`,
      [adminId, companyId, admRole, `t3adm_${tag.toLowerCase()}`, waiterId, wtrRole, `t3wtr_${tag.toLowerCase()}`, cashierId, cshRole, `t3csh_${tag.toLowerCase()}`]
    );

    waiterToken = signAccessToken({ sub: waiterId, companyId, role: 'WAITER', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, companyId, role: 'CASHIER', tokenVersion: 1 });

    brandId = crypto.randomUUID();
    await pool.query(`INSERT INTO brands (id, company_id, code, name) VALUES ($1, $2, $3, 'P3A Brand')`, [brandId, companyId, `B${tag}`]);
    taxRateId = crypto.randomUUID();
    await pool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate) VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00)`, [taxRateId, companyId]);
    catId = crypto.randomUUID();
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name) VALUES ($1, $2, $3, 'Beverages')`, [catId, companyId, brandId]);
    prodId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item)
       VALUES ($1, $2, $3, $4, $5, 'Filter Coffee', $6, 100.00, TRUE, TRUE)`,
      [prodId, companyId, brandId, catId, taxRateId, `COF-${tag}`]
    );

    for (let n = 1; n <= 5; n++) {
      const t = await tableService.createTable(companyId, adminId, { tableNumber: n, name: `Table ${n}`, capacity: 4 });
      tables.push(t);
    }
  });

  after(async () => {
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

  it('supports independent billing groups on one table and blocks transfer into occupied group', async () => {
    const t1 = tables[0];
    const groupsBefore = await tableOpsService.listTableBillingGroups(companyId, t1.id);
    assert.strictEqual(groupsBefore.length, 1);

    const groupB = await tableOpsService.createBillingGroupOnTable(companyId, t1.id, waiterId, { label: 'Table 1 (Window)' });
    assert.strictEqual(groupB.group_index, 2);

    const sessA = await tableService.openTableSession(companyId, t1.id, waiterId, { guestCount: 2 });
    const sessB = await tableOpsService.openBillingGroupSession(companyId, t1.id, groupB.id, waiterId, { guestCount: 1, notes: 'Solo Guest' });
    assert.notStrictEqual(sessA.sessionId, sessB.id);

    // Block transfer of sessB into occupied Table 1 group A
    await assert.rejects(
      () => tableOpsService.transferTableSession(companyId, sessB.id, t1.id, waiterId, { targetBillingGroupId: groupsBefore[0].id }),
      (err) => err.code === 'TARGET_TABLE_OCCUPIED'
    );

    // Transfer sessB cleanly to available Table 3
    const moved = await tableOpsService.transferTableSession(companyId, sessB.id, tables[2].id, waiterId, { reason: 'Guest moved to Table 3' });
    assert.strictEqual(moved.table_id, tables[2].id);

    // Release both empty sessions cleanly
    await tableService.releaseEmptyTableSession(companyId, waiterId, sessA.sessionId);
    await tableService.releaseEmptyTableSession(companyId, waiterId, sessB.id);
  });

  it('transfers active session with items & KOTs, merges sessions atomically, and emits TABLE_UPDATED SSE', async () => {
    const events = [];
    const mockRes = {
      status: () => mockRes, setHeader: () => {}, flushHeaders: () => {}, flush: () => {},
      write: (chunk) => events.push(String(chunk)), end: () => {}, on: () => {}
    };
    const sub = realtimeService.subscribeCompanyStaffStream({
      companyId, userId: cashierId, roleCode: 'CASHIER', permissions: ['order:read'],
      req: { on: () => {}, headers: {} }, res: mockRes
    });

    try {
      const s1 = await tableService.openTableSession(companyId, tables[0].id, waiterId, { guestCount: 2 });
      const s2 = await tableService.openTableSession(companyId, tables[1].id, waiterId, { guestCount: 3 });

      await tableService.addOrUpdateTableItems(companyId, s1.sessionId, waiterId, [{ productId: prodId, quantity: 2 }]);
      await tableService.sendKotForTableSession(companyId, s1.sessionId, waiterId, crypto.randomUUID());
      await tableService.addOrUpdateTableItems(companyId, s2.sessionId, waiterId, [{ productId: prodId, quantity: 1 }]);

      // Transfer s1 from Table 1 -> Table 3
      const trRes = await request(app)
        .post(`/api/v1/tables/sessions/${s1.sessionId}/transfer`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ targetTableId: tables[2].id, reason: 'Near AC' });
      assert.strictEqual(trRes.status, 200);
      assert.strictEqual(trRes.body.data.table_id, tables[2].id);

      // Merge s2 (Table 2) into s1 (now on Table 3)
      const mergeRes = await request(app)
        .post(`/api/v1/tables/sessions/${s1.sessionId}/merge`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ sourceSessionIds: [s2.sessionId], reason: 'Joined party' });
      assert.strictEqual(mergeRes.status, 200);
      assert.strictEqual(mergeRes.body.data.targetSession.guest_count, 5);

      const itemsAfter = await pool.query(
        'SELECT COALESCE(SUM(quantity), 0)::int AS qty FROM table_order_items WHERE session_id = $1 AND kot_status != \'CANCELLED\'',
        [s1.sessionId]
      );
      assert.strictEqual(itemsAfter.rows[0].qty, 3);

      const kotsAfter = await pool.query('SELECT id FROM kots WHERE table_session_id = $1', [s1.sessionId]);
      assert.strictEqual(kotsAfter.rows.length, 1);

      assert.ok(events.some((e) => e.includes('TABLE_UPDATED')));

      // Clean up by settling s1
      await tableService.checkoutTableSession(companyId, s1.sessionId, cashierId, {
        tenders: [{ paymentMethod: 'CASH', amount: 300, tenderedAmount: 300 }],
        idempotencyKey: crypto.randomUUID()
      });
    } finally {
      if (sub && typeof sub.cleanup === 'function') sub.cleanup();
    }
  });

  it('settles multiple tables in one combined GST invoice for Cashier and blocks Waiter from combined checkout', async () => {
    const s4 = await tableService.openTableSession(companyId, tables[3].id, waiterId, { guestCount: 2 });
    const s5 = await tableService.openTableSession(companyId, tables[4].id, waiterId, { guestCount: 2 });

    await tableService.addOrUpdateTableItems(companyId, s4.sessionId, waiterId, [{ productId: prodId, quantity: 1 }]);
    await tableService.addOrUpdateTableItems(companyId, s5.sessionId, waiterId, [{ productId: prodId, quantity: 2 }]);

    // Waiter is forbidden from combined-checkout (403)
    const wtrRes = await request(app)
      .post('/api/v1/tables/sessions/combined-checkout')
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ sessionIds: [s4.sessionId, s5.sessionId], tenders: [{ paymentMethod: 'CASH', amount: 300, tenderedAmount: 300 }] });
    assert.strictEqual(wtrRes.status, 403);

    // Cashier settles Table 4 + Table 5 together (100 + 200 = 300)
    const cshRes = await request(app)
      .post('/api/v1/tables/sessions/combined-checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('X-Idempotency-Key', crypto.randomUUID())
      .send({
        sessionIds: [s4.sessionId, s5.sessionId],
        tenders: [{ paymentMethod: 'UPI', amount: 300 }]
      });
    assert.strictEqual(cshRes.status, 200);
    const invId = cshRes.body.data.invoice.id;

    const invRow = (await pool.query('SELECT grand_total, combined_table_session_ids FROM invoices WHERE id = $1', [invId])).rows[0];
    assert.strictEqual(Number(invRow.grand_total), 300);
    assert.strictEqual(invRow.combined_table_session_ids.length, 2);

    const closedSessions = (await pool.query(
      'SELECT id, closed_at, invoice_id FROM table_sessions WHERE id = ANY($1::uuid[])',
      [[s4.sessionId, s5.sessionId]]
    )).rows;
    assert.strictEqual(closedSessions.length, 2);
    assert.ok(closedSessions.every((s) => s.closed_at !== null && s.invoice_id === invId));
  });
});
