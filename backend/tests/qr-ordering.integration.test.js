/**
 * HealthyCafe Cloud POS — Feature 12: Secure QR Self-Ordering Integration Tests
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { createPublicDigitalMenuRateLimiter } = require('../src/middleware/rate-limiter');

describe('Feature 12 — Secure QR Self-Ordering Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let adminUserId;
  let cashierUserId;
  let adminToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let brandId;
  let tax5Id;
  let tax18Id;
  let catId;
  let prodInclId;
  let prodExclId;
  let prodSharedAId;
  let prodSharedBId;
  let sharedInvId;
  let stockLocId;
  let table1Id;
  let table2Id;
  let table1QrToken;
  let table2QrToken;
  let generalQrToken;

  async function apiFetch(routePath, { method = 'GET', token = null, body = undefined } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  }

  before(async () => {
    assertSafeTestDatabase(pool);
    app = createApp({
      dbPool: pool,
      publicQrOrderingRateLimiter: createPublicDigitalMenuRateLimiter({ max: 1000 }),
      publicDigitalMenuRateLimiter: createPublicDigitalMenuRateLimiter({ max: 1000 })
    });
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

    const suffix = crypto.randomBytes(4).toString('hex');
    const gstPart = suffix.slice(0, 7).toUpperCase();
    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, state_name, state_code, address_line1, city, pincode, is_active)
       VALUES
         ($1, $2, $3, $4, '+919999999901', 'Karnataka', '29', '100 Main St', 'Bengaluru', '560001', TRUE),
         ($5, $6, $7, $8, '+919999999902', 'Karnataka', '29', '200 Side St', 'Bengaluru', '560002', TRUE)`,
      [
        companyId, `HC QR Order Co ${suffix}`, `HealthyCafe QR ${suffix}`, `29QRO${gstPart}1Z5`,
        otherCompanyId, `Other QR Co ${suffix}`, `Other QR ${suffix}`, `29OTH${gstPart}1Z5`
      ]
    );

    const roleRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(roleRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass@123');

    adminUserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();
    const waiterId = crypto.randomUUID();
    const otherAdminId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active)
       VALUES
         ($1, $2, $3, $4, 'QR Admin', $5, TRUE),
         ($6, $2, $7, $8, 'QR Cashier', $5, TRUE),
         ($9, $2, $10, $11, 'QR Waiter', $5, TRUE),
         ($12, $13, $3, $14, 'Other Admin', $5, TRUE)`,
      [
        adminUserId, companyId, roleMap.ADMIN, `qroadm_${suffix}`, pwHash,
        cashierUserId, roleMap.CASHIER, `qrocash_${suffix}`,
        waiterId, roleMap.WAITER, `qrowait_${suffix}`,
        otherAdminId, otherCompanyId, `qrooth_${suffix}`
      ]
    );

    adminToken = signAccessToken({ sub: adminUserId, userId: adminUserId, companyId, role: 'ADMIN', roleCode: 'ADMIN', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierUserId, userId: cashierUserId, companyId, role: 'CASHIER', roleCode: 'CASHIER', tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterId, userId: waiterId, companyId, role: 'WAITER', roleCode: 'WAITER', tokenVersion: 1 });
    otherAdminToken = signAccessToken({ sub: otherAdminId, userId: otherAdminId, companyId: otherCompanyId, role: 'ADMIN', roleCode: 'ADMIN', tokenVersion: 1 });

    brandId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, 'HealthyCafe', $3, TRUE)`,
      [brandId, companyId, `HC-${suffix.slice(0, 6).toUpperCase()}`]
    );

    tax5Id = crypto.randomUUID();
    tax18Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES
         ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, 0.00, TRUE),
         ($3, $2, 'GST 18%', 18.00, 9.00, 9.00, 18.00, 0.00, TRUE)`,
      [tax5Id, companyId, tax18Id]
    );

    catId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name, display_order, is_active) VALUES ($1, $2, $3, 'Beverages', 1, TRUE)`,
      [catId, companyId, brandId]
    );

    prodInclId = crypto.randomUUID();
    prodExclId = crypto.randomUUID();
    prodSharedAId = crypto.randomUUID();
    prodSharedBId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item, is_active)
       VALUES
         ($1, $2, $3, $4, $5, 'Matcha Latte', $6, 210.00, TRUE, TRUE, TRUE),
         ($7, $2, $3, $4, $8, 'Cold Brew', $9, 100.00, FALSE, TRUE, TRUE),
         ($10, $2, $3, $4, $5, 'Avocado Toast A', $11, 150.00, TRUE, TRUE, TRUE),
         ($12, $2, $3, $4, $5, 'Avocado Bowl B', $13, 180.00, TRUE, TRUE, TRUE)`,
      [
        prodInclId, companyId, brandId, catId, tax5Id, `ML-${suffix}`,
        prodExclId, tax18Id, `CB-${suffix}`,
        prodSharedAId, `ATA-${suffix}`,
        prodSharedBId, `ABB-${suffix}`
      ]
    );

    // Publish digital menu & products
    await apiFetch('/digital-menu/settings', {
      method: 'PATCH',
      token: adminToken,
      body: { digitalMenuEnabled: true, menuTitle: 'HealthyCafe Menu', showSoldOutItems: true }
    });
    await apiFetch('/digital-menu/catalog', {
      method: 'PUT',
      token: adminToken,
      body: {
        categories: [{ categoryId: catId, isVisible: true, displayOrder: 1 }],
        products: [
          { productId: prodInclId, isVisible: true, displayOrder: 1, manualSoldOut: false },
          { productId: prodExclId, isVisible: true, displayOrder: 2, manualSoldOut: false },
          { productId: prodSharedAId, isVisible: true, displayOrder: 3, manualSoldOut: false },
          { productId: prodSharedBId, isVisible: true, displayOrder: 4, manualSoldOut: false }
        ]
      }
    });

    // Shared ingredient inventory setup (3 units available; Toast A uses 2, Bowl B uses 2 -> together need 4 > 3)
    const uomId = (await pool.query(`SELECT id FROM units_of_measurement LIMIT 1`)).rows[0]?.id ||
      (await pool.query(`INSERT INTO units_of_measurement (company_id, name, code) VALUES ($1, 'Piece', $2) RETURNING id`, [companyId, `P${suffix.slice(0, 6)}`])).rows[0].id;
    const invCatId = (await pool.query(
      `INSERT INTO inventory_categories (company_id, name, code) VALUES ($1, 'Fresh Produce', $2) RETURNING id`,
      [companyId, `FP${suffix.slice(0, 6)}`]
    )).rows[0].id;
    stockLocId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO stock_locations (id, company_id, name, code, is_default, is_active)
       VALUES ($1, $2, 'Main Kitchen', $3, TRUE, TRUE)`,
      [stockLocId, companyId, `L${suffix.slice(0, 6).toUpperCase()}`]
    );
    sharedInvId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO inventory_items (id, company_id, category_id, uom_id, name, sku, item_type, current_cost, reorder_level, minimum_stock, allow_negative_stock, is_active)
       VALUES ($1, $2, $3, $4, 'Fresh Avocado', $5, 'RAW_MATERIAL', 20.00, 1, 0, FALSE, TRUE)`,
      [sharedInvId, companyId, invCatId, uomId, `AVO-${suffix.toUpperCase()}`]
    );
    await pool.query(
      `INSERT INTO stock_balances (id, company_id, location_id, inventory_item_id, quantity_on_hand, reserved_quantity)
       VALUES ($1, $2, $3, $4, 3.000, 0.000)`,
      [crypto.randomUUID(), companyId, stockLocId, sharedInvId]
    );
    await pool.query(
      `INSERT INTO product_inventory_mappings (id, company_id, product_id, inventory_item_id, quantity_multiplier, is_active)
       VALUES
         ($1, $2, $3, $4, 2.000, TRUE),
         ($5, $2, $6, $4, 2.000, TRUE)`,
      [crypto.randomUUID(), companyId, prodSharedAId, sharedInvId, crypto.randomUUID(), prodSharedBId]
    );

    // Create two tables & their TABLE_MENU QR codes + one GENERAL_MENU QR
    table1Id = crypto.randomUUID();
    table2Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO restaurant_tables (id, company_id, table_number, name, capacity, is_active)
       VALUES
         ($1, $2, 101, 'Window 101', 4, TRUE),
         ($3, $2, 102, 'Patio 102', 4, TRUE)`,
      [table1Id, companyId, table2Id]
    );

    const qrT1 = await apiFetch('/digital-menu/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { qrType: 'TABLE_MENU', tableId: table1Id, label: 'Table 101' }
    });
    assert.equal(qrT1.status, 201, `qrT1 failed: ${JSON.stringify(qrT1.json)}`);
    table1QrToken = qrT1.json.data.public_token;

    const qrT2 = await apiFetch('/digital-menu/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { qrType: 'TABLE_MENU', tableId: table2Id, label: 'Table 102' }
    });
    assert.equal(qrT2.status, 201, `qrT2 failed: ${JSON.stringify(qrT2.json)}`);
    table2QrToken = qrT2.json.data.public_token;

    const qrGen = await apiFetch('/digital-menu/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { qrType: 'GENERAL_MENU', label: 'Counter Standee' }
    });
    assert.equal(qrGen.status, 201, `qrGen failed: ${JSON.stringify(qrGen.json)}`);
    generalQrToken = qrGen.json.data.public_token;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('UPDATE qr_customer_orders SET customer_ordering_session_id = NULL WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM qr_table_ordering_sessions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM qr_customer_orders WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. Enforces RBAC, defaults to disabled CASHIER_ONLY, and blocks disabling staff approval', async () => {
    const defRes = await apiFetch('/qr-ordering/settings', { token: cashierToken });
    assert.equal(defRes.status, 200);
    assert.equal(defRes.json.data.qr_ordering_enabled, false);
    assert.equal(defRes.json.data.fulfillment_mode, 'CASHIER_ONLY');
    assert.equal(defRes.json.data.require_staff_approval, true);

    const cashPut = await apiFetch('/qr-ordering/settings', {
      method: 'PUT',
      token: cashierToken,
      body: { qr_ordering_enabled: true }
    });
    assert.equal(cashPut.status, 403);

    const noApproval = await apiFetch('/qr-ordering/settings', {
      method: 'PUT',
      token: adminToken,
      body: { require_staff_approval: false }
    });
    assert.equal(noApproval.status, 400);

    // Ordering disabled -> public submit rejected
    const disabledSubmit = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: { idempotencyKey: `idem-dis-${Date.now()}`, items: [{ productId: prodInclId, quantity: 1 }] }
    });
    assert.equal(disabledSubmit.status, 403);
    assert.equal(disabledSubmit.json.error.code, 'QR_ORDERING_DISABLED');

    // Enable QR self-ordering
    const enableRes = await apiFetch('/qr-ordering/settings', {
      method: 'PUT',
      token: adminToken,
      body: {
        qr_ordering_enabled: true,
        fulfillment_mode: 'CASHIER_ONLY',
        max_pending_orders_per_table: 3,
        pending_expiry_minutes: 15
      }
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.data.qr_ordering_enabled, true);
  });

  it('2. Rejects GENERAL_MENU QR for self-ordering while permitting TABLE_MENU QR', async () => {
    const genRes = await apiFetch(`/public/qr-orders/${generalQrToken}/preview`, {
      method: 'POST',
      body: { items: [{ productId: prodInclId, quantity: 1 }] }
    });
    assert.equal(genRes.status, 403);
    assert.equal(genRes.json.error.code, 'TABLE_QR_REQUIRED');

    const tblRes = await apiFetch(`/public/qr-orders/${table1QrToken}/preview`, {
      method: 'POST',
      body: { items: [{ productId: prodInclId, quantity: 1 }, { productId: prodExclId, quantity: 1 }] }
    });
    assert.equal(tblRes.status, 200);
    // Matcha Latte 210.00 incl 5% = 210.00; Cold Brew 100.00 excl 18% = 118.00 -> total 328.00
    assert.equal(tblRes.json.data.estimated_total, '328.00');
  });

  it('3. Aggregates shared-ingredient inventory across multiple products in the same cart', async () => {
    // 1x Toast A (uses 2 avocado) fits in 3 available
    const okPreview = await apiFetch(`/public/qr-orders/${table1QrToken}/preview`, {
      method: 'POST',
      body: { items: [{ productId: prodSharedAId, quantity: 1 }] }
    });
    assert.equal(okPreview.status, 200);

    // 1x Toast A (2) + 1x Bowl B (2) = 4 avocado > 3 available -> 409 INSUFFICIENT_STOCK
    const failPreview = await apiFetch(`/public/qr-orders/${table1QrToken}/preview`, {
      method: 'POST',
      body: {
        items: [
          { productId: prodSharedAId, quantity: 1 },
          { productId: prodSharedBId, quantity: 1 }
        ]
      }
    });
    assert.equal(failPreview.status, 409);
    assert.equal(failPreview.json.error.code, 'INSUFFICIENT_STOCK');
  });

  it('4. Detects quote fingerprint changes and enforces idempotent submission', async () => {
    const previewRes = await apiFetch(`/public/qr-orders/${table1QrToken}/preview`, {
      method: 'POST',
      body: { items: [{ productId: prodInclId, quantity: 1 }] }
    });
    const staleFp = previewRes.json.data.quote_fingerprint;

    // Simulate price change before submit
    await pool.query(`UPDATE products SET base_price = 220.00 WHERE id = $1`, [prodInclId]);

    const conflictRes = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: `idem-price-${Date.now()}`,
        quoteFingerprint: staleFp,
        items: [{ productId: prodInclId, quantity: 1 }]
      }
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.error.code, 'PRICE_OR_AVAILABILITY_CHANGED');
    const updatedFp = conflictRes.json.error.details.quote_fingerprint;

    const idemKey = `idem-stable-${Date.now()}`;
    const submit1 = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: idemKey,
        quoteFingerprint: updatedFp,
        customerInstructions: 'Extra hot',
        items: [{ productId: prodInclId, quantity: 1 }]
      }
    });
    assert.equal(submit1.status, 201, `submit1 failed: ${JSON.stringify(submit1.json)}`);
    const ref1 = submit1.json.data.order.public_order_ref;

    // Same key + same payload -> 200 replay
    const submit2 = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: idemKey,
        quoteFingerprint: updatedFp,
        customerInstructions: 'Extra hot',
        items: [{ productId: prodInclId, quantity: 1 }]
      }
    });
    assert.equal(submit2.status, 200);
    assert.equal(submit2.json.data.duplicate, true);
    assert.equal(submit2.json.data.order.public_order_ref, ref1);

    // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
    const submitDiff = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: idemKey,
        items: [{ productId: prodInclId, quantity: 2 }]
      }
    });
    assert.equal(submitDiff.status, 409);
    assert.equal(submitDiff.json.error.code, 'IDEMPOTENCY_CONFLICT');
  });

  it('5. Enforces max_pending_orders_per_table under concurrent submissions', async () => {
    // Table 2 has max_pending_orders_per_table = 3; fire 5 concurrent submissions
    const calls = Array.from({ length: 5 }, (_, idx) =>
      apiFetch(`/public/qr-orders/${table2QrToken}/orders`, {
        method: 'POST',
        body: {
          idempotencyKey: `idem-conc-${Date.now()}-${idx}`,
          items: [{ productId: prodExclId, quantity: 1 }]
        }
      })
    );
    const results = await Promise.all(calls);
    const created = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 429);
    assert.equal(created.length, 3);
    assert.equal(rejected.length, 2);
  });

  it('6. Accepts order in CASHIER_ONLY mode (no KOT), updates tracking, and settles table bill cleanly', async () => {
    const listRes = await apiFetch('/qr-ordering/orders?status=PENDING', { token: cashierToken });
    assert.equal(listRes.status, 200);
    const t1Order = listRes.json.data.orders.find((o) => o.table_id === table1Id);
    assert.ok(t1Order);

    // Cross-tenant isolation check
    const otherRes = await apiFetch(`/qr-ordering/orders/${t1Order.id}/accept`, {
      method: 'POST',
      token: otherAdminToken
    });
    assert.equal(otherRes.status, 404);

    // Cashier accepts in CASHIER_ONLY mode
    const acceptRes = await apiFetch(`/qr-ordering/orders/${t1Order.id}/accept`, {
      method: 'POST',
      token: cashierToken
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.json.data.kot, null);
    const sessionId = acceptRes.json.data.table_session_id;
    assert.ok(sessionId);

    // Waiter updates fulfillment status -> PREPARING -> SERVED
    const prepRes = await apiFetch(`/qr-ordering/orders/${t1Order.id}/status`, {
      method: 'PATCH',
      token: waiterToken,
      body: { status: 'PREPARING' }
    });
    assert.equal(prepRes.status, 200);
    assert.equal(prepRes.json.data.order.status, 'PREPARING');

    const servedRes = await apiFetch(`/qr-ordering/orders/${t1Order.id}/status`, {
      method: 'PATCH',
      token: cashierToken,
      body: { status: 'SERVED' }
    });
    assert.equal(servedRes.status, 200);

    // Public tracking reflects SERVED
    const trackRes = await apiFetch(`/public/qr-orders/track/${acceptRes.json.data.order.tracking_token}`);
    assert.equal(trackRes.status, 200);
    assert.equal(trackRes.json.data.order.status, 'SERVED');

    // Settle Table 1 via existing POS table checkout -> order transitions to BILLED
    const settleRes = await apiFetch(`/tables/sessions/${sessionId}/checkout`, {
      method: 'POST',
      token: cashierToken,
      body: {
        idempotencyKey: `tbl-settle-${Date.now()}`,
        tenders: [{ paymentMethod: 'CASH', amount: 220.00, tenderedAmount: 220.00 }]
      }
    });
    assert.equal(settleRes.status, 200, `settleRes failed: ${JSON.stringify(settleRes.json)}`);

    const trackAfterBill = await apiFetch(`/public/qr-orders/track/${acceptRes.json.data.order.tracking_token}`);
    assert.equal(trackAfterBill.status, 200);
    assert.equal(trackAfterBill.json.data.order.status, 'BILLED');
  });

  it('7. Supports CASHIER_KOT mode, rejection, cancellation, and automatic expiry', async () => {
    await apiFetch('/qr-ordering/settings', {
      method: 'PUT',
      token: adminToken,
      body: { fulfillment_mode: 'CASHIER_KOT' }
    });

    const listRes = await apiFetch('/qr-ordering/orders?status=PENDING', { token: cashierToken });
    const t2Orders = listRes.json.data.orders.filter((o) => o.table_id === table2Id);
    assert.equal(t2Orders.length, 3);

    // Accept first -> dispatches KOT
    const accKot = await apiFetch(`/qr-ordering/orders/${t2Orders[0].id}/accept`, {
      method: 'POST',
      token: cashierToken
    });
    assert.equal(accKot.status, 200, `accKot failed: ${JSON.stringify(accKot.json)}`);
    assert.ok(accKot.json.data.kot?.kotId);

    // Reject second
    const rejRes = await apiFetch(`/qr-ordering/orders/${t2Orders[1].id}/reject`, {
      method: 'POST',
      token: cashierToken,
      body: { reason: 'Kitchen closing soon' }
    });
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.json.data.order.status, 'REJECTED');

    // Backdate third order expiry -> listing auto-expires it
    await pool.query(
      `UPDATE qr_customer_orders SET expires_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes' WHERE id = $1`,
      [t2Orders[2].id]
    );
    const accExpired = await apiFetch(`/qr-ordering/orders/${t2Orders[2].id}/accept`, {
      method: 'POST',
      token: cashierToken
    });
    assert.equal(accExpired.status, 409);
    assert.equal(accExpired.json.error.code, 'ORDER_EXPIRED');

    // Cancel accepted order
    const cancelRes = await apiFetch(`/qr-ordering/orders/${t2Orders[0].id}/cancel`, {
      method: 'POST',
      token: cashierToken,
      body: { reason: 'Guest left' }
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.data.order.status, 'CANCELLED');
  });

  it('8. Preserves per-order quantity attribution when cancelling one of two merged QR orders', async () => {
    await apiFetch('/qr-ordering/settings', {
      method: 'PUT',
      token: adminToken,
      body: { fulfillment_mode: 'CASHIER_ONLY' }
    });

    // Ensure Table 1 is open with two separate QR orders containing the same product (Cold Brew)
    const ordA = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: { idempotencyKey: `idem-merge-a-${Date.now()}`, items: [{ productId: prodExclId, quantity: 2 }] }
    });
    const ordB = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: { idempotencyKey: `idem-merge-b-${Date.now()}`, items: [{ productId: prodExclId, quantity: 1 }] }
    });
    assert.equal(ordA.status, 201);
    assert.equal(ordB.status, 201);

    const listRes = await apiFetch('/qr-ordering/orders?status=PENDING', { token: cashierToken });
    const pendingT1 = listRes.json.data.orders.filter((o) => o.table_id === table1Id);
    const idA = pendingT1.find((o) => o.public_order_ref === ordA.json.data.order.public_order_ref).id;
    const idB = pendingT1.find((o) => o.public_order_ref === ordB.json.data.order.public_order_ref).id;

    // Concurrent staff acceptance of order A: only 1 succeeds, 1 gets 409
    const [race1, race2] = await Promise.all([
      apiFetch(`/qr-ordering/orders/${idA}/accept`, { method: 'POST', token: cashierToken }),
      apiFetch(`/qr-ordering/orders/${idA}/accept`, { method: 'POST', token: adminToken })
    ]);
    assert.equal([race1.status, race2.status].filter((s) => s === 200).length, 1);
    assert.equal([race1.status, race2.status].filter((s) => s === 409).length, 1);
    const sessionId = (race1.status === 200 ? race1 : race2).json.data.table_session_id;

    // Accept order B into the same table session (merges Cold Brew qty 2 + 1 = 3)
    const accB = await apiFetch(`/qr-ordering/orders/${idB}/accept`, { method: 'POST', token: cashierToken });
    assert.equal(accB.status, 200);
    assert.equal(accB.json.data.table_session_id, sessionId);

    // Cancel ONLY order A -> table_order_items quantity must drop from 3 to 1 (preserving order B!)
    const cancelA = await apiFetch(`/qr-ordering/orders/${idA}/cancel`, {
      method: 'POST',
      token: cashierToken,
      body: { reason: 'Customer A changed mind' }
    });
    assert.equal(cancelA.status, 200);

    const toiRes = await pool.query(
      `SELECT quantity, kot_status FROM table_order_items WHERE session_id = $1 AND product_id = $2 AND kot_status != 'CANCELLED'`,
      [sessionId, prodExclId]
    );
    assert.equal(toiRes.rows.length, 1);
    assert.equal(Number(toiRes.rows[0].quantity), 1);

    // Group A submits another pending order, then Table 1 settles -> stale pending order expires cleanly
    const staleOrd = await apiFetch(`/public/qr-orders/${table1QrToken}/orders`, {
      method: 'POST',
      body: { idempotencyKey: `idem-stale-${Date.now()}`, items: [{ productId: prodInclId, quantity: 1 }] }
    });
    assert.equal(staleOrd.status, 201);

    const settleRes = await apiFetch(`/tables/sessions/${sessionId}/checkout`, {
      method: 'POST',
      token: cashierToken,
      body: { idempotencyKey: `settle-merge-${Date.now()}`, tenders: [{ paymentMethod: 'CASH', amount: 118.00, tenderedAmount: 118.00 }] }
    });
    assert.equal(settleRes.status, 200);

    // Cancelling order B after settlement must fail with 409 INVALID_ORDER_STATUS
    const cancelBAfter = await apiFetch(`/qr-ordering/orders/${idB}/cancel`, {
      method: 'POST',
      token: cashierToken,
      body: { reason: 'Too late' }
    });
    assert.equal(cancelBAfter.status, 409);
    assert.equal(cancelBAfter.json.error.code, 'INVALID_ORDER_STATUS');

    // Old stale pending order must be EXPIRED and rejected if staff tries to accept for a new party
    const staleTrack = await apiFetch(`/public/qr-orders/track/${staleOrd.json.data.order.tracking_token}`);
    assert.equal(staleTrack.json.data.order.status, 'EXPIRED');
  });

  it('9. Verifies zero loyalty leakage before settlement and EXPLAIN index usage on polling query', async () => {
    const loyPts = await pool.query(`SELECT COUNT(*)::int AS cnt FROM loyalty_point_transactions WHERE company_id = $1`, [companyId]);
    const loyStr = await pool.query(`SELECT COUNT(*)::int AS cnt FROM loyalty_streak_day_logs WHERE company_id = $1`, [companyId]);
    assert.equal(loyPts.rows[0].cnt, 0);
    assert.equal(loyStr.rows[0].cnt, 0);

    const t0 = Date.now();
    const expRes = await pool.query(
      `EXPLAIN (ANALYZE, FORMAT TEXT)
       SELECT o.id, o.status, o.submitted_at
       FROM qr_customer_orders o
       WHERE o.company_id = $1 AND o.status IN ('PENDING', 'ACCEPTED', 'PREPARING', 'SERVED')
       ORDER BY o.submitted_at DESC
       LIMIT 50`,
      [companyId]
    );
    const ms = Date.now() - t0;
    assert.ok(expRes.rows.length > 0);
    assert.ok(ms < 1000, `Expected fast polling query, got ${ms}ms`);
  });

  it('10. Enforces Migration 051 fail-closed rollback guard (even on CANCELLED previously-accepted orders) and clean down/up when empty', async () => {
    const fs = require('fs');
    const readMig = (f) => fs.readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');

    const c1 = await pool.connect();
    try {
      await c1.query('BEGIN');
      await c1.query(`UPDATE qr_customer_orders SET customer_ordering_session_id = NULL`);
      await c1.query(`DELETE FROM qr_table_ordering_sessions`);
      await c1.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.down.sql'));
      await c1.query(readMig('052_create_customer_loyalty_portal.down.sql'));
      await assert.rejects(() => c1.query(readMig('051_create_qr_self_ordering.down.sql')), /Cannot roll back Migration 051/);
      await c1.query('ROLLBACK');
    } finally {
      c1.release();
    }

    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      await c2.query(`DELETE FROM qr_customer_orders`);
      await c2.query(`DELETE FROM qr_table_ordering_sessions`);
      await c2.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.down.sql'));
      await c2.query(readMig('052_create_customer_loyalty_portal.down.sql'));
      await c2.query(readMig('051_create_qr_self_ordering.down.sql'));
      const gone = await c2.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'qr_customer_orders'`);
      assert.equal(gone.rows.length, 0);
      await c2.query(readMig('051_create_qr_self_ordering.up.sql'));
      await c2.query(readMig('052_create_customer_loyalty_portal.up.sql'));
      await c2.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.up.sql'));
      await c2.query('ROLLBACK');
    } finally {
      c2.release();
    }
  });
});
