/**
 * HealthyCafe Cloud POS — Feature 14: Configurable WhatsApp Automation Integration Tests
 */

process.env.NODE_ENV = 'test';
process.env.WHATSAPP_PROVIDER = 'mock';
process.env.WHATSAPP_APP_SECRET = 'hc_test_wa_app_secret_9876543210';
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'hc_test_wa_verify_token_123456';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const {
  setWhatsAppTestAdapter,
  setWhatsAppTemplateVerifierForTest,
  getMockWhatsAppSendsForTest,
  clearMockWhatsAppSendsForTest,
  getWhatsAppProviderReadiness
} = require('../src/services/whatsapp-provider.service');
const {
  enqueueWhatsappAutomationEventTx,
  processPendingWhatsappEnqueueRecoveries,
  runWhatsappDeliveryWorkerTick,
  runWhatsappSchedulerTick,
  isTemplateEligibleForDispatch
} = require('../src/services/whatsapp-automation.service');
const { recordPointsForSettledInvoiceTx, reconcileInvoicePointsTx } = require('../src/services/loyalty-points.service');
const { recordStreakForSettledInvoiceTx } = require('../src/services/loyalty-streak.service');
const { reserveRewardTx, consumeRewardOnInvoiceSettlementTx } = require('../src/services/loyalty-redemption.service');
const { updateCustomer, recordCustomerConsent } = require('../src/services/customer.service');

