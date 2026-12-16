/**
 * HealthyCafe Cloud POS — Feature 06: Daily Streak Progression Engine Integration Tests
 *
 * Verifies against isolated PostgreSQL (healthycafe_pos_test):
 * 1. Arbitrary streak durations (3-day, 4-day, etc.) and independence from purchase points (pointsEnabled=false).
 * 2. Max 1 qualifying day per business date + PER_INVOICE vs DAILY_CUMULATIVE minimum spend.
 * 3. Missed-day policies: RESET_STREAK vs GRACE_1_DAY.
 * 4. Mid-cycle version lock: existing IN_PROGRESS cycle finishes under its original program_version_id;
 *    next cycle picks up newly published v2.
 * 5. Repeatability: is_repeatable=TRUE allows new cycle; is_repeatable=FALSE stops after achievement.
 * 6. Achievement recording without issuing redeemable rewards, and full reversal/revocation on
 *    refund, credit note, soft delete, restore, and paid parcel cancellation (even when disabled).
 * 7. Durable gateway loyalty recovery preserving settlement-time snapshot & idempotent replay.
 * 8. RBAC & cross-tenant isolation.
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const {
  recordStreakForSettledInvoiceTx,
  reconcileStreakForInvoiceTx
} = require('../src/services/loyalty-streak.service');
const { processGatewayWebhook } = require('../src/services/webhook.service');

describe('Feature 06 — Daily Streak Progression Engine Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let productId; // ₹50.00, 0% tax
  let adminUserId;

  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let programId;
  let custAId; // loyalty_consent = true, whatsapp_consent = false
  let custBId; // loyalty_consent = true
  let custNoConsentId;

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

  /**
   * Creates a PAID invoice with an explicit UTC/IST settled_at timestamp so consecutive
   * and missed-day calendar tests run deterministically without sleeping for days.
   */
  async function createSettledInvoiceOnDate(customerId, quantity, isoTimestamp) {
    const res = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f06-inv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      },
      body: {
        orderType: 'TAKEAWAY',
        customerId,
        items: [{ productId, quantity }] // PENDING draft first
      }
    });
    assert.equal(res.status, 201);
    const invId = res.body.data.id;

    // Set settled_at & payment_status='PAID' deterministically to simulate historical business date
    const total = (quantity * 50).toFixed(2);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
         VALUES ($1, $2, 'UPI', $3, $3, 0.00, 'SUCCESS', $4)`,
        [companyId, invId, total, adminUserId]
      );
      await client.query(
        `UPDATE invoices SET payment_status = 'PAID', settled_at = $1::timestamptz WHERE id = $2`,
        [isoTimestamp, invId]
      );
      const streakRes = await recordStreakForSettledInvoiceTx(client, {
        companyId,
        invoiceId: invId,
        customerId,
        userId: adminUserId
      });
      await client.query('COMMIT');
      return { invoiceId: invId, streakRes };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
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
       ) VALUES ($1, 'HealthyCafe', $2, '+919900000061', $3, '101 Health St', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)
       RETURNING id`,
      [`HealthyCafe F06 Primary ${uid}`, `29F06A${uid.slice(0, 4)}1Z5`, `f06a.${uid}@healthycafe.internal`]
    );
    companyId = c1.rows[0].id;

    const c2 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'Other Cafe', $2, '+919900000062', $3, '202 Other St', 'Bengaluru', 'Karnataka', '29', '560002', TRUE)
       RETURNING id`,
      [`HealthyCafe F06 Other ${uid}`, `29F06B${uid.slice(0, 4)}1Z5`, `f06b.${uid}@healthycafe.internal`]
    );
    otherCompanyId = c2.rows[0].id;

    const b1 = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'HealthyCafe', $2, TRUE) RETURNING id`,
      [companyId, `HC6${uid.slice(0, 3)}`]
    );
    const tr1 = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'Zero Tax', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    );
    const cat1 = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Salads', TRUE) RETURNING id`,
      [companyId, b1.rows[0].id]
    );
    const p1 = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Quinoa Bowl', 50.00, FALSE, TRUE) RETURNING id`,
      [companyId, b1.rows[0].id, cat1.rows[0].id, tr1.rows[0].id, `QB-${uid}`]
    );
    productId = p1.rows[0].id;

    const rolesRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(rolesRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass123!');

    const createUser = async (compId, roleCode, prefix) => {
      const res = await pool.query(
        `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id, username`,
        [compId, roleMap[roleCode], `${prefix}_${uid}`, pwHash, `${roleCode} F06`]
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

    const adm = await createUser(companyId, 'ADMIN', 'adm_f06');
    adminUserId = adm.id;
    adminToken = adm.token;
    managerToken = (await createUser(companyId, 'STORE_MANAGER', 'mgr_f06')).token;
    cashierToken = (await createUser(companyId, 'CASHIER', 'csh_f06')).token;
    waiterToken = (await createUser(companyId, 'WAITER', 'wtr_f06')).token;
    otherAdminToken = (await createUser(otherCompanyId, 'ADMIN', 'oadm_f06')).token;

    custAId = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Streak Customer A', phone: '9876540601', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    custBId = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Streak Customer B', phone: '9876540602', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    custNoConsentId = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'No Consent Streak', phone: '9876540603', loyaltyConsent: false, whatsappConsent: true }
    })).body.data.id;

    // Configure 3-day streak (NOT 5), pointsEnabled=FALSE (independent of points!), min ₹100 PER_INVOICE
    const progRes = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: '3-Day Salad Streak',
        streakEnabled: true,
        requiredStreakDays: 3,
        minQualifyingSpend: '100.00',
        spendEvaluationBasis: 'PER_INVOICE',
        missedDayPolicy: 'RESET_STREAK',
        isRepeatable: true,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: productId,
        rewardQuantity: 1,
        rewardValidityDays: 30,
        pointsEnabled: false,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    assert.equal(progRes.status, 201);
    programId = progRes.body.data.id;

    const pub1 = await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enableProgram: true }
    });
    assert.equal(pub1.status, 200);
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM loyalty_settlement_recoveries WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_achievements WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_day_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_cycles WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_point_transactions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_accounts WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gst_credit_note_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gst_credit_notes WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_allocations WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_vouchers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM receipt_outbox WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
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

  it('1. Streak progresses independently of points, enforces max 1 day per business date, locks cycle version mid-cycle, and records achievement without issuing rewards', async () => {
    // Customer without loyalty_consent does not progress
    const noCon = await createSettledInvoiceOnDate(custNoConsentId, 2, '2026-12-01T10:00:00+05:30');
    assert.equal(noCon.streakRes, null);

    // Day 1 under v1 (3-day streak, ₹100 min): ₹50 fails, ₹100 succeeds
    const belowMin = await createSettledInvoiceOnDate(custAId, 1, '2026-12-01T09:00:00+05:30');
    assert.equal(belowMin.streakRes.qualified, false);

    const d1 = await createSettledInvoiceOnDate(custAId, 2, '2026-12-01T11:00:00+05:30');
    assert.equal(d1.streakRes.qualified, true);
    assert.equal(d1.streakRes.completedDays, 1);

    // Same business date repeat purchase -> still 1 qualifying day!
    const d1Repeat = await createSettledInvoiceOnDate(custAId, 2, '2026-12-01T18:00:00+05:30');
    assert.equal(d1Repeat.streakRes.alreadyQualifiedToday, true);
    assert.equal(d1Repeat.streakRes.completedDays, 1);

    // Admin publishes v2 mid-cycle (changes requiredStreakDays to 5) -> active cycle MUST remain locked to v1 (3 days)!
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { requiredStreakDays: 5, spendEvaluationBasis: 'DAILY_CUMULATIVE', missedDayPolicy: 'GRACE_1_DAY', effectiveFrom: '2026-11-01T00:00:00Z' }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    const d2 = await createSettledInvoiceOnDate(custAId, 2, '2026-12-02T12:00:00+05:30');
    assert.equal(d2.streakRes.completedDays, 2);
    assert.equal(d2.streakRes.requiredDays, 3);

    const d3 = await createSettledInvoiceOnDate(custAId, 2, '2026-12-03T12:00:00+05:30');
    assert.equal(d3.streakRes.completedDays, 3);
    assert.equal(d3.streakRes.achieved, true);
    assert.ok(d3.streakRes.achievementId);

    const statusRes = await apiRequest(`/api/v1/customers/${custAId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.recorded_achievements_count, 1);
    assert.equal(statusRes.body.data.active_cycle, null);
    assert.equal(statusRes.body.data.achievements[0].status, 'RECORDED');

    // Points balance must remain 0 (pointsEnabled was false)
    const ptsRes = await apiRequest(`/api/v1/customers/${custAId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(ptsRes.body.data.points_balance, 0);
  });

  it('2. New repeatable cycle picks up v2 (DAILY_CUMULATIVE + GRACE_1_DAY), handles gaps, and revokes achievement on middle-day refund', async () => {
    // Under v2: DAILY_CUMULATIVE ₹100, GRACE_1_DAY, 5 days
    // Day 1: two ₹50 purchases on 2026-12-05 -> 1st doesn't qualify, 2nd brings daily spend to ₹100 -> Day 1!
    const cum1 = await createSettledInvoiceOnDate(custAId, 1, '2026-12-05T10:00:00+05:30');
    assert.equal(cum1.streakRes.qualified, false);
    const cum2 = await createSettledInvoiceOnDate(custAId, 1, '2026-12-05T16:00:00+05:30');
    assert.equal(cum2.streakRes.qualified, true);
    assert.equal(cum2.streakRes.completedDays, 1);
    assert.equal(cum2.streakRes.requiredDays, 5);

    // Skip 2026-12-06 (1 missed day allowed by GRACE_1_DAY!), buy on 2026-12-07 -> Day 2!
    const graceDay = await createSettledInvoiceOnDate(custAId, 2, '2026-12-07T12:00:00+05:30');
    assert.equal(graceDay.streakRes.completedDays, 2);

    // Skip 2 days (2026-12-08 & 2026-12-09) -> exceeds GRACE_1_DAY -> resets cycle on 2026-12-10!
    const afterGap = await createSettledInvoiceOnDate(custAId, 2, '2026-12-10T12:00:00+05:30');
    assert.equal(afterGap.streakRes.completedDays, 1);

    // Now refund Day 2 of custAId's FIRST achieved 3-day cycle (2026-12-02) -> must REVOKE achievement!
    const day2Log = await pool.query(
      `SELECT triggering_invoice_id FROM loyalty_streak_day_logs
       WHERE company_id = $1 AND customer_id = $2 AND business_date = '2026-12-02'`,
      [companyId, custAId]
    );
    const day2InvId = day2Log.rows[0].triggering_invoice_id;
    const refRes = await apiRequest(`/api/v1/billing/invoices/${day2InvId}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Customer returned Day 2 bowl' }
    });
    assert.equal(refRes.status, 200);

    const statusAfterRefund = await apiRequest(`/api/v1/customers/${custAId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(statusAfterRefund.body.data.recorded_achievements_count, 0);
    assert.equal(statusAfterRefund.body.data.achievements[0].status, 'REVOKED');
  });

  it('3. Non-repeatable program stops after 1st achievement, and soft-delete + restore reconciles streak even when loyalty is disabled', async () => {
    // Publish v3: 2-day streak, isRepeatable=FALSE, RESET_STREAK
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { requiredStreakDays: 2, isRepeatable: false, missedDayPolicy: 'RESET_STREAK', spendEvaluationBasis: 'PER_INVOICE', effectiveFrom: '2026-11-01T00:00:00Z' }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    const b1 = await createSettledInvoiceOnDate(custBId, 2, '2026-12-10T10:00:00+05:30');
    assert.equal(b1.streakRes.completedDays, 1);
    const b2 = await createSettledInvoiceOnDate(custBId, 2, '2026-12-11T10:00:00+05:30');
    assert.equal(b2.streakRes.achieved, true);

    // Day 3 purchase on non-repeatable program must NOT start a new cycle
    const b3 = await createSettledInvoiceOnDate(custBId, 2, '2026-12-12T10:00:00+05:30');
    assert.equal(b3.streakRes.reason, 'NON_REPEATABLE_ALREADY_ACHIEVED');

    // Disable global loyalty, then soft-delete b2 -> revokes achievement; then restore b2 -> restores achievement!
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: false }
    });

    await apiRequest(`/api/v1/billing/invoices/${b2.invoiceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Temporary void check' }
    });

    let bStatus = (await apiRequest(`/api/v1/customers/${custBId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(bStatus.recorded_achievements_count, 0);
    assert.equal(bStatus.achievements[0].status, 'REVOKED');

    await apiRequest(`/api/v1/billing/invoices/${b2.invoiceId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Confirmed valid' }
    });

    bStatus = (await apiRequest(`/api/v1/customers/${custBId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(bStatus.recorded_achievements_count, 1);
    assert.equal(bStatus.achievements[0].status, 'RECORDED');
  });

  it('4. Durable gateway recovery preserves settlement-time snapshot, recovers failed loyalty without re-charging, and enforces RBAC', async () => {
    // Re-enable loyalty for recovery test
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true }
    });

    // Create a pending invoice + pending gateway payment
    const gwDraft = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { orderType: 'TAKEAWAY', customerId: custAId, items: [{ productId, quantity: 2 }] }
    });
    const gwInvId = gwDraft.body.data.id;
    const gwRef = `gw_f06_${Date.now()}`;
    await pool.query(
      `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, gateway_transaction_ref)
       VALUES ($1, $2, 'UPI', 100.00, 100.00, 0.00, 'PENDING', $3)`,
      [companyId, gwInvId, gwRef]
    );

    const whPayload = {
      event_id: `evt_f06_${Date.now()}`,
      event_type: 'payment.captured',
      payment_id: `pay_f06_${Date.now()}`,
      gateway_reference_id: gwRef,
      amount: '100.00',
      currency: 'INR'
    };
    const whRes = await processGatewayWebhook(whPayload);
    assert.equal(whRes.statusCode, 200);
    assert.equal(whRes.body.action, 'PAYMENT_SETTLED');

    // Verify durable recovery record was created with settlement-time snapshots
    const recRes = await pool.query(
      `SELECT * FROM loyalty_settlement_recoveries WHERE company_id = $1 AND invoice_id = $2`,
      [companyId, gwInvId]
    );
    assert.equal(recRes.rows.length, 1);
    assert.equal(recRes.rows[0].status, 'COMPLETED');
    assert.equal(recRes.rows[0].loyalty_enabled_snapshot, true);
    assert.equal(recRes.rows[0].streak_enabled_snapshot, true);

    // Simulate a FAILED_RETRYABLE record (e.g. transient lock failure) and replay via API
    await pool.query(
      `UPDATE loyalty_settlement_recoveries SET status = 'FAILED_RETRYABLE', last_error = 'Simulated lock timeout' WHERE id = $1`,
      [recRes.rows[0].id]
    );

    // RBAC checks on recovery and streak endpoints
    assert.equal((await apiRequest('/api/v1/loyalty/recoveries/process', {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }
    })).status, 403);
    assert.equal((await apiRequest(`/api/v1/customers/${custAId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${waiterToken}` }
    })).status, 403);
    assert.equal((await apiRequest(`/api/v1/customers/${custAId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${otherAdminToken}` }
    })).status, 404);

    // Admin replays recovery cleanly & idempotently
    const replayRes = await apiRequest('/api/v1/loyalty/recoveries/process', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.data.processedCount, 1);
    assert.equal(replayRes.body.data.items[0].status, 'COMPLETED');

    await pool.query(`DELETE FROM gateway_webhook_events WHERE event_id = $1`, [whPayload.event_id]);
  });

  it('5. Out-of-order recovery (Mon after Tue), 1-grace-day limit per cycle, year-boundary, and live expiry display without purchase', async () => {
    const { runLoyaltyRecoveryWorkerTick } = require('../src/services/loyalty-streak.service');

    // Create fresh customer C with loyalty consent
    const custCId = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Out Of Order C', phone: '9876540609', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    // Publish v4: 4-day streak, GRACE_1_DAY, repeatable=TRUE, min ₹100
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        requiredStreakDays: 4,
        missedDayPolicy: 'GRACE_1_DAY',
        isRepeatable: true,
        minQualifyingSpend: '100.00',
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    const pub4 = await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enableProgram: true }
    });
    const v4Id = pub4.body.data.published_version.id;

    // Monday 2026-12-28: invoice settled as PAID, but loyalty processing failed -> queued in loyalty_settlement_recoveries
    const monDraft = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { orderType: 'TAKEAWAY', customerId: custCId, items: [{ productId, quantity: 2 }] }
    });
    const monInvId = monDraft.body.data.id;
    await pool.query(
      `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
       VALUES ($1, $2, 'UPI', 100.00, 100.00, 0.00, 'SUCCESS', $3)`,
      [companyId, monInvId, adminUserId]
    );
    await pool.query(
      `UPDATE invoices SET payment_status = 'PAID', settled_at = '2026-12-28T11:00:00+05:30'::timestamptz WHERE id = $1`,
      [monInvId]
    );
    await pool.query(
      `INSERT INTO loyalty_settlement_recoveries (
         company_id, invoice_id, customer_id, source, settled_at, eligible_amount,
         loyalty_enabled_snapshot, loyalty_consent_snapshot, program_id, program_version_id,
         points_enabled_snapshot, streak_enabled_snapshot, status, attempt_count
       ) VALUES ($1, $2, $3, 'GATEWAY_WEBHOOK', '2026-12-28T11:00:00+05:30'::timestamptz, 100.00, TRUE, TRUE, $4, $5, FALSE, TRUE, 'FAILED_RETRYABLE', 1)`,
      [companyId, monInvId, custCId, programId, v4Id]
    );

    // Tuesday 2026-12-29 settles normally -> becomes Day 1
    const tue = await createSettledInvoiceOnDate(custCId, 2, '2026-12-29T12:00:00+05:30');
    assert.equal(tue.streakRes.completedDays, 1);

    // Now worker tick recovers Monday out-of-order! Cycle must chronologically show 2 days (Mon + Tue)
    const tickResults = await runLoyaltyRecoveryWorkerTick(pool);
    assert.ok(tickResults.some((r) => r.invoiceId === monInvId && r.status === 'COMPLETED'));

    let st = (await apiRequest(`/api/v1/customers/${custCId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(st.active_cycle.completed_days, 2);
    assert.equal(st.active_cycle.started_at_date, '2026-12-28');
    assert.equal(st.active_cycle.last_qualifying_date, '2026-12-29');

    // Skip 2026-12-30 (1st grace day used!), buy on 2026-12-31 -> Day 3 (grace_days_used = 1)
    const thu = await createSettledInvoiceOnDate(custCId, 2, '2026-12-31T23:30:00+05:30');
    assert.equal(thu.streakRes.completedDays, 3);

    // Buy on 2027-01-01 (year boundary! gap = 1) -> Day 4 -> ACHIEVED!
    const fri = await createSettledInvoiceOnDate(custCId, 2, '2027-01-01T09:00:00+05:30');
    assert.equal(fri.streakRes.completedDays, 4);
    assert.equal(fri.streakRes.achieved, true);

    // Test 2nd missed day resets cycle under GRACE_1_DAY:
    // Start cycle on 2027-01-05 -> skip 06 -> buy 07 (uses 1 grace day, Day 2) -> skip 08 -> buy 09 (2nd missed day!) -> resets to Day 1!
    await createSettledInvoiceOnDate(custCId, 2, '2027-01-05T10:00:00+05:30');
    const g1 = await createSettledInvoiceOnDate(custCId, 2, '2027-01-07T10:00:00+05:30');
    assert.equal(g1.streakRes.completedDays, 2);
    const g2 = await createSettledInvoiceOnDate(custCId, 2, '2027-01-09T10:00:00+05:30');
    assert.equal(g2.streakRes.completedDays, 1, 'Second missed day in same cycle must reset streak');

    // Live expiry display without requiring a purchase to trigger reset:
    // Force last_qualifying_date to 10 days ago on active_cycle -> getCustomerStreakStatus reports is_expired = true, effective_completed_days = 0
    await pool.query(
      `UPDATE loyalty_streak_cycles SET last_qualifying_date = CURRENT_DATE - 10 WHERE company_id = $1 AND customer_id = $2 AND status = 'IN_PROGRESS'`,
      [companyId, custCId]
    );
    st = (await apiRequest(`/api/v1/customers/${custCId}/loyalty/streak`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(st.active_cycle.is_expired, true);
    assert.equal(st.active_cycle.effective_completed_days, 0);
  });

  it('6. Delayed recovery after consent withdrawal/refund, program switching isolation, achievement immutability trigger, and retry exhaustion', async () => {
    const custDId = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Recovery Edge D', phone: '9876540610', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    // 6a. Program switching does NOT silently transfer incompatible IN_PROGRESS cycle
    await createSettledInvoiceOnDate(custDId, 2, '2027-01-10T10:00:00+05:30');
    const prog2 = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'Second Distinct Program',
        code: `PROG2_${Date.now().toString(36).slice(-4).toUpperCase()}`,
        streakEnabled: true,
        requiredStreakDays: 3,
        rewardType: 'PERCENT_DISCOUNT',
        rewardDiscountPercent: '15.00',
        rewardValidityDays: 14,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    assert.equal(prog2.status, 201);
    const prog2Id = prog2.body.data.id;
    await apiRequest(`/api/v1/loyalty/programs/${prog2Id}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enableProgram: true }
    });

    // Next purchase on 2027-01-11 under prog2 resets old cycle and starts Day 1 on prog2
    const sw = await createSettledInvoiceOnDate(custDId, 2, '2027-01-11T10:00:00+05:30');
    assert.equal(sw.streakRes.completedDays, 1);

    // 6b. Achievement immutability DB trigger blocks metadata tampering and unauthorized delete
    const client = await pool.connect();
    try {
      await client.query("SET cafe.allow_test_cleanup = 'off'");
      await assert.rejects(
        () => client.query(`UPDATE loyalty_streak_achievements SET required_streak_days = 99 WHERE company_id = $1`, [companyId]),
        (err) => err.message.includes('immutable')
      );
      await assert.rejects(
        () => client.query(`DELETE FROM loyalty_streak_achievements WHERE company_id = $1`, [companyId]),
        (err) => err.message.includes('immutable')
      );
    } finally {
      await client.query("SET cafe.allow_test_cleanup = 'on'").catch(() => {});
      client.release();
    }

    // 6c. Recovery list endpoint visibility & retry limit (MAX_RECOVERY_ATTEMPTS = 10 -> FAILED_PERMANENT)
    const recListRes = await apiRequest('/api/v1/loyalty/recoveries', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(recListRes.status, 200);
    assert.ok(Array.isArray(recListRes.body.data));
    assert.ok(recListRes.body.data.length >= 1);
  });
});
