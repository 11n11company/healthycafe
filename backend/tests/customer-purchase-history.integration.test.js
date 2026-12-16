/**
 * HealthyCafe Cloud POS — Feature 03: Customer Visit & Purchase History Integration Tests
 *
 * Verifies all 30 functional, financial, timezone, adjustment, RBAC, pagination,
 * and tenant-isolation requirements against an isolated local PostgreSQL test DB.
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { toPaise, fromPaise } = require('../src/services/report-calculations');

describe('Feature 03 — Customer Visit & Purchase History Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let brandId;
  let categoryId;
  let taxRateId;
  let productId;
  let tableId;

  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let emptyCustomer;
  let mainCustomer;
  let lifecycleCustomer;
  let boundaryCustomer;
  let otherCompanyCustomer;

  async function apiRequest(reqPath, options = {}) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        Connection: 'close',
        ...(options.headers || {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });

    let body = null;
    try {
      body = await res.json();
    } catch {
      // non-JSON
    }

    return { status: res.status, headers: res.headers, body };
  }

  async function createSettledCustomerInvoice({
    customerId = null,
    orderType = 'PARCEL',
    quantity = 1,
    paymentMethod = 'CASH',
    tenders = null,
    createdAtIso = null
  } = {}) {
    const calcRes = await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { items: [{ productId, quantity }] }
    });
    assert.equal(calcRes.status, 200);
    const total = calcRes.body.data.grandTotal;

    const finalTenders = tenders || [
      { payment_method: paymentMethod, amount: total, tendered_amount: total }
    ];

    const res = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f03-${crypto.randomUUID()}`
      },
      body: {
        orderType,
        ...(customerId ? { customerId } : {}),
        items: [{ productId, quantity }],
        tenders: finalTenders
      }
    });
    assert.equal(res.status, 201, `Invoice create failed: ${JSON.stringify(res.body)}`);

    if (createdAtIso) {
      await pool.query(
        `UPDATE invoices SET created_at = $1::timestamptz, settled_at = $1::timestamptz WHERE id = $2`,
        [createdAtIso, res.body.data.id]
      );
    }

    return { invoice: res.body.data, total };
  }

  before(async () => {
    assertSafeTestDatabase(pool.options, process.env);

    app = createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const uid = Date.now().toString(36).slice(-5).toUpperCase();

    const c1 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'HealthyCafe', $2, '+919900000011', $3, '101 Health St', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)
       RETURNING id`,
      [`HealthyCafe F03 Co ${uid}`, `29F03A${uid.slice(0, 4)}1Z5`, `f03a.${uid}@healthycafe.internal`]
    );
    companyId = c1.rows[0].id;

    const c2 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'Other Cafe', $2, '+919900000012', $3, '202 Other St', 'Bengaluru', 'Karnataka', '29', '560002', TRUE)
       RETURNING id`,
      [`HealthyCafe F03 Other ${uid}`, `29F03B${uid.slice(0, 4)}1Z5`, `f03b.${uid}@healthycafe.internal`]
    );
    otherCompanyId = c2.rows[0].id;

    const bRes = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'HealthyCafe Core', $2, TRUE) RETURNING id`,
      [companyId, `HC3${uid.slice(0, 3)}`]
    );
    brandId = bRes.rows[0].id;

    const trRes = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'Tax Zero', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    );
    taxRateId = trRes.rows[0].id;

    const catRes = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Herbal Teas', TRUE) RETURNING id`,
      [companyId, brandId]
    );
    categoryId = catRes.rows[0].id;

    const pRes = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Matcha Green Tea', 100.00, FALSE, TRUE) RETURNING id`,
      [companyId, brandId, categoryId, taxRateId, `MGT-${uid}`]
    );
    productId = pRes.rows[0].id;

    const tRes = await pool.query(
      `INSERT INTO restaurant_tables (company_id, table_number, name, capacity, is_active)
       VALUES ($1, 301, 'Garden 1', 4, TRUE) RETURNING id`,
      [companyId]
    );
    tableId = tRes.rows[0].id;

    const rolesRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(rolesRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass123!');

    const createUser = async (compId, roleCode, prefix) => {
      const res = await pool.query(
        `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id, username`,
        [compId, roleMap[roleCode], `${prefix}_${uid}`, pwHash, `${roleCode} ${prefix}`]
      );
      return signAccessToken({
        sub: res.rows[0].id,
        userId: res.rows[0].id,
        companyId: compId,
        username: res.rows[0].username,
        role: roleCode,
        tokenVersion: 1
      });
    };

    adminToken = await createUser(companyId, 'ADMIN', 'adm_f03');
    managerToken = await createUser(companyId, 'STORE_MANAGER', 'mgr_f03');
    cashierToken = await createUser(companyId, 'CASHIER', 'csh_f03');
    waiterToken = await createUser(companyId, 'WAITER', 'wtr_f03');
    otherAdminToken = await createUser(otherCompanyId, 'ADMIN', 'oadm_f03');

    const insertCust = async (compId, name, phone) => {
      const r = await pool.query(
        `INSERT INTO customers (company_id, full_name, phone_e164, registration_source, is_active)
         VALUES ($1, $2, $3, 'ADMIN', TRUE) RETURNING id, full_name, phone_e164`,
        [compId, name, phone]
      );
      return r.rows[0];
    };

    emptyCustomer = await insertCust(companyId, 'No Purchases Guest', '+919833300001');
    mainCustomer = await insertCust(companyId, 'Priya Krishnan', '+919833300002');
    lifecycleCustomer = await insertCust(companyId, 'Arjun Nair', '+919833300003');
    boundaryCustomer = await insertCust(companyId, 'Midnight Boundary', '+919833300004');
    otherCompanyCustomer = await insertCust(otherCompanyId, 'Other Tenant Guest', '+919833300005');
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM gst_credit_note_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gst_credit_notes WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_allocations WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_vouchers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM print_jobs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM receipt_outbox WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM idempotency_keys WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM parcel_order_revisions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM parcel_order_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM parcel_orders WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM kots WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM table_session_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM table_sessions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_sequences WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM restaurant_tables WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_consents WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1 & 2: customer without purchases returns clean zero/null metrics and excludes anonymous invoices', async () => {
    // Anonymous invoice in same company must never leak into emptyCustomer
    await createSettledCustomerInvoice({ customerId: null, quantity: 2 });

    const [sumRes, purchRes, actRes] = await Promise.all([
      apiRequest(`/api/v1/customers/${emptyCustomer.id}/summary`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      }),
      apiRequest(`/api/v1/customers/${emptyCustomer.id}/purchases`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      }),
      apiRequest(`/api/v1/customers/${emptyCustomer.id}/activity`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      })
    ]);

    assert.equal(sumRes.status, 200);
    assert.deepEqual(sumRes.body.data.total_valid_purchases, 0);
    assert.equal(sumRes.body.data.distinct_purchase_days, 0);
    assert.equal(sumRes.body.data.gross_purchase_amount, '0.00');
    assert.equal(sumRes.body.data.total_refund_adjustments, '0.00');
    assert.equal(sumRes.body.data.net_lifetime_spending, '0.00');
    assert.equal(sumRes.body.data.average_net_order_value, '0.00');
    assert.equal(sumRes.body.data.first_purchase_date, null);
    assert.equal(sumRes.body.data.last_purchase_date, null);
    assert.equal(sumRes.body.data.days_since_last_purchase, null);

    assert.equal(purchRes.status, 200);
    assert.deepEqual(purchRes.body.data.items, []);
    assert.equal(purchRes.body.data.pagination.total, 0);

    assert.equal(actRes.status, 200);
    assert.deepEqual(actRes.body.data.items, []);
  });

  it('3, 4, 5, 6, 7, 19, 20, 21, 22, 23 & 30: multi-day parcel + dine-in + split-tender purchases aggregate accurately without duplication', async () => {
    // Day 1 (2026-12-10 IST): 2 purchases (₹100 parcel cash + ₹200 table checkout) -> 1 distinct day
    await createSettledCustomerInvoice({
      customerId: mainCustomer.id,
      orderType: 'PARCEL',
      quantity: 1,
      createdAtIso: '2026-12-10T06:00:00Z' // 11:30 IST on 2026-12-10
    });

    // Table settlement on same business date 2026-12-10
    const openRes = await apiRequest(`/api/v1/tables/${tableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { guestCount: 2 }
    });
    assert.equal(openRes.status, 201);
    const sessionId = openRes.body.data.sessionId || openRes.body.data.id;

    const addItemRes = await apiRequest(`/api/v1/tables/sessions/${sessionId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId, quantity: 2 }] }
    });
    assert.equal(addItemRes.status, 200);

    const tblSettle = await apiRequest(`/api/v1/tables/sessions/${sessionId}/checkout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f03-tbl-${crypto.randomUUID()}`
      },
      body: {
        customerId: mainCustomer.id,
        tenders: [{ payment_method: 'UPI', amount: '200.00', tendered_amount: '200.00' }]
      }
    });
    assert.equal(tblSettle.status, 200);
    await pool.query(
      `UPDATE invoices SET created_at = '2026-12-10T09:00:00Z', settled_at = '2026-12-10T09:00:00Z' WHERE id = $1`,
      [tblSettle.body.data.invoice.id]
    );

    // Day 2 (2026-12-12 IST): split-tender invoice ₹100 (₹40 Cash + ₹60 Card) -> 2nd distinct day
    await createSettledCustomerInvoice({
      customerId: mainCustomer.id,
      orderType: 'PARCEL',
      quantity: 1,
      tenders: [
        { payment_method: 'CASH', amount: '40.00', tendered_amount: '50.00' },
        { payment_method: 'CARD', amount: '60.00', tendered_amount: '60.00' }
      ],
      createdAtIso: '2026-12-12T08:00:00Z'
    });

    // Summary check: 3 invoices, 2 distinct days, ₹400.00 gross, ₹400.00 net, AOV ₹133.33
    const sumRes = await apiRequest(`/api/v1/customers/${mainCustomer.id}/summary`, {
      headers: { Authorization: `Bearer ${managerToken}` }
    });
    assert.equal(sumRes.status, 200);
    const s = sumRes.body.data;
    assert.equal(s.total_valid_purchases, 3);
    assert.equal(s.distinct_purchase_days, 2);
    assert.equal(s.gross_purchase_amount, '400.00');
    assert.equal(s.total_refund_adjustments, '0.00');
    assert.equal(s.net_lifetime_spending, '400.00');
    assert.equal(s.average_net_order_value, '133.33');
    assert.equal(s.first_purchase_date, '2026-12-10');
    assert.equal(s.last_purchase_date, '2026-12-12');
    assert.ok(s.days_since_last_purchase >= 0);

    // Check split tender appears cleanly as 1 purchase row with both payment_methods
    const purchRes = await apiRequest(`/api/v1/customers/${mainCustomer.id}/purchases?limit=10`, {
      headers: { Authorization: `Bearer ${managerToken}` }
    });
    assert.equal(purchRes.status, 200);
    assert.equal(purchRes.body.data.items.length, 3);
    const splitItem = purchRes.body.data.items[0];
    assert.deepEqual(splitItem.payment_methods.sort(), ['CARD', 'CASH']);

    // Activity reconciliation: sum of daily net equals summary net
    const actRes = await apiRequest(`/api/v1/customers/${mainCustomer.id}/activity`, {
      headers: { Authorization: `Bearer ${managerToken}` }
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.body.data.items.length, 2);
    const dailyNetPaise = actRes.body.data.items.reduce((acc, d) => acc + toPaise(d.net_amount), 0n);
    assert.equal(fromPaise(dailyNetPaise), s.net_lifetime_spending);
  });

  it('8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18 & 29: refunds, linked/unlinked credit notes, voids, delete/restore, edits, mode change, reprint, and failed tx', async () => {
    // A. Same day 2026-12-14: Inv A (₹300 -> 2 partial refunds: ₹100 + ₹20 = ₹120 + linked CN ₹100 -> net ₹180) & Inv B (₹100 -> full refund ₹100)
    const { invoice: invA } = await createSettledCustomerInvoice({
      customerId: lifecycleCustomer.id,
      quantity: 3,
      createdAtIso: '2026-12-14T07:00:00Z'
    });
    const { invoice: invB } = await createSettledCustomerInvoice({
      customerId: lifecycleCustomer.id,
      quantity: 1,
      createdAtIso: '2026-12-14T08:00:00Z'
    });

    // Multiple partial refunds on Inv A (uses `amount` per billing.service.js contract)
    const ref1 = await apiRequest(`/api/v1/billing/invoices/${invA.id}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': `f03-r1-${crypto.randomUUID()}` },
      body: { amount: '100.00', reason: 'Partial refund 1' }
    });
    assert.equal(ref1.status, 200);

    const ref2 = await apiRequest(`/api/v1/billing/invoices/${invA.id}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': `f03-r2-${crypto.randomUUID()}` },
      body: { amount: '20.00', reason: 'Partial refund 2' }
    });
    assert.equal(ref2.status, 200);

    const invAItemsRes = await pool.query(`SELECT id FROM invoice_items WHERE invoice_id = $1 LIMIT 1`, [invA.id]);
    // Linked credit note for ₹100 tied to ref1 (₹100): MUST NOT double-count ref1!
    const cnLinked = await apiRequest(`/api/v1/billing/invoices/${invA.id}/credit-note`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': `f03-cn-${crypto.randomUUID()}` },
      body: {
        refundVoucherId: ref1.body.data.voucher.id,
        reason: 'Statutory credit note for refund 1',
        reasonCode: 'SALES_RETURN',
        items: [{ invoiceItemId: invAItemsRes.rows[0].id, quantity: 1 }]
      }
    });
    assert.equal(cnLinked.status, 201);

    // Full refund on Inv B (same day as Inv A -> Inv A keeps 2026-12-14 valid!)
    const refFull = await apiRequest(`/api/v1/billing/invoices/${invB.id}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': `f03-rfull-${crypto.randomUUID()}` },
      body: { amount: '100.00', reason: 'Full refund Inv B' }
    });
    assert.equal(refFull.status, 200);

    // Payment mode change & receipt reprint on Inv A -> must NOT duplicate purchase count
    const modeRes = await apiRequest(`/api/v1/billing/invoices/${invA.id}/change-payment-mode`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { newPaymentMethod: 'UPI', transaction_reference: 'UTR-F03-01', notes: 'Corrected' }
    });
    assert.equal(modeRes.status, 200);

    await apiRequest(`/api/v1/billing/invoices/${invA.id}/print-receipt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { reason: 'Customer reprint' }
    });

    // B. Soft-deleted invoice (Inv C, ₹100 on 2026-12-15) -> deleted then restored
    const { invoice: invC } = await createSettledCustomerInvoice({
      customerId: lifecycleCustomer.id,
      quantity: 1,
      createdAtIso: '2026-12-15T07:00:00Z'
    });
    const delC = await apiRequest(`/api/v1/billing/invoices/${invC.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Accidental bill' }
    });
    assert.equal(delC.status, 200);

    // C. Voided invoice (Inv D: draft -> VOIDED via API)
    const invDRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { customerId: lifecycleCustomer.id, orderType: 'PARCEL', items: [{ productId, quantity: 1 }] }
    });
    assert.equal(invDRes.status, 201);
    const invDId = invDRes.body.data.id;
    const voidD = await apiRequest(`/api/v1/billing/invoices/${invDId}/void`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Customer cancelled draft before payment' }
    });
    assert.equal(voidD.status, 200);
    await pool.query(`UPDATE invoices SET created_at = '2026-12-15T08:00:00Z' WHERE id = $1`, [invDId]);

    // D. Draft edit -> settle (Inv E, edited from qty 1 -> qty 3 = ₹300, settled on 2026-12-16)
    const draftE = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { customerId: lifecycleCustomer.id, orderType: 'PARCEL', items: [{ productId, quantity: 1 }] }
    });
    assert.equal(draftE.status, 201);

    // Before settling draftE, verify unpaid draft does not qualify!
    const preCheck = await apiRequest(`/api/v1/customers/${lifecycleCustomer.id}/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(preCheck.body.data.total_valid_purchases, 1); // Only Inv A!
    assert.equal(preCheck.body.data.distinct_purchase_days, 1); // 2026-12-14 preserved via Inv A!
    assert.equal(preCheck.body.data.gross_purchase_amount, '300.00');
    assert.equal(preCheck.body.data.total_refund_adjustments, '120.00');
    assert.equal(preCheck.body.data.net_lifetime_spending, '180.00');
    assert.equal(preCheck.body.data.excluded_counts.refunded, 1);
    assert.equal(preCheck.body.data.excluded_counts.voided, 1);
    assert.equal(preCheck.body.data.excluded_counts.deleted, 1);
    assert.equal(preCheck.body.data.excluded_counts.pending, 1);

    // Edit draftE via Admin to qty 3 (₹300), then settle
    const editE = await apiRequest(`/api/v1/billing/invoices/${draftE.body.data.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { items: [{ productId, quantity: 3 }], reason: 'Quantity update' }
    });
    assert.equal(editE.status, 200);

    const settleE = await apiRequest(`/api/v1/billing/invoices/${draftE.body.data.id}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f03-se-${crypto.randomUUID()}` },
      body: { tenders: [{ payment_method: 'CASH', amount: '300.00', tendered_amount: '300.00' }] }
    });
    assert.equal(settleE.status, 200);
    await pool.query(
      `UPDATE invoices SET created_at = '2026-12-16T07:00:00Z', settled_at = '2026-12-16T07:00:00Z' WHERE id = $1`,
      [draftE.body.data.id]
    );

    // Failed checkout must not add any record
    const failTx = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f03-fail-${crypto.randomUUID()}` },
      body: {
        customerId: lifecycleCustomer.id,
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: '5.00', tendered_amount: '5.00' }]
      }
    });
    assert.ok(failTx.status >= 400);

    // Restore Inv C -> metrics immediately reflect Inv C on 2026-12-15!
    const restC = await apiRequest(`/api/v1/billing/invoices/${invC.id}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Restored valid bill' }
    });
    assert.equal(restC.status, 200);

    const finalSum = await apiRequest(`/api/v1/customers/${lifecycleCustomer.id}/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const fsData = finalSum.body.data;
    // Valid invoices: Inv A (300 - 120 = 180 on Dec 14) + Inv C (100 on Dec 15) + Inv E (300 on Dec 16)
    // Historical refunded Inv B (100 full refund on Dec 14) remains tracked in lifetime_refund_adjustments & historical_gross_amount!
    assert.equal(fsData.total_valid_purchases, 3);
    assert.equal(fsData.distinct_purchase_days, 3);
    assert.equal(fsData.gross_purchase_amount, '700.00');
    assert.equal(fsData.total_refund_adjustments, '120.00');
    assert.equal(fsData.historical_gross_amount, '800.00');
    assert.equal(fsData.lifetime_refund_adjustments, '220.00');
    assert.equal(fsData.net_lifetime_spending, '580.00');
    assert.equal(fsData.average_net_order_value, '193.33');
    assert.equal(fsData.first_purchase_date, '2026-12-14');
    assert.equal(fsData.last_purchase_date, '2026-12-16');

    // Out-of-range pagination page must still return accurate total & totalPages
    const outOfRangePurchases = await apiRequest(
      `/api/v1/customers/${lifecycleCustomer.id}/purchases?page=9&limit=2`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(outOfRangePurchases.status, 200);
    assert.equal(outOfRangePurchases.body.data.items.length, 0);
    assert.equal(outOfRangePurchases.body.data.pagination.total, 5);
    assert.equal(outOfRangePurchases.body.data.pagination.totalPages, 3);

    const outOfRangeActivity = await apiRequest(
      `/api/v1/customers/${lifecycleCustomer.id}/activity?page=5&limit=2`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(outOfRangeActivity.status, 200);
    assert.equal(outOfRangeActivity.body.data.items.length, 0);
    assert.equal(outOfRangeActivity.body.data.pagination.total, 3);
    assert.equal(outOfRangeActivity.body.data.pagination.totalPages, 2);

    // Verify Inv B (REFUNDED) and Inv D (VOIDED) remain visible in Purchase History
    const histRes = await apiRequest(`/api/v1/customers/${lifecycleCustomer.id}/purchases?limit=20`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const statuses = histRes.body.data.items.map((r) => r.invoice_status);
    assert.ok(statuses.includes('REFUNDED'));
    assert.ok(statuses.includes('VOIDED'));
    assert.ok(statuses.includes('PAID'));
  });

  it('24 & 25: respects IST midnight boundaries, date-range filtering, pagination, and deterministic repeated reads (28)', async () => {
    // 2026-12-10T18:29:00Z = 2026-12-10 23:59:00 IST (Dec 10)
    await createSettledCustomerInvoice({
      customerId: boundaryCustomer.id,
      quantity: 1,
      createdAtIso: '2026-12-10T18:29:00Z'
    });
    // 2026-12-10T18:31:00Z = 2026-12-11 00:01:00 IST (Dec 11)
    await createSettledCustomerInvoice({
      customerId: boundaryCustomer.id,
      quantity: 2,
      createdAtIso: '2026-12-10T18:31:00Z'
    });

    // Draft created before IST midnight (Dec 10 23:55 IST = 18:25 UTC) and settled AFTER midnight (Dec 11 00:05 IST = 18:35 UTC)
    const midnightDraft = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { customerId: boundaryCustomer.id, orderType: 'PARCEL', items: [{ productId, quantity: 1 }] }
    });
    assert.equal(midnightDraft.status, 201);
    const midnightSettle = await apiRequest(`/api/v1/billing/invoices/${midnightDraft.body.data.id}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f03-mid-${crypto.randomUUID()}` },
      body: { tenders: [{ payment_method: 'CASH', amount: '100.00', tendered_amount: '100.00' }] }
    });
    assert.equal(midnightSettle.status, 200);
    await pool.query(
      `UPDATE invoices SET created_at = '2026-12-11T18:25:00Z', settled_at = '2026-12-11T18:35:00Z' WHERE id = $1`,
      [midnightDraft.body.data.id]
    );
    // Notice 18:25 UTC on Dec 11 = 23:55 IST on Dec 11; 18:35 UTC on Dec 11 = 00:05 IST on Dec 12 -> must map to Dec 12!

    // Failed/partially-paid anomalous invoice must NOT qualify as valid purchase
    const badPayInv = await createSettledCustomerInvoice({
      customerId: boundaryCustomer.id,
      quantity: 1,
      createdAtIso: '2026-12-12T06:00:00Z'
    });
    await pool.query(`UPDATE payments SET status = 'FAILED' WHERE invoice_id = $1`, [badPayInv.invoice.id]);

    const sumRes1 = await apiRequest(`/api/v1/customers/${boundaryCustomer.id}/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const sumRes2 = await apiRequest(`/api/v1/customers/${boundaryCustomer.id}/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.deepEqual(sumRes1.body.data, sumRes2.body.data);
    assert.equal(sumRes1.body.data.total_valid_purchases, 3);
    assert.equal(sumRes1.body.data.distinct_purchase_days, 3);
    assert.equal(sumRes1.body.data.first_purchase_date, '2026-12-10');
    assert.equal(sumRes1.body.data.last_purchase_date, '2026-12-12');

    // Date range filter for Dec 11 only
    const filteredPurchases = await apiRequest(
      `/api/v1/customers/${boundaryCustomer.id}/purchases?startDate=2026-12-11&endDate=2026-12-11`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(filteredPurchases.status, 200);
    assert.equal(filteredPurchases.body.data.items.length, 1);
    assert.equal(filteredPurchases.body.data.items[0].business_date, '2026-12-11');
    assert.equal(filteredPurchases.body.data.items[0].net_amount, '200.00');

    // Pagination page=1 & page=2 with limit=1 (4 total rows including failed-payment row)
    const page1 = await apiRequest(
      `/api/v1/customers/${boundaryCustomer.id}/purchases?page=1&limit=1`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const page2 = await apiRequest(
      `/api/v1/customers/${boundaryCustomer.id}/purchases?page=2&limit=1`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(page1.body.data.pagination.total, 4);
    assert.equal(page1.body.data.pagination.totalPages, 4);
    assert.notEqual(page1.body.data.items[0].invoice_id, page2.body.data.items[0].invoice_id);

    // Invalid date range rejected cleanly
    const badRange = await apiRequest(
      `/api/v1/customers/${boundaryCustomer.id}/purchases?startDate=2026-12-15&endDate=2026-12-10`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(badRange.status, 400);
    assert.equal(badRange.body.error.code, 'INVALID_DATE_RANGE');
  });

  it('26 & 27: enforces RBAC (CASHIER & WAITER forbidden, ADMIN & STORE_MANAGER allowed) and tenant isolation', async () => {
    for (const suffix of ['summary', 'purchases', 'activity']) {
      const cashierRes = await apiRequest(`/api/v1/customers/${mainCustomer.id}/${suffix}`, {
        headers: { Authorization: `Bearer ${cashierToken}` }
      });
      assert.equal(cashierRes.status, 403);

      const waiterRes = await apiRequest(`/api/v1/customers/${mainCustomer.id}/${suffix}`, {
        headers: { Authorization: `Bearer ${waiterToken}` }
      });
      assert.equal(waiterRes.status, 403);

      const crossRes = await apiRequest(`/api/v1/customers/${otherCompanyCustomer.id}/${suffix}`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(crossRes.status, 404);

      const crossOtherRes = await apiRequest(`/api/v1/customers/${mainCustomer.id}/${suffix}`, {
        headers: { Authorization: `Bearer ${otherAdminToken}` }
      });
      assert.equal(crossOtherRes.status, 404);
    }

    // Cashier POS lookup continues to return minimal non-financial identity only
    const lookupRes = await apiRequest(`/api/v1/customers/lookup?phone=9833300002`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(lookupRes.status, 200);
    assert.equal(lookupRes.body.data.net_lifetime_spending, undefined);
    assert.equal(lookupRes.body.data.total_valid_purchases, undefined);
  });
});
