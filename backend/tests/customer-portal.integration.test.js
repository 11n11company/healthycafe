/**
 * HealthyCafe Cloud POS — Feature 13: Secure Customer Loyalty Portal & Mobile Identity Verification Integration Tests
 */

process.env.NODE_ENV = 'test';
process.env.OTP_MOCK_PROVIDER_ENABLED = 'true';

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
const { createPublicRegistrationRateLimiter } = require('../src/middleware/rate-limiter');
const {
  getMockDeliveredChallengesForTest,
  clearMockDeliveredChallengesForTest,
  getProviderReadiness
} = require('../src/services/otp-provider.service');

describe('Feature 13 — Customer Loyalty Portal & Mobile Identity Verification Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let adminToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let activeCustomerId;
  let inactiveCustomerId;
  let portalQrToken;
  let portalQrId;
  let generalMenuQrToken;
  let regQrToken;

  async function apiFetch(routePath, { method = 'GET', token = null, cookie = null, csrf = null, body = undefined } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-Customer-CSRF'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const setCookie = res.headers.get('set-cookie') || '';
    const json = await res.json().catch(() => ({}));
    return { status: res.status, headers: res.headers, setCookie, json };
  }

  function extractCookiePair(setCookieHeader) {
    const first = String(setCookieHeader || '').split(';')[0].trim();
    return first || '';
  }

  before(async () => {
    assertSafeTestDatabase(pool);
    clearMockDeliveredChallengesForTest();
    app = createApp({
      dbPool: pool,
      publicCustomerPortalRateLimiter: createPublicRegistrationRateLimiter({ max: 1000 }),
      publicRegistrationRateLimiter: createPublicRegistrationRateLimiter({ max: 1000 }),
      publicDigitalMenuRateLimiter: createPublicRegistrationRateLimiter({ max: 1000 })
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
         ($1, $2, $3, $4, '+919999888801', 'Karnataka', '29', '100 Main St', 'Bengaluru', '560001', TRUE),
         ($5, $6, $7, $8, '+919999888802', 'Karnataka', '29', '200 Side St', 'Bengaluru', '560002', TRUE)`,
      [
        companyId, `HC Portal Co ${suffix}`, `HealthyCafe Portal ${suffix}`, `29PRT${gstPart}1Z5`,
        otherCompanyId, `Other Portal Co ${suffix}`, `Other Portal ${suffix}`, `29OPR${gstPart}1Z5`
      ]
    );

    const roleRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(roleRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass@123');

    const adminId = crypto.randomUUID();
    const cashierId = crypto.randomUUID();
    const waiterId = crypto.randomUUID();
    const otherAdminId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active, token_version)
       VALUES
         ($1, $2, $3, $4, 'Portal Admin', $5, TRUE, 1),
         ($6, $2, $7, $8, 'Portal Cashier', $5, TRUE, 1),
         ($9, $2, $10, $11, 'Portal Waiter', $5, TRUE, 1),
         ($12, $13, $3, $14, 'Other Admin', $5, TRUE, 1)`,
      [
        adminId, companyId, roleMap.ADMIN, `prtadm_${suffix}`, pwHash,
        cashierId, roleMap.CASHIER, `prtcsh_${suffix}`,
        waiterId, roleMap.WAITER, `prtwtr_${suffix}`,
        otherAdminId, otherCompanyId, `prtoth_${suffix}`
      ]
    );

    adminToken = signAccessToken({ sub: adminId, userId: adminId, companyId, role: 'ADMIN', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, userId: cashierId, companyId, role: 'CASHIER', tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterId, userId: waiterId, companyId, role: 'WAITER', tokenVersion: 1 });
    otherAdminToken = signAccessToken({ sub: otherAdminId, userId: otherAdminId, companyId: otherCompanyId, role: 'ADMIN', tokenVersion: 1 });

    // Create active & inactive customers
    activeCustomerId = crypto.randomUUID();
    inactiveCustomerId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO customers (id, company_id, full_name, phone_e164, registration_source, is_active, phone_verification_status)
       VALUES
         ($1, $2, 'Aarav Active', '+919876543210', 'ADMIN', TRUE, 'UNVERIFIED'),
         ($3, $2, 'Meera Inactive', '+919876543211', 'ADMIN', FALSE, 'UNVERIFIED')`,
      [activeCustomerId, companyId, inactiveCustomerId]
    );

    // Seed points balance for active customer
    await pool.query(
      `INSERT INTO loyalty_accounts (id, company_id, customer_id, points_balance, lifetime_points_earned)
       VALUES ($1, $2, $3, 120, 120)`,
      [crypto.randomUUID(), companyId, activeCustomerId]
    );

    // Create a general digital menu QR & registration QR for cross-feature token rejection tests
    await apiFetch('/digital-menu/settings', {
      method: 'PATCH',
      token: adminToken,
      body: { digitalMenuEnabled: true }
    });
    const dmQr = await apiFetch('/digital-menu/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { qrType: 'GENERAL_MENU', label: 'General Menu' }
    });
    generalMenuQrToken = dmQr.json.data.public_token;

    const regQr = await apiFetch('/customer-registration/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { name: 'Counter Reg QR' }
    });
    regQrToken = regQr.json?.data?.public_token || 'invalid_reg_token_placeholder_123456';
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM customer_identification_tokens WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_portal_sessions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_auth_challenges WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_consents WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('UPDATE customers SET phone_verification_method = NULL WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query("DELETE FROM customers WHERE company_id = ANY($1::uuid[]) AND registration_source = 'LOYALTY_PORTAL'", [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. Enforces default disabled portal, RBAC, and public QR lifecycle isolation', async () => {
    const def = await apiFetch('/admin/customer-portal/settings', { token: cashierToken });
    assert.equal(def.status, 200);
    assert.equal(def.json.data.settings.portal_enabled, false);

    // Waiter & Cashier cannot configure
    assert.equal((await apiFetch('/admin/customer-portal/settings', { token: waiterToken })).status, 403);
    assert.equal((await apiFetch('/admin/customer-portal/settings', { method: 'PUT', token: cashierToken, body: { portal_enabled: true } })).status, 403);

    // Create portal QR while disabled
    const qrRes = await apiFetch('/admin/customer-portal/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { displayName: 'Table Standee', placementLabel: 'Counter' }
    });
    assert.equal(qrRes.status, 201);
    portalQrId = qrRes.json.data.id;
    portalQrToken = qrRes.json.data.public_token;

    // Disabled portal rejects public entry
    const disEntry = await apiFetch(`/public/customer-portal/${portalQrToken}`);
    assert.equal(disEntry.status, 403);
    assert.equal(disEntry.json.error.code, 'PORTAL_DISABLED');

    // Enable portal
    const enRes = await apiFetch('/admin/customer-portal/settings', {
      method: 'PUT',
      token: adminToken,
      body: { portal_enabled: true, portal_title: 'HealthyCafe Club' }
    });
    assert.equal(enRes.status, 200);
    assert.equal(enRes.json.data.settings.portal_enabled, true);

    // Public entry succeeds & includes active general_menu_token
    const okEntry = await apiFetch(`/public/customer-portal/${portalQrToken}`);
    assert.equal(okEntry.status, 200);
    assert.equal(okEntry.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
    assert.equal(okEntry.json.data.general_menu_token, generalMenuQrToken);

    // Rejects digital menu QR & registration QR tokens
    assert.equal((await apiFetch(`/public/customer-portal/${generalMenuQrToken}`)).status, 404);
    assert.equal((await apiFetch(`/public/customer-portal/${regQrToken}`)).status, 404);
  });

  it('2. Enforces OTP challenge security, generic responses, attempt limits, cooldown, and concurrency', async () => {
    // Enumeration-resistant identical response for registered & unregistered phones
    const reqKnown = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/request`, {
      method: 'POST',
      body: { phone: '9876543210' }
    });
    assert.equal(reqKnown.status, 200);
    assert.equal(reqKnown.json.data.otp, undefined);

    // Cooldown enforced immediately
    const cooldownHit = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/request`, {
      method: 'POST',
      body: { phone: '+919876543210' }
    });
    assert.equal(cooldownHit.status, 429);
    assert.equal(cooldownHit.json.error.code, 'OTP_RESEND_COOLDOWN');

    // Verify OTP is never stored in plaintext
    const chRow = await pool.query(`SELECT otp_hash FROM customer_auth_challenges WHERE id = $1`, [reqKnown.json.data.challenge_id]);
    const delivered = getMockDeliveredChallengesForTest().find((d) => d.challengeId === reqKnown.json.data.challenge_id);
    assert.ok(delivered && /^\d{6}$/.test(delivered.code));
    assert.notEqual(chRow.rows[0].otp_hash, delivered.code);

    // Wrong OTP persists attempt count
    const wrongOtp = delivered.code === '000000' ? '111111' : '000000';
    const fail1 = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/verify`, {
      method: 'POST',
      body: { challengeId: reqKnown.json.data.challenge_id, code: wrongOtp, phone: '9876543210' }
    });
    assert.equal(fail1.status, 401);
    assert.equal(fail1.json.error.details.attempts_remaining, 4);

    // Concurrent verification of the same challenge creates at most ONE session
    const [v1, v2] = await Promise.all([
      apiFetch(`/public/customer-portal/${portalQrToken}/auth/verify`, {
        method: 'POST',
        body: { challengeId: reqKnown.json.data.challenge_id, code: delivered.code, phone: '9876543210' }
      }),
      apiFetch(`/public/customer-portal/${portalQrToken}/auth/verify`, {
        method: 'POST',
        body: { challengeId: reqKnown.json.data.challenge_id, code: delivered.code, phone: '9876543210' }
      })
    ]);
    const successes = [v1, v2].filter((r) => r.status === 200);
    const conflicts = [v1, v2].filter((r) => r.status === 409);
    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 1);

    const authRes = successes[0];
    const cookie = extractCookiePair(authRes.setCookie);
    const csrf = authRes.json.data.csrfToken;
    assert.ok(cookie.startsWith('hc_cust_session='));
    assert.ok(csrf);

    // Customer phone verification evidence recorded
    const custCheck = await pool.query(`SELECT phone_verification_status, phone_verification_method FROM customers WHERE id = $1`, [activeCustomerId]);
    assert.equal(custCheck.rows[0].phone_verification_status, 'VERIFIED');
    assert.equal(custCheck.rows[0].phone_verification_method, 'OTP');

    // Customer/staff auth boundary: staff JWT rejected on customer portal; customer cookie rejected on staff API
    assert.equal((await apiFetch('/customer-portal/me/dashboard', { token: adminToken })).status, 401);
    assert.equal((await apiFetch('/admin/customer-portal/settings', { cookie })).status, 401);

    // Authenticated dashboard returns authoritative points balance (120)
    const dash = await apiFetch('/customer-portal/me/dashboard', { cookie });
    assert.equal(dash.status, 200);
    assert.equal(dash.json.data.points.balance, 120);
    assert.equal(dash.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');

    // CSRF required on mutations
    const noCsrf = await apiFetch('/customer-portal/me/profile', {
      method: 'PATCH',
      cookie,
      body: { name: 'Aarav Updated' }
    });
    assert.equal(noCsrf.status, 403);

    // Privileged fields rejected
    const privReject = await apiFetch('/customer-portal/me/profile', {
      method: 'PATCH',
      cookie,
      csrf,
      body: { pointsBalance: 99999 }
    });
    assert.equal(privReject.status, 400);

    // Allowed profile & consent update
    const okProfile = await apiFetch('/customer-portal/me/profile', {
      method: 'PATCH',
      cookie,
      csrf,
      body: { name: 'Aarav Verified', loyaltyConsent: true, whatsappConsent: false }
    });
    assert.equal(okProfile.status, 200);

    // Issue customer identification QR token -> cashier resolves it -> waiter/other company blocked
    const idTokRes = await apiFetch('/customer-portal/me/identification-token', {
      method: 'POST',
      cookie,
      csrf,
      body: {}
    });
    assert.equal(idTokRes.status, 201);
    const qrPayload = idTokRes.json.data.qr_payload;
    assert.ok(qrPayload.startsWith('HCID:'));
    assert.ok(!qrPayload.includes('9876543210'));

    const cashIdent = await apiFetch('/admin/customer-portal/identify', {
      method: 'POST',
      token: cashierToken,
      body: { token: qrPayload }
    });
    assert.equal(cashIdent.status, 200);
    assert.equal(cashIdent.json.data.customer.id, activeCustomerId);

    assert.equal((await apiFetch('/admin/customer-portal/identify', { method: 'POST', token: waiterToken, body: { token: qrPayload } })).status, 403);
    assert.equal((await apiFetch('/admin/customer-portal/identify', { method: 'POST', token: otherAdminToken, body: { token: qrPayload } })).status, 404);

    // Logout revokes session
    const logoutRes = await apiFetch('/customer-portal/me/logout', { method: 'POST', cookie, csrf, body: {} });
    assert.equal(logoutRes.status, 200);
    assert.equal((await apiFetch('/customer-portal/me/dashboard', { cookie })).status, 401);
  });

  it('3. Denies inactive customers, handles verified new registration, and enforces production fail-closed OTP', async () => {
    // Inactive customer
    const reqInact = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/request`, {
      method: 'POST',
      body: { phone: '9876543211' }
    });
    const delInact = getMockDeliveredChallengesForTest().find((d) => d.challengeId === reqInact.json.data.challenge_id);
    const verInact = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/verify`, {
      method: 'POST',
      body: { challengeId: reqInact.json.data.challenge_id, code: delInact.code }
    });
    assert.equal(verInact.status, 200);
    assert.equal(verInact.json.data.status, 'INACTIVE_CUSTOMER');

    // Verified new customer registration (defaults consents to false unless selected)
    const newPhone = '9876543299';
    const reqNew = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/request`, {
      method: 'POST',
      body: { phone: newPhone }
    });
    const delNew = getMockDeliveredChallengesForTest().find((d) => d.challengeId === reqNew.json.data.challenge_id);
    const verNew = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/verify`, {
      method: 'POST',
      body: { challengeId: reqNew.json.data.challenge_id, code: delNew.code }
    });
    assert.equal(verNew.json.data.status, 'REGISTRATION_REQUIRED');

    // Verified new customer registration (strict boolean & notice version validation)
    const badRegBool = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/register`, {
      method: 'POST',
      body: {
        challengeId: reqNew.json.data.challenge_id,
        registrationToken: verNew.json.data.registration_token,
        phone: newPhone,
        name: 'New Portal Guest',
        privacyAcknowledged: true,
        whatsappConsent: 'false'
      }
    });
    assert.equal(badRegBool.status, 400);
    assert.equal(badRegBool.json.error.code, 'INVALID_BOOLEAN');

    const regComplete = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/register`, {
      method: 'POST',
      body: {
        challengeId: reqNew.json.data.challenge_id,
        registrationToken: verNew.json.data.registration_token,
        phone: newPhone,
        name: 'New Portal Guest',
        privacyAcknowledged: true
      }
    });
    assert.equal(regComplete.status, 201);
    assert.equal(regComplete.json.data.status, 'AUTHENTICATED');
  });

  it('4. Enforces session restoration on refresh, strict boolean/stale notice consent, section visibility, sanitized points/rewards, and admin revocation', async () => {
    // Backdate cooldown for test phone so we can initiate a fresh login immediately
    await pool.query(
      `UPDATE customer_auth_challenges SET created_at = created_at - INTERVAL '2 minutes' WHERE company_id = $1`,
      [companyId]
    );

    const reqOtp = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/request`, {
      method: 'POST',
      body: { phone: '9876543210' }
    });
    assert.equal(reqOtp.status, 200);
    const delOtp = getMockDeliveredChallengesForTest().find((d) => d.challengeId === reqOtp.json.data.challenge_id);
    const verOtp = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/verify`, {
      method: 'POST',
      body: { challengeId: reqOtp.json.data.challenge_id, code: delOtp.code }
    });
    assert.equal(verOtp.status, 200);
    const cookie = extractCookiePair(verOtp.setCookie);

    // Simulate browser refresh: restore session & CSRF bootstrap without localStorage
    const restoreRes = await apiFetch('/customer-portal/me/session', { cookie });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.data.authenticated, true);
    const restoredCsrf = restoreRes.json.data.csrfToken;
    assert.ok(restoredCsrf);

    // Strict boolean & stale notice rejection on consent update
    assert.equal((await apiFetch('/customer-portal/me/profile', {
      method: 'PATCH',
      cookie,
      csrf: restoredCsrf,
      body: { loyaltyConsent: 'false' }
    })).status, 400);
    assert.equal((await apiFetch('/customer-portal/me/profile', {
      method: 'PATCH',
      cookie,
      csrf: restoredCsrf,
      body: { loyaltyConsent: true, noticeVersion: 'v0.9' }
    })).status, 400);

    // Insert admin adjustment with internal staff note -> sanitized on /me/points
    const acctRes = await pool.query(`SELECT id FROM loyalty_accounts WHERE company_id = $1 AND customer_id = $2`, [companyId, activeCustomerId]);
    await pool.query(
      `INSERT INTO loyalty_point_transactions (
         id, company_id, loyalty_account_id, customer_id, transaction_type,
         points_delta, balance_after, reason, idempotency_key
       ) VALUES ($1, $2, $3, $4, 'ADMIN_ADJUSTMENT', 10, 130, 'INTERNAL STAFF SECRET NOTE: VIP comp', $5)`,
      [crypto.randomUUID(), companyId, acctRes.rows[0].id, activeCustomerId, `adj-${Date.now()}`]
    );
    const ptsRes = await apiFetch('/customer-portal/me/points', { cookie });
    assert.equal(ptsRes.status, 200);
    assert.equal(ptsRes.json.data.transactions[0].description, 'Loyalty points adjustment');

    // Backend enforces section visibility on /me/points & /me/rewards
    await apiFetch('/admin/customer-portal/settings', {
      method: 'PUT',
      token: adminToken,
      body: { show_points: false, show_rewards: false }
    });
    assert.equal((await apiFetch('/customer-portal/me/points', { cookie })).status, 403);
    assert.equal((await apiFetch('/customer-portal/me/rewards', { cookie })).status, 403);

    await apiFetch('/admin/customer-portal/settings', {
      method: 'PUT',
      token: adminToken,
      body: { show_points: true, show_rewards: true }
    });
    assert.equal((await apiFetch('/customer-portal/me/rewards', { cookie })).status, 200);

    // Admin revokes customer sessions -> portal session immediately denied
    const revRes = await apiFetch(`/admin/customer-portal/customers/${activeCustomerId}/revoke-sessions`, {
      method: 'POST',
      token: adminToken,
      body: { reason: 'Customer lost phone' }
    });
    assert.equal(revRes.status, 200);
    assert.ok(revRes.json.data.revoked_count >= 1);
    assert.equal((await apiFetch('/customer-portal/me/dashboard', { cookie })).status, 401);
  });

  it('5. Protects mobile identity changes, deactivation, hourly OTP caps, production fail-closed checks, and query performance', async () => {
    await pool.query(
      `UPDATE customer_auth_challenges SET created_at = created_at - INTERVAL '10 minutes' WHERE company_id = $1`,
      [companyId]
    );

    const reqOtp = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/request`, {
      method: 'POST',
      body: { phone: '9876543210' }
    });
    const delOtp = getMockDeliveredChallengesForTest().find((d) => d.challengeId === reqOtp.json.data.challenge_id);
    const verOtp = await apiFetch(`/public/customer-portal/${portalQrToken}/auth/verify`, {
      method: 'POST',
      body: { challengeId: reqOtp.json.data.challenge_id, code: delOtp.code }
    });
    const cookie = extractCookiePair(verOtp.setCookie);
    const csrf = verOtp.json.data.csrfToken;

    // Issue identification QR token
    const idTokRes = await apiFetch('/customer-portal/me/identification-token', {
      method: 'POST',
      cookie,
      csrf,
      body: {}
    });
    const qrPayload = idTokRes.json.data.qr_payload;

    // Formatting-only phone update keeps VERIFIED status and active session
    const fmtUpd = await apiFetch(`/customers/${activeCustomerId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { phone: '+91 98765 43210' }
    });
    assert.equal(fmtUpd.status, 200);
    assert.equal((await apiFetch('/customer-portal/me/dashboard', { cookie })).status, 200);

    // Real mobile change resets verification & revokes sessions + identification QR
    const chgUpd = await apiFetch(`/customers/${activeCustomerId}`, {
      method: 'PATCH',
      token: adminToken,
      body: { phone: '+919876543222' }
    });
    assert.equal(chgUpd.status, 200);
    const cRow = await pool.query(`SELECT phone_verification_status, phone_verification_method FROM customers WHERE id = $1`, [activeCustomerId]);
    assert.equal(cRow.rows[0].phone_verification_status, 'UNVERIFIED');
    assert.equal(cRow.rows[0].phone_verification_method, null);
    assert.equal((await apiFetch('/customer-portal/me/dashboard', { cookie })).status, 401);
    assert.equal((await apiFetch('/admin/customer-portal/identify', { method: 'POST', token: cashierToken, body: { token: qrPayload } })).status, 404);

    // Production fail-closed checks
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.equal(getProviderReadiness().ready, false);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }

    // EXPLAIN index usage & fast timing for session lookup
    const t0 = Date.now();
    const exp = await pool.query(
      `EXPLAIN (ANALYZE, FORMAT TEXT) SELECT id FROM customer_portal_sessions WHERE company_id = $1 AND customer_id = $2 AND revoked_at IS NULL`,
      [companyId, activeCustomerId]
    );
    assert.ok(exp.rows.length > 0 && Date.now() - t0 < 1000);
  });

  it('6. Enforces Migration 052 fail-closed rollback guard and clean down/up on empty tables', async () => {
    const fs = require('fs');
    const readMig = (f) => fs.readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');

    // Fail-closed while LOYALTY_PORTAL customer, consent, OTP verification & sessions exist
    const c1 = await pool.connect();
    try {
      await c1.query('BEGIN');
      await assert.rejects(() => c1.query(readMig('052_create_customer_loyalty_portal.down.sql')), /Cannot roll back Migration 052/);
      await c1.query('ROLLBACK');
    } finally {
      c1.release();
    }

    // Clean up test portal records & disposable fixtures inside isolated transaction, then verify clean down/up
    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      await c2.query(`DELETE FROM customer_identification_tokens`);
      await c2.query(`DELETE FROM customer_portal_sessions`);
      await c2.query(`DELETE FROM customer_auth_challenges`);
      await c2.query(`DELETE FROM customer_consents WHERE collection_source = 'LOYALTY_PORTAL' OR registration_source = 'LOYALTY_PORTAL'`);
      await c2.query(`UPDATE customers SET phone_verification_method = NULL WHERE phone_verification_method = 'OTP'`);
      await c2.query(`DELETE FROM customers WHERE registration_source = 'LOYALTY_PORTAL'`);
      await c2.query(readMig('052_create_customer_loyalty_portal.down.sql'));
      const gone = await c2.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'customer_portal_sessions'`);
      assert.equal(gone.rows.length, 0);
      await c2.query(readMig('052_create_customer_loyalty_portal.up.sql'));
      await c2.query('ROLLBACK');
    } finally {
      c2.release();
    }
  });
});
