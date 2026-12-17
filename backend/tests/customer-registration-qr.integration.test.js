/**
 * HealthyCafe Cloud POS — Feature 09: Administrator-Managed QR Customer Registration & Public CRM Integration Tests
 *
 * Covers:
 * - Default disabled public registration, admin enablement, RBAC (ADMIN manage, STORE_MANAGER read, CASHIER/WAITER 403), tenant isolation
 * - Multiple QR codes (permanent & time-limited), activation/deactivation, token rotation invalidating old token
 * - Real PNG/SVG QR generation & actual PNG QR decoding via jsQR + pngjs
 * - Public GET/POST endpoints: invalid/disabled/expired/global-disabled, valid registration, normalized E.164 phone,
 *   QR_REGISTRATION source, QR attribution, UNVERIFIED mobile identity, independent loyalty & WhatsApp consents
 * - Duplicate/existing customer protection: neutral response, no data/consent/name/active-status overwrite,
 *   concurrent duplicate race protection, cross-company phone isolation
 * - Security: unexpected/privileged fields rejected, companyId/verification tampering rejected, rate limiting (429),
 *   no invoices/purchases/points/streaks/rewards/WhatsApp created, audit events, Migration 048 rollback & reapplication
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

describe('Feature 09 — QR Customer Registration & Public CRM Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let permQrId;
  let permQrToken;
  let tempQrId;
  let tempQrToken;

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
    assertSafeTestDatabase();
    // Use tight rate limit on a specific test token if needed, or generous default
    app = createApp({
      dbPool: pool,
      publicRegistrationRateLimiter: createPublicRegistrationRateLimiter({ max: 50 })
    });
    server = app.listen(0);
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const suffix = Date.now().toString(36);
    const gstinNum = String(Math.floor(1000 + Math.random() * 9000));
    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, state_name, state_code, address_line1, city, pincode, is_active)
       VALUES
         ($1, 'HealthyCafe F09 Pvt Ltd', 'HealthyCafe F09', $3, '9900000901', 'Karnataka', '29', '100 Main St', 'Bengaluru', '560001', TRUE),
         ($2, 'Other F09 Pvt Ltd', 'Other F09', $4, '9900000902', 'Maharashtra', '27', '200 Other St', 'Mumbai', '400001', TRUE)`,
      [companyId, otherCompanyId, `29F09AA${gstinNum}F1Z5`, `27F09BB${gstinNum}F1Z5`]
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
      return signAccessToken({
        sub: res.rows[0].id,
        userId: res.rows[0].id,
        companyId: compId,
        username: res.rows[0].username,
        role: roleCode,
        tokenVersion: 1
      });
    };

    adminToken = await createUser(companyId, 'ADMIN', 'adm_f09');
    managerToken = await createUser(companyId, 'STORE_MANAGER', 'mgr_f09');
    cashierToken = await createUser(companyId, 'CASHIER', 'csh_f09');
    waiterToken = await createUser(companyId, 'WAITER', 'wtr_f09');
    otherAdminToken = await createUser(otherCompanyId, 'ADMIN', 'oadm_f09');
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM customer_qr_attributions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_registration_qr_codes WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_registration_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_consents WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. Default disabled registration, RBAC, tenant isolation, QR creation (permanent & time-limited), and real PNG QR decoding', async () => {
    // 1. Default public registration is disabled
    const defSettings = await apiRequest('/api/v1/customers/registration-qr/settings', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(defSettings.status, 200);
    assert.equal(defSettings.body.data.public_registration_enabled, false);

    // 2. RBAC: STORE_MANAGER can read, cannot manage; CASHIER & WAITER forbidden from both
    assert.equal((await apiRequest('/api/v1/customers/registration-qr', { headers: { Authorization: `Bearer ${managerToken}` } })).status, 200);
    assert.equal((await apiRequest('/api/v1/customers/registration-qr', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerToken}` },
      body: { name: 'Blocked Mgr QR', heading: 'Hi', welcomeMessage: 'Welcome' }
    })).status, 403);
    assert.equal((await apiRequest('/api/v1/customers/registration-qr', { headers: { Authorization: `Bearer ${cashierToken}` } })).status, 403);
    assert.equal((await apiRequest('/api/v1/customers/registration-qr', { headers: { Authorization: `Bearer ${waiterToken}` } })).status, 403);

    // 3. Create permanent QR & time-limited QR
    const qr1Res = await apiRequest('/api/v1/customers/registration-qr', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        name: 'Front Counter Standee',
        placementLabel: 'Counter 1',
        heading: 'Join HealthyCafe Rewards',
        welcomeMessage: 'Scan to register in seconds!'
      }
    });
    assert.equal(qr1Res.status, 201);
    permQrId = qr1Res.body.data.id;
    permQrToken = qr1Res.body.data.public_token;
    assert.ok(permQrToken && permQrToken.length >= 16);

    const qr2Res = await apiRequest('/api/v1/customers/registration-qr', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        name: 'Weekend Promo Poster',
        placementLabel: 'Entrance',
        heading: 'Weekend Welcome',
        welcomeMessage: 'Register now',
        expiresAt: '2099-12-31T23:59:59Z'
      }
    });
    assert.equal(qr2Res.status, 201);
    tempQrId = qr2Res.body.data.id;
    tempQrToken = qr2Res.body.data.public_token;

    // Cross-tenant isolation: otherAdmin cannot download/update companyId QR
    assert.equal((await apiRequest(`/api/v1/customers/registration-qr/${permQrId}/download`, {
      headers: { Authorization: `Bearer ${otherAdminToken}` }
    })).status, 404);

    // 4. Global disablement blocks public lookup & registration even when QR is active
    const pubWhileDisabled = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`);
    assert.equal(pubWhileDisabled.status, 200);
    assert.equal(pubWhileDisabled.body.data.available, false);
    assert.equal(pubWhileDisabled.body.data.reason_code, 'REGISTRATION_DISABLED');

    const postWhileDisabled = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
      method: 'POST',
      body: { fullName: 'Disabled Test', phone: '9876540901', privacyAcknowledged: true }
    });
    assert.equal(postWhileDisabled.status, 403);

    // 5. Enable public registration globally
    const enRes = await apiRequest('/api/v1/customers/registration-qr/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { publicRegistrationEnabled: true }
    });
    assert.equal(enRes.status, 200);
    assert.equal(enRes.body.data.public_registration_enabled, true);

    // 6. Download real PNG QR code and decode it with jsQR + pngjs!
    const dlRes = await apiRequest(`/api/v1/customers/registration-qr/${permQrId}/download`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(dlRes.status, 200);
    assert.ok(dlRes.body.data.png_data_url.startsWith('data:image/png;base64,'));
    assert.ok(dlRes.body.data.svg.includes('<svg'));

    const pngBase64 = dlRes.body.data.png_data_url.replace('data:image/png;base64,', '');
    const pngParsed = PNG.sync.read(Buffer.from(pngBase64, 'base64'));
    const decoded = jsQR(new Uint8ClampedArray(pngParsed.data), pngParsed.width, pngParsed.height);
    assert.ok(decoded, 'Generated QR PNG must be scannable by jsQR');
    assert.equal(decoded.data, dlRes.body.data.registration_url);
    assert.ok(decoded.data.endsWith(`/register/${permQrToken}`));
  });

  it('2. Public registration creates customer with QR_REGISTRATION, UNVERIFIED mobile, independent consents, and zero billing/loyalty side effects', async () => {
    // Public GET returns safe config (no internal IDs)
    const pubCfg = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`);
    assert.equal(pubCfg.status, 200);
    assert.equal(pubCfg.body.data.available, true);
    assert.equal(pubCfg.body.data.company_name, 'HealthyCafe F09');
    assert.equal(pubCfg.body.data.company_id, undefined);
    assert.equal(pubCfg.body.data.qr_id, undefined);

    // Register Customer 1: loyalty = true, whatsapp = false
    const reg1 = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
      method: 'POST',
      body: {
        fullName: 'Aarav Sharma',
        phone: '98765 40911',
        loyaltyConsent: true,
        whatsappConsent: false,
        privacyAcknowledged: true
      }
    });
    assert.equal(reg1.status, 200);
    assert.equal(reg1.body.data.accepted, true);
    assert.equal(reg1.body.data.customer_id, undefined);

    // Register Customer 2: loyalty = false, whatsapp = false (registration without promotional or loyalty consent)
    const reg2 = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
      method: 'POST',
      body: {
        fullName: 'Priya Nair',
        phone: '+91-9876540912',
        loyaltyConsent: false,
        whatsappConsent: false,
        privacyAcknowledged: true
      }
    });
    assert.equal(reg2.status, 200);

    // Register Customer 3 via time-limited QR: loyalty = true, whatsapp = true
    const reg3 = await apiRequest(`/api/v1/public/customer-registration/${tempQrToken}`, {
      method: 'POST',
      body: {
        fullName: 'Rohan Verma',
        phone: '9876540913',
        loyaltyConsent: true,
        whatsappConsent: true,
        privacyAcknowledged: true
      }
    });
    assert.equal(reg3.status, 200);

    // Verify CRM directory shows QR_REGISTRATION, QR attribution, and UNVERIFIED status
    const crmRes = await apiRequest('/api/v1/customers?registrationSource=QR_REGISTRATION', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(crmRes.status, 200);
    assert.equal(crmRes.body.data.items.length, 3);
    const aarav = crmRes.body.data.items.find((c) => c.phone_e164 === '+919876540911');
    assert.ok(aarav);
    assert.equal(aarav.registration_source, 'QR_REGISTRATION');
    assert.equal(aarav.registration_qr_id, permQrId);
    assert.equal(aarav.registration_qr_name, 'Front Counter Standee');
    assert.equal(aarav.phone_verification_status, 'UNVERIFIED');
    assert.equal(aarav.loyalty_consent, true);
    assert.equal(aarav.whatsapp_consent, false);

    // Verify NO invoices, points, streaks, or rewards were created
    const sideEffects = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM invoices WHERE company_id = $1) AS inv_cnt,
         (SELECT COUNT(*)::int FROM loyalty_point_transactions WHERE company_id = $1) AS pts_cnt,
         (SELECT COUNT(*)::int FROM loyalty_streak_cycles WHERE company_id = $1) AS stk_cnt,
         (SELECT COUNT(*)::int FROM loyalty_customer_rewards WHERE company_id = $1) AS rew_cnt`,
      [companyId]
    );
    assert.deepEqual(sideEffects.rows[0], { inv_cnt: 0, pts_cnt: 0, stk_cnt: 0, rew_cnt: 0 });
  });

  it('3. Duplicate/existing customer protection, concurrent race, cross-company phone isolation, and security rejections', async () => {
    // 1. Existing customer duplicate submission -> neutral response, name & consent unchanged!
    const dupRes = await apiRequest(`/api/v1/public/customer-registration/${tempQrToken}`, {
      method: 'POST',
      body: {
        fullName: 'Malicious Overwrite Name',
        phone: '9876540911',
        loyaltyConsent: false,
        whatsappConsent: true,
        privacyAcknowledged: true
      }
    });
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.body.data.accepted, true);

    const aaravAfter = (await pool.query(
      `SELECT full_name, loyalty_consent, whatsapp_consent, registration_source
       FROM customers WHERE company_id = $1 AND phone_e164 = '+919876540911'`,
      [companyId]
    )).rows[0];
    assert.equal(aaravAfter.full_name, 'Aarav Sharma');
    assert.equal(aaravAfter.loyalty_consent, true);
    assert.equal(aaravAfter.whatsapp_consent, false);

    // 2. Inactive customer cannot be reactivated by public QR
    const priyaId = (await pool.query(
      `SELECT id FROM customers WHERE company_id = $1 AND phone_e164 = '+919876540912'`,
      [companyId]
    )).rows[0].id;
    await pool.query(`UPDATE customers SET is_active = FALSE WHERE id = $1`, [priyaId]);

    const inactiveDup = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
      method: 'POST',
      body: { fullName: 'Priya Reactivate', phone: '9876540912', privacyAcknowledged: true }
    });
    assert.equal(inactiveDup.status, 200);
    const priyaActive = (await pool.query(`SELECT is_active FROM customers WHERE id = $1`, [priyaId])).rows[0].is_active;
    assert.equal(priyaActive, false);

    // 3. Concurrent duplicate submissions create exactly 1 customer
    const [c1, c2] = await Promise.all([
      apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
        method: 'POST',
        body: { fullName: 'Race Guest', phone: '9876540919', loyaltyConsent: true, privacyAcknowledged: true }
      }),
      apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
        method: 'POST',
        body: { fullName: 'Race Guest', phone: '9876540919', loyaltyConsent: true, privacyAcknowledged: true }
      })
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    const raceCnt = (await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM customers WHERE company_id = $1 AND phone_e164 = '+919876540919'`,
      [companyId]
    )).rows[0].cnt;
    assert.equal(raceCnt, 1);

    // 4. Same mobile number across separate companies remains tenant-isolated
    await apiRequest('/api/v1/customers/registration-qr/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: { publicRegistrationEnabled: true }
    });
    const otherQr = await apiRequest('/api/v1/customers/registration-qr', {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: { name: 'Other Cafe QR', heading: 'Other', welcomeMessage: 'Welcome' }
    });
    const crossCompReg = await apiRequest(`/api/v1/public/customer-registration/${otherQr.body.data.public_token}`, {
      method: 'POST',
      body: { fullName: 'Aarav Other Cafe', phone: '9876540911', privacyAcknowledged: true }
    });
    assert.equal(crossCompReg.status, 200);
    const otherCust = (await pool.query(
      `SELECT id FROM customers WHERE company_id = $1 AND phone_e164 = '+919876540911'`,
      [otherCompanyId]
    )).rows;
    assert.equal(otherCust.length, 1);

    // 5. Reject invalid inputs & privileged fields
    assert.equal((await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
      method: 'POST',
      body: { fullName: 'X', phone: '9876540999', privacyAcknowledged: true }
    })).status, 400);
    assert.equal((await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
      method: 'POST',
      body: { fullName: 'Bad Phone', phone: '12345', privacyAcknowledged: true }
    })).status, 400);
    for (const badBody of [
      { fullName: 'Tamper', phone: '9876540988', privacyAcknowledged: true, companyId: otherCompanyId },
      { fullName: 'Tamper', phone: '9876540988', privacyAcknowledged: true, phoneVerificationStatus: 'VERIFIED' },
      { fullName: 'Tamper', phone: '9876540988', privacyAcknowledged: true, pointsBalance: 999 }
    ]) {
      const tRes = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`, {
        method: 'POST',
        body: badBody
      });
      assert.equal(tRes.status, 400);
    }
  });

  it('4. Token rotation, deactivation, expiration, metrics (excluding duplicates), audit logs, and Migration 048 rollback/reapply', async () => {
    // 1. Rotate permQrToken -> old token invalid, new token works
    const rotRes = await apiRequest(`/api/v1/customers/registration-qr/${permQrId}/rotate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(rotRes.status, 200);
    const newToken = rotRes.body.data.public_token;
    assert.notEqual(newToken, permQrToken);

    const oldLookup = await apiRequest(`/api/v1/public/customer-registration/${permQrToken}`);
    assert.equal(oldLookup.body.data.available, false);
    assert.equal(oldLookup.body.data.reason_code, 'QR_INVALID');

    const newLookup = await apiRequest(`/api/v1/public/customer-registration/${newToken}`);
    assert.equal(newLookup.body.data.available, true);

    // 2. Deactivate QR -> blocks new registrations while preserving existing customers
    const deactRes = await apiRequest(`/api/v1/customers/registration-qr/${permQrId}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isActive: false }
    });
    assert.equal(deactRes.status, 200);
    assert.equal(deactRes.body.data.is_active, false);

    const deactLookup = await apiRequest(`/api/v1/public/customer-registration/${newToken}`);
    assert.equal(deactLookup.body.data.available, false);
    assert.equal(deactLookup.body.data.reason_code, 'QR_DISABLED');

    const deactPost = await apiRequest(`/api/v1/public/customer-registration/${newToken}`, {
      method: 'POST',
      body: { fullName: 'Blocked', phone: '9876540977', privacyAcknowledged: true }
    });
    assert.equal(deactPost.status, 403);

    // 3. Expire tempQrId -> returns QR_EXPIRED (410)
    await pool.query(
      `UPDATE customer_registration_qr_codes SET expires_at = clock_timestamp() - interval '1 hour' WHERE id = $1`,
      [tempQrId]
    );
    const expLookup = await apiRequest(`/api/v1/public/customer-registration/${tempQrToken}`);
    assert.equal(expLookup.body.data.available, false);
    assert.equal(expLookup.body.data.reason_code, 'QR_EXPIRED');

    const expPost = await apiRequest(`/api/v1/public/customer-registration/${tempQrToken}`, {
      method: 'POST',
      body: { fullName: 'Expired', phone: '9876540978', privacyAcknowledged: true }
    });
    assert.equal(expPost.status, 410);

    // 4. Metrics exclude duplicates (permQr has 3 unique customers: Aarav, Priya, Race Guest; tempQr has 1: Rohan)
    const listRes = await apiRequest('/api/v1/customers/registration-qr', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.data.metrics.total_qr_customers, 4);

    // 5. Audit events recorded for settings, create, rotate, deactivate
    const auditRes = await pool.query(
      `SELECT action FROM audit_logs WHERE company_id = $1 AND action LIKE 'CUSTOMER_REGISTRATION_%'`,
      [companyId]
    );
    const actions = new Set(auditRes.rows.map((r) => r.action));
    assert.ok(actions.has('CUSTOMER_REGISTRATION_SETTINGS_UPDATED'));
    assert.ok(actions.has('CUSTOMER_REGISTRATION_QR_CREATED'));
    assert.ok(actions.has('CUSTOMER_REGISTRATION_QR_ROTATED'));
    assert.ok(actions.has('CUSTOMER_REGISTRATION_QR_DEACTIVATED'));

    // 6. Migration 048 rollback & reapplication inside isolated transaction
    const readMig = (f) => fs
      .readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '')
      .replace(/\s*COMMIT;\s*$/i, '');

    const migClient = await pool.connect();
    try {
      await migClient.query('BEGIN');
      await migClient.query(readMig('048_create_customer_registration_qr.down.sql'));
      const gone = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'customer_registration_qr_codes'`);
      assert.equal(gone.rows.length, 0);
      await migClient.query(readMig('048_create_customer_registration_qr.up.sql'));
      const back = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'customer_registration_qr_codes'`);
      assert.equal(back.rows.length, 1);
      await migClient.query('ROLLBACK');
    } finally {
      migClient.release();
    }
  });

  it('5. Duplicate equivalence, consent boolean/version hardening, 16kb limit, origin guard, rate limiter, and no-store headers', async () => {
    const { resolvePublicFrontendOrigin } = require('../src/services/customer-registration-qr.service');

    // 1. Public origin security checks
    const origUrl = process.env.PUBLIC_FRONTEND_URL;
    const origFallbackUrl = process.env.FRONTEND_PUBLIC_URL;
    const origEnv = process.env.NODE_ENV;
    const origAppEnv = process.env.APP_ENV;
    try {
      delete process.env.FRONTEND_PUBLIC_URL;
      delete process.env.APP_ENV;
      for (const badOrigin of [
        'https://8it-cafe-production.up.railway.app',
        'javascript:alert(1)',
        'data:text/html,<h1>x</h1>',
        'https://user:pass@healthycafe.app'
      ]) {
        process.env.PUBLIC_FRONTEND_URL = badOrigin;
        assert.throws(() => resolvePublicFrontendOrigin(), /prohibited|HTTP or HTTPS|credentials|Invalid/i);
      }

      // Explicit LAN HTTP origin IS allowed in local development mode
      process.env.NODE_ENV = 'development';
      process.env.PUBLIC_FRONTEND_URL = 'http://192.168.1.38:5173/';
      assert.equal(resolvePublicFrontendOrigin(), 'http://192.168.1.38:5173');

      // Staging (APP_ENV=staging) and production must fail closed & block localhost/loopback/private LAN/HTTP
      for (const [nodeEnv, appEnv] of [['production', ''], ['development', 'staging']]) {
        process.env.NODE_ENV = nodeEnv;
        process.env.APP_ENV = appEnv;
        delete process.env.PUBLIC_FRONTEND_URL;
        assert.throws(() => resolvePublicFrontendOrigin(), /not configured/i);

        for (const privateOrInsecure of [
          'http://localhost:5173',
          'https://localhost:5173',
          'https://127.0.0.1:5173',
          'https://[::1]:5173',
          'https://192.168.1.38',
          'https://10.0.0.12',
          'https://172.16.4.2',
          'http://staging.healthycafe.in'
        ]) {
          process.env.PUBLIC_FRONTEND_URL = privateOrInsecure;
          assert.throws(() => resolvePublicFrontendOrigin(), /HTTPS|Localhost|private LAN|not allowed/i);
        }
      }

      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = 'production';
      process.env.PUBLIC_FRONTEND_URL = 'https://pos.healthycafe.in/';
      assert.equal(resolvePublicFrontendOrigin(), 'https://pos.healthycafe.in');
    } finally {
      process.env.NODE_ENV = origEnv;
      if (origAppEnv === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = origAppEnv;
      if (origUrl === undefined) delete process.env.PUBLIC_FRONTEND_URL;
      else process.env.PUBLIC_FRONTEND_URL = origUrl;
      if (origFallbackUrl === undefined) delete process.env.FRONTEND_PUBLIC_URL;
      else process.env.FRONTEND_PUBLIC_URL = origFallbackUrl;
    }

    // Create fresh active QR for security tests
    const qrRes = await apiRequest('/api/v1/customers/registration-qr', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: 'Sec Test QR', heading: 'Sec Test', welcomeMessage: 'Welcome' }
    });
    assert.equal(qrRes.status, 201);
    const secToken = qrRes.body.data.public_token;

    // 2. Cache-Control: no-store on public GET
    const pubGet = await apiRequest(`/api/v1/public/customer-registration/${secToken}`);
    assert.equal(pubGet.status, 200);
    assert.ok(String(pubGet.headers.get('cache-control') || '').includes('no-store'));

    // 3. Non-boolean consent values rejected
    const strConsent = await apiRequest(`/api/v1/public/customer-registration/${secToken}`, {
      method: 'POST',
      body: { fullName: 'String Consent', phone: '9876540951', loyaltyConsent: 'false', privacyAcknowledged: true }
    });
    assert.equal(strConsent.status, 400);
    assert.equal(strConsent.body.error.code, 'INVALID_CONSENT_VALUE');

    // 4. Stale / tampered consentNoticeVersion rejected with 409
    const staleVer = await apiRequest(`/api/v1/public/customer-registration/${secToken}`, {
      method: 'POST',
      body: { fullName: 'Stale Ver', phone: '9876540951', privacyAcknowledged: true, consentNoticeVersion: 'tampered-v99' }
    });
    assert.equal(staleVer.status, 409);
    assert.equal(staleVer.body.error.code, 'STALE_NOTICE_VERSION');

    // 5. Duplicate response equivalence (new vs duplicate)
    const freshReg = await apiRequest(`/api/v1/public/customer-registration/${secToken}`, {
      method: 'POST',
      body: { fullName: 'Equiv Guest', phone: '9876540952', loyaltyConsent: true, whatsappConsent: false, privacyAcknowledged: true }
    });
    const dupReg = await apiRequest(`/api/v1/public/customer-registration/${secToken}`, {
      method: 'POST',
      body: { fullName: 'Equiv Guest Dup', phone: '+91 98765-40952', loyaltyConsent: false, whatsappConsent: true, privacyAcknowledged: true }
    });
    assert.equal(freshReg.status, 200);
    assert.equal(dupReg.status, 200);
    assert.deepEqual(Object.keys(freshReg.body.data).sort(), Object.keys(dupReg.body.data).sort());
    assert.equal(freshReg.body.data.message, dupReg.body.data.message);
    assert.ok(String(freshReg.headers.get('cache-control') || '').includes('no-store'));

    // 6. 16kb payload limit enforced before global 100kb parser
    const bigRes = await apiRequest(`/api/v1/public/customer-registration/${secToken}`, {
      method: 'POST',
      body: { fullName: 'Big Payload', phone: '9876540953', privacyAcknowledged: true, extra: 'A'.repeat(20 * 1024) }
    });
    assert.equal(bigRes.status, 413);

    // 7. Rate limiter enforces 429 across formatted variants of same phone
    const limitedApp = createApp({
      dbPool: pool,
      publicRegistrationRateLimiter: createPublicRegistrationRateLimiter({ max: 2, windowMs: 60000 })
    });
    const limServer = limitedApp.listen(0);
    try {
      const limUrl = `http://127.0.0.1:${limServer.address().port}`;
      const postLim = (phoneVal) => fetch(`${limUrl}/api/v1/public/customer-registration/${secToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ fullName: 'Rate Test', phone: phoneVal, privacyAcknowledged: true })
      });
      const r1 = await postLim('9876540954');
      const r2 = await postLim('+91 98765-40954');
      const r3 = await postLim('09876540954');
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
    } finally {
      await new Promise((resolve) => limServer.close(resolve));
    }
  });
});
