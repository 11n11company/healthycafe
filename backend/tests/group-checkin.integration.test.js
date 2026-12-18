/**
 * HealthyCafe Cloud POS — Feature 10: Multiple Customers per Bill & Group Check-In Integration Tests
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { createPublicRegistrationRateLimiter } = require('../src/middleware/rate-limiter');
const { recordPointsForSettledInvoiceTx } = require('../src/services/loyalty-points.service');
const { recordStreakForSettledInvoiceTx, reconcileStreakForInvoiceTx } = require('../src/services/loyalty-streak.service');
const { processPendingGroupCheckinRecoveries } = require('../src/services/group-checkin.service');

describe('Feature 10 — Multiple Customers per Bill & Group Check-In Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let adminUserId;
  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let programId;
  let versionId;
  let primaryCustId;
  let guestCust1Id;
  let guestCust2Id;
  let inactiveCustId;
  let otherCompCustId;

  let paidInvoiceId;
  let pendingInvoiceId;
  let partialInvoiceId;
  let voidInvoiceId;
  let deletedInvoiceId;
  let zeroInvoiceId;
  let lowBillInvoiceId;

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

  async function createTestInvoice({ compId = companyId, customerId = null, grandTotal = '500.00', paymentStatus = 'PAID', isActive = true, isDeleted = false, paidAmount = null, daysAgo = 0 }) {
    const invNum = `INV-F10-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const invRes = await pool.query(
      `INSERT INTO invoices (
         company_id, cashier_id, invoice_number, financial_year, counter_code,
         company_legal_name_snapshot, company_gstin_snapshot, company_address_snapshot, company_state_code_snapshot,
         cashier_name_snapshot, order_type, customer_id,
         subtotal_gross, total_discount_amount, total_taxable_amount,
         total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
         rounding_adjustment, grand_total, is_interstate,
         payment_status, is_active, is_deleted, settled_at, created_at
       ) VALUES (
         $1, $9, $2, '2026-27', 'C1',
         'HealthyCafe F10 Pvt Ltd', '29F10AA0000F1Z5', '100 Main St', '29',
         'Admin User', 'PARCEL', $3,
         $4::numeric, 0.00, $4::numeric,
         0.00, 0.00, 0.00, 0.00,
         0.00, $4::numeric, FALSE,
         $5::varchar, $6, $7,
         CASE WHEN $5::text = 'PAID' THEN clock_timestamp() - ($8 || ' days')::interval ELSE NULL END,
         clock_timestamp() - ($8 || ' days')::interval
       ) RETURNING id`,
      [compId, invNum, customerId, grandTotal, paymentStatus, isActive, isDeleted, String(daysAgo), adminUserId]
    );
    const invId = invRes.rows[0].id;
    const payAmt = paidAmount !== null ? paidAmount : (paymentStatus === 'PAID' ? grandTotal : '0.00');
    if (Number(payAmt) > 0) {
      await pool.query(
        `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status)
         VALUES ($1, $2, 'UPI', $3, $3, 0.00, 'SUCCESS')`,
        [compId, invId, payAmt]
      );
    }
    return invId;
  }

  before(async () => {
    assertSafeTestDatabase();
    app = createApp({
      dbPool: pool,
      publicGroupCheckinRateLimiter: createPublicRegistrationRateLimiter({ max: 100 })
    });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const suffix = Date.now().toString(36);
    const gstinNum = String(Math.floor(1000 + Math.random() * 9000));
    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, state_name, state_code, address_line1, city, pincode, is_active)
       VALUES
         ($1, 'HealthyCafe F10 Pvt Ltd', 'HealthyCafe F10', $3, '9900010901', 'Karnataka', '29', '100 Main St', 'Bengaluru', '560001', TRUE),
         ($2, 'Other F10 Pvt Ltd', 'Other F10', $4, '9900010902', 'Maharashtra', '27', '200 Other St', 'Mumbai', '400001', TRUE)`,
      [companyId, otherCompanyId, `29F10AA${gstinNum}F1Z5`, `27F10BB${gstinNum}F1Z5`]
    );

    const pwHash = await hashPassword('Pass@12345!');
    const createUser = async (compId, roleCode, uname) => {
      const roleRes = await pool.query('SELECT id FROM roles WHERE code = $1', [roleCode]);
      const res = await pool.query(
        `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, TRUE, 1)
         RETURNING id, username`,
        [compId, roleRes.rows[0].id, `${uname}_${suffix}`, pwHash, `${roleCode} User`]
      );
      return {
        id: res.rows[0].id,
        token: signAccessToken({
          sub: res.rows[0].id,
          userId: res.rows[0].id,
          companyId: compId,
          username: res.rows[0].username,
          role: roleCode,
          tokenVersion: 1
        })
      };
    };

    const adm = await createUser(companyId, 'ADMIN', 'adm_f10');
    adminUserId = adm.id;
    adminToken = adm.token;
    managerToken = (await createUser(companyId, 'STORE_MANAGER', 'mgr_f10')).token;
    cashierToken = (await createUser(companyId, 'CASHIER', 'csh_f10')).token;
    waiterToken = (await createUser(companyId, 'WAITER', 'wtr_f10')).token;
    otherAdminToken = (await createUser(otherCompanyId, 'ADMIN', 'oadm_f10')).token;

    // Seed customers
    const insCust = async (compId, name, phone, active = true, loyaltyConsent = true) => {
      const r = await pool.query(
        `INSERT INTO customers (company_id, full_name, phone_e164, registration_source, is_active, loyalty_consent, whatsapp_consent, phone_verification_status)
         VALUES ($1, $2, $3, 'CASHIER', $4, $5, FALSE, 'UNVERIFIED') RETURNING id`,
        [compId, name, phone, active, loyaltyConsent]
      );
      return r.rows[0].id;
    };
    primaryCustId = await insCust(companyId, 'Primary Owner', '+919876510001', true, true);
    guestCust1Id = await insCust(companyId, 'Guest Existing 1', '+919876510002', true, true);
    guestCust2Id = await insCust(companyId, 'Guest Existing 2', '+919876510003', true, true);
    inactiveCustId = await insCust(companyId, 'Inactive Guest', '+919876510004', false, true);
    otherCompCustId = await insCust(otherCompanyId, 'Other Co Guest', '+919876510002', true, true);

    // Seed loyalty program & published version with allowQrCheckinExtension = true
    const progRes = await pool.query(
      `INSERT INTO loyalty_programs (company_id, name, created_by)
       VALUES ($1, 'Group Streak Program', $2) RETURNING id`,
      [companyId, adminUserId]
    );
    programId = progRes.rows[0].id;
    const verRes = await pool.query(
      `INSERT INTO loyalty_program_versions (
         company_id, program_id, version_number, status, program_name,
         streak_enabled, required_streak_days, min_qualifying_spend, spend_evaluation_basis,
         missed_day_policy, is_repeatable, reward_type, reward_bonus_points, reward_validity_days,
         points_enabled, points_earned_per_unit, points_spend_amount,
         rule_metadata, published_at, published_by, created_by
       ) VALUES (
         $1, $2, 1, 'PUBLISHED', 'Group Streak Program',
         TRUE, 2, 100.00, 'PER_INVOICE',
         'RESET_STREAK', TRUE, 'BONUS_POINTS', 50, 30,
         TRUE, 1, 10.00,
         '{"allowQrCheckinExtension": true}'::jsonb, clock_timestamp(), $3, $3
       ) RETURNING id`,
      [companyId, programId, adminUserId]
    );
    versionId = verRes.rows[0].id;
    await pool.query(
      `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled, active_program_id, updated_by)
       VALUES ($1, TRUE, $2, $3)
       ON CONFLICT (company_id) DO UPDATE SET is_loyalty_enabled = TRUE, active_program_id = $2`,
      [companyId, programId, adminUserId]
    );

    paidInvoiceId = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PAID' });
    pendingInvoiceId = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PENDING', paidAmount: '0.00' });
    partialInvoiceId = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PENDING', paidAmount: '200.00' });
    voidInvoiceId = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PAID', isActive: false });
    deletedInvoiceId = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PAID', isDeleted: true });
    zeroInvoiceId = await createTestInvoice({ customerId: primaryCustId, grandTotal: '0.00', paymentStatus: 'PAID', paidAmount: '0.00' });
    lowBillInvoiceId = await createTestInvoice({ customerId: primaryCustId, grandTotal: '50.00', paymentStatus: 'PAID' });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM loyalty_point_transactions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_accounts WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_reward_events WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_customer_rewards WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_reward_issuance_queue WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_achievements WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_day_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_cycles WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_customer_participants WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_group_checkin_claims WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_group_checkin_sessions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM group_checkin_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_program_versions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_programs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM print_attempts WHERE print_job_id IN (SELECT id FROM print_jobs WHERE company_id = ANY($1::uuid[]))', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM print_jobs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM receipt_outbox WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM print_agents WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM printers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM idempotency_keys WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_vouchers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_consents WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query("DELETE FROM customers WHERE company_id = ANY($1::uuid[]) AND registration_source = 'GROUP_CHECKIN'", [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. Configuration defaults, RBAC, validation bounds, and invoice eligibility checks', async () => {
    // Default disabled
    const def = await apiRequest('/api/v1/group-checkins/settings', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(def.status, 200);
    assert.equal(def.body.data.group_checkin_enabled, false);

    // Unauthorized configuration rejected (STORE_MANAGER, CASHIER, WAITER)
    for (const tok of [managerToken, cashierToken, waiterToken]) {
      const r = await apiRequest('/api/v1/group-checkins/settings', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tok}` },
        body: { groupCheckinEnabled: true }
      });
      assert.equal(r.status, 403);
    }

    // Invalid bounds rejected
    assert.equal((await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` },
      body: { maxParticipantsPerInvoice: 1 }
    })).status, 400);
    assert.equal((await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` },
      body: { maxParticipantsPerInvoice: 21 }
    })).status, 400);
    assert.equal((await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` },
      body: { qrValidityMinutes: 0 }
    })).status, 400);
    assert.equal((await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` },
      body: { qrValidityMinutes: 121 }
    })).status, 400);
    assert.equal((await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` },
      body: { requireCashierApproval: false }
    })).status, 400);

    // Enable with max 3 participants (Primary + 2 guests), min bill 100
    const upd = await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        groupCheckinEnabled: true,
        maxParticipantsPerInvoice: 3,
        qrValidityMinutes: 15,
        minQualifyingBillAmount: 100,
        guestStreakEligible: true,
        allowNewCustomerRegistration: true,
        allowCashierManualAdd: true
      }
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.data.group_checkin_enabled, true);

    // Ineligible invoices rejected
    for (const badInv of [pendingInvoiceId, partialInvoiceId, voidInvoiceId, deletedInvoiceId, zeroInvoiceId, lowBillInvoiceId]) {
      const r = await apiRequest(`/api/v1/group-checkins/invoices/${badInv}/session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}` }
      });
      assert.equal(r.status, 400);
    }

    // Cross-company invoice rejected (enable otherCompany first so it reaches 404 INVOICE_NOT_FOUND)
    await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${otherAdminToken}` }, body: { groupCheckinEnabled: true }
    });
    assert.equal((await apiRequest(`/api/v1/group-checkins/invoices/${paidInvoiceId}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` }
    })).status, 404);
  });

  it('2. Session creation, real PNG QR decoding, token rotation, expiration, closure, and public API security', async () => {
    const sessRes = await apiRequest(`/api/v1/group-checkins/invoices/${paidInvoiceId}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(sessRes.status, 201);
    const sessionId = sessRes.body.data.id;
    const token1 = sessRes.body.data.public_token;

    // Decode real PNG QR with jsQR + pngjs
    const qrRes = await apiRequest(`/api/v1/group-checkins/sessions/${sessionId}/qr`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(qrRes.status, 200);
    const pngBuf = Buffer.from(qrRes.body.data.png_data_url.replace('data:image/png;base64,', ''), 'base64');
    const png = PNG.sync.read(pngBuf);
    const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    assert.ok(decoded && decoded.data.endsWith(`/check-in/${token1}`));

    // Public GET exposes only safe fields (no invoice_id, no primary customer) + no-store
    const pubGet = await apiRequest(`/api/v1/public/group-checkins/${token1}`);
    assert.equal(pubGet.status, 200);
    assert.equal(pubGet.body.data.available, true);
    assert.equal(pubGet.body.data.invoice_id, undefined);
    assert.equal(pubGet.body.data.customer_id, undefined);
    assert.ok(String(pubGet.headers.get('cache-control') || '').includes('no-store'));

    // Reject privileged fields & >16kb body
    assert.equal((await apiRequest(`/api/v1/public/group-checkins/${token1}/claims`, {
      method: 'POST',
      body: { fullName: 'Tamper', phone: '9876510099', privacyAcknowledged: true, approvalStatus: 'APPROVED' }
    })).status, 400);
    assert.equal((await apiRequest(`/api/v1/public/group-checkins/${token1}/claims`, {
      method: 'POST',
      body: { fullName: 'Big', phone: '9876510099', privacyAcknowledged: true, pad: 'X'.repeat(20 * 1024) }
    })).status, 413);

    // Invalid token
    const invGet = await apiRequest('/api/v1/public/group-checkins/bad-token-123');
    assert.equal(invGet.body.data.available, false);
    assert.equal(invGet.body.data.reason_code, 'SESSION_INVALID');

    // Rotate token -> old token invalidated
    const rotRes = await apiRequest(`/api/v1/group-checkins/sessions/${sessionId}/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(rotRes.status, 200);
    const token2 = rotRes.body.data.public_token;
    assert.notEqual(token2, token1);
    assert.equal((await apiRequest(`/api/v1/public/group-checkins/${token1}`)).body.data.reason_code, 'SESSION_INVALID');
    assert.equal((await apiRequest(`/api/v1/public/group-checkins/${token2}`)).body.data.available, true);

    // Rate limit enforcement (429)
    const limApp = createApp({
      dbPool: pool,
      publicGroupCheckinRateLimiter: createPublicRegistrationRateLimiter({ max: 1, windowMs: 60000 })
    });
    const limSrv = limApp.listen(0);
    try {
      const limUrl = `http://127.0.0.1:${limSrv.address().port}`;
      const r1 = await fetch(`${limUrl}/api/v1/public/group-checkins/${token2}/claims`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ fullName: 'Rate Guest', phone: '9876510077', privacyAcknowledged: true })
      });
      const r2 = await fetch(`${limUrl}/api/v1/public/group-checkins/${token2}/claims`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ fullName: 'Rate Guest', phone: '+91 98765-10077', privacyAcknowledged: true })
      });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 429);
    } finally {
      await new Promise((resolve) => limSrv.close(resolve));
    }
  });

  it('3. Claims remain PENDING, concurrent duplicate & capacity enforcement, staff approval/rejection, and identity protection', async () => {
    const sessRes = await apiRequest(`/api/v1/group-checkins/invoices/${paidInvoiceId}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const token = sessRes.body.data.public_token;

    // Concurrent duplicate claims for existing Guest 1 (+919876510002)
    const [c1, c2] = await Promise.all([
      apiRequest(`/api/v1/public/group-checkins/${token}/claims`, {
        method: 'POST',
        body: { fullName: 'Overwrite Attempt', phone: '9876510002', loyaltyConsent: false, whatsappConsent: true, privacyAcknowledged: true }
      }),
      apiRequest(`/api/v1/public/group-checkins/${token}/claims`, {
        method: 'POST',
        body: { fullName: 'Overwrite Attempt', phone: '+91 98765-10002', loyaltyConsent: false, whatsappConsent: true, privacyAcknowledged: true }
      })
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(c1.body.data.status, 'PENDING_CASHIER_APPROVAL');

    // New customer claim + rejected claim must NOT create CRM customer
    const newClaim = await apiRequest(`/api/v1/public/group-checkins/${token}/claims`, {
      method: 'POST',
      body: { fullName: 'Brand New Guest', phone: '9876510088', loyaltyConsent: true, whatsappConsent: false, privacyAcknowledged: true }
    });
    assert.equal(newClaim.status, 200);
    // Before approval, Brand New Guest does not exist in CRM
    const preCrm = await pool.query(`SELECT id FROM customers WHERE company_id = $1 AND phone_e164 = '+919876510088'`, [companyId]);
    assert.equal(preCrm.rows.length, 0);

    // Fetch pending claims from cashier endpoint
    const det = await apiRequest(`/api/v1/group-checkins/invoices/${paidInvoiceId}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(det.status, 200);
    const claimExisting = det.body.data.pending_claims.find((c) => c.submitted_name === 'Overwrite Attempt');
    const claimNew = det.body.data.pending_claims.find((c) => c.submitted_name === 'Brand New Guest');
    assert.ok(claimExisting && claimNew);

    // Waiter cannot approve (403)
    assert.equal((await apiRequest(`/api/v1/group-checkins/claims/${claimExisting.id}/approve`, {
      method: 'POST', headers: { Authorization: `Bearer ${waiterToken}` }
    })).status, 403);

    // Approve Guest 1 (slot 2 of 3; Primary is slot 1)
    const app1 = await apiRequest(`/api/v1/group-checkins/claims/${claimExisting.id}/approve`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(app1.status, 200);

    // Existing customer name & consent preserved, phone still UNVERIFIED
    const g1Row = (await pool.query(`SELECT full_name, loyalty_consent, whatsapp_consent, phone_verification_status FROM customers WHERE id = $1`, [guestCust1Id])).rows[0];
    assert.equal(g1Row.full_name, 'Guest Existing 1');
    assert.equal(g1Row.loyalty_consent, true);
    assert.equal(g1Row.whatsapp_consent, false);
    assert.equal(g1Row.phone_verification_status, 'UNVERIFIED');

    // Submit claim for Guest 2 (+919876510003) and race final slot (slot 3 of 3) against Brand New Guest
    await apiRequest(`/api/v1/public/group-checkins/${token}/claims`, {
      method: 'POST',
      body: { fullName: 'Guest Existing 2', phone: '9876510003', loyaltyConsent: true, privacyAcknowledged: true }
    });
    const det2 = await apiRequest(`/api/v1/group-checkins/invoices/${paidInvoiceId}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const claimG2 = det2.body.data.pending_claims.find((c) => c.submitted_name === 'Guest Existing 2');

    const [slotA, slotB] = await Promise.all([
      apiRequest(`/api/v1/group-checkins/claims/${claimNew.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` } }),
      apiRequest(`/api/v1/group-checkins/claims/${claimG2.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } })
    ]);
    const statuses = [slotA.status, slotB.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    // Total approved participants strictly <= 3
    const appCnt = (await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2 AND approval_status = 'APPROVED'`,
      [companyId, paidInvoiceId]
    )).rows[0].cnt;
    assert.equal(appCnt, 3);

    // Reject remaining pending claim -> no CRM customer created if it was new
    const det3 = await apiRequest(`/api/v1/group-checkins/invoices/${paidInvoiceId}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    for (const rem of det3.body.data.pending_claims) {
      const rej = await apiRequest(`/api/v1/group-checkins/claims/${rem.id}/reject`, {
        method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { reason: 'Table full' }
      });
      assert.equal(rej.status, 200);
    }

    // Inactive customer cannot be added manually
    const invFull = await createTestInvoice({ customerId: primaryCustId, grandTotal: '400.00', paymentStatus: 'PAID' });
    assert.equal((await apiRequest(`/api/v1/group-checkins/invoices/${invFull}/participants`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { customerId: inactiveCustId }
    })).status, 409);
    // Cross-company customer rejected
    assert.equal((await apiRequest(`/api/v1/group-checkins/invoices/${invFull}/participants`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { customerId: otherCompCustId }
    })).status, 404);
  });

  it('4. Primary points unchanged, guests receive 0 purchase points, group streak progression, reward issuance, refund/delete/restore reconciliation & Migration 049 rollback', async () => {
    // Award primary points & streak for yesterday's invoice and today's invoice
    const dayYesterdayInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PAID', daysAgo: 1 });
    const dayTodayInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PAID', daysAgo: 0 });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await recordPointsForSettledInvoiceTx(client, { companyId, invoiceId: dayYesterdayInv, customerId: primaryCustId, userId: adminUserId });
      await recordStreakForSettledInvoiceTx(client, { companyId, invoiceId: dayYesterdayInv, customerId: primaryCustId, userId: adminUserId });
      await recordPointsForSettledInvoiceTx(client, { companyId, invoiceId: dayTodayInv, customerId: primaryCustId, userId: adminUserId });
      await recordStreakForSettledInvoiceTx(client, { companyId, invoiceId: dayTodayInv, customerId: primaryCustId, userId: adminUserId });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Add Guest 2 manually to yesterday's invoice (day 1) and today's invoice (day 2) -> completes 2-day streak & issues BONUS_POINTS reward!
    const m1 = await apiRequest(`/api/v1/group-checkins/invoices/${dayYesterdayInv}/participants`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { customerId: guestCust2Id }
    });
    assert.equal(m1.status, 201);
    const m2 = await apiRequest(`/api/v1/group-checkins/invoices/${dayTodayInv}/participants`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { customerId: guestCust2Id }
    });
    assert.equal(m2.status, 201);

    // Verify Guest 2 has 0 PURCHASE_EARN points, completed streak, and earned BONUS_POINTS reward!
    const guestPts = (await pool.query(
      `SELECT transaction_type, points_delta FROM loyalty_point_transactions WHERE company_id = $1 AND customer_id = $2`,
      [companyId, guestCust2Id]
    )).rows;
    assert.equal(guestPts.filter((p) => p.transaction_type === 'PURCHASE_EARN').length, 0);
    assert.ok(guestPts.some((p) => p.transaction_type === 'STREAK_REWARD_BONUS' && Number(p.points_delta) === 50));

    // Customer activity distinguishes PURCHASE_DAY vs GROUP_PARTICIPATION and keeps Guest 2 spending at 0.00
    const actRes = await apiRequest(`/api/v1/customers/${guestCust2Id}/activity`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(actRes.status, 200);
    assert.ok(actRes.body.data.items.some((i) => i.activity_type === 'GROUP_PARTICIPATION'));
    const sumRes = await apiRequest(`/api/v1/customers/${guestCust2Id}/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(sumRes.body.data.net_lifetime_spending, '0.00');
    assert.ok(sumRes.body.data.approved_group_participations >= 2);

    // Full refund on dayTodayInv revokes Guest 2's day 2 eligibility and reconciles streak
    await pool.query(
      `INSERT INTO refund_vouchers (company_id, invoice_id, amount, reason, status, created_by)
       VALUES ($1, $2, 500.00, 'Full refund test', 'COMPLETED', $3)`,
      [companyId, dayTodayInv, adminUserId]
    );
    const recClient = await pool.connect();
    try {
      await recClient.query('BEGIN');
      await reconcileStreakForInvoiceTx(recClient, {
        companyId,
        invoiceId: dayTodayInv,
        transactionType: 'REFUND_REVERSAL',
        userId: adminUserId,
        reason: 'Full refund'
      });
      await recClient.query('COMMIT');
    } finally {
      recClient.release();
    }
    const partAfterRefund = (await pool.query(
      `SELECT eligibility_status FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3`,
      [companyId, dayTodayInv, guestCust2Id]
    )).rows[0];
    assert.equal(partAfterRefund.eligibility_status, 'REVOKED');

    // Durable recovery retry test
    const recInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '300.00', paymentStatus: 'PAID' });
    await pool.query(
      `INSERT INTO invoice_customer_participants (
         company_id, invoice_id, customer_id, participant_role, submission_source, approval_status,
         is_streak_eligible, eligibility_status, settlement_business_date, program_id, program_version_id, loyalty_processing_status
       ) VALUES ($1, $2, $3, 'GROUP_PARTICIPANT', 'CASHIER_MANUAL', 'APPROVED', TRUE, 'ELIGIBLE', (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date, $4, $5, 'FAILED_RETRYABLE')`,
      [companyId, recInv, guestCust1Id, programId, versionId]
    );
    const recRun = await processPendingGroupCheckinRecoveries(companyId, pool, { ignoreBackoff: true });
    assert.ok(recRun.some((r) => r.status === 'COMPLETED'));

    // Migration 049 rollback & reapplication inside isolated transaction
    const readMig = (f) => fs
      .readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '')
      .replace(/\s*COMMIT;\s*$/i, '');
    const migClient = await pool.connect();
    try {
      await migClient.query('BEGIN');
      await migClient.query("DELETE FROM whatsapp_outbox_recovery_queue WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM whatsapp_recipient_authorizations WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM whatsapp_authorization_tokens WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM whatsapp_delivery_events WHERE outbox_message_id IN (SELECT id FROM whatsapp_message_outbox WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1)", [companyId]);
      await migClient.query("DELETE FROM whatsapp_message_attempts WHERE outbox_message_id IN (SELECT id FROM whatsapp_message_outbox WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1)", [companyId]);
      await migClient.query("DELETE FROM whatsapp_message_outbox WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_point_transactions WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_accounts WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_reward_events WHERE company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_customer_rewards WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_reward_issuance_queue WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_streak_achievements WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_streak_day_logs WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query("DELETE FROM loyalty_streak_cycles WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = 'GROUP_CHECKIN') OR company_id = $1", [companyId]);
      await migClient.query('DELETE FROM invoice_customer_participants');
      await migClient.query('DELETE FROM invoice_group_checkin_claims');
      await migClient.query('DELETE FROM invoice_group_checkin_sessions');
      await migClient.query('DELETE FROM customer_identification_tokens WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = \'GROUP_CHECKIN\') OR company_id = $1', [companyId]);
      await migClient.query('DELETE FROM customer_portal_sessions WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = \'GROUP_CHECKIN\') OR company_id = $1', [companyId]);
      await migClient.query('DELETE FROM customer_auth_challenges WHERE customer_id IN (SELECT id FROM customers WHERE registration_source = \'GROUP_CHECKIN\') OR company_id = $1', [companyId]);
      await migClient.query('DELETE FROM customer_consents');
      await migClient.query("DELETE FROM customers WHERE registration_source = 'GROUP_CHECKIN'");
      await migClient.query(readMig('049_create_invoice_group_checkins.down.sql'));
      const gone = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'invoice_group_checkin_sessions'`);
      assert.equal(gone.rows.length, 0);
      await migClient.query(readMig('049_create_invoice_group_checkins.up.sql'));
      const back = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'invoice_group_checkin_sessions'`);
      assert.equal(back.rows.length, 1);
      await migClient.query('ROLLBACK');
    } finally {
      migClient.release();
    }
  });

  it('5. Same-day purchase+group coexistence, partial refund above/below threshold, soft-delete/restore, recovery recheck, and 049 fail-closed guard', async () => {
    // 1. Same-day coexistence: Guest 1 has BOTH a valid own purchase AND a valid group participation on day 0
    const ownInv = await createTestInvoice({ customerId: guestCust1Id, grandTotal: '250.00', paymentStatus: 'PAID', daysAgo: 0 });
    const grpInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '400.00', paymentStatus: 'PAID', daysAgo: 0 });

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await recordStreakForSettledInvoiceTx(c, { companyId, invoiceId: ownInv, customerId: guestCust1Id, userId: adminUserId });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const addG1 = await apiRequest(`/api/v1/group-checkins/invoices/${grpInv}/participants`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { customerId: guestCust1Id }
    });
    assert.equal(addG1.status, 201);

    // Partial refund on grpInv keeping net (300) ABOVE min threshold (100) -> eligibility preserved
    await pool.query(
      `INSERT INTO refund_vouchers (company_id, invoice_id, amount, reason, status, created_by)
       VALUES ($1, $2, 100.00, 'Partial above threshold', 'COMPLETED', $3)`,
      [companyId, grpInv, adminUserId]
    );
    const rc1 = await pool.connect();
    try {
      await rc1.query('BEGIN');
      await reconcileStreakForInvoiceTx(rc1, { companyId, invoiceId: grpInv, transactionType: 'REFUND_REVERSAL', userId: adminUserId, reason: 'Partial' });
      await rc1.query('COMMIT');
    } finally {
      rc1.release();
    }
    const g1Above = (await pool.query(
      `SELECT eligibility_status FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3`,
      [companyId, grpInv, guestCust1Id]
    )).rows[0];
    assert.equal(g1Above.eligibility_status, 'ELIGIBLE');

    // Second partial refund on grpInv dropping net (50) BELOW min threshold (100) -> grpInv eligibility REVOKED,
    // BUT Guest 1's qualifying day log remains is_qualified = TRUE because ownInv is still valid on the same day!
    await pool.query(
      `INSERT INTO refund_vouchers (company_id, invoice_id, amount, reason, status, created_by)
       VALUES ($1, $2, 250.00, 'Partial below threshold', 'COMPLETED', $3)`,
      [companyId, grpInv, adminUserId]
    );
    const rc2 = await pool.connect();
    try {
      await rc2.query('BEGIN');
      await reconcileStreakForInvoiceTx(rc2, { companyId, invoiceId: grpInv, transactionType: 'REFUND_REVERSAL', userId: adminUserId, reason: 'Below threshold' });
      await rc2.query('COMMIT');
    } finally {
      rc2.release();
    }
    const g1Below = (await pool.query(
      `SELECT eligibility_status FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3`,
      [companyId, grpInv, guestCust1Id]
    )).rows[0];
    assert.equal(g1Below.eligibility_status, 'REVOKED');
    const g1DayLog = (await pool.query(
      `SELECT is_qualified FROM loyalty_streak_day_logs WHERE company_id = $1 AND customer_id = $2 AND business_date = (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date`,
      [companyId, guestCust1Id]
    )).rows[0];
    assert.equal(g1DayLog.is_qualified, true);

    // 2. Soft-delete & restore reconciliation
    const delInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '300.00', paymentStatus: 'PAID', daysAgo: 0 });
    await apiRequest(`/api/v1/group-checkins/invoices/${delInv}/participants`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { customerId: guestCust1Id }
    });
    await pool.query(`UPDATE invoices SET is_deleted = TRUE WHERE id = $1`, [delInv]);
    const rcDel = await pool.connect();
    try {
      await rcDel.query('BEGIN');
      await reconcileStreakForInvoiceTx(rcDel, { companyId, invoiceId: delInv, transactionType: 'SOFT_DELETE', userId: adminUserId, reason: 'Deleted' });
      await rcDel.query('COMMIT');
    } finally {
      rcDel.release();
    }
    assert.equal((await pool.query(
      `SELECT eligibility_status FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3`,
      [companyId, delInv, guestCust1Id]
    )).rows[0].eligibility_status, 'INEFFECTIVE');

    await pool.query(`UPDATE invoices SET is_deleted = FALSE WHERE id = $1`, [delInv]);
    const rcRest = await pool.connect();
    try {
      await rcRest.query('BEGIN');
      await reconcileStreakForInvoiceTx(rcRest, { companyId, invoiceId: delInv, transactionType: 'RESTORE_CREDIT', userId: adminUserId, reason: 'Restored' });
      await rcRest.query('COMMIT');
    } finally {
      rcRest.release();
    }
    assert.equal((await pool.query(
      `SELECT eligibility_status FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3`,
      [companyId, delInv, guestCust1Id]
    )).rows[0].eligibility_status, 'ELIGIBLE');

    // 3. Durable recovery rechecks invoice validity (voided invoice before recovery -> SKIPPED_INELIGIBLE & REVOKED)
    const voidRecInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '300.00', paymentStatus: 'PAID' });
    await pool.query(
      `INSERT INTO invoice_customer_participants (
         company_id, invoice_id, customer_id, participant_role, submission_source, approval_status,
         is_streak_eligible, eligibility_status, settlement_business_date, program_id, program_version_id, loyalty_processing_status
       ) VALUES ($1, $2, $3, 'GROUP_PARTICIPANT', 'CASHIER_MANUAL', 'APPROVED', TRUE, 'ELIGIBLE', (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date, $4, $5, 'FAILED_RETRYABLE')`,
      [companyId, voidRecInv, guestCust2Id, programId, versionId]
    );
    await pool.query(`UPDATE invoices SET is_active = FALSE WHERE id = $1`, [voidRecInv]);
    const voidRecRun = await processPendingGroupCheckinRecoveries(companyId, pool, { ignoreBackoff: true });
    assert.ok(voidRecRun.some((r) => r.status === 'SKIPPED_INELIGIBLE'));
    assert.equal((await pool.query(
      `SELECT eligibility_status, loyalty_processing_status FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3`,
      [companyId, voidRecInv, guestCust2Id]
    )).rows[0].eligibility_status, 'REVOKED');

    // 4. Migration 049 fail-closed rollback guard blocks rollback when GROUP_CHECKIN records exist
    const down049 = fs.readFileSync(path.join(__dirname, '../../database/migrations/049_create_invoice_group_checkins.down.sql'), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');
    const guardClient = await pool.connect();
    try {
      await guardClient.query('BEGIN');
      await guardClient.query(
        `INSERT INTO customers (company_id, full_name, phone_e164, registration_source, is_active, phone_verification_status)
         VALUES ($1, 'Guard Check Guest', '+919876519999', 'GROUP_CHECKIN', TRUE, 'UNVERIFIED')`,
        [companyId]
      );
      await assert.rejects(() => guardClient.query(down049), /Cannot roll back Migration 049/i);
      await guardClient.query('ROLLBACK');
    } finally {
      guardClient.release();
    }
  });

  it('9. Bill-specific Group Loyalty OTP enforces bill binding, headcount cap, brute-force lock, and variable time expiry', async () => {
    const otpInv1 = await createTestInvoice({ customerId: primaryCustId, grandTotal: '260.00', paymentStatus: 'PAID' });
    const otpInv2 = await createTestInvoice({ customerId: primaryCustId, grandTotal: '280.00', paymentStatus: 'PAID' });
    const otpInvExp = await createTestInvoice({ customerId: primaryCustId, grandTotal: '240.00', paymentStatus: 'PAID' });

    const s1Res = await apiRequest(`/api/v1/group-checkins/invoices/${otpInv1}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { guestsCount: 2, validityMinutes: 3, requireOtp: true }
    });
    assert.equal(s1Res.status, 201);
    const s1 = s1Res.body.data;
    assert.equal(s1.otp_required, true);
    assert.match(String(s1.join_otp), /^\d{6}$/);
    assert.equal(Number(s1.otp_max_redemptions), 2);
    assert.equal(Number(s1.otp_redemptions_count), 0);
    assert.equal(Number(s1.validity_minutes), 3);

    // Public GET must indicate otp_required without exposing plaintext join_otp
    const pubCfgRes = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}`);
    assert.equal(pubCfgRes.status, 200);
    assert.equal(pubCfgRes.body.data.otp_required, true);
    assert.equal(pubCfgRes.body.data.join_otp, undefined);

    const s2Res = await apiRequest(`/api/v1/group-checkins/invoices/${otpInv2}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { guestsCount: 1, validityMinutes: 2, requireOtp: true }
    });
    assert.equal(s2Res.status, 201);
    const s2 = s2Res.body.data;

    // Missing OTP must be rejected with BILL_OTP_REQUIRED
    const missingOtpRes = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Missing Otp Guest', phone: '9876591000', privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(missingOtpRes.status, 400);
    assert.equal(missingOtpRes.body.error?.code, 'BILL_OTP_REQUIRED');

    // Cross-bill OTP must fail on s2 (when generated digits differ)
    if (s1.join_otp !== s2.join_otp) {
      const crossBillRes = await apiRequest(`/api/v1/public/group-checkins/${s2.public_token}/claims`, {
        method: 'POST',
        body: { fullName: 'Cross Bill', phone: '9876591009', otp: s1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
      });
      assert.equal(crossBillRes.status, 401);
      assert.equal(crossBillRes.body.error?.code, 'INVALID_BILL_OTP');
    }

    // Wrong OTP attempt fails 401
    const wrongOtp = s1.join_otp === '000000' ? '999999' : '000000';
    const badOtpRes = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Friend One', phone: '9876591001', otp: wrongOtp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(badOtpRes.status, 401);
    assert.equal(badOtpRes.body.error?.code, 'INVALID_BILL_OTP');

    // Friend 1 submits with exact OTP -> consumes slot 1 of 2
    const c1Res = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Friend One', phone: '9876591001', otp: s1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(c1Res.status, 200);
    assert.equal(c1Res.body.data.accepted, true);
    assert.equal((await pool.query(`SELECT otp_redemptions_count FROM invoice_group_checkin_sessions WHERE id = $1`, [s1.id])).rows[0].otp_redemptions_count, 1);

    // Duplicate claim with same phone returns neutral 200 without consuming slot 2
    const dupRes = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Friend One', phone: '9876591001', otp: s1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.body.data.accepted, true);
    assert.equal((await pool.query(`SELECT otp_redemptions_count FROM invoice_group_checkin_sessions WHERE id = $1`, [s1.id])).rows[0].otp_redemptions_count, 1);

    // Friend 2 submits with exact OTP -> consumes slot 2 of 2 and immediately closes OTP session
    const c2Res = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Friend Two', phone: '9876591002', otp: s1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(c2Res.status, 200);

    const closedRow = (await pool.query(
      `SELECT status, otp_redemptions_count, otp_max_redemptions, otp_exhausted_at
       FROM invoice_group_checkin_sessions WHERE id = $1`,
      [s1.id]
    )).rows[0];
    assert.equal(closedRow.status, 'CLOSED');
    assert.equal(Number(closedRow.otp_redemptions_count), 2);
    assert.ok(closedRow.otp_exhausted_at);

    // 3rd person immediately blocked even though ~3 minutes remain on timer
    const c3Res = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Friend Three', phone: '9876591003', otp: s1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(c3Res.status, 409);
    assert.equal(c3Res.body.error?.code, 'OTP_LIMIT_REACHED');

    const pubExhausted = await apiRequest(`/api/v1/public/group-checkins/${s1.public_token}`);
    assert.equal(pubExhausted.status, 200);
    assert.equal(pubExhausted.body.data.available, false);
    assert.equal(pubExhausted.body.data.reason_code, 'OTP_LIMIT_REACHED');

    // Variable timer expiration rejects expired OTP with 410
    const sExpRes = await apiRequest(`/api/v1/group-checkins/invoices/${otpInvExp}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { guestsCount: 2, validityMinutes: 1, requireOtp: true }
    });
    assert.equal(sExpRes.status, 201);
    const sExp = sExpRes.body.data;
    await pool.query(`UPDATE invoice_group_checkin_sessions SET expires_at = NOW() - INTERVAL '10 seconds' WHERE id = $1`, [sExp.id]);
    const expClaimRes = await apiRequest(`/api/v1/public/group-checkins/${sExp.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Late Friend', phone: '9876591004', otp: sExp.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(expClaimRes.status, 410);

    // Brute-force wrong OTP lock (resetting s2 counter cleanly first)
    await pool.query(`UPDATE invoice_group_checkin_sessions SET otp_failed_attempts = 0, otp_locked_at = NULL WHERE id = $1`, [s2.id]);
    const wrongOtp2 = s2.join_otp === '111111' ? '222222' : '111111';
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const failRes = await apiRequest(`/api/v1/public/group-checkins/${s2.public_token}/claims`, {
        method: 'POST',
        body: { fullName: `Brute ${attempt}`, phone: `987659101${attempt}`, otp: wrongOtp2, privacyAcknowledged: true, loyaltyConsent: true }
      });
      assert.equal(failRes.status, 401);
    }
    const fifthLockRes = await apiRequest(`/api/v1/public/group-checkins/${s2.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Brute 5', phone: '9876591015', otp: wrongOtp2, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(fifthLockRes.status, 429);
    const afterLockRes = await apiRequest(`/api/v1/public/group-checkins/${s2.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Legit After Lock', phone: '9876591016', otp: s2.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(afterLockRes.status, 429);

    // Migration 055 fail-closed rollback guard blocks rollback when historical OTP records exist
    const down055 = fs.readFileSync(path.join(__dirname, '../../database/migrations/055_add_group_checkin_bill_otp.down.sql'), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');
    const migClient = await pool.connect();
    try {
      await migClient.query('BEGIN');
      await assert.rejects(() => migClient.query(down055), /Cannot roll back Migration 055/i);
      await migClient.query('ROLLBACK');
    } finally {
      migClient.release();
    }
  });

  it('10. Headcount breakdown, anonymous invoices, invoice-wide rotation cap, brute-force persistence, manual sync, and pending review after OTP exhaustion', async () => {
    // Ensure settings are max 3 (1 primary + 2 additional guests, or 3 guests on anonymous bill)
    await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { maxParticipantsPerInvoice: 3, approvalMode: 'MANUAL_APPROVAL', includeOtpOnThermalReceipt: true }
    });

    const regInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '400.00', paymentStatus: 'PAID' });
    const anonInv = await createTestInvoice({ customerId: null, grandTotal: '400.00', paymentStatus: 'PAID' });
    const manInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '400.00', paymentStatus: 'PAID' });

    // Exceeding configured max_participants_per_invoice is rejected on backend
    const overMaxRes = await apiRequest(`/api/v1/group-checkins/invoices/${regInv}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { totalGroupSize: 4, validityMinutes: 3, requireOtp: true }
    });
    assert.equal(overMaxRes.status, 400);

    // Anonymous bill: 3 total people => 0 primary + 3 additional guest slots
    const anonSessRes = await apiRequest(`/api/v1/group-checkins/invoices/${anonInv}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { totalGroupSize: 3, validityMinutes: 3, requireOtp: true }
    });
    assert.equal(anonSessRes.status, 201);
    const anonDet = await apiRequest(`/api/v1/group-checkins/invoices/${anonInv}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(anonDet.body.data.capacity.primary_customer_count, 0);
    assert.equal(anonDet.body.data.capacity.additional_guest_slots_total, 3);
    assert.equal(anonDet.body.data.capacity.remaining_guest_slots, 3);

    // Registered primary bill: 3 total people => 1 primary + 2 additional guest slots
    const regSessRes = await apiRequest(`/api/v1/group-checkins/invoices/${regInv}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { totalGroupSize: 3, validityMinutes: 3, requireOtp: true }
    });
    assert.equal(regSessRes.status, 201);
    const regSess1 = regSessRes.body.data;
    assert.equal(regSess1.otp_max_redemptions, 2);

    // Guest 1 claims slot 1 of 2 (remains PENDING)
    const g1Claim = await apiRequest(`/api/v1/public/group-checkins/${regSess1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Pending Guest One', phone: '9876592001', otp: regSess1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(g1Claim.status, 200);

    // Fail once on regSess1 so otp_failed_attempts = 1
    const wrongOtp1 = regSess1.join_otp === '000001' ? '000002' : '000001';
    assert.equal((await apiRequest(`/api/v1/public/group-checkins/${regSess1.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Wrong Try', phone: '9876592009', otp: wrongOtp1, privacyAcknowledged: true, loyaltyConsent: true }
    })).status, 401);

    // Rotate OTP -> old token & old OTP immediately invalid, capacity capped at REMAINING 1 slot, failed attempts preserved!
    const rotRes = await apiRequest(`/api/v1/group-checkins/sessions/${regSess1.id}/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(rotRes.status, 200);
    const regSess2 = rotRes.body.data;
    assert.equal(regSess2.otp_max_redemptions, 1);
    assert.equal(regSess2.otp_failed_attempts, 1);
    assert.notEqual(regSess2.public_token, regSess1.public_token);

    // Old token fails immediately
    const oldTokCfg = await apiRequest(`/api/v1/public/group-checkins/${regSess1.public_token}`);
    assert.equal(oldTokCfg.body.data.available, false);

    // Old OTP fails on new token (when different)
    if (regSess1.join_otp !== regSess2.join_otp) {
      const oldOtpTry = await apiRequest(`/api/v1/public/group-checkins/${regSess2.public_token}/claims`, {
        method: 'POST',
        body: { fullName: 'Old OTP Guest', phone: '9876592002', otp: regSess1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
      });
      assert.equal(oldOtpTry.status, 401);
    }

    // Guest 2 claims last slot using rotated OTP -> exhausts & closes session!
    const g2Claim = await apiRequest(`/api/v1/public/group-checkins/${regSess2.public_token}/claims`, {
      method: 'POST',
      body: { fullName: 'Pending Guest Two', phone: '9876592002', otp: regSess2.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
    });
    assert.equal(g2Claim.status, 200);

    // Manual add blocked when remaining slots are held by pending claims
    const manualBlocked = await apiRequest(`/api/v1/group-checkins/invoices/${regInv}/participants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { fullName: 'Manual Overflow', phone: '9876592003', loyaltyConsent: true }
    });
    assert.equal(manualBlocked.status, 409);

    // Staff can STILL review & approve existing pending claims after OTP exhaustion!
    const regDetails = await apiRequest(`/api/v1/group-checkins/invoices/${regInv}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(regDetails.body.data.pending_claims.length, 2);

    // Admin / Customer overview endpoint also exposes pending claims even after session auto-closed on final OTP use
    const adminSessionsRes = await apiRequest('/api/v1/group-checkins/admin/sessions', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminSessionsRes.status, 200);
    const invPending = (adminSessionsRes.body.data.pending_claims || []).filter((pc) => pc.invoice_id === regInv);
    assert.equal(invPending.length, 2);
    for (const pc of invPending) {
      assert.ok(pc.submitted_name);
      assert.ok(pc.masked_phone);
      assert.equal(pc.phone_e164, undefined);
    }

    for (const pc of regDetails.body.data.pending_claims) {
      const appRes = await apiRequest(`/api/v1/group-checkins/claims/${pc.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}` }
      });
      assert.equal(appRes.status, 200);
    }

    // Approved GROUP_CHECKIN guests are searchable/filterable in Customers CRM
    const crmGroupRes = await apiRequest('/api/v1/customers?registrationSource=GROUP_CHECKIN', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(crmGroupRes.status, 200);
    assert.ok((crmGroupRes.body.data.items || []).some((c) => c.registration_source === 'GROUP_CHECKIN'));

    // Manual add filling last slot on open OTP session closes the OTP session automatically
    const manSess = (await apiRequest(`/api/v1/group-checkins/invoices/${manInv}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { totalGroupSize: 3, validityMinutes: 5, requireOtp: true }
    })).body.data;
    await apiRequest(`/api/v1/group-checkins/invoices/${manInv}/participants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { fullName: 'Manual A', phone: '9876592011', loyaltyConsent: true }
    });
    await apiRequest(`/api/v1/group-checkins/invoices/${manInv}/participants`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { fullName: 'Manual B', phone: '9876592012', loyaltyConsent: true }
    });
    const closedByManual = (await pool.query(
      `SELECT status, otp_exhausted_at FROM invoice_group_checkin_sessions WHERE id = $1`,
      [manSess.id]
    )).rows[0];
    assert.equal(closedByManual.status, 'CLOSED');
    assert.ok(closedByManual.otp_exhausted_at);

    // Locked OTP session cannot be rotated
    await pool.query(`UPDATE invoice_group_checkin_sessions SET otp_locked_at = clock_timestamp(), otp_failed_attempts = 5 WHERE id = $1`, [anonSessRes.body.data.id]);
    const rotLockedRes = await apiRequest(`/api/v1/group-checkins/sessions/${anonSessRes.body.data.id}/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(rotLockedRes.status, 429);
  });

  it('11. Configurable AUTOMATIC_APPROVAL mode, non-verified phone & WhatsApp non-auto-optin, 5-way concurrent claim race, and Migration 056 rollback guard', async () => {
    await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { maxParticipantsPerInvoice: 3, approvalMode: 'AUTOMATIC_APPROVAL', guestStreakEligible: true }
    });

    const autoInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '450.00', paymentStatus: 'PAID' });
    const autoSess = (await apiRequest(`/api/v1/group-checkins/invoices/${autoInv}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { totalGroupSize: 3, validityMinutes: 3, requireOtp: true }
    })).body.data;
    assert.equal(autoSess.approval_mode, 'AUTOMATIC_APPROVAL');

    // Public submission with valid OTP automatically approves WITHOUT marking phone VERIFIED or enabling WhatsApp
    const autoClaimRes = await apiRequest(`/api/v1/public/group-checkins/${autoSess.public_token}/claims`, {
      method: 'POST',
      body: {
        fullName: 'Auto Guest Unverified',
        phone: '9876593001',
        otp: autoSess.join_otp,
        privacyAcknowledged: true,
        loyaltyConsent: true,
        whatsappConsent: false
      }
    });
    assert.equal(autoClaimRes.status, 200);
    assert.equal(autoClaimRes.body.data.status, 'AUTOMATICALLY_APPROVED');

    const autoCust = (await pool.query(
      `SELECT id, phone_verification_status, phone_verified_at, whatsapp_consent, loyalty_consent
       FROM customers WHERE company_id = $1 AND phone_e164 = '+919876593001'`,
      [companyId]
    )).rows[0];
    assert.equal(autoCust.phone_verification_status, 'UNVERIFIED');
    assert.equal(autoCust.phone_verified_at, null);
    assert.equal(autoCust.whatsapp_consent, false);
    assert.equal(autoCust.loyalty_consent, true);

    const autoPart = (await pool.query(
      `SELECT approval_status, loyalty_processing_status FROM invoice_customer_participants
       WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3`,
      [companyId, autoInv, autoCust.id]
    )).rows[0];
    assert.equal(autoPart.approval_status, 'APPROVED');

    // Migration 056 fail-closed guard when AUTOMATIC_APPROVAL settings/sessions exist
    const down056 = fs.readFileSync(path.join(__dirname, '../../database/migrations/056_add_group_approval_mode_and_receipt_otp.down.sql'), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');
    const m56Client = await pool.connect();
    try {
      await m56Client.query('BEGIN');
      await assert.rejects(() => m56Client.query(down056), /Cannot roll back Migration 056/i);
      await m56Client.query('ROLLBACK');
    } finally {
      m56Client.release();
    }

    // Switch back to MANUAL_APPROVAL and test 5 simultaneous distinct submissions against 2-slot OTP
    await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { approvalMode: 'MANUAL_APPROVAL', maxParticipantsPerInvoice: 3 }
    });

    const raceInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PAID' });
    const raceSess = (await apiRequest(`/api/v1/group-checkins/invoices/${raceInv}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { totalGroupSize: 3, validityMinutes: 3, requireOtp: true }
    })).body.data;

    const racePromises = [1, 2, 3, 4, 5].map((i) =>
      apiRequest(`/api/v1/public/group-checkins/${raceSess.public_token}/claims`, {
        method: 'POST',
        body: {
          fullName: `Race Guest ${i}`,
          phone: `987659400${i}`,
          otp: raceSess.join_otp,
          privacyAcknowledged: true,
          loyaltyConsent: true
        }
      })
    );
    const raceResults = await Promise.all(racePromises);
    const successes = raceResults.filter((r) => r.status === 200);
    const limitRejected = raceResults.filter((r) => r.status === 409 && r.body?.error?.code === 'OTP_LIMIT_REACHED');
    assert.equal(successes.length, 2, `Expected exactly 2 concurrent wins, got ${successes.length}`);
    assert.equal(limitRejected.length, 3, `Expected 3 concurrent rejections, got ${limitRejected.length}`);

    const raceRow = (await pool.query(
      `SELECT otp_redemptions_count, status, otp_exhausted_at FROM invoice_group_checkin_sessions WHERE id = $1`,
      [raceSess.id]
    )).rows[0];
    assert.equal(raceRow.otp_redemptions_count, 2);
    assert.equal(raceRow.status, 'CLOSED');
    assert.ok(raceRow.otp_exhausted_at);

    // Concurrent duplicate-phone submissions consume only 1 slot
    const dupRaceInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '500.00', paymentStatus: 'PAID' });
    const dupRaceSess = (await apiRequest(`/api/v1/group-checkins/invoices/${dupRaceInv}/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { totalGroupSize: 3, validityMinutes: 3, requireOtp: true }
    })).body.data;
    const dupResults = await Promise.all([1, 2, 3].map(() =>
      apiRequest(`/api/v1/public/group-checkins/${dupRaceSess.public_token}/claims`, {
        method: 'POST',
        body: {
          fullName: 'Same Phone Concurrent',
          phone: '9876594999',
          otp: dupRaceSess.join_otp,
          privacyAcknowledged: true,
          loyaltyConsent: true
        }
      })
    ));
    assert.ok(dupResults.every((r) => r.status === 200));
    const dupRow = (await pool.query(
      `SELECT otp_redemptions_count, (SELECT COUNT(*)::int FROM invoice_group_checkin_claims WHERE session_id = $1) AS claim_cnt
       FROM invoice_group_checkin_sessions WHERE id = $1`,
      [dupRaceSess.id]
    )).rows[0];
    assert.equal(dupRow.otp_redemptions_count, 1);
    assert.equal(dupRow.claim_cnt, 1);
  });

  it('12. Receipt print-job OTP encryption & KOT isolation, partial-payment completion, and post-settlement failure isolation', async () => {
    const printerService = require('../src/services/printer.service');
    const billingService = require('../src/services/billing.service');

    // Provision COUNTER_RECEIPT printer + CASHIER_TABLET agent and KITCHEN_KOT printer + WAITER_TABLET agent
    const counterPrinter = await printerService.createPrinter(companyId, {
      printerCode: `CTR-F10-${Date.now().toString(36)}`,
      printerName: 'Counter Thermal F10',
      printerRole: 'COUNTER_RECEIPT',
      ipAddress: '192.168.10.50',
      port: 9100,
      paperWidthMm: 80,
      isActive: true
    });
    const kitchenPrinter = await printerService.createPrinter(companyId, {
      printerCode: `KOT-F10-${Date.now().toString(36)}`,
      printerName: 'Kitchen KOT F10',
      printerRole: 'KITCHEN_KOT',
      ipAddress: '192.168.10.51',
      port: 9100,
      paperWidthMm: 80,
      isActive: true
    });
    const cashierAgent = await printerService.provisionAgent({
      companyId,
      agentCode: `CA-F10-${Date.now().toString(36)}`,
      agentName: 'Counter Tablet F10',
      deviceType: 'CASHIER_TABLET'
    });
    const waiterAgent = await printerService.provisionAgent({
      companyId,
      agentCode: `WA-F10-${Date.now().toString(36)}`,
      agentName: 'Waiter Tablet F10',
      deviceType: 'WAITER_TABLET'
    });

    // Ensure receipt inclusion is enabled
    await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { maxParticipantsPerInvoice: 4, includeOtpOnThermalReceipt: true }
    });

    // Create minimal brand/category/tax/product so finalize triggers & invoice_items snapshots pass
    const bId = (await pool.query(`INSERT INTO brands (company_id, name, code) VALUES ($1, 'HC Brand', 'HCB') RETURNING id`, [companyId])).rows[0].id;
    const trId = (await pool.query(`INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active) VALUES ($1, 'GST 0', 0.00, 0.00, 0.00, 0.00, TRUE) RETURNING id`, [companyId])).rows[0].id;
    const catId = (await pool.query(`INSERT INTO categories (company_id, brand_id, name) VALUES ($1, $2, 'Beverages') RETURNING id`, [companyId, bId])).rows[0].id;
    const prodId = (await pool.query(`INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price) VALUES ($1, $2, $3, $4, 'Test Elixir', 'SKU-F10-1', 100.00) RETURNING id`, [companyId, bId, catId, trId])).rows[0].id;

    const attachInvoiceItem = async (invId, totalAmt) => {
      await pool.query(
        `INSERT INTO invoice_items (
           company_id, invoice_id, product_id, brand_id,
           brand_name_snapshot, brand_code_snapshot, item_name_snapshot,
           hsn_sac_code_snapshot, is_kitchen_item_snapshot, quantity, unit_price,
           gross_amount, discount_amount, taxable_value, tax_rate_percentage,
           cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
           line_total, cess_rate, cess_amount, rounding_residual,
           is_loyalty_reward, loyalty_discount_amount
         ) VALUES (
           $1, $2, $3, $4,
           'HC Brand', 'HCB', 'Test Elixir',
           '220299', FALSE, 1, $5::numeric,
           $5::numeric, 0.00, $5::numeric, 0.00,
           0.00, 0.00, 0.00, 0.00, 0.00, 0.00,
           $5::numeric, 0.00, 0.00, 0.00,
           FALSE, 0.00
         )`,
        [companyId, invId, prodId, bId, totalAmt]
      );
    };

    // Partial payment invoice: interim payment stays PARTIALLY_PAID & cannot open OTP session
    const partInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '400.00', paymentStatus: 'PENDING' });
    await attachInvoiceItem(partInv, '400.00');
    const midPay = await billingService.recordPartialPayment({
      companyId,
      userId: adminUserId,
      invoiceId: partInv,
      payment: { amount: 200, paymentMethod: 'CASH', tenderedAmount: 200, groupCheckin: { enabled: true, totalGroupSize: 3, validityMinutes: 3 } },
      idempotencyKey: `partial-mid-${partInv}`
    });
    assert.equal(midPay.payment_status, 'PARTIALLY_PAID');
    assert.equal(midPay.group_checkin_session, undefined);

    // Completing payment transitions invoice to PAID, generates OTP post-commit, and enqueues receipt job
    const finalPay = await billingService.recordPartialPayment({
      companyId,
      userId: adminUserId,
      invoiceId: partInv,
      payment: { amount: 200, paymentMethod: 'UPI', groupCheckin: { enabled: true, totalGroupSize: 3, validityMinutes: 3 } },
      idempotencyKey: `partial-done-${partInv}`
    });
    assert.equal(finalPay.payment_status, 'PAID');
    assert.ok(finalPay.group_checkin_session?.join_otp);
    assert.ok(finalPay.receipt_print_job_id);

    const plainOtp = finalPay.group_checkin_session.join_otp;

    // Database payload at rest must NOT contain plaintext OTP!
    const storedJobRow = (await pool.query(
      `SELECT payload, payload::text AS raw_text FROM print_jobs WHERE id = $1`,
      [finalPay.receipt_print_job_id]
    )).rows[0];
    assert.ok(!storedJobRow.raw_text.includes(plainOtp), 'Plaintext OTP must never be stored in print_jobs.payload');
    assert.ok(storedJobRow.payload.groupCheckin?.otpEncrypted);
    assert.ok(storedJobRow.payload.groupCheckin?.checkinUrl.includes('/check-in/'));

    // Also enqueue a KOT job -> waiter agent must never see RECEIPT/OTP jobs
    const kotJobId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO print_jobs (id, company_id, invoice_id, printer_id, payload, job_type, status, attempts_count)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'KOT', 'PENDING', 0)`,
      [kotJobId, companyId, partInv, kitchenPrinter.id, JSON.stringify({ title: 'KOT', items: [] })]
    );
    const waiterClaimed = await printerService.claimNextPrintJobs({
      companyId,
      agentId: waiterAgent.agent.id,
      agentDeviceType: 'WAITER_TABLET',
      limit: 10
    });
    assert.ok(waiterClaimed.every((j) => j.job_type !== 'RECEIPT' && !j.payload?.groupCheckin));

    // Counter receipt agent receives transient decrypted joinOtp and checkinUrl
    const counterClaimed = await printerService.claimNextPrintJobs({
      companyId,
      agentId: cashierAgent.agent.id,
      agentDeviceType: 'CASHIER_TABLET',
      printerId: counterPrinter.id,
      limit: 5
    });
    const claimedReceipt = counterClaimed.find((j) => j.id === finalPay.receipt_print_job_id);
    assert.ok(claimedReceipt);
    assert.equal(claimedReceipt.payload.groupCheckin.joinOtp, plainOtp);
    assert.equal(claimedReceipt.payload.groupCheckin.otpEncrypted, undefined);

    // Completing print job scrubs otpEncrypted from database
    await printerService.completePrintJob({
      companyId,
      agentId: cashierAgent.agent.id,
      jobId: claimedReceipt.id,
      claimToken: claimedReceipt.claimToken
    });
    const scrubbedRow = (await pool.query(`SELECT payload FROM print_jobs WHERE id = $1`, [claimedReceipt.id])).rows[0];
    assert.equal(scrubbedRow.payload.groupCheckin?.otpEncrypted, undefined);

    // Disabled receipt OTP inclusion omits groupCheckin from new receipt print jobs
    await apiRequest('/api/v1/group-checkins/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { includeOtpOnThermalReceipt: false }
    });
    const omittedJob = await printerService.enqueueReceiptPrintJob(pool, {
      companyId,
      invoiceId: partInv,
      userId: adminUserId,
      isReprint: true,
      ephemeralGroupSession: finalPay.group_checkin_session
    });
    const omittedRow = (await pool.query(`SELECT payload FROM print_jobs WHERE id = $1`, [omittedJob.printJobId])).rows[0];
    assert.equal(omittedRow.payload.groupCheckin, undefined);

    // Failed post-commit OTP generation (e.g. totalGroupSize above max 4 -> 99) never rolls back paid settlement
    const failOtpInv = await createTestInvoice({ customerId: primaryCustId, grandTotal: '300.00', paymentStatus: 'PENDING' });
    await attachInvoiceItem(failOtpInv, '300.00');
    const paidWithOtpErr = await billingService.checkoutInvoice(
      companyId,
      adminUserId,
      failOtpInv,
      {
        tenders: [{ paymentMethod: 'CASH', amount: 300, tenderedAmount: 300 }],
        customerId: primaryCustId,
        groupCheckin: { enabled: true, totalGroupSize: 99, validityMinutes: 2 }
      },
      `fail-otp-safe-${failOtpInv}`
    );
    assert.equal(paidWithOtpErr.payment_status, 'PAID');
    assert.ok(paidWithOtpErr.group_checkin_error);
    assert.equal(paidWithOtpErr.group_checkin_session, undefined);
  });
});
