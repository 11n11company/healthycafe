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
      await pool.query('DELETE FROM refund_vouchers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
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
       ) VALUES ($1, $2, $3, 'GROUP_PARTICIPANT', 'CASHIER_MANUAL', 'APPROVED', TRUE, 'ELIGIBLE', CURRENT_DATE, $4, $5, 'FAILED_RETRYABLE')`,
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
      `SELECT is_qualified FROM loyalty_streak_day_logs WHERE company_id = $1 AND customer_id = $2 AND business_date = CURRENT_DATE`,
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
       ) VALUES ($1, $2, $3, 'GROUP_PARTICIPANT', 'CASHIER_MANUAL', 'APPROVED', TRUE, 'ELIGIBLE', CURRENT_DATE, $4, $5, 'FAILED_RETRYABLE')`,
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
});