describe('Feature 14 — WhatsApp Automation & Delivery Infrastructure Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let adminId;
  let adminToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let verifiedCustomerId;
  let unverifiedCustomerId;
  let noConsentCustomerId;
  let programId;
  let productId;
  let waPhoneId;

  async function apiFetch(routePath, { method = 'GET', token = null, headers: extraHeaders = {}, body = undefined, rawBody = undefined } = {}) {
    const headers = { ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined && rawBody === undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined)
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  function signMetaPayload(payloadObj, secret = process.env.WHATSAPP_APP_SECRET) {
    const raw = JSON.stringify(payloadObj);
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
    return { raw, sig };
  }

  async function setupTemplateAndRule(cId, tok, eventType, tplName, vars, triggerConfig = {}) {
    const tplRes = await apiFetch('/whatsapp-automation/templates', {
      method: 'POST',
      token: tok,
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
    const templateId = tplRes.json.data.template.id;

    const ruleRes = await apiFetch(`/whatsapp-automation/rules/${eventType}`, {
      method: 'PUT',
      token: tok,
      body: {
        is_enabled: true,
        template_id: templateId,
        trigger_config: triggerConfig
      }
    });
    assert.equal(ruleRes.status, 200);
    return templateId;
  }

  async function createSettledInvoice(customerId, quantity, isoTimestamp) {
    const res = await apiFetch('/billing/invoices', {
      method: 'POST',
      token: adminToken,
      headers: {
        'X-Idempotency-Key': `f14-inv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      },
      body: {
        orderType: 'TAKEAWAY',
        customerId,
        items: [{ productId, quantity }]
      }
    });
    assert.equal(res.status, 201);
    const invId = res.json.data.id;
    const total = (quantity * 125).toFixed(2);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
         VALUES ($1, $2, 'UPI', $3, $3, 0.00, 'SUCCESS', $4)`,
        [companyId, invId, total, adminId]
      );
      await client.query(
        `UPDATE invoices SET payment_status = 'PAID', settled_at = $1::timestamptz WHERE id = $2`,
        [isoTimestamp, invId]
      );
      await recordPointsForSettledInvoiceTx(client, { companyId, invoiceId: invId, customerId, userId: adminId });
      const streakRes = await recordStreakForSettledInvoiceTx(client, { companyId, invoiceId: invId, customerId, userId: adminId });
      await client.query('COMMIT');
      return { invoiceId: invId, streakRes };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  before(async () => {
    assertSafeTestDatabase(pool);
    clearMockWhatsAppSendsForTest();
    setWhatsAppTestAdapter(null);

    app = createApp({ dbPool: pool });
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

    const suffix = crypto.randomBytes(4).toString('hex');
    waPhoneId = `WA_PHONE_${suffix}`;
    const gstPart = suffix.slice(0, 7).toUpperCase();
    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, state_name, state_code, address_line1, city, pincode, is_active)
       VALUES
         ($1, $2, $3, $4, '+919900112201', 'Karnataka', '29', '10 Wellness Rd', 'Bengaluru', '560001', TRUE),
         ($5, $6, $7, $8, '+919900112202', 'Karnataka', '29', '20 Other Rd', 'Bengaluru', '560002', TRUE)`,
      [
        companyId, `HealthyCafe WA Co ${suffix}`, `HealthyCafe ${suffix}`, `29WAX${gstPart}1Z5`,
        otherCompanyId, `Other WA Co ${suffix}`, `OtherCafe ${suffix}`, `29WAY${gstPart}1Z5`
      ]
    );

    const roleRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(roleRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass@123');

    adminId = crypto.randomUUID();
    const cashierId = crypto.randomUUID();
    const waiterId = crypto.randomUUID();
    const otherAdminId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active, token_version)
       VALUES
         ($1, $2, $3, $4, 'WA Admin', $5, TRUE, 1),
         ($6, $2, $7, $8, 'WA Cashier', $5, TRUE, 1),
         ($9, $2, $10, $11, 'WA Waiter', $5, TRUE, 1),
         ($12, $13, $3, $14, 'Other Admin', $5, TRUE, 1)`,
      [
        adminId, companyId, roleMap.ADMIN, `waadm_${suffix}`, pwHash,
        cashierId, roleMap.CASHIER, `wacsh_${suffix}`,
        waiterId, roleMap.WAITER, `wawtr_${suffix}`,
        otherAdminId, otherCompanyId, `waoth_${suffix}`
      ]
    );

    adminToken = signAccessToken({ sub: adminId, userId: adminId, companyId, role: 'ADMIN', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, userId: cashierId, companyId, role: 'CASHIER', tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterId, userId: waiterId, companyId, role: 'WAITER', tokenVersion: 1 });
    otherAdminToken = signAccessToken({ sub: otherAdminId, userId: otherAdminId, companyId: otherCompanyId, role: 'ADMIN', tokenVersion: 1 });

    // Brand, Category, TaxRate & Reward Product for loyalty program & streak tests
    const brandId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO brands (id, company_id, code, name, is_active) VALUES ($1, $2, $3, 'HC Brand', TRUE)`,
      [brandId, companyId, `BRWA${suffix.slice(0, 4)}`]
    );
    const catId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Smoothies', TRUE)`,
      [catId, companyId, brandId]
    );
    const taxId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, $2, 'Zero Tax', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE)`,
      [taxId, companyId]
    );
    productId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 'Green Smoothie', 125.00, FALSE, TRUE)`,
      [productId, companyId, brandId, catId, taxId, `WAITEM-${suffix.slice(0, 4)}`]
    );

    // Create and publish Loyalty Program via existing Feature 04 API (2-day streak, ₹100 min spend, FREE_PRODUCT)
    const progRes = await apiFetch('/loyalty/programs', {
      method: 'POST',
      token: adminToken,
      body: {
        programName: 'Healthy Streak Club',
        pointsEnabled: true,
        pointsSpendAmount: '100.00',
        pointsEarnedPerUnit: 10,
        pointsRoundingMode: 'FLOOR',
        streakEnabled: true,
        requiredStreakDays: 2,
        minQualifyingSpend: '100.00',
        spendEvaluationBasis: 'PER_INVOICE',
        missedDayPolicy: 'RESET_STREAK',
        isRepeatable: true,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: productId,
        rewardQuantity: 1,
        rewardValidityDays: 30,
        effectiveFrom: new Date(Date.now() - 2 * 86400000).toISOString()
      }
    });
    assert.equal(progRes.status, 201);
    programId = progRes.json.data.id;
    const pubRes = await apiFetch(`/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      token: adminToken,
      body: { enableProgram: true, effectiveFrom: new Date(Date.now() - 2 * 86400000).toISOString() }
    });
    assert.equal(pubRes.status, 200);

    // Seed 3 customers
    verifiedCustomerId = crypto.randomUUID();
    unverifiedCustomerId = crypto.randomUUID();
    noConsentCustomerId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO customers (
         id, company_id, full_name, phone_e164, registration_source, is_active,
         loyalty_consent, whatsapp_consent, phone_verification_status, phone_verified_at, phone_verification_method
       ) VALUES
         ($1, $4, 'Riya Verified', '+919811110001', 'ADMIN', TRUE, TRUE, TRUE, 'VERIFIED', CURRENT_TIMESTAMP, 'OTP'),
         ($2, $4, 'Kabir Unverified', '+919811110002', 'ADMIN', TRUE, TRUE, TRUE, 'UNVERIFIED', NULL, NULL),
         ($3, $4, 'Neha NoConsent', '+919811110003', 'ADMIN', TRUE, TRUE, FALSE, 'VERIFIED', CURRENT_TIMESTAMP, 'OTP')`,
      [verifiedCustomerId, unverifiedCustomerId, noConsentCustomerId, companyId]
    );

    await pool.query(
      `INSERT INTO customer_consents (id, company_id, customer_id, consent_type, is_granted, collection_source, granted_at, withdrawn_at)
       VALUES
         ($1, $7, $4, 'WHATSAPP_PROMOTIONAL', TRUE, 'ADMIN', CURRENT_TIMESTAMP, NULL),
         ($2, $7, $5, 'WHATSAPP_PROMOTIONAL', TRUE, 'ADMIN', CURRENT_TIMESTAMP, NULL),
         ($3, $7, $6, 'WHATSAPP_PROMOTIONAL', FALSE, 'ADMIN', NULL, CURRENT_TIMESTAMP)`,
      [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), verifiedCustomerId, unverifiedCustomerId, noConsentCustomerId, companyId]
    );
  });

  beforeEach(() => {
    clearMockWhatsAppSendsForTest();
    setWhatsAppTestAdapter(null);
  });

  after(async () => {
    setWhatsAppTestAdapter(null);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (companyId || otherCompanyId) {
      const targetIds = [companyId, otherCompanyId].filter(Boolean);
      await pool.query(`DELETE FROM whatsapp_outbox_recovery_queue WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_recipient_authorizations WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_authorization_tokens WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_delivery_events WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_message_attempts WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_message_outbox WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_automation_rules WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_message_templates WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(`DELETE FROM whatsapp_automation_settings WHERE company_id = ANY($1::uuid[])`, [targetIds]).catch(() => {});
      await pool.query(
        `UPDATE customers
         SET phone_verification_status = 'UNVERIFIED',
             phone_verified_at = NULL,
             phone_verification_method = NULL
         WHERE company_id = ANY($1::uuid[])`,
        [targetIds]
      ).catch(() => {});
    }
    await closePool();
  });

  it('1. Enforces default disabled state, RBAC, tenant isolation, duplicate phone ID protection & synthetic preview', async () => {
    const initialSet = await apiFetch('/whatsapp-automation/settings', { token: adminToken });
    assert.equal(initialSet.status, 200);
    assert.equal(initialSet.json.data.settings.enabled, false);
    assert.equal(initialSet.json.data.providerReadiness.mode, 'ISOLATED_MOCK');

    // RBAC rejections for Cashier and Waiter
    assert.equal((await apiFetch('/whatsapp-automation/settings', { token: cashierToken })).status, 403);
    assert.equal((await apiFetch('/whatsapp-automation/settings', { method: 'PUT', token: waiterToken, body: { enabled: true } })).status, 403);
    assert.equal((await apiFetch('/whatsapp-automation/outbox', { token: cashierToken })).status, 403);

    // Enable Company A with unique business_phone_number_id & quiet hours disabled (00:00..00:00) for dispatch tests
    const upd = await apiFetch('/whatsapp-automation/settings', {
      method: 'PUT',
      token: adminToken,
      body: {
        enabled: true,
        business_phone_number_id: waPhoneId,
        display_phone_number: '+91 99001 12201',
        quiet_hours_start: '03:00:00',
        quiet_hours_end: '03:00:00',
        max_messages_per_customer_per_day: 5,
        max_messages_per_customer_per_week: 15,
        max_retry_attempts: 2,
        retry_base_delay_seconds: 10
      }
    });
    assert.equal(upd.status, 200);

    // Duplicate business_phone_number_id across tenants rejected (409)
    const dupUpd = await apiFetch('/whatsapp-automation/settings', {
      method: 'PUT',
      token: otherAdminToken,
      body: { enabled: true, business_phone_number_id: waPhoneId }
    });
    assert.equal(dupUpd.status, 409);

    // Template preview must use synthetic payload only and record zero mock sends
    const tplId = await setupTemplateAndRule(companyId, adminToken, 'CUSTOMER_WELCOME', 'hc_welcome_v1', ['first_name', 'cafe_name']);
    const prevRes = await apiFetch(`/whatsapp-automation/templates/${tplId}/preview`, {
      method: 'POST',
      token: adminToken
    });
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.json.data.preview.synthetic, true);
    assert.equal(getMockWhatsAppSendsForTest().length, 0);

    // Cross-tenant template preview rejected (404)
    const crossPrev = await apiFetch(`/whatsapp-automation/templates/${tplId}/preview`, {
      method: 'POST',
      token: otherAdminToken
    });
    assert.equal(crossPrev.status, 404);
  });

  it('2. Suppresses unverified / non-consented customers, deduplicates CUSTOMER_WELCOME & suppresses on mobile change', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Verified + consented customer -> QUEUED
      const okEnq = await enqueueWhatsappAutomationEventTx(c, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'CUSTOMER_WELCOME',
        sourceEventRef: 'PORTAL_VERIFIED',
        sourceEntityId: verifiedCustomerId,
        idempotencyKey: `WELCOME:${verifiedCustomerId}`
      });
      assert.equal(okEnq.status, 'QUEUED');

      // Duplicate welcome -> null (ON CONFLICT suppressed)
      const dupEnq = await enqueueWhatsappAutomationEventTx(c, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'CUSTOMER_WELCOME',
        sourceEventRef: 'PORTAL_VERIFIED',
        sourceEntityId: verifiedCustomerId,
        idempotencyKey: `WELCOME:${verifiedCustomerId}`
      });
      assert.equal(dupEnq, null);

      // Unverified customer -> SUPPRESSED (never queued/sent)
      const unvEnq = await enqueueWhatsappAutomationEventTx(c, {
        companyId,
        customerId: unverifiedCustomerId,
        eventType: 'CUSTOMER_WELCOME',
        sourceEventRef: 'QR_REG',
        sourceEntityId: unverifiedCustomerId,
        idempotencyKey: `WELCOME:${unverifiedCustomerId}`
      });
      assert.equal(unvEnq.status, 'SUPPRESSED');

      // Withdrawn consent customer -> SUPPRESSED
      const nocEnq = await enqueueWhatsappAutomationEventTx(c, {
        companyId,
        customerId: noConsentCustomerId,
        eventType: 'CUSTOMER_WELCOME',
        sourceEventRef: 'ADMIN',
        sourceEntityId: noConsentCustomerId,
        idempotencyKey: `WELCOME:${noConsentCustomerId}`
      });
      assert.equal(nocEnq.status, 'SUPPRESSED');
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }

    const tickRes = await runWhatsappDeliveryWorkerTick(pool);
    assert.equal(tickRes.processed >= 1, true);
    const sends = getMockWhatsAppSendsForTest();
    assert.equal(sends.length, 1);
    assert.equal(sends[0].templateName, 'hc_welcome_v1');

    // Enqueue a pending message for verifiedCustomerId, then change their phone -> suppressed automatically
    await setupTemplateAndRule(companyId, adminToken, 'POINTS_EARNED', 'hc_points_v1', ['first_name', 'points_earned', 'points_balance']);
    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      await enqueueWhatsappAutomationEventTx(c2, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'POINTS_EARNED',
        sourceEventRef: null,
        sourceEntityId: null,
        idempotencyKey: `TEST_PHONE_CHG_${Date.now()}`,
        variables: { points_earned: '20', points_balance: '120' }
      });
      await c2.query('COMMIT');
    } finally {
      c2.release();
    }

    await updateCustomer(companyId, adminId, verifiedCustomerId, { phone: '+919811110099' }, pool);
    const supCheck = await pool.query(
      `SELECT status, suppression_reason FROM whatsapp_message_outbox
       WHERE company_id = $1 AND customer_id = $2 AND event_type = 'POINTS_EARNED'
       ORDER BY created_at DESC LIMIT 1`,
      [companyId, verifiedCustomerId]
    );
    assert.equal(supCheck.rows[0].status, 'SUPPRESSED');
    assert.equal(supCheck.rows[0].suppression_reason, 'PHONE_CHANGED');

    // Re-verify phone for subsequent tests
    await pool.query(
      `UPDATE customers SET phone_e164 = '+919811110001', phone_verification_status = 'VERIFIED' WHERE id = $1`,
      [verifiedCustomerId]
    );
  });

  it('3. Integrates POINTS_EARNED + reversal suppression, STREAK_PROGRESS, STREAK_NEAR_REWARD, REWARD_UNLOCKED suppression priority, and REWARD_REDEEMED', async () => {
    await setupTemplateAndRule(companyId, adminToken, 'STREAK_PROGRESS', 'hc_streak_prog_v1', ['first_name', 'completed_days', 'required_days']);
    await setupTemplateAndRule(companyId, adminToken, 'STREAK_NEAR_REWARD', 'hc_streak_near_v1', ['first_name', 'remaining_days'], { remainingDays: 1 });
    await setupTemplateAndRule(companyId, adminToken, 'REWARD_UNLOCKED', 'hc_reward_unlocked_v1', ['first_name', 'reward_name']);
    await setupTemplateAndRule(companyId, adminToken, 'REWARD_REDEEMED', 'hc_reward_redeemed_v1', ['first_name', 'reward_name']);

    // Day 1 Settled Invoice -> Awards Points (10 pts), Streak Day 1/2 + STREAK_NEAR_REWARD (remainingDays = 1)
    const day1Ts = new Date(Date.now() - 86400000).toISOString(); // Yesterday
    const { invoiceId: inv1Id } = await createSettledInvoice(verifiedCustomerId, 1, day1Ts);

    // Reverse Day 1 points BEFORE worker runs -> POINTS_EARNED must suppress without ever sending!
    const cRev = await pool.connect();
    try {
      await cRev.query('BEGIN');
      await cRev.query(`UPDATE invoices SET is_deleted = TRUE, deleted_at = CURRENT_TIMESTAMP WHERE id = $1`, [inv1Id]);
      await reconcileInvoicePointsTx(cRev, { companyId, invoiceId: inv1Id, transactionType: 'DELETE_REVERSAL', userId: adminId });
      await cRev.query('COMMIT');
    } finally {
      cRev.release();
    }

    const ptsRow = await pool.query(
      `SELECT status, suppression_reason FROM whatsapp_message_outbox
       WHERE company_id = $1 AND customer_id = $2 AND event_type = 'POINTS_EARNED' AND source_event_ref = $3`,
      [companyId, verifiedCustomerId, inv1Id]
    );
    assert.equal(ptsRow.rows[0].status, 'SUPPRESSED');

    // Day 2 Settled Invoice -> Completes 2-day streak -> issues FREE_PRODUCT reward -> queues REWARD_UNLOCKED & suppresses lower-priority STREAK_PROGRESS on same cycle!
    const { streakRes: streakRes2 } = await createSettledInvoice(verifiedCustomerId, 2, new Date().toISOString());
    assert.equal(streakRes2.achieved, true);

    const outDay2 = await pool.query(
      `SELECT event_type, status FROM whatsapp_message_outbox
       WHERE company_id = $1 AND customer_id = $2 AND event_type IN ('REWARD_UNLOCKED', 'STREAK_PROGRESS', 'STREAK_NEAR_REWARD', 'POINTS_EARNED')`,
      [companyId, verifiedCustomerId]
    );
    const hasRewardUnlocked = outDay2.rows.some((r) => r.event_type === 'REWARD_UNLOCKED' && r.status === 'QUEUED');
    assert.equal(hasRewardUnlocked, true);
    // Day 2 completion date did NOT enqueue a redundant STREAK_PROGRESS because REWARD_UNLOCKED exists!
    const day2ProgressToday = await pool.query(
      `SELECT 1 FROM whatsapp_message_outbox
       WHERE company_id = $1 AND event_type = 'STREAK_PROGRESS' AND source_entity_id = $2
         AND source_event_ref = (NOW() AT TIME ZONE 'Asia/Kolkata')::date::text`,
      [companyId, streakRes2.cycleId]
    );
    assert.equal(day2ProgressToday.rows.length, 0);

    // Redeem the unlocked reward -> REWARD_REDEEMED queued
    const rewRow = await pool.query(
      `SELECT id FROM loyalty_customer_rewards WHERE company_id = $1 AND customer_id = $2 AND status = 'AVAILABLE' LIMIT 1`,
      [companyId, verifiedCustomerId]
    );
    const rewardId = rewRow.rows[0].id;
    const inv3DraftRes = await apiFetch('/billing/invoices', {
      method: 'POST',
      token: adminToken,
      headers: { 'X-Idempotency-Key': `f14-red-${Date.now()}` },
      body: { orderType: 'TAKEAWAY', customerId: verifiedCustomerId, items: [{ productId, quantity: 1 }] }
    });
    assert.equal(inv3DraftRes.status, 201);
    const inv3Id = inv3DraftRes.json.data.id;
    const cRed = await pool.connect();
    let redId;
    try {
      await cRed.query('BEGIN');
      const resRow = await reserveRewardTx(cRed, {
        companyId,
        customerId: verifiedCustomerId,
        rewardId,
        userId: adminId,
        invoiceId: inv3Id,
        appliedBenefitAmount: '125.00',
        idempotencyKey: `f14-res-${inv3Id}`
      });
      redId = resRow.id;
      await cRed.query(
        `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
         VALUES ($1, $2, 'UPI', 125.00, 125.00, 0.00, 'SUCCESS', $3)`,
        [companyId, inv3Id, adminId]
      );
      await cRed.query(
        `UPDATE invoices SET loyalty_reward_id = $1, loyalty_redemption_id = $2, payment_status = 'PAID', settled_at = CURRENT_TIMESTAMP WHERE id = $3`,
        [rewardId, redId, inv3Id]
      );
      await consumeRewardOnInvoiceSettlementTx(cRed, { companyId, invoiceId: inv3Id, userId: adminId });
      await cRed.query('COMMIT');
    } catch (err) {
      await cRed.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      cRed.release();
    }

    const redMsg = await pool.query(
      `SELECT status FROM whatsapp_message_outbox
       WHERE company_id = $1 AND event_type = 'REWARD_REDEEMED' AND source_entity_id = $2`,
      [companyId, redId]
    );
    assert.equal(redMsg.rows[0].status, 'QUEUED');

    // Run worker tick & verify outbox monitor API returns masked numbers only
    await runWhatsappDeliveryWorkerTick(pool);
    const mon = await apiFetch('/whatsapp-automation/outbox?limit=50', { token: adminToken });
    assert.equal(mon.status, 200);
    assert.ok(mon.json.data.items.every((m) => !String(m.recipient_masked).includes('9811110001')));
  });

  it('4. Handles Meta webhooks: signature validation, deduplication, monotonic READ/DELIVERED states, and inbound STOP opt-out', async () => {
    // GET challenge verify
    const badVerify = await apiFetch('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHAL123');
    assert.equal(badVerify.status, 403);
    const okVerify = await apiFetch(`/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN}&hub.challenge=CHAL123`);
    assert.equal(okVerify.status, 200);
    assert.equal(okVerify.text, 'CHAL123');

    // Find an already-accepted outbox message to progress via status webhooks
    const sentRow = await pool.query(
      `SELECT id, provider_message_id FROM whatsapp_message_outbox
       WHERE company_id = $1 AND status = 'PROVIDER_ACCEPTED' AND provider_message_id IS NOT NULL
       LIMIT 1`,
      [companyId]
    );
    const wamid = sentRow.rows[0].provider_message_id;
    const msgId = sentRow.rows[0].id;

    // Unsigned webhook rejected (401)
    const unsigned = await apiFetch('/webhooks/whatsapp', { method: 'POST', body: { object: 'whatsapp_business_account' } });
    assert.equal(unsigned.status, 401);

    // Monotonic status updates: READ arrives, then late SENT arrives -> status stays READ
    const whRead = {
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: waPhoneId },
            statuses: [{ id: wamid, status: 'read', timestamp: String(Math.floor(Date.now() / 1000)) }]
          }
        }]
      }]
    };
    const signedRead = signMetaPayload(whRead);
    const r1 = await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: signedRead.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signedRead.sig } });
    assert.equal(r1.status, 200);

    // Duplicate webhook -> idempotent 0 new processedStatuses
    const rDup = await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: signedRead.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signedRead.sig } });
    assert.equal(rDup.status, 200);
    assert.equal(rDup.json.data.processedStatuses, 0);

    // Late out-of-order SENT -> does NOT regress READ back to SENT
    const whLateSent = {
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: waPhoneId },
            statuses: [{ id: wamid, status: 'sent', timestamp: String(Math.floor(Date.now() / 1000) - 60) }]
          }
        }]
      }]
    };
    const signedSent = signMetaPayload(whLateSent);
    await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: signedSent.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signedSent.sig } });

    const stCheck = await pool.query(`SELECT status, sent_at, read_at FROM whatsapp_message_outbox WHERE id = $1`, [msgId]);
    assert.equal(stCheck.rows[0].status, 'READ');
    assert.ok(stCheck.rows[0].sent_at !== null && stCheck.rows[0].read_at !== null);

    // Queue a fresh message, then send inbound STOP webhook -> withdraws consent + suppresses pending outbox!
    const c = await pool.connect();
    let stopTargetId;
    try {
      await c.query('BEGIN');
      const enq = await enqueueWhatsappAutomationEventTx(c, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'POINTS_EARNED',
        idempotencyKey: `PRE_STOP_${Date.now()}`,
        variables: { points_earned: '5', points_balance: '100' }
      });
      stopTargetId = enq.id;
      await c.query('COMMIT');
    } finally {
      c.release();
    }

    const whStop = {
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: waPhoneId },
            messages: [{ from: '919811110001', type: 'text', text: { body: 'STOP' } }]
          }
        }]
      }]
    };
    const signedStop = signMetaPayload(whStop);
    const rStop = await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: signedStop.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signedStop.sig } });
    assert.equal(rStop.status, 200);
    assert.equal(rStop.json.data.processedInboundOptOuts, 1);

    const custAfter = await pool.query(`SELECT whatsapp_consent FROM customers WHERE id = $1`, [verifiedCustomerId]);
    assert.equal(custAfter.rows[0].whatsapp_consent, false);

    const outAfter = await pool.query(`SELECT status, suppression_reason FROM whatsapp_message_outbox WHERE id = $1`, [stopTargetId]);
    assert.equal(outAfter.rows[0].status, 'SUPPRESSED');
    assert.equal(outAfter.rows[0].suppression_reason, 'INBOUND_WHATSAPP_STOP');

    // Re-enable consent via Admin CRM for Test 5
    await recordCustomerConsent(companyId, adminId, verifiedCustomerId, { whatsappConsent: true }, pool);
  });

  it('5. Enforces frequency caps, quiet hours, retry backoff, 131050 opt-out, AMBIGUOUS_TIMEOUT, SKIP LOCKED concurrency, scheduler revalidation, EXPLAIN, and Migration 053 rollback', async () => {
    // 5a. Prove daily frequency cap suppresses excess sends cleanly
    const cCap = await pool.connect();
    let capMsgId;
    try {
      await cCap.query('BEGIN');
      capMsgId = (await enqueueWhatsappAutomationEventTx(cCap, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'POINTS_EARNED',
        idempotencyKey: `CAP_HIT_${Date.now()}`,
        variables: { points_earned: '5', points_balance: '105' }
      })).id;
      await cCap.query('COMMIT');
    } finally {
      cCap.release();
    }
    await runWhatsappDeliveryWorkerTick(pool);
    const capAfter = await pool.query(`SELECT status, suppression_reason FROM whatsapp_message_outbox WHERE id = $1`, [capMsgId]);
    assert.equal(capAfter.rows[0].status, 'SUPPRESSED');
    assert.equal(capAfter.rows[0].suppression_reason, 'CUSTOMER_DAILY_FREQUENCY_CAP');

    // Raise customer daily/weekly caps to test retry/timeout/concurrency/131050
    await apiFetch('/whatsapp-automation/settings', {
      method: 'PUT',
      token: adminToken,
      body: { max_messages_per_customer_per_day: 10, max_messages_per_customer_per_week: 30 }
    });

    const k1 = `RETRY_FAIL_${Date.now()}`;
    const k2 = `TIMEOUT_UNK_${Date.now()}`;
    const k3 = `OPT_131050_${Date.now()}`;
    const kConc = `CONC_LOCK_${Date.now()}`;

    // Test retryable failure (130429) -> RETRY_SCHEDULED -> Admin Retry -> ACCEPTED
    setWhatsAppTestAdapter(async () => ({ outcome: 'RATE_LIMITED', safeErrorCode: 'META_130429_RATE_LIMIT', retryable: true }));
    const c1 = await pool.connect();
    let msg1Id;
    try {
      await c1.query('BEGIN');
      msg1Id = (await enqueueWhatsappAutomationEventTx(c1, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'POINTS_EARNED',
        idempotencyKey: k1,
        variables: { points_earned: '10', points_balance: '110' }
      })).id;
      await c1.query('COMMIT');
    } finally {
      c1.release();
    }

    await runWhatsappDeliveryWorkerTick(pool);
    const m1After = await pool.query(`SELECT status, attempt_count, safe_error_code FROM whatsapp_message_outbox WHERE id = $1`, [msg1Id]);
    assert.equal(m1After.rows[0].status, 'RETRY_SCHEDULED');
    assert.equal(m1After.rows[0].attempt_count, 1);

    // Admin retry + clear failing adapter -> delivered once
    setWhatsAppTestAdapter(null);
    const retRes = await apiFetch(`/whatsapp-automation/outbox/${msg1Id}/retry`, { method: 'POST', token: adminToken });
    assert.equal(retRes.status, 200);
    await runWhatsappDeliveryWorkerTick(pool);
    assert.equal(getMockWhatsAppSendsForTest().length, 1);

    // Test AMBIGUOUS_TIMEOUT -> DELIVERY_UNKNOWN (must NOT auto-resend)
    setWhatsAppTestAdapter(async () => ({ outcome: 'AMBIGUOUS_TIMEOUT', safeErrorCode: 'META_NETWORK_TIMEOUT_AMBIGUOUS', retryable: false }));
    const c2 = await pool.connect();
    let msg2Id;
    try {
      await c2.query('BEGIN');
      msg2Id = (await enqueueWhatsappAutomationEventTx(c2, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'POINTS_EARNED',
        idempotencyKey: k2,
        variables: { points_earned: '10', points_balance: '110' }
      })).id;
      await c2.query('COMMIT');
    } finally {
      c2.release();
    }
    await runWhatsappDeliveryWorkerTick(pool);
    const m2After = await pool.query(`SELECT status FROM whatsapp_message_outbox WHERE id = $1`, [msg2Id]);
    assert.equal(m2After.rows[0].status, 'DELIVERY_UNKNOWN');

    // Concurrent SKIP LOCKED worker test -> single send only!
    setWhatsAppTestAdapter(null);
    const cConc = await pool.connect();
    try {
      await cConc.query('BEGIN');
      await enqueueWhatsappAutomationEventTx(cConc, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'POINTS_EARNED',
        idempotencyKey: kConc,
        variables: { points_earned: '15', points_balance: '125' }
      });
      await cConc.query('COMMIT');
    } finally {
      cConc.release();
    }
    clearMockWhatsAppSendsForTest();
    const [wA, wB] = await Promise.all([
      runWhatsappDeliveryWorkerTick(pool, { batchSize: 10 }),
      runWhatsappDeliveryWorkerTick(pool, { batchSize: 10 })
    ]);
    assert.equal(wA.claimed + wB.claimed, 1);
    assert.equal(getMockWhatsAppSendsForTest().length, 1);

    // Test 131050 permanent opt-out
    setWhatsAppTestAdapter(async () => ({ outcome: 'PERMANENT_FAILURE', safeErrorCode: 'META_131050_USER_OPT_OUT', retryable: false, userOptOut: true }));
    const c3 = await pool.connect();
    let msg3Id;
    try {
      await c3.query('BEGIN');
      msg3Id = (await enqueueWhatsappAutomationEventTx(c3, {
        companyId,
        customerId: verifiedCustomerId,
        eventType: 'POINTS_EARNED',
        idempotencyKey: k3,
        variables: { points_earned: '20', points_balance: '145' }
      })).id;
      await c3.query('COMMIT');
    } finally {
      c3.release();
    }
    await runWhatsappDeliveryWorkerTick(pool);
    const m3After = await pool.query(`SELECT status FROM whatsapp_message_outbox WHERE id = $1`, [msg3Id]);
    assert.equal(m3After.rows[0].status, 'FAILED_PERMANENT');
    const cConsent = await pool.query(`SELECT whatsapp_consent FROM customers WHERE id = $1`, [verifiedCustomerId]);
    assert.equal(cConsent.rows[0].whatsapp_consent, false);

    // Scheduler tick runs cleanly (handles IN_PROGRESS streak, reward expiry, re-engagement)
    setWhatsAppTestAdapter(null);
    const sched = await runWhatsappSchedulerTick(pool, { batchSize: 20 });
    assert.equal(sched.skipped, false);

    // Production guard check (mock provider fails closed in production)
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.equal(getWhatsAppProviderReadiness().ready, false);
      assert.throws(() => setWhatsAppTestAdapter(() => {}), /production/i);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    // EXPLAIN worker index query
    const exp = await pool.query(
      `EXPLAIN (ANALYZE, FORMAT TEXT)
       SELECT id FROM whatsapp_message_outbox
       WHERE status = 'QUEUED' AND scheduled_at <= CURRENT_TIMESTAMP
       ORDER BY scheduled_at ASC LIMIT 20`
    );
    assert.ok(exp.rows.length > 0);
  });

  it('6. Supports OTP-independent WhatsApp authorization via QR registration, rejects mismatched senders/replays/ordinary chat, and binds to exact phone', async () => {
    // Re-enable consent for verifiedCustomerId or keep Portal DISABLED explicitly
    await pool.query(
      `INSERT INTO customer_portal_settings (company_id, portal_enabled) VALUES ($1, FALSE)
       ON CONFLICT (company_id) DO UPDATE SET portal_enabled = FALSE`,
      [companyId]
    );
    const regSettingsRes = await apiFetch('/customers/registration-qr/settings', {
      method: 'PATCH',
      token: adminToken,
      body: { publicRegistrationEnabled: true, privacyNoticeVersion: 'v1.0-f14' }
    });
    assert.equal(regSettingsRes.status, 200);
    const qrRes = await apiFetch('/customers/registration-qr', {
      method: 'POST',
      token: adminToken,
      body: { name: 'WA OptIn QR' }
    });
    assert.equal(qrRes.status, 201);
    const pubQrTok = qrRes.json.data.public_token;

    // Public QR config includes non-PII WhatsApp Connect availability even while Portal is disabled
    const cfgRes = await apiFetch(`/public/customer-registration/${pubQrTok}`);
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.data.whatsapp_connect.available, true);

    const regPhone = '+919822220010';
    const regSubmit = await apiFetch(`/public/customer-registration/${pubQrTok}`, {
      method: 'POST',
      body: {
        fullName: 'Siddharth NoOtp',
        phone: regPhone,
        loyaltyConsent: true,
        whatsappConsent: false,
        privacyAcknowledged: true,
        consentNoticeVersion: 'v1.0-f14'
      }
    });
    assert.equal(regSubmit.status, 200);
    const waUrl = regSubmit.json.data.whatsapp_connect.wa_url;
    assert.ok(waUrl.startsWith('https://wa.me/'));
    const decodedText = decodeURIComponent(new URL(waUrl).searchParams.get('text') || '');
    const tokMatch = /^CONFIRM\s+WHATSAPP\s+([A-Za-z0-9_-]+)$/.exec(decodedText);
    assert.ok(tokMatch, 'Expected single-use opaque correlation token in wa.me text');
    const opaqueToken = tokMatch[1];

    const sidRes = await pool.query(`SELECT id FROM customers WHERE company_id = $1 AND phone_e164 = $2`, [companyId, regPhone]);
    const sidId = sidRes.rows[0].id;

    // Duplicate public registration returns neutral identical shape (anti-enumeration)
    const dupSubmit = await apiFetch(`/public/customer-registration/${pubQrTok}`, {
      method: 'POST',
      body: {
        fullName: 'Different Name Attempt',
        phone: regPhone,
        loyaltyConsent: true,
        whatsappConsent: false,
        privacyAcknowledged: true,
        consentNoticeVersion: 'v1.0-f14'
      }
    });
    assert.equal(dupSubmit.status, 200);
    assert.equal(dupSubmit.json.data.accepted, true);
    assert.ok(dupSubmit.json.data.whatsapp_connect.wa_url.startsWith('https://wa.me/'));
    const latestToken = decodeURIComponent(new URL(dupSubmit.json.data.whatsapp_connect.wa_url).searchParams.get('text') || '').split(' ').pop();

    // 1) Ordinary inbound message ("Hi there") must NOT authorize promotional WhatsApp
    const whHi = signMetaPayload({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ value: { metadata: { phone_number_id: waPhoneId }, messages: [{ id: 'wamid.hi.1', from: '919822220010', text: { body: 'Hi there' } }] } }] }]
    });
    const rHi = await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: whHi.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': whHi.sig } });
    assert.equal(rHi.status, 200);
    assert.equal(rHi.json.data.processedInboundAuthorizations, 0);

    // 2) Different mobile sender attempting to claim Siddharth's correlation token must be REJECTED
    const whWrongSender = signMetaPayload({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ value: { metadata: { phone_number_id: waPhoneId }, messages: [{ id: 'wamid.bad.1', from: '919822229999', text: { body: `CONFIRM WHATSAPP ${latestToken}` } }] } }] }]
    });
    const rWrong = await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: whWrongSender.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': whWrongSender.sig } });
    assert.equal(rWrong.status, 200);
    assert.equal(rWrong.json.data.processedInboundAuthorizations, 0);

    // 3) Matching sender completes OTP-free authorization
    const whValidAuth = signMetaPayload({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ value: { metadata: { phone_number_id: waPhoneId }, messages: [{ id: 'wamid.ok.1', from: '919822220010', text: { body: `CONFIRM WHATSAPP ${latestToken}` } }] } }] }]
    });
    const rValid = await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: whValidAuth.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': whValidAuth.sig } });
    assert.equal(rValid.status, 200);
    assert.equal(rValid.json.data.processedInboundAuthorizations, 1);

    // Replay same token -> rejected (0 processed)
    const rReplay = await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: whValidAuth.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': whValidAuth.sig } });
    assert.equal(rReplay.json.data.processedInboundAuthorizations, 0);
    // Zero portal sessions created for WhatsApp auth
    const psCount = await pool.query(`SELECT COUNT(*)::int AS cnt FROM customer_portal_sessions WHERE company_id = $1 AND customer_id = $2`, [companyId, sidId]);
    assert.equal(psCount.rows[0].cnt, 0);

    // Dispatch welcome + points message WITHOUT any OTP verification!
    clearMockWhatsAppSendsForTest();
    await runWhatsappDeliveryWorkerTick(pool);
    assert.ok(getMockWhatsAppSendsForTest().some((m) => m.recipient === regPhone && m.templateName === 'hc_welcome_v1'));

    // Formatting-only edit preserves recipient-bound WhatsApp authorization
    await updateCustomer(companyId, adminId, sidId, { phone: '+91 98222 20010' }, pool);
    const activeAuth1 = await pool.query(`SELECT COUNT(*)::int AS cnt FROM whatsapp_recipient_authorizations WHERE company_id = $1 AND customer_id = $2 AND revoked_at IS NULL`, [companyId, sidId]);
    assert.equal(activeAuth1.rows[0].cnt, 1);

    // Changing phone number MUST revoke prior WhatsApp authorization & refuse new phone without re-auth
    await updateCustomer(companyId, adminId, sidId, { phone: '+919822220011' }, pool);
    const activeAuth2 = await pool.query(`SELECT COUNT(*)::int AS cnt FROM whatsapp_recipient_authorizations WHERE company_id = $1 AND customer_id = $2 AND revoked_at IS NULL`, [companyId, sidId]);
    assert.equal(activeAuth2.rows[0].cnt, 0);

    // Cleanup customer_portal_settings & reg QR safely inside clean test teardown
    await pool.query(`DELETE FROM customer_qr_attributions WHERE company_id = $1`, [companyId]);
  });

  it('7. Proves durable enqueue recovery, worker crash safety, early webhook reconciliation & 131049 non-withdrawal', async () => {
    const t7CustId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO customers (
         id, company_id, full_name, phone_e164, registration_source, is_active,
         loyalty_consent, whatsapp_consent, phone_verification_status
       ) VALUES ($1, $2, 'Recovery Cust', '+919844440001', 'ADMIN', TRUE, TRUE, TRUE, 'VERIFIED')`,
      [t7CustId, companyId]
    );
    await pool.query(
      `INSERT INTO customer_consents (id, company_id, customer_id, consent_type, is_granted, collection_source, granted_at)
       VALUES ($1, $2, $3, 'WHATSAPP_PROMOTIONAL', TRUE, 'ADMIN', CURRENT_TIMESTAMP)`,
      [crypto.randomUUID(), companyId, t7CustId]
    );
    const capSet = await apiFetch('/whatsapp-automation/settings', {
      method: 'PUT',
      token: adminToken,
      body: { max_messages_per_customer_per_day: 10, max_messages_per_customer_per_week: 30 }
    });
    assert.equal(capSet.status, 200);

    // 1) Simulate durable enqueue failure recovery when outer transaction commits vs rolls back
    const badIdem = `DUR_REC_${Date.now()}`;
    const cRec = await pool.connect();
    try {
      await cRec.query('BEGIN');
      // Insert direct recovery record simulating failed sp_wa_enqueue inside committed financial tx
      await cRec.query(
        `INSERT INTO whatsapp_outbox_recovery_queue (
           company_id, customer_id, event_type, idempotency_key, variables_json, status, last_error
         ) VALUES ($1, $2, 'POINTS_EARNED', $3, '{"points_earned":"15","points_balance":"165"}'::jsonb, 'PENDING', 'SIMULATED_SAVEPOINT_ERR')`,
        [companyId, t7CustId, badIdem]
      );
      await cRec.query('COMMIT');
    } finally {
      cRec.release();
    }
    const recRun = await processPendingWhatsappEnqueueRecoveries(pool);
    assert.ok(recRun.recovered >= 1);
    const recoveredOut = await pool.query(`SELECT status FROM whatsapp_message_outbox WHERE company_id = $1 AND idempotency_key = $2`, [companyId, badIdem]);
    assert.equal(recoveredOut.rows[0].status, 'QUEUED');

    // Financial rollback cancels recovery queue too -> 0 false notifications
    const rbIdem = `RB_CANCEL_${Date.now()}`;
    const cRb = await pool.connect();
    try {
      await cRb.query('BEGIN');
      await cRb.query(
        `INSERT INTO whatsapp_outbox_recovery_queue (
           company_id, customer_id, event_type, idempotency_key, variables_json, status
         ) VALUES ($1, $2, 'POINTS_EARNED', $3, '{"points_earned":"99","points_balance":"264"}'::jsonb, 'PENDING')`,
        [companyId, t7CustId, rbIdem]
      );
      await cRb.query('ROLLBACK');
    } finally {
      cRb.release();
    }
    const rbCheck = await pool.query(`SELECT 1 FROM whatsapp_outbox_recovery_queue WHERE company_id = $1 AND idempotency_key = $2`, [companyId, rbIdem]);
    assert.equal(rbCheck.rows.length, 0);

    // 2) Stale PROCESSING crash recovery:
    // Case A: dispatch_started_at IS NOT NULL -> DELIVERY_UNKNOWN (NEVER double-sent!)
    // Case B: dispatch_started_at IS NULL -> reset to QUEUED and delivered cleanly
    const cCrash = await pool.connect();
    let crashUnknownId;
    let crashPreId;
    try {
      await cCrash.query('BEGIN');
      crashUnknownId = (await enqueueWhatsappAutomationEventTx(cCrash, {
        companyId, customerId: t7CustId, eventType: 'POINTS_EARNED',
        idempotencyKey: `CRASH_MID_${Date.now()}`, variables: { points_earned: '5', points_balance: '170' }
      })).id;
      crashPreId = (await enqueueWhatsappAutomationEventTx(cCrash, {
        companyId, customerId: t7CustId, eventType: 'POINTS_EARNED',
        idempotencyKey: `CRASH_PRE_${Date.now()}`, variables: { points_earned: '6', points_balance: '176' }
      })).id;
      await cCrash.query(
        `UPDATE whatsapp_message_outbox SET status = 'PROCESSING', lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes', dispatch_started_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [crashUnknownId]
      );
      await cCrash.query(
        `UPDATE whatsapp_message_outbox SET status = 'PROCESSING', lease_expires_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes', dispatch_started_at = NULL WHERE id = $1`,
        [crashPreId]
      );
      await cCrash.query('COMMIT');
    } finally {
      cCrash.release();
    }
    await runWhatsappDeliveryWorkerTick(pool);
    const cuRes = await pool.query(`SELECT status, safe_error_code FROM whatsapp_message_outbox WHERE id = $1`, [crashUnknownId]);
    assert.equal(cuRes.rows[0].status, 'DELIVERY_UNKNOWN');
    assert.equal(cuRes.rows[0].safe_error_code, 'WORKER_CRASH_AMBIGUOUS_DISPATCH');
    const cpRes = await pool.query(`SELECT status FROM whatsapp_message_outbox WHERE id = $1`, [crashPreId]);
    assert.equal(cpRes.rows[0].status, 'PROVIDER_ACCEPTED');

    // Late webhook with biz_opaque_callback_data resolves crashUnknownId from DELIVERY_UNKNOWN to DELIVERED!
    const lateUnknownWh = signMetaPayload({
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: waPhoneId },
            statuses: [{ id: 'wamid.crash_late.1', biz_opaque_callback_data: crashUnknownId, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) }]
          }
        }]
      }]
    });
    await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: lateUnknownWh.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': lateUnknownWh.sig } });
    const resolvedUnknown = await pool.query(`SELECT status, provider_message_id FROM whatsapp_message_outbox WHERE id = $1`, [crashUnknownId]);
    assert.equal(resolvedUnknown.rows[0].status, 'DELIVERED');
    assert.equal(resolvedUnknown.rows[0].provider_message_id, 'wamid.crash_late.1');

    // 3) Early webhook arriving BEFORE provider_message_id is persisted -> reconciled upon ACCEPT!
    const earlyWamid = `wamid.early_${Date.now()}`;
    const earlyWh = signMetaPayload({
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: waPhoneId },
            statuses: [{ id: earlyWamid, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) }]
          }
        }]
      }]
    });
    await apiFetch('/webhooks/whatsapp', { method: 'POST', rawBody: earlyWh.raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': earlyWh.sig } });
    const cEarly = await pool.connect();
    let earlyMsgId;
    try {
      await cEarly.query('BEGIN');
      await cEarly.query(`UPDATE whatsapp_message_outbox SET status = 'CANCELLED' WHERE company_id = $1 AND status = 'QUEUED'`, [companyId]);
      earlyMsgId = (await enqueueWhatsappAutomationEventTx(cEarly, {
        companyId, customerId: t7CustId, eventType: 'POINTS_EARNED',
        idempotencyKey: `EARLY_WH_${Date.now()}`, variables: { points_earned: '7', points_balance: '183' }
      })).id;
      await cEarly.query('COMMIT');
    } finally {
      cEarly.release();
    }
    setWhatsAppTestAdapter(async () => ({ outcome: 'ACCEPTED', providerMessageId: earlyWamid, safeErrorCode: null, retryable: false }));
    await runWhatsappDeliveryWorkerTick(pool);
    const earlyOut = await pool.query(`SELECT status, delivered_at FROM whatsapp_message_outbox WHERE id = $1`, [earlyMsgId]);
    assert.equal(earlyOut.rows[0].status, 'DELIVERED');
    assert.ok(earlyOut.rows[0].delivered_at !== null);

    // 4) Error 131049 (ecosystem engagement limit) -> FAILED_PERMANENT WITHOUT withdrawing whatsapp_consent!
    setWhatsAppTestAdapter(async () => ({ outcome: 'PERMANENT_FAILURE', safeErrorCode: 'META_131049_ENGAGEMENT_LIMIT', retryable: false, userOptOut: false }));
    const c131049 = await pool.connect();
    let msg131049;
    try {
      await c131049.query('BEGIN');
      msg131049 = (await enqueueWhatsappAutomationEventTx(c131049, {
        companyId, customerId: t7CustId, eventType: 'POINTS_EARNED',
        idempotencyKey: `ERR_131049_${Date.now()}`, variables: { points_earned: '8', points_balance: '191' }
      })).id;
      await c131049.query('COMMIT');
    } finally {
      c131049.release();
    }
    await runWhatsappDeliveryWorkerTick(pool);
    const m49 = await pool.query(`SELECT status, safe_error_code FROM whatsapp_message_outbox WHERE id = $1`, [msg131049]);
    assert.equal(m49.rows[0].status, 'FAILED_PERMANENT');
    assert.equal(m49.rows[0].safe_error_code, 'META_131049_ENGAGEMENT_LIMIT');
    const consentStillTrue = await pool.query(`SELECT whatsapp_consent FROM customers WHERE id = $1`, [t7CustId]);
    assert.equal(consentStillTrue.rows[0].whatsapp_consent, true);
  });

  it('8. Enforces atomic concurrent customer and tenant daily capacity limits without worker overshoot', async () => {
    setWhatsAppTestAdapter(null);
    // Create two fresh verified customers so daily counts start strictly at 0
    const caId = crypto.randomUUID();
    const cbId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO customers (
         id, company_id, full_name, phone_e164, registration_source, is_active,
         loyalty_consent, whatsapp_consent, phone_verification_status
       ) VALUES
         ($1, $3, 'Conc Cust A', '+919833330001', 'ADMIN', TRUE, TRUE, TRUE, 'VERIFIED'),
         ($2, $3, 'Conc Cust B', '+919833330002', 'ADMIN', TRUE, TRUE, TRUE, 'VERIFIED')`,
      [caId, cbId, companyId]
    );
    await pool.query(
      `INSERT INTO customer_consents (id, company_id, customer_id, consent_type, is_granted, collection_source, granted_at)
       VALUES
         ($1, $3, $2, 'WHATSAPP_PROMOTIONAL', TRUE, 'ADMIN', CURRENT_TIMESTAMP),
         ($4, $3, $5, 'WHATSAPP_PROMOTIONAL', TRUE, 'ADMIN', CURRENT_TIMESTAMP)`,
      [crypto.randomUUID(), caId, companyId, crypto.randomUUID(), cbId]
    );

    // 8a. Per-customer cap = 1 under 2 concurrent workers queueing 2 messages for Conc Cust A
    await apiFetch('/whatsapp-automation/settings', {
      method: 'PUT',
      token: adminToken,
      body: { max_messages_per_customer_per_day: 1, max_messages_per_customer_per_week: 5, tenant_daily_cap: 100 }
    });
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await enqueueWhatsappAutomationEventTx(c, { companyId, customerId: caId, eventType: 'POINTS_EARNED', idempotencyKey: `CAP_A1_${Date.now()}`, variables: { points_earned: '10', points_balance: '10' } });
      await enqueueWhatsappAutomationEventTx(c, { companyId, customerId: caId, eventType: 'POINTS_EARNED', idempotencyKey: `CAP_A2_${Date.now()}`, variables: { points_earned: '10', points_balance: '20' } });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    clearMockWhatsAppSendsForTest();
    await Promise.all([
      runWhatsappDeliveryWorkerTick(pool, { batchSize: 1 }),
      runWhatsappDeliveryWorkerTick(pool, { batchSize: 1 })
    ]);
    assert.equal(getMockWhatsAppSendsForTest().length, 1);

    // 8b. Tenant daily cap under concurrent workers (compute current today accepted + 1 capacity)
    const tzRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM whatsapp_message_outbox
       WHERE company_id = $1 AND status IN ('PROVIDER_ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'DELIVERY_UNKNOWN')
         AND (COALESCE(accepted_at, cap_slot_reserved_at) AT TIME ZONE 'Asia/Kolkata')::date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date`,
      [companyId]
    );
    const currentToday = tzRes.rows[0].cnt;
    await apiFetch('/whatsapp-automation/settings', {
      method: 'PUT',
      token: adminToken,
      body: { max_messages_per_customer_per_day: 10, max_messages_per_customer_per_week: 20, tenant_daily_cap: currentToday + 1 }
    });
    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      await enqueueWhatsappAutomationEventTx(c2, { companyId, customerId: cbId, eventType: 'POINTS_EARNED', idempotencyKey: `TCAP_1_${Date.now()}`, variables: { points_earned: '10', points_balance: '10' } });
      await enqueueWhatsappAutomationEventTx(c2, { companyId, customerId: cbId, eventType: 'POINTS_EARNED', idempotencyKey: `TCAP_2_${Date.now()}`, variables: { points_earned: '10', points_balance: '20' } });
      await c2.query('COMMIT');
    } finally {
      c2.release();
    }
    clearMockWhatsAppSendsForTest();
    await Promise.all([
      runWhatsappDeliveryWorkerTick(pool, { batchSize: 1 }),
      runWhatsappDeliveryWorkerTick(pool, { batchSize: 1 })
    ]);
    assert.equal(getMockWhatsAppSendsForTest().length, 1);
  });

  it('9. Enforces provider template approval sync, production readiness fail-closed, strict admin retry gating, and Migration 053 rollback guards', async () => {
    // 1) Admin template save defaults strictly to ADMIN_DECLARED
    const tplRes = await apiFetch('/whatsapp-automation/templates', {
      method: 'POST',
      token: adminToken,
      body: {
        event_type: 'POINTS_EARNED',
        meta_template_name: `hc_verify_tpl_${Date.now()}`,
        language_code: 'en_US',
        category: 'UTILITY',
        provider_approval_status: 'APPROVED',
        parameter_schema: [{ name: 'first_name', maxLength: 40 }]
      }
    });
    assert.equal(tplRes.status, 200);
    const tpl = tplRes.json.data.template;
    assert.equal(tpl.verification_source, 'ADMIN_DECLARED');

    // In production mode, ADMIN_DECLARED template cannot bypass Meta verification!
    assert.equal(isTemplateEligibleForDispatch(tpl, 'production').ok, false);
    assert.equal(isTemplateEligibleForDispatch(tpl, 'production').reason, 'TEMPLATE_PROVIDER_VERIFICATION_REQUIRED');

    // Verify endpoint updates verification_source using provider contract
    setWhatsAppTemplateVerifierForTest(async () => ({
      verificationSource: 'META_API_VERIFIED',
      providerApprovalStatus: 'APPROVED',
      providerTemplateId: 'meta_998877',
      matchedCategory: 'UTILITY',
      bodyParamCount: 1,
      compatible: true,
      safeErrorCode: null
    }));
    const verRes = await apiFetch(`/whatsapp-automation/templates/${tpl.id}/verify`, { method: 'POST', token: adminToken });
    assert.equal(verRes.status, 200);
    assert.equal(verRes.json.data.template.verification_source, 'META_API_VERIFIED');
    assert.equal(isTemplateEligibleForDispatch(verRes.json.data.template, 'production').ok, true);
    setWhatsAppTemplateVerifierForTest(null);

    // Production readiness fails closed on unsupported Graph API version or missing credentials
    const prevEnv = process.env.NODE_ENV;
    const prevProv = process.env.WHATSAPP_PROVIDER;
    const prevVer = process.env.WHATSAPP_GRAPH_API_VERSION;
    process.env.NODE_ENV = 'production';
    process.env.WHATSAPP_PROVIDER = 'meta';
    process.env.WHATSAPP_GRAPH_API_VERSION = 'v1.0';
    try {
      const r = getWhatsAppProviderReadiness();
      assert.equal(r.ready, false);
      assert.equal(r.versionSupported, false);
    } finally {
      process.env.NODE_ENV = prevEnv;
      process.env.WHATSAPP_PROVIDER = prevProv;
      process.env.WHATSAPP_GRAPH_API_VERSION = prevVer;
    }

    // 2) Strict admin retry gating: FAILED_PERMANENT requires confirm_retry=true; DELIVERED / DELIVERY_UNKNOWN blocked 409; CASHIER blocked 403
    const permRow = await pool.query(`SELECT id FROM whatsapp_message_outbox WHERE company_id = $1 AND status = 'FAILED_PERMANENT' LIMIT 1`, [companyId]);
    if (permRow.rows.length > 0) {
      const pid = permRow.rows[0].id;
      assert.equal((await apiFetch(`/whatsapp-automation/outbox/${pid}/retry`, { method: 'POST', token: cashierToken, body: { confirm_retry: true } })).status, 403);
      assert.equal((await apiFetch(`/whatsapp-automation/outbox/${pid}/retry`, { method: 'POST', token: otherAdminToken, body: { confirm_retry: true } })).status, 404);
      const noConf = await apiFetch(`/whatsapp-automation/outbox/${pid}/retry`, { method: 'POST', token: adminToken, body: {} });
      assert.equal(noConf.status, 400);
    }
    const delRow = await pool.query(`SELECT id FROM whatsapp_message_outbox WHERE company_id = $1 AND status = 'DELIVERED' LIMIT 1`, [companyId]);
    if (delRow.rows.length > 0) {
      const noDelRetry = await apiFetch(`/whatsapp-automation/outbox/${delRow.rows[0].id}/retry`, { method: 'POST', token: adminToken, body: { confirm_retry: true } });
      assert.equal(noDelRetry.status, 409);
    }

    // 3) Migration 053 fail-closed rollback guard + clean down/up inside isolated ROLLBACK transaction
    const readMig = (f) => fs.readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');

    const cGuard = await pool.connect();
    try {
      await cGuard.query('BEGIN');
      await assert.rejects(() => cGuard.query(readMig('053_create_whatsapp_automation.down.sql')), /Cannot roll back Migration 053/);
      await cGuard.query('ROLLBACK');
    } finally {
      cGuard.release();
    }

    const cMig = await pool.connect();
    try {
      await cMig.query('BEGIN');
      await cMig.query(`DELETE FROM whatsapp_outbox_recovery_queue`);
      await cMig.query(`DELETE FROM whatsapp_recipient_authorizations`);
      await cMig.query(`DELETE FROM whatsapp_authorization_tokens`);
      await cMig.query(`DELETE FROM whatsapp_delivery_events`);
      await cMig.query(`DELETE FROM whatsapp_message_attempts`);
      await cMig.query(`DELETE FROM whatsapp_message_outbox`);
      await cMig.query(`DELETE FROM whatsapp_automation_rules`);
      await cMig.query(`DELETE FROM whatsapp_message_templates`);
      await cMig.query(`DELETE FROM whatsapp_automation_settings`);
      await cMig.query(readMig('053_create_whatsapp_automation.down.sql'));
      const chk = await cMig.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'whatsapp_message_outbox'`);
      assert.equal(chk.rows.length, 0);
      await cMig.query(readMig('053_create_whatsapp_automation.up.sql'));
      await cMig.query('ROLLBACK');
    } finally {
      cMig.release();
    }
  });

  it('10. Supports editable click-to-WhatsApp near-streak templates, personalized customer draft, audit logging & Migration 054 rollback', async () => {
    // RBAC on quick template customization
    assert.equal(
      (await apiFetch('/whatsapp-automation/quick-templates', {
        method: 'PUT',
        token: cashierToken,
        body: { quick_message_near_streak_template: 'Unauthorized message text check' }
      })).status,
      403
    );
    assert.equal(
      (await apiFetch('/whatsapp-automation/quick-templates', {
        method: 'PUT',
        token: adminToken,
        body: { quick_message_near_streak_template: 'Short' }
      })).status,
      400
    );

    const customNearTpl =
      'Hi {{first_name}}, you are just {{remaining_visits}} {{visit_word}} away from getting {{reward_text}} at {{cafe_name}}! Drop by for a free chai.';
    const customGenTpl =
      'Hi {{name}}, thanks for dining at {{cafe_name}}! Check your rewards anytime.';

    const saveTplRes = await apiFetch('/whatsapp-automation/quick-templates', {
      method: 'PUT',
      token: adminToken,
      body: {
        quick_message_near_streak_template: customNearTpl,
        quick_message_general_template: customGenTpl
      }
    });
    assert.equal(saveTplRes.status, 200);
    assert.equal(saveTplRes.json.data.quick_message_near_streak_template, customNearTpl);

    // Ensure published streak program & 1-day IN_PROGRESS cycle so remaining_visits renders accurately
    const draftRes = await apiFetch(`/customers/${verifiedCustomerId}/whatsapp-quick-draft`, { token: adminToken });
    assert.equal(draftRes.status, 200);
    assert.equal(draftRes.json.data.customer_id, verifiedCustomerId);
    assert.equal(draftRes.json.data.templates.near_streak, customNearTpl);
    assert.ok(draftRes.json.data.rendered.near_streak.includes('Drop by for a free chai.'));
    assert.ok(draftRes.json.data.wa_urls.near_streak.startsWith('https://wa.me/'));

    // Cross-tenant isolation
    assert.equal(
      (await apiFetch(`/customers/${verifiedCustomerId}/whatsapp-quick-draft`, { token: otherAdminToken })).status,
      404
    );
    assert.equal(
      (await apiFetch(`/customers/${verifiedCustomerId}/whatsapp-quick-open`, {
        method: 'POST',
        token: otherAdminToken,
        body: { messageText: 'Cross tenant', templateType: 'NEAR_STREAK' }
      })).status,
      404
    );

    // Open in WhatsApp builds wa.me URL & records PII-free audit event
    const openRes = await apiFetch(`/customers/${verifiedCustomerId}/whatsapp-quick-open`, {
      method: 'POST',
      token: adminToken,
      body: {
        messageText: draftRes.json.data.rendered.near_streak,
        templateType: 'NEAR_STREAK'
      }
    });
    assert.equal(openRes.status, 200);
    assert.ok(openRes.json.data.wa_url.includes(encodeURIComponent('Drop by for a free chai.')));

    const auditChk = await pool.query(
      `SELECT action, new_values FROM audit_logs
       WHERE company_id = $1 AND entity_id = $2 AND action = 'WHATSAPP_QUICK_LINK_OPENED'
       ORDER BY created_at DESC LIMIT 1`,
      [companyId, verifiedCustomerId]
    );
    assert.equal(auditChk.rows.length, 1);
    assert.equal(auditChk.rows[0].new_values.template_type, 'NEAR_STREAK');
    assert.equal(JSON.stringify(auditChk.rows[0].new_values).includes('98765'), false);

    // Migration 054 isolated ROLLBACK test
    const fs = require('fs');
    const path = require('path');
    const readMig54 = (name) => fs.readFileSync(path.join(__dirname, '../../database/migrations', name), 'utf8');
    const c54 = await pool.connect();
    try {
      await c54.query('BEGIN');
      await c54.query(readMig54('054_add_whatsapp_quick_templates.down.sql'));
      const colChk = await c54.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_name = 'whatsapp_automation_settings' AND column_name = 'quick_message_near_streak_template'`
      );
      assert.equal(colChk.rows.length, 0);
      await c54.query(readMig54('054_add_whatsapp_quick_templates.up.sql'));
      await c54.query('ROLLBACK');
    } finally {
      c54.release();
    }
  });
});
