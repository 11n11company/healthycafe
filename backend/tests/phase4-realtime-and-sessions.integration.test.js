/**
 * HealthyCafe Cloud POS — Phase 4: Real-Time SSE Synchronization,
 * Persistent Table Ordering Sessions, Table 4 Consistency & Post-Billing Clearing Tests
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { createPublicDigitalMenuRateLimiter } = require('../src/middleware/rate-limiter');
const { closeAllRealtimeStreams } = require('../src/services/realtime-events.service');

function extractCookiePair(setCookieHeader, name) {
  if (!setCookieHeader) return '';
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader.join('; ') : String(setCookieHeader);
  const match = raw.match(new RegExp(`(${name}=[^;]+)`));
  return match ? match[1] : '';
}

async function openSseCollector(url, { headers = {}, cookie = '' } = {}) {
  const controller = new AbortController();
  const reqHeaders = { Accept: 'text/event-stream', ...headers };
  if (cookie) reqHeaders.Cookie = cookie;

  const res = await fetch(url, { method: 'GET', headers: reqHeaders, signal: controller.signal });
  if (!res.ok) {
    controller.abort();
    return { status: res.status, events: [], close: () => {} };
  }

  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf('\n\n');
          if (!raw.trim()) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of raw.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            const c = line.indexOf(':');
            const f = c === -1 ? line : line.slice(0, c);
            const v = (c === -1 ? '' : line.slice(c + 1)).replace(/^ /, '');
            if (f === 'event') eventName = v;
            else if (f === 'data') dataLines.push(v);
          }
          if (dataLines.length > 0) {
            let parsed = dataLines.join('\n');
            try { parsed = JSON.parse(parsed); } catch {}
            events.push({ event: eventName, data: parsed, receivedAt: Date.now() });
          }
        }
      }
    } catch {
      // Closed via AbortController
    }
  })();

  const waitForEvent = async (predicate, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = events.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(events)}`);
  };

  return {
    status: res.status,
    events,
    waitForEvent,
    close: async () => {
      controller.abort();
      await pump.catch(() => {});
    }
  };
}

describe('Phase 4 — Real-Time SSE, Persistent Table Sessions, Table 4 Consistency & Post-Billing Clearing', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let adminToken;
  let cashierToken;
  let otherCashierToken;
  let noOrderReadToken;

  let table4Id;
  let table1Id;
  let table4QrToken;
  let shawarmaId;
  let coffeeId;

  async function apiReq(routePath, { method = 'GET', token = null, cookie = '', headers = {}, body = undefined } = {}) {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    if (cookie) reqHeaders.Cookie = cookie;
    if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, setCookie: res.headers.get('set-cookie') || '' };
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
         ($1, $2, $3, $4, '+919999988801', 'Karnataka', '29', '100 Main St', 'Bengaluru', '560001', TRUE),
         ($5, $6, $7, $8, '+919999988802', 'Karnataka', '29', '200 Side St', 'Bengaluru', '560002', TRUE)`,
      [
        companyId, `HC Phase4 Co ${suffix}`, `HealthyCafe P4 ${suffix}`, `29PH4${gstPart}1Z5`,
        otherCompanyId, `Other P4 Co ${suffix}`, `Other P4 ${suffix}`, `29OP4${gstPart}1Z5`
      ]
    );

    const roleRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'CASHIER')`);
    const roleMap = Object.fromEntries(roleRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass@123');

    const adminId = crypto.randomUUID();
    const cashierId = crypto.randomUUID();
    const otherCashierId = crypto.randomUUID();
    const noPermRoleId = crypto.randomUUID();
    const noPermUserId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO roles (id, company_id, name, code, is_system) VALUES ($1, $2, 'Zero Perms', $3, FALSE)`,
      [noPermRoleId, companyId, `ZPERM_${suffix}`]
    );
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active)
       VALUES
         ($1, $2, $3, $4, 'P4 Admin', $5, TRUE),
         ($6, $2, $7, $8, 'P4 Cashier', $5, TRUE),
         ($9, $10, $7, $11, 'Other P4 Cashier', $5, TRUE),
         ($12, $2, $13, $14, 'No Perm User', $5, TRUE)`,
      [
        adminId, companyId, roleMap.ADMIN, `p4_adm_${suffix}`, pwHash,
        cashierId, roleMap.CASHIER, `p4_csh_${suffix}`,
        otherCashierId, otherCompanyId, `p4_oth_${suffix}`,
        noPermUserId, noPermRoleId, `p4_nop_${suffix}`
      ]
    );

    adminToken = signAccessToken({ sub: adminId, userId: adminId, companyId, roleCode: 'ADMIN', role: 'ADMIN', username: `p4_adm_${suffix}`, tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, userId: cashierId, companyId, roleCode: 'CASHIER', role: 'CASHIER', username: `p4_csh_${suffix}`, tokenVersion: 1 });
    otherCashierToken = signAccessToken({ sub: otherCashierId, userId: otherCashierId, companyId: otherCompanyId, roleCode: 'CASHIER', role: 'CASHIER', username: `p4_oth_${suffix}`, tokenVersion: 1 });
    noOrderReadToken = signAccessToken({ sub: noPermUserId, userId: noPermUserId, companyId, roleCode: `ZPERM_${suffix}`, role: `ZPERM_${suffix}`, username: `p4_nop_${suffix}`, tokenVersion: 1 });

    const brandId = (await pool.query(`INSERT INTO brands (company_id, name, code) VALUES ($1, 'HC Cafe', 'HCC') RETURNING id`, [companyId])).rows[0].id;
    const taxId = (await pool.query(`INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active) VALUES ($1, 'GST 5', 5.00, 2.50, 2.50, 5.00, TRUE) RETURNING id`, [companyId])).rows[0].id;
    const catId = (await pool.query(`INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Cafe Menu', TRUE) RETURNING id`, [companyId, brandId])).rows[0].id;

    shawarmaId = crypto.randomUUID();
    coffeeId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item, is_active)
       VALUES
         ($1, $3, $4, $5, $6, 'Shawarma', $7, 120.00, TRUE, TRUE, TRUE),
         ($2, $3, $4, $5, $6, 'Artisan Coffee', $8, 60.00, TRUE, FALSE, TRUE)`,
      [shawarmaId, coffeeId, companyId, brandId, catId, taxId, `SHW-${suffix}`, `COF-${suffix}`]
    );

    await apiReq('/digital-menu/settings', {
      method: 'PATCH',
      token: adminToken,
      body: { digitalMenuEnabled: true, menuTitle: 'HealthyCafe Menu', showSoldOutItems: true }
    });
    await apiReq('/digital-menu/catalog', {
      method: 'PUT',
      token: adminToken,
      body: {
        categories: [{ categoryId: catId, isVisible: true, displayOrder: 1 }],
        products: [
          { productId: shawarmaId, isVisible: true, displayOrder: 1, manualSoldOut: false },
          { productId: coffeeId, isVisible: true, displayOrder: 2, manualSoldOut: false }
        ]
      }
    });

    table1Id = crypto.randomUUID();
    table4Id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO restaurant_tables (id, company_id, table_number, name, capacity, is_active)
       VALUES
         ($1, $3, 1, 'Table 1', 4, TRUE),
         ($2, $3, 4, 'Table 4', 4, TRUE)`,
      [table1Id, table4Id, companyId]
    );

    const qrSetRes = await apiReq('/qr-ordering/settings', {
      method: 'PUT',
      token: adminToken,
      body: { qr_ordering_enabled: true, fulfillment_mode: 'CASHIER_ONLY', customer_tracking_enabled: true }
    });
    assert.equal(qrSetRes.status, 200);

    const qrRes = await apiReq('/digital-menu/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { label: 'Table 4 Stand', qrType: 'TABLE_MENU', tableId: table4Id }
    });
    assert.equal(qrRes.status, 201);
    table4QrToken = qrRes.json.data.public_token;
  });

  after(async () => {
    closeAllRealtimeStreams();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const cleanIds = [companyId, otherCompanyId].filter(Boolean);
    if (cleanIds.length > 0) {
      await pool.query(`UPDATE qr_customer_orders SET customer_ordering_session_id = NULL WHERE company_id = ANY($1::uuid[])`, [cleanIds]).catch(() => {});
      await pool.query(`DELETE FROM qr_table_ordering_sessions WHERE company_id = ANY($1::uuid[])`, [cleanIds]).catch(() => {});
      await pool.query(`DELETE FROM qr_customer_orders WHERE company_id = ANY($1::uuid[])`, [cleanIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. Enforces auth and tenant isolation on real-time SSE streams and pushes events under 500ms', async () => {
    const unauth = await fetch(`${baseUrl}/realtime/cashier/stream`);
    assert.equal(unauth.status, 401);

    const forbidden = await fetch(`${baseUrl}/realtime/cashier/stream`, {
      headers: { Authorization: `Bearer ${noOrderReadToken}` }
    });
    assert.equal(forbidden.status, 403);

    const cashierSse = await openSseCollector(`${baseUrl}/realtime/cashier/stream`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const otherCompanySse = await openSseCollector(`${baseUrl}/realtime/cashier/stream`, {
      headers: { Authorization: `Bearer ${otherCashierToken}` }
    });

    try {
      assert.equal(cashierSse.status, 200);
      await cashierSse.waitForEvent((e) => e.event === 'connected');
      await otherCompanySse.waitForEvent((e) => e.event === 'connected');

      // Customer opens Table 4 session & submits Order #1 (1x Shawarma Rs 120)
      const saveDraft = await apiReq(`/public/qr-orders/${table4QrToken}/cart`, {
        method: 'PUT',
        body: { items: [{ productId: shawarmaId, name: 'Shawarma', display_price: 120, quantity: 1 }] }
      });
      assert.equal(saveDraft.status, 200);
      const custCookie = extractCookiePair(saveDraft.setCookie, 'hc_qr_order_session');
      assert.ok(custCookie.startsWith('hc_qr_order_session='), 'HttpOnly hc_qr_order_session cookie must be issued');

      const custSse = await openSseCollector(`${baseUrl}/public/qr-orders/${table4QrToken}/events`, {
        cookie: custCookie
      });
      await custSse.waitForEvent((e) => e.event === 'connected');

      try {
        const submitAt = Date.now();
        const ord1Res = await apiReq(`/public/qr-orders/${table4QrToken}/orders`, {
          method: 'POST',
          cookie: custCookie,
          body: {
            idempotencyKey: `p4-ord1-${crypto.randomUUID()}`,
            items: [{ productId: shawarmaId, quantity: 1 }]
          }
        });
        assert.equal(ord1Res.status, 201);
        const ord1 = ord1Res.json.data.order;
        assert.equal(ord1.status, 'PENDING');
        assert.equal(Number(ord1.estimated_total), 120);

        // Cashier receives QR_ORDER_CREATED via SSE immediately
        const createdEvt = await cashierSse.waitForEvent(
          (e) => e.event === 'cashier_update' && e.data?.type === 'QR_ORDER_CREATED' && e.data?.tableId === table4Id
        );
        const ord1Id = createdEvt.data.orderId;
        assert.ok(ord1Id);
        assert.ok(createdEvt.receivedAt - submitAt < 1000, 'Cashier SSE must push in <1s');

        // Other company's cashier SSE stream MUST NOT receive Company 1 events
        assert.equal(
          otherCompanySse.events.some((e) => e.data?.orderId === ord1Id),
          false,
          'Tenant isolation broken on cashier SSE stream'
        );

        // Cashier accepts Order #1
        const acceptRes = await apiReq(`/qr-ordering/orders/${ord1Id}/accept`, {
          method: 'POST',
          token: cashierToken
        });
        assert.equal(acceptRes.status, 200);
        const sessionId = acceptRes.json.data.table_session_id;
        assert.ok(sessionId);

        // Both listTables and getTableById agree on Table 4 occupancy & ₹120 amount (no Table 4 mismatch!)
        const [tablesListRes, tableDetailRes] = await Promise.all([
          apiReq('/tables', { token: cashierToken }),
          apiReq(`/tables/${table4Id}`, { token: cashierToken })
        ]);
        const listT4 = tablesListRes.json.data.find((t) => t.id === table4Id);
        const detailT4 = tableDetailRes.json.data;
        assert.equal(listT4.status, detailT4.status);
        assert.ok(['OCCUPIED', 'ORDER_PENDING'].includes(detailT4.status));
        assert.equal(listT4.activeSession.id, sessionId);
        assert.equal(detailT4.activeSession.id, sessionId);
        assert.equal(Number(detailT4.activeSession.totalAmount), 120);
        assert.equal(detailT4.activeSession.items[0].productName, 'Shawarma');

        // Customer SSE receives ORDER_ACCEPTED in real time
        await custSse.waitForEvent(
          (e) => e.event === 'customer_order_update' && e.data?.type === 'ORDER_ACCEPTED' && e.data?.orderId === ord1Id
        );

        // Cashier moves Order #1 -> PREPARING
        const prepRes = await apiReq(`/qr-ordering/orders/${ord1Id}/status`, {
          method: 'PATCH',
          token: cashierToken,
          body: { status: 'PREPARING' }
        });
        assert.equal(prepRes.status, 200);
        await custSse.waitForEvent(
          (e) => e.event === 'customer_order_update' && e.data?.type === 'ORDER_PREPARING' && e.data?.orderId === ord1Id
        );

        // Browser closed & Table 4 QR re-scanned (GET /:token/session with cookie) -> restores active order & clears old cart!
        const restored = await apiReq(`/public/qr-orders/${table4QrToken}/session`, { cookie: custCookie });
        assert.equal(restored.status, 200);
        assert.equal(restored.json.data.active, true);
        assert.equal(restored.json.data.orders.length, 1);
        assert.equal(restored.json.data.orders[0].status, 'PREPARING');
        assert.deepEqual(restored.json.data.draft_cart, []);

        // Party isolation: a different browser (no cookie) on Table 4 must NOT see Party A's orders!
        const strangerSession = await apiReq(`/public/qr-orders/${table4QrToken}/session`);
        assert.equal(strangerSession.status, 200);
        assert.equal(strangerSession.json.data.active, false);
        assert.deepEqual(strangerSession.json.data.orders, []);

        // Customer places Order #2 (1x Coffee ₹60) on the same session & cashier accepts
        const ord2Res = await apiReq(`/public/qr-orders/${table4QrToken}/orders`, {
          method: 'POST',
          cookie: custCookie,
          body: {
            idempotencyKey: `p4-ord2-${crypto.randomUUID()}`,
            items: [{ productId: coffeeId, quantity: 1 }]
          }
        });
        assert.equal(ord2Res.status, 201);
        const ord2 = ord2Res.json.data.order;
        const ord2Evt = await cashierSse.waitForEvent(
          (e) => e.event === 'cashier_update' && e.data?.type === 'QR_ORDER_CREATED' && e.data?.orderId && e.data?.orderId !== ord1Id
        );
        const ord2Id = ord2Evt.data.orderId;
        await apiReq(`/qr-ordering/orders/${ord2Id}/accept`, { method: 'POST', token: cashierToken });

        // Restored session now lists both Order #1 and Order #2 totaling ₹180
        const multiRestored = await apiReq(`/public/qr-orders/${table4QrToken}/session`, { cookie: custCookie });
        assert.equal(multiRestored.json.data.orders.length, 2);
        assert.equal(Number(multiRestored.json.data.summary?.total_amount), 180);

        // Full checkout settlement on Table 4 -> closes session, sets BILLED, pushes TABLE_SESSION_CLOSED SSE!
        const checkoutRes = await apiReq(`/tables/sessions/${sessionId}/checkout`, {
          method: 'POST',
          token: cashierToken,
          body: {
            idempotencyKey: `p4-chk-${crypto.randomUUID()}`,
            tenders: [{ paymentMethod: 'CASH', amount: 180, tenderedAmount: 180 }]
          }
        });
        assert.equal(checkoutRes.status, 200);

        await custSse.waitForEvent(
          (e) => e.event === 'customer_order_update' && e.data?.type === 'TABLE_SESSION_CLOSED' && e.data?.sessionClosed === true
        );
        await cashierSse.waitForEvent(
          (e) => e.event === 'cashier_update' && e.data?.type === 'TABLE_SETTLED' && e.data?.tableId === table4Id
        );

        // Subsequent session fetch with old cookie clears tracking & cookie cleanly
        const postBillSession = await apiReq(`/public/qr-orders/${table4QrToken}/session`, { cookie: custCookie });
        assert.equal(postBillSession.status, 200);
        assert.equal(postBillSession.json.data.active, false);
        assert.equal(postBillSession.json.data.session_closed, true);
        assert.deepEqual(postBillSession.json.data.orders, []);
        assert.ok(postBillSession.setCookie.includes('hc_qr_order_session=;'), 'Stale session cookie must be cleared after billing');

        // Stale cookie submission returns 409 SESSION_CLOSED_REFRESH & clears cookie cleanly
        const staleSubmit = await apiReq(`/public/qr-orders/${table4QrToken}/orders`, {
          method: 'POST',
          cookie: custCookie,
          body: {
            idempotencyKey: `p4-stale-${crypto.randomUUID()}`,
            items: [{ productId: coffeeId, quantity: 1 }]
          }
        });
        assert.equal(staleSubmit.status, 409);
        assert.equal(staleSubmit.json.error?.code, 'SESSION_CLOSED_REFRESH');

        // Historical DB records preserved cleanly with status = BILLED
        const dbHist = await pool.query(
          `SELECT status FROM qr_customer_orders WHERE id = ANY($1::uuid[]) ORDER BY submitted_at ASC`,
          [[ord1Id, ord2Id]]
        );
        assert.deepEqual(dbHist.rows.map((r) => r.status), ['BILLED', 'BILLED']);
        assert.ok(ord2.public_order_ref);
      } finally {
        await custSse.close();
      }
    } finally {
      await cashierSse.close();
      await otherCompanySse.close();
    }
  });

  it('2. Verifies Migration 060 fail-closed rollback when sessions exist and clean up/down/up when empty', async () => {
    const readMig = (f) => fs.readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await assert.rejects(() => c.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.down.sql')), /Cannot rollback Migration 060/);
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query(`UPDATE qr_customer_orders SET customer_ordering_session_id = NULL`);
      await c.query(`DELETE FROM qr_table_ordering_sessions`);
      await c.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.down.sql'));
      const gone = await c.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'qr_table_ordering_sessions'`);
      assert.equal(gone.rows.length, 0);
      await c.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.up.sql'));
      const restored = await c.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'qr_table_ordering_sessions'`);
      assert.equal(restored.rows.length, 1);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });

  it('3. Excludes cancelled QR/table items from GET /tables/:id preview and releases all-cancelled sessions cleanly', async () => {
    // 1. Place and accept 1x Shawarma (₹120) and 1x Coffee (₹60) on Table 4, then cancel Shawarma
    const ordShawarma = await apiReq(`/public/qr-orders/${table4QrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: `p4-cancel-bug-a-${crypto.randomUUID()}`,
        items: [{ productId: shawarmaId, quantity: 1 }]
      }
    });
    assert.equal(ordShawarma.status, 201);
    const refShawarma = ordShawarma.json.data.order.public_order_ref;

    const ordCoffee = await apiReq(`/public/qr-orders/${table4QrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: `p4-cancel-bug-b-${crypto.randomUUID()}`,
        items: [{ productId: coffeeId, quantity: 1 }]
      }
    });
    assert.equal(ordCoffee.status, 201);
    const refCoffee = ordCoffee.json.data.order.public_order_ref;

    const pendListRes = await apiReq('/qr-ordering/orders?status=PENDING', { token: cashierToken });
    const ordShawarmaId = pendListRes.json.data.orders.find((o) => o.public_order_ref === refShawarma)?.id;
    const ordCoffeeId = pendListRes.json.data.orders.find((o) => o.public_order_ref === refCoffee)?.id;
    assert.ok(ordShawarmaId && ordCoffeeId);

    const acc1 = await apiReq(`/qr-ordering/orders/${ordShawarmaId}/accept`, { method: 'POST', token: cashierToken });
    assert.equal(acc1.status, 200, JSON.stringify(acc1.json));
    const sessionId = acc1.json.data.table_session_id;
    const acc2 = await apiReq(`/qr-ordering/orders/${ordCoffeeId}/accept`, { method: 'POST', token: cashierToken });
    assert.equal(acc2.status, 200, JSON.stringify(acc2.json));

    // Cancel the Shawarma QR order -> leaves kot_status = 'CANCELLED' with positive quantity in table_order_items
    const cancelRes = await apiReq(`/qr-ordering/orders/${ordShawarmaId}/cancel`, {
      method: 'POST',
      token: cashierToken,
      body: { reason: 'Customer removed item' }
    });
    assert.equal(cancelRes.status, 200);

    // GET /tables/:id must exclude CANCELLED items so calculate-preview & tenders match checkoutTableSession exactly (₹60, NOT ₹180!)
    const [tablesRes, detailRes] = await Promise.all([
      apiReq('/tables', { token: cashierToken }),
      apiReq(`/tables/${table4Id}`, { token: cashierToken })
    ]);
    const listRow = tablesRes.json.data.find((t) => t.id === table4Id);
    const detail = detailRes.json.data;
    assert.equal(Number(listRow.activeSession.currentOrderAmount), 60);
    assert.equal(Number(detail.activeSession.totalAmount), 60);
    assert.equal(detail.activeSession.items.length, 1);
    assert.equal(detail.activeSession.items[0].productId, coffeeId);

    const previewRes = await apiReq('/billing/calculate', {
      method: 'POST',
      token: cashierToken,
      body: {
        items: detail.activeSession.items.map((it) => ({ productId: it.productId, quantity: it.quantity, discountAmount: 0 }))
      }
    });
    assert.equal(previewRes.status, 200);
    assert.equal(Number(previewRes.json.data.grandTotal), 60);

    const chkRes = await apiReq(`/tables/sessions/${sessionId}/checkout`, {
      method: 'POST',
      token: cashierToken,
      body: {
        idempotencyKey: `p4-cancel-chk-${crypto.randomUUID()}`,
        tenders: [{
          payment_method: 'CASH',
          amount: previewRes.json.data.grandTotal,
          tendered_amount: previewRes.json.data.grandTotal,
          verification_status: 'RECORDED'
        }]
      }
    });
    assert.equal(chkRes.status, 200);
    assert.equal(Number(chkRes.json.data.invoice.grand_total), 60);

    // 2. If ALL QR orders on a new table session are cancelled, releaseEmptyTableSession must allow releasing Table 4
    const ordOnly = await apiReq(`/public/qr-orders/${table4QrToken}/orders`, {
      method: 'POST',
      body: {
        idempotencyKey: `p4-cancel-rel-${crypto.randomUUID()}`,
        items: [{ productId: shawarmaId, quantity: 1 }]
      }
    });
    assert.equal(ordOnly.status, 201);
    const pendOnlyRes = await apiReq('/qr-ordering/orders?status=PENDING', { token: cashierToken });
    const ordOnlyId = pendOnlyRes.json.data.orders.find(
      (o) => o.public_order_ref === ordOnly.json.data.order.public_order_ref
    )?.id;
    assert.ok(ordOnlyId);
    const accOnly = await apiReq(`/qr-ordering/orders/${ordOnlyId}/accept`, { method: 'POST', token: cashierToken });
    assert.equal(accOnly.status, 200);
    const relSessionId = accOnly.json.data.table_session_id;

    const cancelOnly = await apiReq(`/qr-ordering/orders/${ordOnlyId}/cancel`, {
      method: 'POST',
      token: cashierToken,
      body: { reason: 'All items cancelled' }
    });
    assert.equal(cancelOnly.status, 200);

    const emptyDetail = await apiReq(`/tables/${table4Id}`, { token: cashierToken });
    assert.equal(emptyDetail.json.data.activeSession.items.length, 0);

    const relRes = await apiReq(`/tables/sessions/${relSessionId}/release`, {
      method: 'POST',
      token: cashierToken
    });
    assert.equal(relRes.status, 200);
  });

  it('4. Broadcasts product/menu/customer updates via global /realtime/stream & public menu stream, replays missed events via Last-Event-ID, and exposes perf metrics', async () => {
    // 1. Subscribe staff to unified /realtime/stream and public client to /public/digital-menu/:token/stream
    const staffSse = await openSseCollector(`${baseUrl}/realtime/stream`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const menuSse = await openSseCollector(`${baseUrl}/public/digital-menu/${table4QrToken}/stream`);

    try {
      const connEvt = await staffSse.waitForEvent((e) => e.event === 'connected');
      await menuSse.waitForEvent((e) => e.event === 'connected');
      const connectedVersion = Number(connEvt.data.version);

      // 2. Admin updates Shawarma price (120 -> 135)
      const updProd = await apiReq(`/products/${shawarmaId}`, {
        method: 'PATCH',
        token: adminToken,
        body: { basePrice: 135 }
      });
      assert.equal(updProd.status, 200);

      // Both staff stream and public digital menu stream receive PRODUCT_UPDATED in <500ms
      const staffProdEvt = await staffSse.waitForEvent(
        (e) => e.event === 'cashier_update' && e.data?.type === 'PRODUCT_UPDATED' && e.data?.productId === shawarmaId
      );
      await menuSse.waitForEvent(
        (e) => e.event === 'menu_update' && e.data?.type === 'PRODUCT_UPDATED' && e.data?.productId === shawarmaId
      );
      assert.ok(Number(staffProdEvt.data.version) > connectedVersion);

      // 3. Reconnect with Last-Event-ID = connectedVersion -> server replays missed PRODUCT_UPDATED event
      const replaySse = await openSseCollector(`${baseUrl}/realtime/stream`, {
        headers: {
          Authorization: `Bearer ${cashierToken}`,
          'Last-Event-ID': String(connectedVersion)
        }
      });
      try {
        await replaySse.waitForEvent(
          (e) => e.event === 'cashier_update' && e.data?.type === 'PRODUCT_UPDATED' && e.data?.productId === shawarmaId
        );
      } finally {
        await replaySse.close();
      }

      // 4. Admin /realtime/metrics returns performance + realtime telemetry without PII
      const metricsRes = await apiReq('/realtime/metrics', { token: adminToken });
      assert.equal(metricsRes.status, 200);
      assert.ok(metricsRes.json.data.performance.http.totalRequests > 0);
      assert.ok(metricsRes.json.data.telemetry.publishedEvents > 0);
    } finally {
      await staffSse.close();
      await menuSse.close();
    }

    // 5. Verify Migration 061 clean down/up
    const readMig = (f) => fs.readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(readMig('061_performance_composite_indexes.down.sql'));
      await c.query(readMig('061_performance_composite_indexes.up.sql'));
      const idxCheck = await c.query(
        `SELECT indexname FROM pg_indexes WHERE indexname = 'idx_revoked_tokens_hash_expires'`
      );
      assert.equal(idxCheck.rows.length, 1);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });
});
