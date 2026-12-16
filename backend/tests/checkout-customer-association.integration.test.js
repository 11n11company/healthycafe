/**
 * HealthyCafe Cloud POS — Feature 02: Checkout Customer Association Integration Tests
 *
 * Verifies end-to-end PostgreSQL, API, RBAC, lifecycle, privacy, and regression
 * invariants for optional customer_id association during POS checkout.
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');

describe('Feature 02 — Checkout Customer Association Integration Tests', () => {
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

  let adminUserId;
  let cashierUserId;
  let waiterUserId;

  let adminToken;
  let cashierToken;
  let waiterToken;

  let activeCustomer;
  let secondCustomer;
  let inactiveCustomer;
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

  before(async () => {
    assertSafeTestDatabase(pool.options, process.env);

    app = createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const uid = Date.now().toString(36).slice(-5).toUpperCase();

    // Create Primary Company & Secondary Tenant Company
    const c1 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'HealthyCafe', $2, '+919900000001', $3, '101 Health St', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)
       RETURNING id`,
      [`HealthyCafe F02 Primary ${uid}`, `29F02A${uid.slice(0, 4)}1Z5`, `f02a.${uid}@healthycafe.internal`]
    );
    companyId = c1.rows[0].id;

    const c2 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'Other Cafe', $2, '+919900000002', $3, '202 Other St', 'Bengaluru', 'Karnataka', '29', '560002', TRUE)
       RETURNING id`,
      [`HealthyCafe F02 Other ${uid}`, `29F02B${uid.slice(0, 4)}1Z5`, `f02b.${uid}@healthycafe.internal`]
    );
    otherCompanyId = c2.rows[0].id;

    // Brand, Tax Rate, Category, Product (non-kitchen for fast POS checkout)
    const bRes = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'HealthyCafe Core', $2, TRUE) RETURNING id`,
      [companyId, `HC${uid}`]
    );
    brandId = bRes.rows[0].id;

    const trRes = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    );
    taxRateId = trRes.rows[0].id;

    const catRes = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Smoothies', TRUE) RETURNING id`,
      [companyId, brandId]
    );
    categoryId = catRes.rows[0].id;

    // 100.00 unit_price; note whether tax_inclusive or exclusive — let's use calculatePreview in tests
    const pRes = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Green Detox Juice', 100.00, FALSE, TRUE) RETURNING id`,
      [companyId, brandId, categoryId, taxRateId, `GDJ-${uid}`]
    );
    productId = pRes.rows[0].id;

    // Table for dine-in settlement test
    const tRes = await pool.query(
      `INSERT INTO restaurant_tables (company_id, table_number, name, capacity, is_active)
       VALUES ($1, 201, 'Patio 1', 4, TRUE) RETURNING id`,
      [companyId]
    );
    tableId = tRes.rows[0].id;

    // Roles & Users
    const rolesRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(rolesRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass123!');

    const uAdmin = await pool.query(
      `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'Admin F02', TRUE) RETURNING id, username`,
      [companyId, roleMap.ADMIN, `admin_f02_${uid}`, pwHash]
    );
    adminUserId = uAdmin.rows[0].id;
    adminToken = signAccessToken({
      sub: adminUserId,
      userId: adminUserId,
      companyId,
      username: uAdmin.rows[0].username,
      role: 'ADMIN',
      tokenVersion: 1
    });

    const uCashier = await pool.query(
      `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'Cashier F02', TRUE) RETURNING id, username`,
      [companyId, roleMap.CASHIER, `cashier_f02_${uid}`, pwHash]
    );
    cashierUserId = uCashier.rows[0].id;
    cashierToken = signAccessToken({
      sub: cashierUserId,
      userId: cashierUserId,
      companyId,
      username: uCashier.rows[0].username,
      role: 'CASHIER',
      tokenVersion: 1
    });

    const uWaiter = await pool.query(
      `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, 'Waiter F02', TRUE) RETURNING id, username`,
      [companyId, roleMap.WAITER, `waiter_f02_${uid}`, pwHash]
    );
    waiterUserId = uWaiter.rows[0].id;
    waiterToken = signAccessToken({
      sub: waiterUserId,
      userId: waiterUserId,
      companyId,
      username: uWaiter.rows[0].username,
      role: 'WAITER',
      tokenVersion: 1
    });

    // Synthetic customers (primary active, secondary active, inactive, cross-company)
    const cust1 = await pool.query(
      `INSERT INTO customers (company_id, full_name, phone_e164, email, registration_source, is_active)
       VALUES ($1, 'Rohan Sharma', '+919811100001', 'rohan@synthetic.test', 'ADMIN', TRUE)
       RETURNING id, full_name, phone_e164`,
      [companyId]
    );
    activeCustomer = cust1.rows[0];

    const cust2 = await pool.query(
      `INSERT INTO customers (company_id, full_name, phone_e164, registration_source, is_active)
       VALUES ($1, 'Ananya Iyer', '+919811100002', 'CASHIER', TRUE)
       RETURNING id, full_name, phone_e164`,
      [companyId]
    );
    secondCustomer = cust2.rows[0];

    const custInactive = await pool.query(
      `INSERT INTO customers (company_id, full_name, phone_e164, registration_source, is_active)
       VALUES ($1, 'Inactive Guest', '+919811100003', 'ADMIN', FALSE)
       RETURNING id, full_name, phone_e164`,
      [companyId]
    );
    inactiveCustomer = custInactive.rows[0];

    const custOther = await pool.query(
      `INSERT INTO customers (company_id, full_name, phone_e164, registration_source, is_active)
       VALUES ($1, 'Other Tenant Customer', '+919811100004', 'ADMIN', TRUE)
       RETURNING id, full_name, phone_e164`,
      [otherCompanyId]
    );
    otherCompanyCustomer = custOther.rows[0];
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM credit_note_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM credit_notes WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_allocations WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_vouchers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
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

  async function getSingleItemTotal() {
    const calcRes = await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { items: [{ productId, quantity: 1 }] }
    });
    assert.equal(calcRes.status, 200);
    return calcRes.body.data.grandTotal;
  }

  it('1 & 10: anonymous checkout succeeds without customer_id and preserves optional customer_name', async () => {
    const total = await getSingleItemTotal();

    // Pure anonymous without customer_id or customer_name
    const anonRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-anon-${crypto.randomUUID()}`
      },
      body: {
        orderType: 'PARCEL',
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(anonRes.status, 201);
    assert.equal(anonRes.body.data.customer_id, null);
    assert.equal(anonRes.body.data.customer_name, null);

    // Optional walk-in customerName without CRM customer_id
    const walkinRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-walkin-${crypto.randomUUID()}`
      },
      body: {
        orderType: 'PARCEL',
        customerName: 'Walk-in Priya',
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(walkinRes.status, 201);
    assert.equal(walkinRes.body.data.customer_id, null);
    assert.equal(walkinRes.body.data.customer_name, 'Walk-in Priya');
  });

  it('2, 3, 4 & 11: lookup returns minimal checkout payload, cash checkout links customer_id & authoritative name snapshot, and persists on retrieval', async () => {
    const lookupRes = await apiRequest('/api/v1/customers/lookup?phone=9811100001', {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(lookupRes.status, 200);
    assert.equal(lookupRes.body.data.id, activeCustomer.id);
    assert.equal(lookupRes.body.data.full_name, 'Rohan Sharma');
    assert.ok(lookupRes.body.data.phone_masked.endsWith('0001'));
    assert.equal(lookupRes.body.data.is_active, true);
    assert.equal(lookupRes.body.data.email, undefined);
    assert.equal(lookupRes.body.data.phone_e164, undefined);
    assert.equal(lookupRes.body.data.consent_history, undefined);

    const total = await getSingleItemTotal();
    const res = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-cash-${crypto.randomUUID()}`
      },
      body: {
        orderType: 'PARCEL',
        customerId: activeCustomer.id,
        // Attempted client-side name spoofing must be overridden by authoritative CRM name
        customerName: 'Spoofed Client Name',
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.customer_id, activeCustomer.id);
    assert.equal(res.body.data.customer_name, 'Rohan Sharma');

    const getRes = await apiRequest(`/api/v1/billing/invoices/${res.body.data.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.data.customer_id, activeCustomer.id);
    assert.equal(getRes.body.data.customer_name, 'Rohan Sharma');

    const listRes = await apiRequest('/api/v1/billing/invoices?search=Rohan', {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(listRes.status, 200);
    const listed = listRes.body.data.find((inv) => inv.id === res.body.data.id);
    assert.ok(listed);
    assert.equal(listed.customer_id, activeCustomer.id);
  });

  it('5, 6, 7 & 8: rejects invalid, nonexistent, inactive, and cross-company customer IDs at the API boundary', async () => {
    const total = await getSingleItemTotal();

    // 5. Invalid UUID format
    const invalidRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-inv-${crypto.randomUUID()}`
      },
      body: {
        customerId: 'not-a-uuid',
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(invalidRes.status, 400);
    assert.equal(invalidRes.body.error.code, 'INVALID_CUSTOMER_ID');

    // 6. Nonexistent UUID
    const missingRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-miss-${crypto.randomUUID()}`
      },
      body: {
        customerId: crypto.randomUUID(),
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.body.error.code, 'CUSTOMER_NOT_FOUND');

    // 7. Inactive customer
    const inactiveRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-inact-${crypto.randomUUID()}`
      },
      body: {
        customerId: inactiveCustomer.id,
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(inactiveRes.status, 400);
    assert.equal(inactiveRes.body.error.code, 'CUSTOMER_INACTIVE');

    // 8. Cross-company customer ID (even if client injects otherCompanyId in body)
    const crossRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-cross-${crypto.randomUUID()}`
      },
      body: {
        companyId: otherCompanyId,
        customerId: otherCompanyCustomer.id,
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(crossRes.status, 404);
    assert.equal(crossRes.body.error.code, 'CUSTOMER_NOT_FOUND');
  });

  it('9: database composite FK fk_invoices_customer_company rejects cross-company customer association', async () => {
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO invoices (
             company_id, cashier_id, invoice_number, financial_year, counter_code,
             company_legal_name_snapshot, company_gstin_snapshot, company_address_snapshot,
             company_state_code_snapshot, cashier_name_snapshot,
             subtotal_gross, total_taxable_amount, grand_total,
             payment_status, customer_id
           ) VALUES (
             $1, $2, $3, '2026-27', 'COUNTER-01',
             'HealthyCafe', '29AAAAA0000A1Z5', 'Addr',
             '29', 'Cashier',
             100.00, 100.00, 100.00,
             'PENDING', $4
           )`,
          [companyId, cashierUserId, `INV-FK-${Date.now()}`, otherCompanyCustomer.id]
        ),
      (err) => err.code === '23503'
    );
  });

  it('12 & 13: UPI, Card, and Split-Tender checkouts remain valid and preserve customer_id', async () => {
    const total = await getSingleItemTotal();
    const totalNum = parseFloat(total);
    const half = (totalNum / 2).toFixed(2);
    const rem = (totalNum - parseFloat(half)).toFixed(2);

    const upiRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-upi-${crypto.randomUUID()}`
      },
      body: {
        customerId: activeCustomer.id,
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'UPI', amount: total, tendered_amount: total, transaction_reference: 'UTR12345' }]
      }
    });
    assert.equal(upiRes.status, 201);
    assert.equal(upiRes.body.data.customer_id, activeCustomer.id);

    const cardRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-card-${crypto.randomUUID()}`
      },
      body: {
        customerId: activeCustomer.id,
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CARD', amount: total, tendered_amount: total, transaction_reference: 'AUTH99' }]
      }
    });
    assert.equal(cardRes.status, 201);
    assert.equal(cardRes.body.data.customer_id, activeCustomer.id);

    const splitRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-split-${crypto.randomUUID()}`
      },
      body: {
        customerId: activeCustomer.id,
        items: [{ productId, quantity: 1 }],
        tenders: [
          { payment_method: 'CASH', amount: half, tendered_amount: half },
          { payment_method: 'UPI', amount: rem, tendered_amount: rem }
        ]
      }
    });
    assert.equal(splitRes.status, 201);
    assert.equal(splitRes.body.data.customer_id, activeCustomer.id);
    assert.equal(splitRes.body.data.payments.length, 2);
  });

  it('14: table settlement preserves customer_id association', async () => {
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
      body: { items: [{ productId, quantity: 1 }] }
    });
    assert.equal(addItemRes.status, 200);

    const total = await getSingleItemTotal();
    const settleRes = await apiRequest(`/api/v1/tables/sessions/${sessionId}/checkout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-tbl-${crypto.randomUUID()}`
      },
      body: {
        customerId: activeCustomer.id,
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(settleRes.status, 200);
    assert.equal(settleRes.body.data.invoice.customer_id, activeCustomer.id);
    assert.equal(settleRes.body.data.invoice.customer_name, 'Rohan Sharma');

    const invRes = await apiRequest(`/api/v1/billing/invoices/${settleRes.body.data.invoice.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(invRes.status, 200);
    assert.equal(invRes.body.data.customer_id, activeCustomer.id);
    assert.equal(invRes.body.data.order_type, 'DINE_IN');
  });

  it('15: parcel draft and settlement preserve customer_id association', async () => {
    const total = await getSingleItemTotal();
    const parcelNo = `PRC-F02-${Date.now()}`;

    // Create PENDING parcel draft, then settle via /invoices/:id/checkout with customerId
    const draftRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        orderType: 'PARCEL',
        parcelOrderNumber: parcelNo,
        items: [{ productId, quantity: 1 }]
      }
    });
    assert.equal(draftRes.status, 201);
    assert.equal(draftRes.body.data.payment_status, 'PENDING');
    assert.equal(draftRes.body.data.customer_id, null);

    const checkoutRes = await apiRequest(`/api/v1/billing/invoices/${draftRes.body.data.id}/checkout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-parcel-${crypto.randomUUID()}`
      },
      body: {
        customerId: activeCustomer.id,
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(checkoutRes.status, 200);
    assert.equal(checkoutRes.body.data.customer_id, activeCustomer.id);
    assert.equal(checkoutRes.body.data.customer_name, 'Rohan Sharma');

    const getRes = await apiRequest(`/api/v1/billing/invoices/${draftRes.body.data.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.data.customer_id, activeCustomer.id);
  });

  it('16: failed payment rolls back cleanly and does not create a completed customer-associated invoice', async () => {
    const beforeCount = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM invoices WHERE company_id = $1 AND customer_id = $2`,
      [companyId, secondCustomer.id]
    );
    assert.equal(beforeCount.rows[0].cnt, 0);

    const failRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-fail-${crypto.randomUUID()}`
      },
      body: {
        customerId: secondCustomer.id,
        items: [{ productId, quantity: 1 }],
        // Short cash tender must fail validation & rollback invoice creation
        tenders: [{ payment_method: 'CASH', amount: '10.00', tendered_amount: '10.00' }]
      }
    });
    assert.ok(failRes.status >= 400 && failRes.status < 500);

    const afterCount = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM invoices WHERE company_id = $1 AND customer_id = $2`,
      [companyId, secondCustomer.id]
    );
    assert.equal(afterCount.rows[0].cnt, 0);
  });

  it('17, 18, 19 & 20: editing, refund/credit note, soft-delete/restore preserve customer_id while reassignment is rejected', async () => {
    const total = await getSingleItemTotal();

    const createRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f02-life-${crypto.randomUUID()}`
      },
      body: {
        customerId: activeCustomer.id,
        items: [{ productId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(createRes.status, 201);
    const invoiceId = createRes.body.data.id;

    // 20a. Cashier cannot access invoice update endpoint
    const cashierReassign = await apiRequest(`/api/v1/billing/invoices/${invoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { customerId: secondCustomer.id, reason: 'Unauthorized attempt' }
    });
    assert.equal(cashierReassign.status, 403);

    // 20b. Admin cannot reassign customer_id post-payment
    const adminReassign = await apiRequest(`/api/v1/billing/invoices/${invoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { customer_id: secondCustomer.id, reason: 'Reassign attempt' }
    });
    assert.equal(adminReassign.status, 403);
    assert.equal(adminReassign.body.error.code, 'CUSTOMER_REASSIGNMENT_NOT_ALLOWED');

    // 17. Admin edit of non-customer fields (notes) preserves customer_id
    const editRes = await apiRequest(`/api/v1/billing/invoices/${invoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { notes: 'Updated note', reason: 'Note correction' }
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.data.customer_id, activeCustomer.id);

    // Payment mode change preserves customer_id
    const modeRes = await apiRequest(`/api/v1/billing/invoices/${invoiceId}/change-payment-mode`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        newPaymentMethod: 'UPI',
        transaction_reference: 'UTR-MODE-01',
        notes: 'Mode corrected'
      }
    });
    assert.equal(modeRes.status, 200);

    // 19. Soft delete and restore preserve customer_id
    const delRes = await apiRequest(`/api/v1/billing/invoices/${invoiceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Temporary delete test' }
    });
    assert.equal(delRes.status, 200);

    const restoreRes = await apiRequest(`/api/v1/billing/invoices/${invoiceId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Restore test' }
    });
    assert.equal(restoreRes.status, 200);

    const afterRestore = await apiRequest(`/api/v1/billing/invoices/${invoiceId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(afterRestore.body.data.customer_id, activeCustomer.id);

    // 18. Partial refund & credit note preserve original invoice customer_id traceability
    const refundRes = await apiRequest(`/api/v1/billing/invoices/${invoiceId}/refund`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f02-ref-${crypto.randomUUID()}`
      },
      body: { refundAmount: '50.00', reason: 'Partial test refund' }
    });
    assert.equal(refundRes.status, 200);

    const cnRes = await apiRequest(`/api/v1/billing/invoices/${invoiceId}/credit-note`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f02-cn-${crypto.randomUUID()}`
      },
      body: {
        refundVoucherId: refundRes.body.data.voucher.id,
        reason: 'Customer return check',
        reasonCode: 'SALES_RETURN'
      }
    });
    assert.equal(cnRes.status, 201);
    assert.equal(cnRes.body.data.originalInvoiceId, invoiceId);
    assert.equal(cnRes.body.data.recipientName, 'Rohan Sharma');

    const afterCnInv = await apiRequest(`/api/v1/billing/invoices/${invoiceId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(afterCnInv.body.data.customer_id, activeCustomer.id);
  });

  it('21: concurrent POS_CHECKOUT customer registration prevents duplicates and allows immediate lookup checkout', async () => {
    const phone = '9811100099';
    const [r1, r2] = await Promise.all([
      apiRequest('/api/v1/customers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}` },
        body: { fullName: 'Kabir Mehta', phone, registrationSource: 'POS_CHECKOUT' }
      }),
      apiRequest('/api/v1/customers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}` },
        body: { fullName: 'Kabir Mehta', phone: `+91${phone}`, registrationSource: 'POS_CHECKOUT' }
      })
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [201, 409]);

    const created = r1.status === 201 ? r1.body.data : r2.body.data;
    assert.equal(created.registration_source, 'POS_CHECKOUT');
    assert.equal(created.loyalty_consent, false);
    assert.equal(created.whatsapp_consent, false);

    // Follow-up lookup resolves the winning customer
    const lookupRes = await apiRequest(`/api/v1/customers/lookup?phone=${phone}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(lookupRes.status, 200);
    assert.equal(lookupRes.body.data.id, created.id);
  });

  it('22: migration 042 down and up scripts execute cleanly inside an isolated rollback transaction', async () => {
    const downSql = fs
      .readFileSync(path.join(__dirname, '../../database/migrations/042_add_invoice_customer_association.down.sql'), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '')
      .replace(/\s*COMMIT;\s*$/i, '');
    const upSql = fs
      .readFileSync(path.join(__dirname, '../../database/migrations/042_add_invoice_customer_association.up.sql'), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '')
      .replace(/\s*COMMIT;\s*$/i, '');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(downSql);

      const removedCol = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'invoices' AND column_name = 'customer_id'`
      );
      assert.equal(removedCol.rows.length, 0);

      await client.query(upSql);

      const restoredCol = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'invoices' AND column_name = 'customer_id'`
      );
      assert.equal(restoredCol.rows.length, 1);

      const restoredFk = await client.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'fk_invoices_customer_company'`
      );
      assert.equal(restoredFk.rows.length, 1);

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
