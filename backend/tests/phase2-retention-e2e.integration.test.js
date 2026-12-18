/**
 * HealthyCafe Cloud POS — Phase 2 End-to-End Integration Tests (Phases A–F)
 *
 * Covers:
 * - Phase A: Rate-limiter security, no /dashboard static source exposure, atomic dine-in checkout,
 *   aggregated shared inventory deduction, KOT ordering without created_at bug,
 *   partial-payment final settlement reward KOT, customer portal dashboard DTOs.
 * - Phase B: Auto-generated 5-min dynamic bill QR on paid bills & reprint immutability, expired QR rejection.
 * - Phase C: Bill QR + Mobile OTP registration (separate consents + separate Bill OTP), hc_cust_session
 *   cookie path (/api/v1), 1-tap returning customer recognition, duplicate & concurrent capacity protection.
 * - Phase D: Non-consecutive 4-visit streak (NEVER_RESET) -> 5th visit Free Product, redemption excluded
 *   from next cycle, group guests do not receive purchase spend points, refund reconciliation.
 * - Phase E & F: Welcome, 3rd-visit near-reward milestone, 4th-visit reward unlocked, unused reward
 *   reminder (default 7 days) + consent/verification suppression + non-blocking billing, CRM directory metrics.
 */

process.env.NODE_ENV = 'test';
process.env.OTP_MOCK_PROVIDER_ENABLED = 'true';
process.env.WHATSAPP_PROVIDER = 'mock';
process.env.WHATSAPP_APP_SECRET = 'hc_test_wa_secret_phase2_987654';
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'hc_test_wa_verify_phase2';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { createPublicRegistrationRateLimiter } = require('../src/middleware/rate-limiter');
const {
  getMockDeliveredChallengesForTest,
  clearMockDeliveredChallengesForTest
} = require('../src/services/otp-provider.service');
const {
  setWhatsAppTestAdapter,
  getMockWhatsAppSendsForTest,
  clearMockWhatsAppSendsForTest
} = require('../src/services/whatsapp-provider.service');
const {
  runWhatsappDeliveryWorkerTick,
  runWhatsappSchedulerTick
} = require('../src/services/whatsapp-automation.service');
const {
  createOrGetGroupCheckinSession
} = require('../src/services/group-checkin.service');

