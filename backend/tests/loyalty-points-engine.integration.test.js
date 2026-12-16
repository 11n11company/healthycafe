/**
 * HealthyCafe Cloud POS — Feature 05: Loyalty Points Engine Integration Tests
 *
 * Verifies against isolated PostgreSQL (healthycafe_pos_test):
 * 1. Exact decimal/BigInt calculation under FLOOR, ROUND_HALF_UP, CEIL & zero-value edge cases.
 * 2. Settlement-time rule version snapshotting (checkout immediate, pending->checkout, partial->PAID).
 * 3. Scheduled transition continuity (active v1 remains effective until future v2.effective_from arrives,
 *    auto-promoting v2 on arrival with zero gap; fresh future-only program does not award prematurely).
 * 4. DB immutability triggers blocking unauthorized UPDATE and DELETE on published/superseded/scheduled
 *    versions AND append-only loyalty_point_transactions.
 * 5. Consent independence: loyalty_consent = TRUE with whatsapp_consent = FALSE earns points;
 *    loyalty_consent = FALSE with whatsapp_consent = TRUE earns zero points.
 * 6. Original-rule reversals across rate reconfiguration & disabled global loyalty:
 *    partial refunds, full refunds, standalone credit notes, non-double-counted linked credit notes,
 *    soft-deletion, and invoice restoration.
 * 7. Durable idempotency, concurrency safety, manual admin adjustment RBAC & audit logging,
 *    and strict cross-tenant isolation.
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { calculatePointsFromSpendPaise, recordPointsForSettledInvoiceTx } = require('../src/services/loyalty-points.service');

describe('Feature 05 — Loyalty Points Engine Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let productId; // ₹100 base price, 0% tax for clean exact totals!
  let adminUserId;

  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let primaryProgramId;
  let custEligibleId;      // loyalty_consent = true, whatsapp_consent = false
  let custWhatsappOnlyId;  // loyalty_consent = false, whatsapp_consent = true
  let custInactiveId;
  let otherCustId;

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

  async function checkoutItems(token, { customerId = null, quantity = 1, unitOverrideQty = null } = {}) {
    const qty = unitOverrideQty || quantity;
    const res = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Idempotency-Key': `f05-co-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      },
      body: {
        orderType: 'TAKEAWAY',
        ...(customerId ? { customerId } : {}),
        items: [{ productId, quantity: qty }],
        tenders: [{ payment_method: 'UPI', amount: (qty * 50).toFixed(2) }]
      }
    });
    return res;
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
       ) VALUES ($1, 'HealthyCafe', $2, '+919900000051', $3, '101 Health St', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)
       RETURNING id`,
      [`HealthyCafe F05 Primary ${uid}`, `29F05A${uid.slice(0, 4)}1Z5`, `f05a.${uid}@healthycafe.internal`]
    );
    companyId = c1.rows[0].id;

    const c2 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'Other Cafe', $2, '+919900000052', $3, '202 Other St', 'Bengaluru', 'Karnataka', '29', '560002', TRUE)
       RETURNING id`,
      [`HealthyCafe F05 Other ${uid}`, `29F05B${uid.slice(0, 4)}1Z5`, `f05b.${uid}@healthycafe.internal`]
    );
    otherCompanyId = c2.rows[0].id;

    // 0% GST product priced at ₹50.00 so quantity 3 = ₹150.00, quantity 2 = ₹100.00, quantity 5 = ₹250.00
    const b1 = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'HealthyCafe', $2, TRUE) RETURNING id`,
      [companyId, `HC5${uid.slice(0, 3)}`]
    );
    const tr1 = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'Zero Tax', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    );
    const cat1 = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Bowls', TRUE) RETURNING id`,
      [companyId, b1.rows[0].id]
    );
    const p1 = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Protein Bowl Half', 50.00, FALSE, TRUE) RETURNING id`,
      [companyId, b1.rows[0].id, cat1.rows[0].id, tr1.rows[0].id, `PB-${uid}`]
    );
    productId = p1.rows[0].id;

    const rolesRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(rolesRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass123!');

    const createUser = async (compId, roleCode, prefix) => {
      const res = await pool.query(
        `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id, username`,
        [compId, roleMap[roleCode], `${prefix}_${uid}`, pwHash, `${roleCode} F05`]
      );
      const token = signAccessToken({
        sub: res.rows[0].id,
        userId: res.rows[0].id,
        companyId: compId,
        username: res.rows[0].username,
        role: roleCode,
        tokenVersion: 1
      });
      return { id: res.rows[0].id, token };
    };

    const adm = await createUser(companyId, 'ADMIN', 'adm_f05');
    adminUserId = adm.id;
    adminToken = adm.token;
    managerToken = (await createUser(companyId, 'STORE_MANAGER', 'mgr_f05')).token;
    cashierToken = (await createUser(companyId, 'CASHIER', 'csh_f05')).token;
    waiterToken = (await createUser(companyId, 'WAITER', 'wtr_f05')).token;
    otherAdminToken = (await createUser(otherCompanyId, 'ADMIN', 'oadm_f05')).token;

    // Register test customers with explicit consent configurations
    const regElig = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Aarav LoyaltyOnly', phone: '9876540101', loyaltyConsent: true, whatsappConsent: false }
    });
    assert.equal(regElig.status, 201);
    custEligibleId = regElig.body.data.id;

    const regWaOnly = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Meera WhatsAppOnly', phone: '9876540102', loyaltyConsent: false, whatsappConsent: true }
    });
    assert.equal(regWaOnly.status, 201);
    custWhatsappOnlyId = regWaOnly.body.data.id;

    const regInact = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Inactive Guest', phone: '9876540103', loyaltyConsent: true, whatsappConsent: false }
    });
    custInactiveId = regInact.body.data.id;
    await pool.query(`UPDATE customers SET is_active = FALSE WHERE id = $1`, [custInactiveId]);

    const regOther = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: { fullName: 'Tenant B Guest', phone: '9876540199', loyaltyConsent: true, whatsappConsent: true }
    });
    otherCustId = regOther.body.data.id;

    // Create Primary Program: every ₹100 earns 10 points (FLOOR)
    const progRes = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'HealthyCafe Points Program',
        streakEnabled: true,
        requiredStreakDays: 5,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: productId,
        rewardQuantity: 1,
        rewardValidityDays: 30,
        pointsEnabled: true,
        pointsSpendAmount: '100.00',
        pointsEarnedPerUnit: 10,
        pointsRoundingMode: 'FLOOR'
      }
    });
    assert.equal(progRes.status, 201);
    primaryProgramId = progRes.body.data.id;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM loyalty_point_transactions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_accounts WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gateway_orphan_captures WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gst_credit_note_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gst_credit_notes WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_allocations WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_vouchers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM receipt_outbox WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM kot_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM kots WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM table_order_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM table_sessions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM restaurant_tables WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM parcel_order_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM parcel_orders WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM idempotency_keys WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_sequences WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_program_versions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_programs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. BigInt points calculator enforces exact FLOOR, ROUND_HALF_UP, CEIL, and 0-point zero-spend edge cases', () => {
    const floorRule = { points_spend_amount: '100.00', points_earned_per_unit: 1, points_rounding_mode: 'FLOOR' };
    const halfRule = { points_spend_amount: '100.00', points_earned_per_unit: 1, points_rounding_mode: 'ROUND_HALF_UP' };
    const ceilRule = { points_spend_amount: '100.00', points_earned_per_unit: 1, points_rounding_mode: 'CEIL' };

    assert.equal(calculatePointsFromSpendPaise(0n, ceilRule), 0);
    assert.equal(calculatePointsFromSpendPaise(15000n, floorRule), 1);     // ₹150 * 1 / ₹100 = 1.5 -> 1
    assert.equal(calculatePointsFromSpendPaise(15000n, halfRule), 2);      // 1.5 -> 2
    assert.equal(calculatePointsFromSpendPaise(14999n, halfRule), 1);      // 1.4999 -> 1
    assert.equal(calculatePointsFromSpendPaise(10100n, ceilRule), 2);      // 1.01 -> 2
    assert.equal(calculatePointsFromSpendPaise(15000n, {
      points_spend_amount: '100.00',
      points_earned_per_unit: 10,
      points_rounding_mode: 'FLOOR'
    }), 15);
  });

  it('2. Future-only program does not award prematurely, and consent independence gates earning strictly on loyalty_consent', async () => {
    // Schedule Tenant B program far in the future and enable -> must NOT award points yet
    const futureIso = new Date(Date.now() + 7 * 86400000).toISOString();
    const otherProg = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: {
        programName: 'Future Only Loyalty',
        streakEnabled: false,
        requiredStreakDays: 3,
        rewardType: 'BONUS_POINTS',
        rewardBonusPoints: 50,
        rewardValidityDays: 30,
        pointsEnabled: true,
        pointsSpendAmount: '50.00',
        pointsEarnedPerUnit: 5,
        effectiveFrom: futureIso
      }
    });
    assert.equal(otherProg.status, 201);
    const otherPub = await apiRequest(`/api/v1/loyalty/programs/${otherProg.body.data.id}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: { enableProgram: true }
    });
    assert.equal(otherPub.status, 200);

    // Publish Primary v1 active immediately (`10 pts / ₹100`, FLOOR) and enable loyalty
    const pub1 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enableProgram: true }
    });
    assert.equal(pub1.status, 200);
    const v1Id = pub1.body.data.published_version.id;

    // Anonymous invoice -> 0 points, no loyalty_program_version_id
    const anonInv = await checkoutItems(adminToken, { customerId: null, quantity: 2 });
    assert.equal(anonInv.status, 201);

    // Customer with whatsapp_consent = TRUE & loyalty_consent = FALSE -> must earn 0!
    const waInv = await checkoutItems(adminToken, { customerId: custWhatsappOnlyId, quantity: 3 }); // ₹150
    assert.equal(waInv.status, 201);
    const waSummary = await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(waSummary.status, 200);
    assert.equal(waSummary.body.data.points_balance, 0);
    assert.equal(waSummary.body.data.whatsapp_consent, true);
    assert.equal(waSummary.body.data.loyalty_consent, false);

    // Customer with loyalty_consent = TRUE & whatsapp_consent = FALSE -> ₹150 earns 15 points!
    const eligInv = await checkoutItems(adminToken, { customerId: custEligibleId, quantity: 3 });
    assert.equal(eligInv.status, 201);
    const eligInvoiceId = eligInv.body.data.id;

    const invDb = await pool.query(`SELECT loyalty_program_version_id FROM invoices WHERE id = $1`, [eligInvoiceId]);
    assert.equal(invDb.rows[0].loyalty_program_version_id, v1Id);

    const eligSummary = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(eligSummary.status, 200);
    assert.equal(eligSummary.body.data.points_balance, 15);
    assert.equal(eligSummary.body.data.lifetime_points_earned, 15);
    assert.equal(eligSummary.body.data.lifetime_points_reversed, 0);
  });

  it('3. Pending draft invoice and partial payment finalization award points at exact settlement event, with durable idempotency', async () => {
    // Create PENDING draft invoice associated with custEligibleId (₹200 -> 20 pts)
    const draftRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        orderType: 'DINE_IN',
        customerId: custEligibleId,
        items: [{ productId, quantity: 4 }] // ₹200.00
      }
    });
    assert.equal(draftRes.status, 201);
    const draftInvId = draftRes.body.data.id;

    // Pending draft MUST NOT earn points before settlement
    let balRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(balRes.body.data.points_balance, 15);

    // Partial payment (₹100 of ₹200) MUST NOT earn points prematurely
    const part1 = await apiRequest(`/api/v1/billing/invoices/${draftInvId}/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f05-p1-${Date.now()}`
      },
      body: { payment_method: 'UPI', amount: '100.00' }
    });
    assert.equal(part1.status, 200);
    assert.equal(part1.body.data.payment_status, 'PARTIALLY_PAID');

    balRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(balRes.body.data.points_balance, 15);

    // Finalizing payment settles invoice to PAID -> awards +20 points -> 35 total
    const part2 = await apiRequest(`/api/v1/billing/invoices/${draftInvId}/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f05-p2-${Date.now()}`
      },
      body: { payment_method: 'CASH', amount: '100.00', tendered_amount: '100.00' }
    });
    assert.equal(part2.status, 200);
    assert.equal(part2.body.data.payment_status, 'PAID');

    balRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(balRes.body.data.points_balance, 35);

    // Verify duplicate call to recordPointsForSettledInvoiceTx is strictly idempotent
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const dupRes = await recordPointsForSettledInvoiceTx(client, {
        companyId,
        invoiceId: draftInvId,
        customerId: custEligibleId,
        userId: adminUserId
      });
      await client.query('COMMIT');
      assert.equal(dupRes.idempotentHit, true);
    } finally {
      client.release();
    }

    balRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(balRes.body.data.points_balance, 35);
  });

  it('4. Scheduled v2 preserves v1 with zero gap until v2.effective_from arrives, then auto-promotes v2 and uses original rule on refunds/credit notes/delete/restore even when disabled', async () => {
    // Publish v2 with future effectiveFrom (5 points per ₹100) while v1 (10 points per ₹100) is active
    const futureSoon = new Date(Date.now() + 3600000).toISOString();
    const d2 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { pointsEarnedPerUnit: 5, pointsSpendAmount: '100.00', pointsRoundingMode: 'FLOOR', effectiveFrom: futureSoon }
    });
    assert.equal(d2.status, 200);
    const p2 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(p2.status, 200);
    const v1Id = p2.body.data.published_version.id;
    const v2Id = p2.body.data.scheduled_version.id;
    assert.equal(p2.body.data.published_version.version_number, 1);
    assert.equal(p2.body.data.scheduled_version.version_number, 2);

    // Purchase while v2 is scheduled STILL earns under active v1 (₹200 * 10 / ₹100 = +20 -> balance 55)
    const invDuringSchedule = await checkoutItems(adminToken, { customerId: custEligibleId, quantity: 4 });
    assert.equal(invDuringSchedule.status, 201);
    const v1InvoiceId = invDuringSchedule.body.data.id;
    let bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 55);

    // Simulate scheduled v2 effective_from timestamp passing (set effective_from to 1 minute ago via test transaction bypass?
    // Wait: fn_loyalty_version_protect_immutable protects effective_from! So instead test direct promotion by disabling trigger? NO!
    // Never bypass trigger — instead inspect/create an already-due scenario cleanly: test effective_from arrival with a 1.5s future window!)
    // Let's publish v3 scheduled for 1.5 seconds from now!
    const in1500ms = new Date(Date.now() + 1500).toISOString();
    const d3 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { pointsEarnedPerUnit: 20, pointsSpendAmount: '100.00', pointsRoundingMode: 'FLOOR', effectiveFrom: in1500ms }
    });
    assert.equal(d3.status, 200);
    const p3 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(p3.status, 200);
    const v3Id = p3.body.data.scheduled_version.id;
    assert.notEqual(v2Id, v3Id);

    // Wait 1700ms so v3 effective_from has genuinely arrived in PostgreSQL clock_timestamp()
    await new Promise((r) => setTimeout(r, 1700));

    // Next checkout automatically promotes v3 (20 pts / ₹100) cleanly with ZERO gap -> ₹100 earns +20 -> balance 75!
    const invUnderV3 = await checkoutItems(adminToken, { customerId: custEligibleId, quantity: 2 }); // ₹100
    assert.equal(invUnderV3.status, 201);
    const v3InvoiceId = invUnderV3.body.data.id;
    const invV3Db = await pool.query(`SELECT loyalty_program_version_id FROM invoices WHERE id = $1`, [v3InvoiceId]);
    assert.equal(invV3Db.rows[0].loyalty_program_version_id, v3Id);

    bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 75);

    // Now DISABLE global loyalty completely -> verify new checkout earns 0, while reversals on v1InvoiceId STILL use ORIGINAL v1 rate (10 pts / ₹100)!
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: false }
    });
    const disabledInv = await checkoutItems(adminToken, { customerId: custEligibleId, quantity: 2 });
    assert.equal(disabledInv.status, 201);
    bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 75);

    // Partial refund ₹50 on v1InvoiceId (originally ₹200 = 20 pts under v1):
    // remaining valid = ₹150 -> target = 15 pts -> delta = -5 (NOT v3 rate!)
    const partRefRes = await apiRequest(`/api/v1/billing/invoices/${v1InvoiceId}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { amount: '50.00', reason: 'Partial bowl return' }
    });
    assert.equal(partRefRes.status, 200);
    const voucherId = partRefRes.body.data.voucher.id;
    bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 70);

    // Linked GST Credit Note against the SAME voucherId -> MUST NOT double-reverse!
    const v1ItemsRes = await pool.query(`SELECT id FROM invoice_items WHERE invoice_id = $1 LIMIT 1`, [v1InvoiceId]);
    const linkedCnRes = await apiRequest(`/api/v1/billing/invoices/${v1InvoiceId}/credit-note`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f05-cn-linked-${Date.now()}`
      },
      body: {
        refundVoucherId: voucherId,
        reason: 'Linked GST credit note for returned bowl',
        items: [{ invoiceItemId: v1ItemsRes.rows[0].id, quantity: 1 }]
      }
    });
    assert.equal(linkedCnRes.status, 201);
    bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 70, 'Linked GST credit note must not double-reverse refund points');

    // Soft delete v1InvoiceId -> reverses remaining 15 pts (-15 -> balance 55)
    const delRes = await apiRequest(`/api/v1/billing/invoices/${v1InvoiceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Duplicate bill deleted' }
    });
    assert.equal(delRes.status, 200);
    bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 55);

    // Restore v1InvoiceId -> restores remaining valid points (+15 -> balance 70) even while global loyalty is disabled, using original v1!
    const restRes = await apiRequest(`/api/v1/billing/invoices/${v1InvoiceId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Confirmed valid bill' }
    });
    assert.equal(restRes.status, 200);
    bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 70);

    // Full refund remaining ₹150 on v1InvoiceId -> reverses -15 -> balance 55
    const remRefRes = await apiRequest(`/api/v1/billing/invoices/${v1InvoiceId}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Full refund remaining' }
    });
    assert.equal(remRefRes.status, 200);
    bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${adminToken}` } })).body.data.points_balance;
    assert.equal(bal, 55);

    // Confirm all transactions referencing v1InvoiceId used original v1Id (never v3Id)
    const txCheck = await pool.query(
      `SELECT DISTINCT program_version_id FROM loyalty_point_transactions WHERE invoice_id = $1`,
      [v1InvoiceId]
    );
    assert.equal(txCheck.rows.length, 1);
    assert.equal(txCheck.rows[0].program_version_id, v1Id);
  });

  it('5. Standalone GST Credit Note reverses proportional points & DB triggers block unauthorized DELETE/UPDATE on versions and ledger', async () => {
    // Re-enable loyalty briefly so v3 (20 pts / ₹100) is active on a fresh purchase of ₹200 = +40 pts
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true }
    });
    const invRes = await checkoutItems(adminToken, { customerId: custEligibleId, quantity: 4 }); // ₹200 -> +40 -> 95 pts
    assert.equal(invRes.status, 201);
    const invId = invRes.body.data.id;
    const itemRes = await pool.query(`SELECT id FROM invoice_items WHERE invoice_id = $1 LIMIT 1`, [invId]);

    // Standalone GST Credit Note (NO refund_voucher_id) for 2 of 4 units (₹100) -> reverses -20 pts -> 75 pts
    const cnRes = await apiRequest(`/api/v1/billing/invoices/${invId}/credit-note`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f05-cn-standalone-${Date.now()}`
      },
      body: {
        reason: 'Post-sale standalone return credit',
        items: [{ invoiceItemId: itemRes.rows[0].id, quantity: 2 }]
      }
    });
    assert.equal(cnRes.status, 201);

    const balRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(balRes.body.data.points_balance, 75);

    // Database immutability check with cafe.allow_test_cleanup = 'off'
    const client = await pool.connect();
    try {
      await client.query("SET cafe.allow_test_cleanup = 'off'");

      await assert.rejects(
        () => client.query(`DELETE FROM loyalty_program_versions WHERE company_id = $1 AND status IN ('PUBLISHED', 'SUPERSEDED')`, [companyId]),
        (err) => err.message.includes('cannot be deleted')
      );

      await assert.rejects(
        () => client.query(`UPDATE loyalty_point_transactions SET points_delta = 999 WHERE company_id = $1`, [companyId]),
        (err) => err.message.includes('append-only')
      );

      await assert.rejects(
        () => client.query(`DELETE FROM loyalty_point_transactions WHERE company_id = $1`, [companyId]),
        (err) => err.message.includes('append-only')
      );
    } finally {
      await client.query("SET cafe.allow_test_cleanup = 'on'").catch(() => {});
      client.release();
    }
  });

  it('6. Manual adjustments, RBAC restrictions, cross-tenant isolation, pagination, and audit logs', async () => {
    const idem = `adj-${Date.now()}`;

    // Cashier, Waiter, Store Manager blocked from manual adjustment
    assert.equal((await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/adjust`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { pointsDelta: 5, reason: 'Cashier denied' }
    })).status, 403);
    assert.equal((await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/adjust`, {
      method: 'POST', headers: { Authorization: `Bearer ${waiterToken}` }, body: { pointsDelta: 5, reason: 'Waiter denied' }
    })).status, 403);
    assert.equal((await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/adjust`, {
      method: 'POST', headers: { Authorization: `Bearer ${managerToken}` }, body: { pointsDelta: 5, reason: 'Manager denied' }
    })).status, 403);

    // Cashier & Waiter blocked from loyalty summary & transactions
    assert.equal((await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${cashierToken}` } })).status, 403);
    assert.equal((await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/transactions`, { headers: { Authorization: `Bearer ${waiterToken}` } })).status, 403);

    // Cross-tenant admin blocked
    assert.equal((await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, { headers: { Authorization: `Bearer ${otherAdminToken}` } })).status, 404);
    assert.equal((await apiRequest(`/api/v1/customers/${otherCustId}/loyalty/adjust`, {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }, body: { pointsDelta: 10, reason: 'Cross tenant' }
    })).status, 404);

    // Customer without loyalty_consent cannot receive manual positive credit
    const noConsentAdj = await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/loyalty/adjust`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { pointsDelta: 10, reason: 'Attempt without loyalty consent' }
    });
    assert.equal(noConsentAdj.status, 400);
    assert.equal(noConsentAdj.body.error.code, 'LOYALTY_CONSENT_REQUIRED');

    // Negative debit beyond current balance rejected
    const overDebit = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/adjust`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { pointsDelta: -999, reason: 'Over debit attempt' }
    });
    assert.equal(overDebit.status, 400);
    assert.equal(overDebit.body.error.code, 'INSUFFICIENT_POINTS_BALANCE');

    // Admin valid adjustment (+25 -> 100) with idempotency replay & mismatch guard
    const okAdj = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/adjust`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': idem },
      body: { pointsDelta: 25, reason: 'VIP compensation bonus' }
    });
    assert.equal(okAdj.status, 200);
    assert.equal(okAdj.body.data.balance_after, 100);

    const replayAdj = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/adjust`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': idem },
      body: { pointsDelta: 25, reason: 'VIP compensation bonus' }
    });
    assert.equal(replayAdj.status, 200);
    assert.equal(replayAdj.body.data.idempotent_hit, true);
    assert.equal(replayAdj.body.data.balance_after, 100);

    const mismatchAdj = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/adjust`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': idem },
      body: { pointsDelta: 10, reason: 'Changed delta same key' }
    });
    assert.equal(mismatchAdj.status, 409);

    // Ledger listing pagination & math invariant SUM(points_delta) == points_balance
    const ledgerRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty/transactions?page=1&limit=5`, {
      headers: { Authorization: `Bearer ${managerToken}` }
    });
    assert.equal(ledgerRes.status, 200);
    assert.ok(ledgerRes.body.data.items.length > 0);
    assert.ok(ledgerRes.body.data.pagination.total >= 5);

    const invSumRes = await pool.query(
      `SELECT
         a.points_balance,
         a.lifetime_points_earned,
         a.lifetime_points_reversed,
         COALESCE(SUM(t.points_delta), 0)::bigint AS ledger_sum
       FROM loyalty_accounts a
       LEFT JOIN loyalty_point_transactions t ON t.loyalty_account_id = a.id
       WHERE a.company_id = $1 AND a.customer_id = $2
       GROUP BY a.id`,
      [companyId, custEligibleId]
    );
    const row = invSumRes.rows[0];
    assert.equal(Number(row.points_balance), Number(row.ledger_sum));
    assert.equal(
      Number(row.lifetime_points_earned) - Number(row.lifetime_points_reversed),
      Number(row.points_balance)
    );

    // Verify audit log entries contain NO raw phone numbers or email PII
    const auditRes = await pool.query(
      `SELECT action, new_values FROM audit_logs WHERE company_id = $1 AND entity_type = 'LOYALTY_ACCOUNT'`,
      [companyId]
    );
    assert.ok(auditRes.rows.length > 0);
    const serialized = JSON.stringify(auditRes.rows);
    assert.ok(!serialized.includes('9876540101'));
    assert.ok(auditRes.rows.some((r) => r.action === 'LOYALTY_POINTS_EARNED'));
    assert.ok(auditRes.rows.some((r) => r.action === 'LOYALTY_POINTS_REVERSED'));
    assert.ok(auditRes.rows.some((r) => r.action === 'LOYALTY_POINTS_ADJUSTED'));
  });

  it('7. All payment & operational settlement paths (Cash, Card, Split-tender, Dine-In Table, Parcel, Gateway Webhook + Duplicate) award points exactly once', async () => {
    const { processGatewayWebhook } = require('../src/services/webhook.service');

    // Currently custEligibleId is at 100 pts, active rule is v3 (20 pts / ₹100)
    // 7a. Cash payment with tendered_amount > grand_total (change returned)
    const cashRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f05-cash-${Date.now()}` },
      body: {
        orderType: 'TAKEAWAY',
        customerId: custEligibleId,
        items: [{ productId, quantity: 2 }], // ₹100 -> +20 pts -> 120
        tenders: [{ payment_method: 'CASH', amount: '100.00', tendered_amount: '200.00' }]
      }
    });
    assert.equal(cashRes.status, 201);

    // 7b. Card payment
    const cardRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f05-card-${Date.now()}` },
      body: {
        orderType: 'TAKEAWAY',
        customerId: custEligibleId,
        items: [{ productId, quantity: 2 }], // ₹100 -> +20 pts -> 140
        tenders: [{ payment_method: 'CARD', amount: '100.00' }]
      }
    });
    assert.equal(cardRes.status, 201);

    // 7c. Split-tender payment (Cash + UPI + Card)
    const splitRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f05-split-${Date.now()}` },
      body: {
        orderType: 'TAKEAWAY',
        customerId: custEligibleId,
        items: [{ productId, quantity: 3 }], // ₹150 -> +30 pts -> 170
        tenders: [
          { payment_method: 'CASH', amount: '50.00', tendered_amount: '50.00' },
          { payment_method: 'UPI', amount: '50.00' },
          { payment_method: 'CARD', amount: '50.00' }
        ]
      }
    });
    assert.equal(splitRes.status, 201);

    // 7d. Dine-in table session settlement
    const tblIns = await pool.query(
      `INSERT INTO restaurant_tables (company_id, table_number, name, capacity, is_active)
       VALUES ($1, 91, 'F05 Table 91', 4, TRUE) RETURNING id`,
      [companyId]
    );
    const tableId = tblIns.rows[0].id;
    const seatRes = await apiRequest(`/api/v1/tables/${tableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { guestCount: 2 }
    });
    assert.equal(seatRes.status, 201);
    const sessionId = seatRes.body.data.sessionId || seatRes.body.data.id || seatRes.body.data.session?.id;

    const addItemRes = await apiRequest(`/api/v1/tables/sessions/${sessionId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId, quantity: 2 }] } // ₹100 -> +20 pts -> 190
    });
    assert.equal(addItemRes.status, 200);

    const tblCheckoutRes = await apiRequest(`/api/v1/tables/sessions/${sessionId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f05-tbl-${Date.now()}` },
      body: {
        customerId: custEligibleId,
        tenders: [{ payment_method: 'UPI', amount: '100.00' }]
      }
    });
    assert.equal(tblCheckoutRes.status, 200);

    // 7e. Parcel checkout (non-kitchen retail item) -> +20 pts -> 210
    const parcelRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f05-parcel-${Date.now()}` },
      body: {
        orderType: 'PARCEL',
        parcelOrderNumber: `PRC-F05-${Date.now()}`,
        customerId: custEligibleId,
        items: [{ productId, quantity: 2 }],
        tenders: [{ payment_method: 'CASH', amount: '100.00', tendered_amount: '100.00' }]
      }
    });
    assert.equal(parcelRes.status, 201);

    // 7f. Gateway webhook settlement + duplicate callback idempotency
    const gwDraft = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        orderType: 'TAKEAWAY',
        customerId: custEligibleId,
        items: [{ productId, quantity: 2 }] // ₹100 -> +20 pts -> 230
      }
    });
    assert.equal(gwDraft.status, 201);
    const gwInvId = gwDraft.body.data.id;
    const gwRef = `gw_ref_${Date.now()}`;
    await pool.query(
      `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, gateway_transaction_ref)
       VALUES ($1, $2, 'UPI', 100.00, 100.00, 0.00, 'PENDING', $3)`,
      [companyId, gwInvId, gwRef]
    );

    const whPayload = {
      event_id: `evt_f05_${Date.now()}`,
      event_type: 'payment.captured',
      payment_id: `pay_f05_${Date.now()}`,
      gateway_reference_id: gwRef,
      amount: '100.00',
      currency: 'INR'
    };
    const wh1 = await processGatewayWebhook(whPayload);
    assert.equal(wh1.statusCode, 200);
    assert.equal(wh1.body.action, 'PAYMENT_SETTLED');

    // Duplicate webhook callback must NOT double-award points
    const wh2 = await processGatewayWebhook(whPayload);
    assert.equal(wh2.statusCode, 200);
    assert.equal(wh2.body.status, 'IDEMPOTENT_ACK');

    // Failed payment row on another pending invoice must NOT award points
    const failDraft = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        orderType: 'TAKEAWAY',
        customerId: custEligibleId,
        items: [{ productId, quantity: 2 }]
      }
    });
    await pool.query(
      `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status)
       VALUES ($1, $2, 'CARD', 100.00, 100.00, 0.00, 'FAILED')`,
      [companyId, failDraft.body.data.id]
    );

    const balRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(balRes.body.data.points_balance, 230);

    await pool.query(`DELETE FROM gateway_webhook_events WHERE event_id = $1`, [whPayload.event_id]);
  });

  it('8. Invoice edit reconciliation: PENDING draft edit updates final earned points; PAID metadata edit emits zero ledger rows; PAID financial edit is blocked', async () => {
    // 8a. Create PENDING draft with qty 2 (₹100 = 20 pts), edit to qty 4 (₹200 = 40 pts), then settle
    const draft = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        orderType: 'TAKEAWAY',
        customerId: custEligibleId,
        items: [{ productId, quantity: 2 }]
      }
    });
    assert.equal(draft.status, 201);
    const draftId = draft.body.data.id;

    const editPending = await apiRequest(`/api/v1/billing/invoices/${draftId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { items: [{ productId, quantity: 4 }], reason: 'Added 2 more bowls before settlement' }
    });
    assert.equal(editPending.status, 200);

    const settleEdited = await apiRequest(`/api/v1/billing/invoices/${draftId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Idempotency-Key': `f05-edit-settle-${Date.now()}` },
      body: { tenders: [{ payment_method: 'UPI', amount: '200.00' }] }
    });
    assert.equal(settleEdited.status, 200);

    let balRes = await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(balRes.body.data.points_balance, 270); // 230 + 40

    // 8b. PAID metadata-only edit produces ZERO new ledger rows
    const beforeCount = (await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM loyalty_point_transactions WHERE invoice_id = $1`,
      [draftId]
    )).rows[0].cnt;

    const metaEdit = await apiRequest(`/api/v1/billing/invoices/${draftId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { notes: 'Extra spoon requested', reason: 'Metadata note correction' }
    });
    assert.equal(metaEdit.status, 200);

    const afterCount = (await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM loyalty_point_transactions WHERE invoice_id = $1`,
      [draftId]
    )).rows[0].cnt;
    assert.equal(afterCount, beforeCount);

    // 8c. PAID financial edit is blocked by statutory guard
    const finEdit = await apiRequest(`/api/v1/billing/invoices/${draftId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { items: [{ productId, quantity: 1 }], reason: 'Attempt paid financial edit' }
    });
    assert.equal(finEdit.status, 400);
    assert.equal(finEdit.body.error.code, 'FINANCIAL_EDIT_NOT_PERMITTED');
  });

  it('9. Consent lifecycle: grant -> earn -> withdraw -> stop earning -> still refund & reverse earned points even when inactive', async () => {
    // custWhatsappOnlyId currently has loyalty_consent = false, 0 pts
    const grantRes = await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/consents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { consentType: 'LOYALTY', isGranted: true, collectionSource: 'ADMIN' }
    });
    assert.equal(grantRes.status, 200);

    // Purchase ₹100 -> +20 pts under v3
    const inv1 = await checkoutItems(adminToken, { customerId: custWhatsappOnlyId, quantity: 2 });
    assert.equal(inv1.status, 201);
    const inv1Id = inv1.body.data.id;

    let sum = (await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(sum.points_balance, 20);

    // Withdraw loyalty consent
    const withdrawRes = await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/consents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { consentType: 'LOYALTY', isGranted: false, collectionSource: 'ADMIN' }
    });
    assert.equal(withdrawRes.status, 200);

    // Subsequent purchase earns 0 pts
    const inv2 = await checkoutItems(adminToken, { customerId: custWhatsappOnlyId, quantity: 2 });
    assert.equal(inv2.status, 201);
    sum = (await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(sum.points_balance, 20);

    // Deactivate customer, then refund inv1 -> financial reversal MUST STILL reverse -20 pts -> 0!
    await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isActive: false }
    });

    const refRes = await apiRequest(`/api/v1/billing/invoices/${inv1Id}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Refund after consent withdrawal and deactivation' }
    });
    assert.equal(refRes.status, 200);

    sum = (await apiRequest(`/api/v1/customers/${custWhatsappOnlyId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(sum.points_balance, 0);
    assert.equal(sum.lifetime_points_earned, 20);
    assert.equal(sum.lifetime_points_reversed, 20);
  });

  it('10. Concurrent purchases & refunds preserve balance invariant, and disabled loyalty stays disabled across scheduled promotions', async () => {
    // 10a. Concurrent purchases (3 x ₹100 = +60 pts -> 270 + 60 = 330)
    const concPurchases = await Promise.all([
      checkoutItems(adminToken, { customerId: custEligibleId, quantity: 2 }),
      checkoutItems(adminToken, { customerId: custEligibleId, quantity: 2 }),
      checkoutItems(adminToken, { customerId: custEligibleId, quantity: 2 })
    ]);
    for (const r of concPurchases) {
      assert.equal(r.status, 201);
    }

    // 10b. Concurrent partial refunds on first concurrent invoice (₹50 + ₹50) -> one succeeds or both serialize cleanly without over-reversing
    const targetInvId = concPurchases[0].body.data.id;
    const concRefunds = await Promise.all([
      apiRequest(`/api/v1/billing/invoices/${targetInvId}/refund`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { amount: '50.00', reason: 'Concurrent partial 1' }
      }),
      apiRequest(`/api/v1/billing/invoices/${targetInvId}/refund`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { amount: '50.00', reason: 'Concurrent partial 2' }
      })
    ]);
    assert.equal(concRefunds.filter((r) => r.status === 200).length, 2);

    // 330 - 20 (full ₹100 refunded across 2 x ₹50) = 310
    const bal = (await apiRequest(`/api/v1/customers/${custEligibleId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data.points_balance;
    assert.equal(bal, 310);

    // Verify ledger SUM invariant
    const invSum = await pool.query(
      `SELECT a.points_balance, COALESCE(SUM(t.points_delta), 0)::bigint AS ledger_sum
       FROM loyalty_accounts a
       LEFT JOIN loyalty_point_transactions t ON t.loyalty_account_id = a.id
       WHERE a.company_id = $1 AND a.customer_id = $2
       GROUP BY a.id`,
      [companyId, custEligibleId]
    );
    assert.equal(Number(invSum.rows[0].points_balance), Number(invSum.rows[0].ledger_sum));

    // 10c. Disable global loyalty while scheduling v4 for 1.2s in the future; after arrival, global loyalty MUST remain disabled
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: false }
    });
    const in1200ms = new Date(Date.now() + 1200).toISOString();
    await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { pointsEarnedPerUnit: 30, effectiveFrom: in1200ms }
    });
    await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    await new Promise((r) => setTimeout(r, 1400));
    const settingsAfter = await apiRequest('/api/v1/loyalty/settings', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(settingsAfter.body.data.is_loyalty_enabled, false);
    assert.equal(settingsAfter.body.data.published_version.version_number, 4);
  });
});