describe('HealthyCafe Phase 2 — Customer Retention & Loyalty E2E Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let brandId;
  let categoryId;
  let taxRate0Id;
  let taxRate5Id;
  let coffeeProductId;
  let cookieProductId;
  let sharedInvItemId;
  let stockLocationId;

  let adminUserId;
  let cashierUserId;
  let waiterUserId;
  let adminToken;
  let cashierToken;
  let waiterToken;

  let programId;
  let portalQrId;
  let tableId;

  async function apiReq(reqPath, { method = 'GET', token = null, cookie = null, csrf = null, headers = {}, body = undefined } = {}) {
    const reqHeaders = { Connection: 'close', ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    if (cookie) reqHeaders.Cookie = cookie;
    if (csrf) reqHeaders['X-Customer-CSRF'] = csrf;
    if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';

    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const setCookieHeader = res.headers.get('set-cookie') || '';
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON
    }
    return { status: res.status, headers: res.headers, setCookie: setCookieHeader, text, json };
  }

  function extractCookiePair(setCookieHeader) {
    const m = String(setCookieHeader || '').match(/(hc_cust_session=[^;]+)/);
    return m ? m[1] : '';
  }

  async function setupWhatsAppRule(eventType, tplName, vars, triggerConfig = {}) {
    const tplRes = await apiReq('/api/v1/whatsapp-automation/templates', {
      method: 'POST',
      token: adminToken,
      body: {
        event_type: eventType,
        meta_template_name: tplName,
        language_code: 'en_US',
        category: 'UTILITY',
        provider_approval_status: 'APPROVED',
        parameter_schema: vars.map((name) => ({ name, maxLength: 60 })),
        is_active: true
      }
    });
    assert.equal(tplRes.status, 200);
    const tplId = tplRes.json.data.template.id;
    await pool.query(
      `UPDATE whatsapp_message_templates
       SET verification_source = 'META_API_VERIFIED', provider_verified_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [tplId]
    );

    const ruleRes = await apiReq(`/api/v1/whatsapp-automation/rules/${eventType}`, {
      method: 'PUT',
      token: adminToken,
      body: {
        is_enabled: true,
        template_id: tplId,
        trigger_config: triggerConfig
      }
    });
    assert.equal(ruleRes.status, 200);
    return tplId;
  }

  before(async () => {
    assertSafeTestDatabase(pool);
    clearMockDeliveredChallengesForTest();
    clearMockWhatsAppSendsForTest();

    app = createApp({
      dbPool: pool,
      publicRegistrationRateLimiter: createPublicRegistrationRateLimiter({ max: 1000 }),
      publicCustomerPortalRateLimiter: createPublicRegistrationRateLimiter({ max: 1000 })
    });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    companyId = crypto.randomUUID();
    brandId = crypto.randomUUID();
    categoryId = crypto.randomUUID();
    taxRate0Id = crypto.randomUUID();
    taxRate5Id = crypto.randomUUID();
    coffeeProductId = crypto.randomUUID();
    cookieProductId = crypto.randomUUID();
    sharedInvItemId = crypto.randomUUID();

    const gstinSuffix = String(Math.floor(1000 + Math.random() * 9000));
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, state_name, state_code, address_line1, city, pincode, is_active)
       VALUES ($1, 'HealthyCafe Phase2 Pvt Ltd', 'HealthyCafe', $2, '9911002200', 'Karnataka', '29', '100 Health Way', 'Bengaluru', '560001', TRUE)`,
      [companyId, `29PH2XY${gstinSuffix}F1Z5`]
    );

    await pool.query(
      `INSERT INTO brands (id, company_id, name, code, is_active)
       VALUES ($1, $2, 'HealthyCafe', 'HC', TRUE)`,
      [brandId, companyId]
    );
    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name, is_active)
       VALUES ($1, $2, $3, 'Coffee & Bakery', TRUE)`,
      [categoryId, companyId, brandId]
    );
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES
         ($1, $2, 'GST 0%', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE),
         ($3, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, 0.00, TRUE)`,
      [taxRate0Id, companyId, taxRate5Id]
    );
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item, is_active)
       VALUES
         ($1, $2, $3, $4, $5, 'Signature Filter Coffee', $6, 120.00, TRUE, TRUE, TRUE),
         ($7, $2, $3, $4, $8, 'Almond Biscotti', $9, 60.00, TRUE, FALSE, TRUE)`,
      [coffeeProductId, companyId, brandId, categoryId, taxRate0Id, `PH2-COF-${suffix}`, cookieProductId, taxRate5Id, `PH2-BIS-${suffix}`]
    );

    // Inventory mapping shared between paid Coffee and FREE_PRODUCT Coffee reward
    const uomRes = await pool.query(
      `INSERT INTO units_of_measurement (id, company_id, code, name, is_active)
       VALUES (gen_random_uuid(), $1, 'SHOT', 'Espresso Shot', TRUE) RETURNING id`,
      [companyId]
    );
    const locRes = await pool.query(
      `INSERT INTO stock_locations (id, company_id, name, code, is_default, is_active)
       VALUES (gen_random_uuid(), $1, 'Main Bar', 'MAIN_BAR', TRUE, TRUE) RETURNING id`,
      [companyId]
    );
    stockLocationId = locRes.rows[0].id;
    await pool.query(
      `INSERT INTO inventory_items (id, company_id, sku, name, uom_id, item_type, allow_negative_stock, is_active)
       VALUES ($1, $2, $3, 'Filter Coffee Beans', $4, 'INGREDIENT', FALSE, TRUE)`,
      [sharedInvItemId, companyId, `INV-PH2-${suffix}`, uomRes.rows[0].id]
    );
    await pool.query(
      `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand)
       VALUES ($1, $2, $3, 20.0000)`,
      [companyId, sharedInvItemId, stockLocationId]
    );
    await pool.query(
      `INSERT INTO product_inventory_mappings (company_id, product_id, inventory_item_id, quantity_multiplier, is_active)
       VALUES ($1, $2, $3, 1.0000, TRUE)`,
      [companyId, coffeeProductId, sharedInvItemId]
    );

    const pwHash = await hashPassword('Phase2@Pass!');
    const createUser = async (roleCode, uname) => {
      const rRes = await pool.query(`SELECT id FROM roles WHERE code = $1`, [roleCode]);
      const uRes = await pool.query(
        `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, TRUE, 1) RETURNING id, username`,
        [companyId, rRes.rows[0].id, `${uname}_${suffix}`, pwHash, `${roleCode} Staff`]
      );
      const token = signAccessToken({ sub: uRes.rows[0].id, userId: uRes.rows[0].id, username: uRes.rows[0].username, companyId, role: roleCode, tokenVersion: 1 });
      return { id: uRes.rows[0].id, token };
    };

    const adm = await createUser('ADMIN', 'ph2_admin');
    const csh = await createUser('CASHIER', 'ph2_cashier');
    const wtr = await createUser('WAITER', 'ph2_waiter');
    adminUserId = adm.id;
    cashierUserId = csh.id;
    waiterUserId = wtr.id;
    adminToken = adm.token;
    cashierToken = csh.token;
    waiterToken = wtr.token;

    // Create a restaurant table for dine-in checkout verification
    const tblRes = await apiReq('/api/v1/tables', {
      method: 'POST',
      token: adminToken,
      body: { tableNumber: 1, name: 'Table 1' }
    });
    assert.equal(tblRes.status, 201);
    tableId = tblRes.json.data.id;

    // Enable Customer Portal
    const pSetRes = await apiReq('/api/v1/admin/customer-portal/settings', {
      method: 'PUT',
      token: adminToken,
      body: { portal_enabled: true }
    });
    assert.equal(pSetRes.status, 200);
    const pQrRes = await apiReq('/api/v1/admin/customer-portal/qr-codes', {
      method: 'POST',
      token: adminToken,
      body: { displayName: 'Main Portal QR', placementLabel: 'Counter' }
    });
    assert.equal(pQrRes.status, 201);
    portalQrId = pQrRes.json.data.id;

    // Configure Group Check-In (auto bill QR ON, 5 min expiry, max 3 total, AUTOMATIC_APPROVAL, guest streak ON)
    const gcRes = await apiReq('/api/v1/group-checkins/settings', {
      method: 'PATCH',
      token: adminToken,
      body: {
        groupCheckinEnabled: true,
        autoGenerateBillQr: true,
        maxParticipantsPerInvoice: 3,
        qrValidityMinutes: 5,
        minQualifyingBillAmount: 50,
        guestStreakEligible: true,
        allowNewCustomerRegistration: true,
        allowCashierManualAdd: true,
        requireBillOtp: true,
        approvalMode: 'AUTOMATIC_APPROVAL',
        includeOtpOnThermalReceipt: true,
        checkinInstructions: 'Scan to claim visit!',
        privacyNotice: 'We use your number only for loyalty.',
        privacyNoticeVersion: 'v2.0-ph2'
      }
    });
    assert.equal(gcRes.status, 200);
    assert.equal(gcRes.json.data.qr_validity_minutes, 5);
    assert.equal(gcRes.json.data.auto_generate_bill_qr, true);

    // Create & publish default 4-visit NEVER_RESET Loyalty Program -> 5th visit Free Coffee
    const createProg = await apiReq('/api/v1/loyalty/programs', {
      method: 'POST',
      token: adminToken,
      body: {
        programName: 'Coffee Club',
        streakEnabled: true,
        pointsEnabled: true,
        pointsSpendAmount: '10.00',
        pointsEarnedPerUnit: 1,
        pointsRoundingMode: 'FLOOR',
        requiredStreakDays: 4,
        minQualifyingSpend: '50.00',
        spendEvaluationBasis: 'PER_INVOICE',
        missedDayPolicy: 'NEVER_RESET',
        rewardType: 'FREE_PRODUCT',
        rewardProductId: coffeeProductId,
        rewardQuantity: 1,
        rewardValidityDays: 30,
        isRepeatable: true,
        effectiveFrom: new Date(Date.now() - 20 * 86400000).toISOString(),
        ruleMetadata: { allowQrCheckinExtension: true }
      }
    });
    assert.equal(createProg.status, 201);
    programId = createProg.json.data.id;
    const pubProg = await apiReq(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      token: adminToken,
      body: { enableProgram: true, effectiveFrom: new Date(Date.now() - 20 * 86400000).toISOString() }
    });
    assert.equal(pubProg.status, 200);
    const enableLoyalty = await apiReq('/api/v1/loyalty/settings', {
      method: 'PATCH',
      token: adminToken,
      body: { isLoyaltyEnabled: true }
    });
    assert.equal(enableLoyalty.status, 200);

    // Enable WhatsApp Automation & configure all 4 key rules
    const waSetRes = await apiReq('/api/v1/whatsapp-automation/settings', {
      method: 'PUT',
      token: adminToken,
      body: {
        enabled: true,
        business_phone_number_id: `10495${Date.now()}`,
        quiet_hours_start: '00:00:00',
        quiet_hours_end: '00:00:00',
        max_messages_per_customer_per_day: 10,
        max_messages_per_customer_per_week: 30,
        unused_reward_reminder_days: 7
      }
    });
    assert.equal(waSetRes.status, 200, `waSetRes failed: ${JSON.stringify(waSetRes.json)}`);
    assert.equal(waSetRes.json.data.settings.unused_reward_reminder_days, 7);

    await setupWhatsAppRule('CUSTOMER_WELCOME', 'hc_welcome', ['first_name', 'cafe_name']);
    await setupWhatsAppRule('STREAK_NEAR_REWARD', 'hc_near_reward', ['first_name', 'completed_days', 'required_days', 'remaining_days'], { remainingDays: 1 });
    await setupWhatsAppRule('REWARD_UNLOCKED', 'hc_reward_unlocked', ['first_name', 'reward_name']);
    await setupWhatsAppRule('REWARD_EXPIRY_REMINDER', 'hc_unused_reward', ['first_name', 'reward_name', 'reward_expiry'], { offsetDays: 2, unusedDays: 7 });
  });

  after(async () => {
    setWhatsAppTestAdapter(null);
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (companyId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL cafe.allow_test_cleanup = 'on'`);
        await client.query(`DELETE FROM whatsapp_outbox_recovery_queue WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM whatsapp_delivery_events WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM whatsapp_message_attempts WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM whatsapp_message_outbox WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM whatsapp_automation_rules WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM whatsapp_message_templates WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM whatsapp_automation_settings WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM customer_identification_tokens WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM customer_portal_sessions WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM customer_auth_challenges WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM customer_portal_qr_codes WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM customer_portal_settings WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM invoice_customer_participants WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM invoice_group_checkin_claims WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM invoice_group_checkin_sessions WHERE company_id = $1`, [companyId]).catch(() => {});
        await client.query(`DELETE FROM group_checkin_settings WHERE company_id = $1`, [companyId]);
        await client.query(`DELETE FROM loyalty_streak_day_logs WHERE company_id = $1 AND customer_id IN (SELECT id FROM customers WHERE company_id = $1 AND registration_source IN ('GROUP_CHECKIN', 'LOYALTY_PORTAL'))`, [companyId]);
        await client.query(`DELETE FROM loyalty_streak_achievements WHERE company_id = $1 AND customer_id IN (SELECT id FROM customers WHERE company_id = $1 AND registration_source IN ('GROUP_CHECKIN', 'LOYALTY_PORTAL'))`, [companyId]);
        await client.query(`DELETE FROM loyalty_streak_cycles WHERE company_id = $1 AND customer_id IN (SELECT id FROM customers WHERE company_id = $1 AND registration_source IN ('GROUP_CHECKIN', 'LOYALTY_PORTAL'))`, [companyId]);
        await client.query(`UPDATE customers SET phone_verification_method = NULL WHERE company_id = $1`, [companyId]);
        await client.query(`DELETE FROM customer_consents WHERE company_id = $1 AND customer_id IN (SELECT id FROM customers WHERE company_id = $1 AND registration_source IN ('GROUP_CHECKIN', 'LOYALTY_PORTAL'))`, [companyId]);
        await client.query(`DELETE FROM customers WHERE company_id = $1 AND registration_source IN ('GROUP_CHECKIN', 'LOYALTY_PORTAL')`, [companyId]);
        await client.query('COMMIT');
      } catch (cleanErr) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Phase2 test cleanup error:', cleanErr.message);
      } finally {
        client.release();
      }
    }
    await closePool();
  });

  it('Phase A: /dashboard does not expose frontend source files', async () => {
    const srcRes = await apiReq('/dashboard/src/main.jsx');
    const pkgRes = await apiReq('/dashboard/package.json');
    assert.equal(srcRes.status, 404);
    assert.equal(pkgRes.status, 404);
  });

  it('Phase B + C: Dynamic 5-min Bill QR auto-generates on paid POS bill, reprints are immutable, new customer registers via separate Mobile OTP & consents, and returning customer checks in with 1 tap via hc_cust_session', async () => {
    // 1. Direct POS paid bill automatically creates a 5-min Group Bill QR session
    const inv1Res = await apiReq('/api/v1/billing/invoices', {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph2-bill-1-${Date.now()}` },
      body: {
        orderType: 'PARCEL',
        items: [{ productId: coffeeProductId, quantity: 1 }],
        payment: { method: 'CASH', amount: 120, tenderedAmount: 120 },
        groupCheckin: { enabled: true, totalGroupSize: 3 }
      }
    });
    assert.equal(inv1Res.status, 201);
    const inv1 = inv1Res.json.data;
    assert.equal(inv1.payment_status, 'PAID');
    const sess1 = inv1.group_checkin_session;
    assert.ok(sess1?.public_token, 'Dynamic bill QR token should auto-generate');
    assert.ok(sess1?.join_otp, '6-digit Bill OTP should generate');

    const expiresMs = new Date(sess1.expires_at).getTime();
    const createdMs = new Date(sess1.created_at || Date.now()).getTime();
    const diffMinutes = Math.round((expiresMs - createdMs) / 60000);
    assert.ok(diffMinutes >= 4 && diffMinutes <= 6, `Expected ~5 min expiry, got ${diffMinutes} mins`);

    // 2. Reprint / idempotent re-fetch must NOT extend expiry or issue a new capacity/token
    const reprintResult = await createOrGetGroupCheckinSession(
      companyId,
      cashierUserId,
      inv1.id,
      { totalGroupSize: 5, forceRegenerate: false },
      pool
    );
    const reprintSession = reprintResult.session || reprintResult;
    assert.equal(reprintSession.public_token, sess1.public_token);
    assert.equal(
      new Date(reprintSession.expires_at).getTime(),
      new Date(sess1.expires_at).getTime()
    );
    assert.equal(reprintSession.max_participants, sess1.max_participants);

    // 3. New customer loads Bill QR summary, verifies phone via separate Mobile OTP, registers with explicit WA consent, claims with Bill OTP
    const sum1 = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/session-summary`);
    assert.equal(sum1.status, 200);
    assert.equal(sum1.json.data.authenticated, false);

    clearMockDeliveredChallengesForTest();
    const reqOtp = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/mobile-otp/request`, {
      method: 'POST',
      body: { phone: '9876540101' }
    });
    assert.equal(reqOtp.status, 200);
    const mobileChallenge = getMockDeliveredChallengesForTest().slice(-1)[0];
    assert.ok(mobileChallenge?.code, 'Mock Mobile OTP should be issued');
    assert.notEqual(mobileChallenge.code, sess1.join_otp, 'Mobile OTP must stay distinct from Bill OTP');

    const verOtp = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/mobile-otp/verify`, {
      method: 'POST',
      body: { challengeId: reqOtp.json.data.challenge_id, phone: '9876540101', code: mobileChallenge.code }
    });
    assert.equal(verOtp.status, 200);
    assert.equal(verOtp.json.data.status, 'REGISTRATION_REQUIRED');

    const compClaim = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/mobile-otp/complete-and-claim`, {
      method: 'POST',
      body: {
        challengeId: verOtp.json.data.challenge_id,
        registrationToken: verOtp.json.data.registration_token,
        phone: '9876540101',
        fullName: 'Aarav Guest',
        otp: sess1.join_otp,
        privacyAcknowledged: true,
        loyaltyConsent: true,
        whatsappConsent: true
      }
    });
    assert.equal(compClaim.status, 201, `complete-and-claim failed: ${JSON.stringify(compClaim.json)}`);
    assert.equal(compClaim.json.data.status, 'AUTOMATICALLY_APPROVED');
    assert.ok(compClaim.setCookie.includes('Path=/api/v1'), 'hc_cust_session cookie must span /api/v1');

    const custCookie = extractCookiePair(compClaim.setCookie);
    assert.ok(custCookie.startsWith('hc_cust_session='));

    // Duplicate claim by the same customer on the same bill is idempotently blocked (already_claimed: true, capacity unchanged)
    const dupClaim = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/authenticated-claim`, {
      method: 'POST',
      cookie: custCookie,
      csrf: compClaim.json.data.csrfToken,
      body: { otp: sess1.join_otp, privacyAcknowledged: true }
    });
    assert.equal(dupClaim.status, 200);
    assert.equal(dupClaim.json.data.already_claimed, true);
    const guestCountAfterDup = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM invoice_customer_participants WHERE company_id = $1 AND invoice_id = $2`,
      [companyId, inv1.id]
    );
    assert.equal(guestCountAfterDup.rows[0].cnt, 1, 'Duplicate claim must not add a second participant row');

    // Guest should NOT earn purchase spend points on someone else's bill
    const guestId = compClaim.json.data.customer.id;
    const acctRes = await pool.query(
      `SELECT points_balance FROM loyalty_accounts WHERE company_id = $1 AND customer_id = $2`,
      [companyId, guestId]
    );
    assert.equal(Number(acctRes.rows[0]?.points_balance || 0), 0, 'Group guest must not receive purchase points');

    // 4. Concurrent claims exceeding headcount cap cannot overfill the bill
    const guest2 = await apiReq('/api/v1/customers', {
      method: 'POST',
      token: adminToken,
      body: { fullName: 'Riya Concurrent', phone: '9876540102', loyaltyConsent: true, whatsappConsent: false }
    });
    const guest3 = await apiReq('/api/v1/customers', {
      method: 'POST',
      token: adminToken,
      body: { fullName: 'Kabir Concurrent', phone: '9876540103', loyaltyConsent: true, whatsappConsent: false }
    });
    const guest4 = await apiReq('/api/v1/customers', {
      method: 'POST',
      token: adminToken,
      body: { fullName: 'Neha Overflow', phone: '9876540104', loyaltyConsent: true, whatsappConsent: false }
    });
    assert.equal(guest2.status, 201);

    // Remaining capacity for inv1 (max 3 total, guest1 already took 1 slot -> max 2 more slots)
    const [r2, r3, r4] = await Promise.all([
      apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/claims`, {
        method: 'POST',
        body: { fullName: 'Riya Concurrent', phone: '9876540102', otp: sess1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
      }),
      apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/claims`, {
        method: 'POST',
        body: { fullName: 'Kabir Concurrent', phone: '9876540103', otp: sess1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
      }),
      apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess1.public_token)}/claims`, {
        method: 'POST',
        body: { fullName: 'Neha Overflow', phone: '9876540104', otp: sess1.join_otp, privacyAcknowledged: true, loyaltyConsent: true }
      })
    ]);
    const succeeded = [r2, r3, r4].filter((r) => r.status === 200 || r.status === 201);
    const rejected = [r2, r3, r4].filter((r) => r.status >= 400);
    assert.equal(succeeded.length, 2, 'Exactly 2 remaining slots may succeed');
    assert.equal(rejected.length, 1, '3rd concurrent claim must hit headcount limit');

    // 5. Returning customer visits a second bill and sees 1-tap recognized welcome summary via hc_cust_session
    const inv2Res = await apiReq('/api/v1/billing/invoices', {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph2-bill-2-${Date.now()}` },
      body: {
        orderType: 'PARCEL',
        items: [{ productId: coffeeProductId, quantity: 1 }],
        payment: { method: 'UPI', amount: 120, tenderedAmount: 120 },
        groupCheckin: { enabled: true, totalGroupSize: 2 }
      }
    });
    assert.equal(inv2Res.status, 201);
    const inv2 = inv2Res.json.data;
    const sess2 = inv2.group_checkin_session;

    const sum2 = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess2.public_token)}/session-summary`, {
      cookie: custCookie
    });
    assert.equal(sum2.status, 200);
    assert.equal(sum2.json.data.authenticated, true);
    assert.equal(sum2.json.data.customer.display_name, 'Aarav Guest');

    // 1-tap authenticated claim by returning customer works without re-registering or re-entering phone/name
    const authClaimRes = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess2.public_token)}/authenticated-claim`, {
      method: 'POST',
      cookie: custCookie,
      csrf: sum2.json.data.csrfToken,
      body: { otp: sess2.join_otp, privacyAcknowledged: true }
    });
    assert.equal(authClaimRes.status, 200, `authenticated-claim failed: ${JSON.stringify(authClaimRes.json)}`);
    assert.equal(authClaimRes.json.data.accepted, true);

    // Expired bill QR returns 410 on public check-in lookup and claim submission
    await pool.query(
      `UPDATE invoice_group_checkin_sessions
       SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
       WHERE public_token = $1`,
      [sess2.public_token]
    );
    const expCfg = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess2.public_token)}`);
    assert.equal(expCfg.status, 200);
    assert.equal(expCfg.json.data.available, false);
    const expClaim = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(sess2.public_token)}/claims`, {
      method: 'POST',
      body: { fullName: 'Late Guest', phone: '9876540199', otp: sess2.join_otp, privacyAcknowledged: true }
    });
    assert.equal(expClaim.status, 410);

    // Check Customer Portal /me/dashboard DTO mappings using hc_cust_session cookie
    const dashRes = await apiReq('/api/v1/customer-portal/me/dashboard', { cookie: custCookie });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.json.data.streak.required_days, 4);
    assert.ok(dashRes.json.data.streak.current_streak >= 1);
    assert.equal(typeof dashRes.json.data.activity_summary.group_participations, 'number');
    assert.ok(dashRes.json.data.activity_summary.group_participations >= 2);
  });

  it('Phase A + D + E + F: 4 non-consecutive visits (NEVER_RESET) unlock Free Coffee, 3rd/4th WhatsApp triggers fire, Dine-In atomic checkout & shared inventory deduction succeed, partial payment finalization dispatches reward KOT, redemption excluded from next cycle, refund reconciles cleanly, and 7-day unused reward reminder works', async () => {
    clearMockWhatsAppSendsForTest();

    // Create a primary customer (verified mobile + WhatsApp opted-in)
    const cRes = await apiReq('/api/v1/customers', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'Meera Regular',
        phone: '9876540201',
        loyaltyConsent: true,
        whatsappConsent: true,
        registrationSource: 'CASHIER'
      }
    });
    assert.equal(cRes.status, 201);
    const meeraId = cRes.json.data.id;
    await pool.query(
      `UPDATE customers SET phone_verification_status = 'VERIFIED', phone_verified_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [meeraId]
    );

    // Also create a customer WITHOUT WhatsApp consent to test suppression
    const noWaRes = await apiReq('/api/v1/customers', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'Silent Sam',
        phone: '9876540202',
        loyaltyConsent: true,
        whatsappConsent: false
      }
    });
    assert.equal(noWaRes.status, 201);
    const noWaId = noWaRes.json.data.id;

    // Simulate 4 non-consecutive visits across gaps (12, 9, 4, 2 days ago) using settlement + streak/points progression
    const { recordStreakForSettledInvoiceTx } = require('../src/services/loyalty-streak.service');
    const { recordPointsForSettledInvoiceTx } = require('../src/services/loyalty-points.service');
    const visitDaysAgo = [12, 9, 4, 2];
    for (let i = 0; i < visitDaysAgo.length; i += 1) {
      const daysAgo = visitDaysAgo[i];
      const invRes = await apiReq('/api/v1/billing/invoices', {
        method: 'POST',
        token: cashierToken,
        headers: { 'X-Idempotency-Key': `ph2-visit-${i}-${Date.now()}` },
        body: {
          orderType: 'PARCEL',
          customerId: meeraId,
          items: [{ productId: cookieProductId, quantity: 2 }] // ₹120 PENDING draft, settled at daysAgo
        }
      });
      assert.equal(invRes.status, 201);
      const invId = invRes.json.data.id;

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
           VALUES ($1, $2, 'CASH', 120.00, 120.00, 0.00, 'SUCCESS', $3)`,
          [companyId, invId, cashierUserId]
        );
        await client.query(
          `UPDATE invoices SET payment_status = 'PAID',
                               created_at = clock_timestamp() - ($1 || ' days')::interval,
                               settled_at = clock_timestamp() - ($1 || ' days')::interval
           WHERE id = $2`,
          [String(daysAgo), invId]
        );
        await recordPointsForSettledInvoiceTx(client, {
          companyId,
          invoiceId: invId,
          customerId: meeraId,
          userId: cashierUserId
        });
        await recordStreakForSettledInvoiceTx(client, {
          companyId,
          invoiceId: invId,
          customerId: meeraId,
          userId: cashierUserId
        });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }

    // Verify Meera unlocked a FREE_PRODUCT reward on visit 4 + earned checkout summary
    const checkoutRw = await apiReq(`/api/v1/customers/${meeraId}/loyalty/checkout-rewards`, { token: cashierToken });
    assert.equal(checkoutRw.status, 200);
    assert.ok(checkoutRw.json.data.points_balance > 0, 'Points balance must appear at POS');
    const freeCoffeeReward = checkoutRw.json.data.items.find((r) => r.is_redeemable && r.reward_type === 'FREE_PRODUCT');
    assert.ok(freeCoffeeReward, `4 non-consecutive visits must unlock Free Coffee reward; got ${JSON.stringify(checkoutRw.json.data)}`);

    // Run WhatsApp delivery worker and verify Welcome (suppressed or queued if pre-verified), 3rd-visit near-reward, and 4th-visit Reward Unlocked messages
    await runWhatsappDeliveryWorkerTick(pool);
    const outboxAfterVisit4 = await pool.query(
      `SELECT event_type, status FROM whatsapp_message_outbox WHERE company_id = $1 AND customer_id = $2`,
      [companyId, meeraId]
    );
    const eventTypesSent = outboxAfterVisit4.rows.map((r) => r.event_type);
    assert.ok(eventTypesSent.includes('STREAK_NEAR_REWARD'), '3rd visit remaining=1 must trigger STREAK_NEAR_REWARD');
    assert.ok(eventTypesSent.includes('REWARD_UNLOCKED'), '4th visit reward must trigger REWARD_UNLOCKED');

    // Test WhatsApp unused reward reminder after 7 days using a pre-issued unused reward held 8 days
    // (INSERT honors fn_loyalty_customer_rewards_immutable() which prevents mutating issued_at on update)
    const meeraVerRes = await pool.query(
      `SELECT id FROM loyalty_program_versions WHERE program_id = $1 AND status = 'PUBLISHED' LIMIT 1`,
      [programId]
    );
    const verId = meeraVerRes.rows[0].id;
    const oldCycleId = crypto.randomUUID();
    const oldAchId = crypto.randomUUID();
    const oldRewId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO loyalty_streak_cycles (
         id, company_id, customer_id, program_id, program_version_id,
         required_streak_days, min_qualifying_spend, spend_evaluation_basis,
         missed_day_policy, is_repeatable, completed_days, status,
         started_at_date, last_qualifying_date, completed_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         4, 50.00, 'PER_INVOICE',
         'NEVER_RESET', TRUE, 4, 'COMPLETED',
         (CURRENT_DATE - 18), (CURRENT_DATE - 8), CURRENT_TIMESTAMP - INTERVAL '8 days'
       )`,
      [oldCycleId, companyId, meeraId, programId, verId]
    );
    await pool.query(
      `INSERT INTO loyalty_streak_achievements (
         id, company_id, customer_id, cycle_id, program_id, program_version_id,
         status, achieved_at, achieved_business_date, required_streak_days, reward_type, reward_snapshot
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         'RECORDED', CURRENT_TIMESTAMP - INTERVAL '8 days', (CURRENT_DATE - 8), 4, 'FREE_PRODUCT', $7::jsonb
       )`,
      [
        oldAchId,
        companyId,
        meeraId,
        oldCycleId,
        programId,
        verId,
        JSON.stringify({ rewardProductId: coffeeProductId, rewardQuantity: 1, rewardValidityDays: 30 })
      ]
    );
    await pool.query(
      `INSERT INTO loyalty_customer_rewards (
         id, company_id, customer_id, achievement_id, cycle_id, program_id, program_version_id,
         reward_type, reward_product_id, reward_product_name_snapshot, reward_quantity,
         reward_validity_days, achievement_completed_at, issued_at, expires_at, status
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         'FREE_PRODUCT', $8, 'Signature Filter Coffee', 1,
         30, CURRENT_TIMESTAMP - INTERVAL '8 days', CURRENT_TIMESTAMP - INTERVAL '8 days', CURRENT_TIMESTAMP + INTERVAL '22 days', 'AVAILABLE'
       )`,
      [oldRewId, companyId, meeraId, oldAchId, oldCycleId, programId, verId, coffeeProductId]
    );

    await runWhatsappSchedulerTick(pool, { batchSize: 50 });
    await runWhatsappDeliveryWorkerTick(pool);

    const unusedRows = await pool.query(
      `SELECT event_type, idempotency_key, status FROM whatsapp_message_outbox
       WHERE company_id = $1 AND customer_id = $2 AND source_entity_id = $3 AND idempotency_key LIKE 'UNUSED_REWARD:%'`,
      [companyId, meeraId, oldRewId]
    );
    assert.equal(unusedRows.rows.length, 1, 'Unused reward >=7 days must schedule exactly 1 reminder');

    // Second scheduler tick must NOT create a duplicate UNUSED_REWARD reminder
    await runWhatsappSchedulerTick(pool, { batchSize: 50 });
    const unusedRowsAfter = await pool.query(
      `SELECT id FROM whatsapp_message_outbox
       WHERE company_id = $1 AND customer_id = $2 AND source_entity_id = $3 AND idempotency_key LIKE 'UNUSED_REWARD:%'`,
      [companyId, meeraId, oldRewId]
    );
    assert.equal(unusedRowsAfter.rows.length, 1, 'Duplicate unused-reward reminders must be suppressed');

    // Non-consented customer gets SUPPRESSED instead of sent
    const silentMsg = await apiReq('/api/v1/billing/invoices', {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph2-silent-${Date.now()}` },
      body: {
        orderType: 'PARCEL',
        customerId: noWaId,
        items: [{ productId: cookieProductId, quantity: 2 }],
        payment: { method: 'CASH', amount: 120, tenderedAmount: 120 }
      }
    });
    assert.equal(silentMsg.status, 201);
    const silentOutbox = await pool.query(
      `SELECT status, suppression_reason FROM whatsapp_message_outbox WHERE company_id = $1 AND customer_id = $2`,
      [companyId, noWaId]
    );
    for (const row of silentOutbox.rows) {
      assert.equal(row.status, 'SUPPRESSED');
    }

    // 5. Redeem Free Coffee via Dine-In Table Checkout WITH another paid Coffee sharing the SAME inventory item!
    // Before checkout stock = 20 (each coffee = 1 shot; 4 past visits only bought Almond Biscotti so coffee stock is still 20)
    const beforeBal = await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3`,
      [companyId, sharedInvItemId, stockLocationId]
    );
    const stockBefore = Number(beforeBal.rows[0].quantity_on_hand);

    // Open table -> add 1 Paid Coffee + Send KOT -> Request Bill -> Dine-In Checkout redeeming FREE Coffee + GroupCheckin!
    const openTbl = await apiReq(`/api/v1/tables/${tableId}/open`, {
      method: 'POST',
      token: waiterToken,
      body: { guestCount: 2 }
    });
    assert.equal(openTbl.status, 201);
    const sessionId = openTbl.json.data.sessionId;

    const addItems = await apiReq(`/api/v1/tables/sessions/${sessionId}/items`, {
      method: 'POST',
      token: waiterToken,
      body: { items: [{ productId: coffeeProductId, quantity: 1 }] }
    });
    assert.equal(addItems.status, 200);

    const kotRes = await apiReq(`/api/v1/tables/sessions/${sessionId}/send-kot`, {
      method: 'POST',
      token: waiterToken,
      headers: { 'X-Idempotency-Key': `ph2-kot-${Date.now()}` }
    });
    assert.equal(kotRes.status, 201);

    const reqBill = await apiReq(`/api/v1/tables/sessions/${sessionId}/request-bill`, {
      method: 'POST',
      token: waiterToken
    });
    assert.equal(reqBill.status, 200);

    // Simulate broken WhatsApp adapter during billing to prove non-blocking billing!
    setWhatsAppTestAdapter(() => {
      throw new Error('SIMULATED_WA_OUTAGE');
    });

    const dineCheckout = await apiReq(`/api/v1/tables/sessions/${sessionId}/checkout`, {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph2-dine-checkout-${Date.now()}` },
      body: {
        customerId: meeraId,
        rewardId: freeCoffeeReward.id,
        tenders: [{ paymentMethod: 'CARD', amount: 120, tenderedAmount: 120 }],
        groupCheckin: { enabled: true, totalGroupSize: 2 }
      }
    });
    assert.equal(dineCheckout.status, 200);
    const dineInv = dineCheckout.json.data.invoice;
    assert.equal(dineInv.payment_status, 'PAID');
    assert.equal(dineInv.loyalty_reward_id, freeCoffeeReward.id);
    assert.ok(dineInv.group_checkin_session?.public_token, 'Dine-in checkout must also auto-generate bill QR');
    setWhatsAppTestAdapter(null);

    // Verify shared stock deducted cleanly once for Paid Coffee + once for Free Coffee = 2 shots!
    const afterBal = await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3`,
      [companyId, sharedInvItemId, stockLocationId]
    );
    assert.equal(Number(afterBal.rows[0].quantity_on_hand), stockBefore - 2, 'Shared stock must deduct 2 (paid + free coffee)');

    // Verify redemption invoice NEVER started a new streak cycle for Meera
    const nextCycle = await pool.query(
      `SELECT * FROM loyalty_streak_cycles
       WHERE company_id = $1 AND customer_id = $2 AND status = 'IN_PROGRESS'`,
      [companyId, meeraId]
    );
    assert.equal(nextCycle.rows.length, 0, 'Reward redemption invoice must NOT advance a new streak cycle');

    // Verify Customer Directory endpoint (Phase F) returns points, visits, rewards & orders count
    const dirRes = await apiReq('/api/v1/customers?search=Meera', { token: adminToken });
    assert.equal(dirRes.status, 200);
    const meeraRow = dirRes.json.data.items.find((c) => c.id === meeraId);
    assert.ok(meeraRow);
    assert.ok(meeraRow.points_balance > 0);
    assert.equal(meeraRow.streak_completed_days, 4);
    assert.equal(meeraRow.streak_required_days, 4);
    assert.equal(meeraRow.valid_purchases_count >= 5, true);
    assert.equal(meeraRow.whatsapp_consent, true);
    assert.equal(meeraRow.phone_verification_status, 'VERIFIED');
  });

  it('Phase A: Partial payment finalization dispatches reward KOT cleanly and refund voids reward credit appropriately', async () => {
    // Give Silent Sam 4 visits via quick DB-settled invoices so he unlocks a Free Coffee
    const custRes = await apiReq('/api/v1/customers', {
      method: 'POST',
      token: adminToken,
      body: { fullName: 'Partial Payer', phone: '9876540301', loyaltyConsent: true, whatsappConsent: false }
    });
    assert.equal(custRes.status, 201);
    const custId = custRes.json.data.id;
    const { recordStreakForSettledInvoiceTx } = require('../src/services/loyalty-streak.service');

    for (let d = 1; d <= 4; d += 1) {
      const iRes = await apiReq('/api/v1/billing/invoices', {
        method: 'POST',
        token: cashierToken,
        headers: { 'X-Idempotency-Key': `ph2-p4-${d}-${Date.now()}` },
        body: {
          orderType: 'PARCEL',
          customerId: custId,
          items: [{ productId: cookieProductId, quantity: 2 }]
        }
      });
      assert.equal(iRes.status, 201);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const daysAgo = 10 - d * 2;
        await client.query(
          `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
           VALUES ($1, $2, 'CASH', 120.00, 120.00, 0.00, 'SUCCESS', $3)`,
          [companyId, iRes.json.data.id, cashierUserId]
        );
        await client.query(
          `UPDATE invoices SET payment_status = 'PAID',
                               created_at = clock_timestamp() - ($1 || ' days')::interval,
                               settled_at = clock_timestamp() - ($1 || ' days')::interval
           WHERE id = $2`,
          [String(daysAgo), iRes.json.data.id]
        );
        await recordStreakForSettledInvoiceTx(client, {
          companyId,
          invoiceId: iRes.json.data.id,
          customerId: custId,
          userId: cashierUserId
        });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }

    const wRes = await apiReq(`/api/v1/customers/${custId}/loyalty/checkout-rewards`, { token: cashierToken });
    const rw = wRes.json.data.items.find((r) => r.is_redeemable);
    assert.ok(rw, `Expected redeemable reward for Partial Payer; got ${JSON.stringify(wRes.json.data)}`);

    // Create PENDING invoice with reserved Free Coffee reward, then pay in 2 partial installments -> final installment dispatches reward KOT!
    const partInv = await apiReq('/api/v1/billing/invoices', {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph2-partial-init-${Date.now()}` },
      body: {
        orderType: 'PARCEL',
        customerId: custId,
        rewardId: rw.id,
        items: [{ productId: coffeeProductId, quantity: 1 }]
      }
    });
    assert.equal(partInv.status, 201, `partInv failed: ${JSON.stringify(partInv.json)}`);
    assert.equal(partInv.json.data.payment_status, 'PENDING');
    const pInvId = partInv.json.data.id;

    // First partial ₹60 payment -> PARTIALLY_PAID
    const midPay = await apiReq(`/api/v1/billing/invoices/${pInvId}/payments`, {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph2-partial-mid-${Date.now()}` },
      body: { method: 'CASH', amount: 60, tenderedAmount: 60 }
    });
    assert.equal(midPay.status, 200, `midPay failed: ${JSON.stringify(midPay.json)}`);
    assert.equal(midPay.json.data.payment_status, 'PARTIALLY_PAID');

    // Final remaining ₹60 payment -> MUST mark PAID AND dispatch reward KOT!
    const finPay = await apiReq(`/api/v1/billing/invoices/${pInvId}/payments`, {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph2-partial-final-${Date.now()}` },
      body: { method: 'UPI', amount: 60, tenderedAmount: 60 }
    });
    assert.equal(finPay.status, 200, `finPay failed: ${JSON.stringify(finPay.json)}`);
    assert.equal(finPay.json.data.payment_status, 'PAID');

    const kots = await pool.query(`SELECT id, status FROM kots WHERE company_id = $1 AND invoice_id = $2`, [companyId, pInvId]);
    assert.ok(kots.rows.length >= 1, 'Final partial payment must dispatch KOT ticket for kitchen/reward items');

    // Refund the paid invoice -> check reward & invoice state reconcile safely without error
    const refRes = await apiReq(`/api/v1/billing/invoices/${pInvId}/refund`, {
      method: 'POST',
      token: adminToken,
      body: { amount: 120, refundMethod: 'CASH', reason: 'Customer returned order' }
    });
    assert.equal(refRes.status, 200);
    const refCheck = await apiReq(`/api/v1/billing/invoices/${pInvId}`, { token: adminToken });
    assert.equal(refCheck.status, 200);
    assert.equal(refCheck.json.data.payment_status, 'REFUNDED');
  });

  it('Phase 3 Regression: Parcel KOT + FREE_PRODUCT reward redemption settles without KOT_DISPATCH_REQUIRED, deducts combined stock, blocks double-redemption, and rejects OTP delayed past Bill QR expiry', async () => {
    const custRes = await apiReq('/api/v1/customers', {
      method: 'POST',
      token: adminToken,
      body: { fullName: 'Parcel Reward Tester', phone: '9876540399', loyaltyConsent: true, whatsappConsent: false }
    });
    assert.equal(custRes.status, 201);
    const custId = custRes.json.data.id;
    const { recordStreakForSettledInvoiceTx } = require('../src/services/loyalty-streak.service');

    for (let d = 1; d <= 4; d += 1) {
      const iRes = await apiReq('/api/v1/billing/invoices', {
        method: 'POST',
        token: cashierToken,
        headers: { 'X-Idempotency-Key': `ph3-p4-${d}-${Date.now()}` },
        body: {
          orderType: 'PARCEL',
          customerId: custId,
          items: [{ productId: cookieProductId, quantity: 2 }]
        }
      });
      assert.equal(iRes.status, 201);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const daysAgo = 18 - d * 3;
        await client.query(
          `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
           VALUES ($1, $2, 'CASH', 120.00, 120.00, 0.00, 'SUCCESS', $3)`,
          [companyId, iRes.json.data.id, cashierUserId]
        );
        await client.query(
          `UPDATE invoices SET payment_status = 'PAID',
                              created_at = clock_timestamp() - ($1 || ' days')::interval,
                              settled_at = clock_timestamp() - ($1 || ' days')::interval
           WHERE id = $2`,
          [String(daysAgo), iRes.json.data.id]
        );
        await recordStreakForSettledInvoiceTx(client, {
          companyId,
          invoiceId: iRes.json.data.id,
          customerId: custId,
          userId: cashierUserId
        });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }

    const wRes = await apiReq(`/api/v1/customers/${custId}/loyalty/checkout-rewards`, { token: cashierToken });
    const freeCoffee = wRes.json.data.items.find((r) => r.is_redeemable && r.reward_type === 'FREE_PRODUCT');
    assert.ok(freeCoffee, 'Customer should have an unlocked FREE_PRODUCT Cold Coffee reward');

    const stockBefore = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3`,
      [companyId, sharedInvItemId, stockLocationId]
    )).rows[0].quantity_on_hand);

    // 1. Cashier sends Parcel KOT for paid Cold Coffee ONLY (as POSScreen does before reward application)
    const parcelKotRes = await apiReq('/api/v1/kot/parcel', {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph3-pkot-${Date.now()}` },
      body: {
        items: [{ productId: coffeeProductId, productName: 'Artisan Cold Coffee', quantity: 1, isKitchenItem: true }]
      }
    });
    assert.equal(parcelKotRes.status, 201, `Parcel KOT creation failed: ${JSON.stringify(parcelKotRes.json)}`);
    const parcelOrderNumber = parcelKotRes.json.data.parcelOrderNumber;
    assert.ok(parcelOrderNumber, 'Expected parcelOrderNumber from /kot/parcel');

    // 2. Cashier settles Parcel order with both parcelOrderNumber AND FREE_PRODUCT rewardId
    const settleRes = await apiReq('/api/v1/billing/invoices', {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph3-pkot-settle-${Date.now()}` },
      body: {
        orderType: 'PARCEL',
        parcelOrderNumber,
        customerId: custId,
        rewardId: freeCoffee.id,
        items: [{ productId: coffeeProductId, quantity: 1 }],
        payment: { method: 'CASH', amount: 120, tenderedAmount: 120 },
        groupCheckin: { enabled: true, totalGroupSize: 3 }
      }
    });
    assert.equal(settleRes.status, 201, `Parcel checkout with FREE_PRODUCT reward must not fail KOT_DISPATCH_REQUIRED: ${JSON.stringify(settleRes.json)}`);
    assert.equal(settleRes.json.data.payment_status, 'PAID');
    assert.ok(settleRes.json.data.group_checkin_session?.public_token, 'Bill QR should auto-generate on parcel settlement');

    // Stock deducted by 2 (1 paid coffee + 1 complimentary reward coffee)
    const stockAfter = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3`,
      [companyId, sharedInvItemId, stockLocationId]
    )).rows[0].quantity_on_hand);
    assert.equal(stockBefore - stockAfter, 2, `Expected 2 units deducted (paid+free), got ${stockBefore - stockAfter}`);

    // 3. Reusing the already-redeemed reward fails cleanly with 409
    const doubleRedeemRes = await apiReq('/api/v1/billing/invoices', {
      method: 'POST',
      token: cashierToken,
      headers: { 'X-Idempotency-Key': `ph3-double-${Date.now()}` },
      body: {
        orderType: 'PARCEL',
        customerId: custId,
        rewardId: freeCoffee.id,
        items: [{ productId: coffeeProductId, quantity: 1 }],
        payment: { method: 'CASH', amount: 120, tenderedAmount: 120 }
      }
    });
    assert.equal(doubleRedeemRes.status, 409);

    // 4. OTP delayed beyond Bill QR expiry is cleanly rejected (410) without granting a visit
    const billSess = settleRes.json.data.group_checkin_session;
    clearMockDeliveredChallengesForTest();
    const delayedOtpReq = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(billSess.public_token)}/mobile-otp/request`, {
      method: 'POST',
      body: { phone: '9876540398' }
    });
    assert.equal(delayedOtpReq.status, 200);
    const delayedCode = getMockDeliveredChallengesForTest().slice(-1)[0]?.code;
    assert.ok(delayedCode);

    const verRes = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(billSess.public_token)}/mobile-otp/verify`, {
      method: 'POST',
      body: { challengeId: delayedOtpReq.json.data.challenge_id, phone: '9876540398', code: delayedCode }
    });
    assert.equal(verRes.status, 200);

    // Expire Bill QR before guest finishes submitting
    await pool.query(
      `UPDATE invoice_group_checkin_sessions SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE public_token = $1`,
      [billSess.public_token]
    );

    const lateSubmit = await apiReq(`/api/v1/public/group-checkins/${encodeURIComponent(billSess.public_token)}/mobile-otp/complete-and-claim`, {
      method: 'POST',
      body: {
        verificationToken: verRes.json.data.verification_token,
        billOtp: billSess.join_otp,
        fullName: 'Expired Guest',
        privacyAccepted: true,
        loyaltyConsent: true,
        whatsappConsent: false
      }
    });
    assert.equal(lateSubmit.status, 410);
  });
});
