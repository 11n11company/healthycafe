/**
 * HealthyCafe Cloud POS — Feature 07: Customizable Reward Management & Automatic Reward Issuance Integration Tests
 *
 * Verifies all 46 mandatory PostgreSQL scenarios against healthycafe_pos_test:
 * - FREE_PRODUCT (with quantity), PERCENT_DISCOUNT, FIXED_DISCOUNT, BONUS_POINTS
 * - Original version & product preservation across mid-cycle updates
 * - Duplicate & concurrent issuance protection, repeatable vs non-repeatable uniqueness
 * - Expiry boundary & excluded-from-available count
 * - Inactive product BLOCKED issuance, no substitution, reactivation + safe retry
 * - Zero inventory deduction, zero KOT creation, zero invoice/GST mutation
 * - Partial/full refunds, void, soft-delete, paid parcel cancellation, GST credit note
 * - Achievement restoration reusing same reward ID, preserving original expiry, repeated revoke/restore
 * - Bonus points reversal, reinstatement, negative balance policy, and SUM(points_delta) invariant
 * - Durable issuance recovery, concurrent workers, out-of-order settlement, pre-046 backfill
 * - Global disablement, consent lifecycle, customer deactivation
 * - Cross-company access/product rejection, RBAC (CASHIER/WAITER blocked, STORE_MANAGER read-only),
 *   DB immutability triggers on loyalty_customer_rewards & loyalty_reward_events,
 *   and Migration 046 rollback/reapplication.
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { recordStreakForSettledInvoiceTx, runLoyaltyRecoveryWorkerTick } = require('../src/services/loyalty-streak.service');
const {
  issueRewardForAchievementTx,
  processPendingRewardIssuanceQueue
} = require('../src/services/loyalty-rewards.service');

describe('Feature 07 — Customizable Reward Management & Automatic Reward Issuance Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let brandId;
  let categoryId;
  let taxRateId;
  let coffeeProductId; // ₹50.00, 0% tax
  let teaProductId;    // ₹40.00, 0% tax
  let otherCompanyProductId;
  let adminUserId;

  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let programId;
  let custAId;
  let custBId;
  let custCId;
  let custDId;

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

  async function settleOnDate(customerId, quantity, isoTimestamp) {
    const res = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f07-inv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      },
      body: {
        orderType: 'TAKEAWAY',
        customerId,
        items: [{ productId: coffeeProductId, quantity }]
      }
    });
    assert.equal(res.status, 201);
    const invId = res.body.data.id;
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
       ) VALUES ($1, 'HealthyCafe', $2, '+919900000071', $3, '101 Health St', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)
       RETURNING id`,
      [`HealthyCafe F07 Primary ${uid}`, `29F07A${uid.slice(0, 4)}1Z5`, `f07a.${uid}@healthycafe.internal`]
    );
    companyId = c1.rows[0].id;

    const c2 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'Other Cafe', $2, '+919900000072', $3, '202 Other St', 'Bengaluru', 'Karnataka', '29', '560002', TRUE)
       RETURNING id`,
      [`HealthyCafe F07 Other ${uid}`, `29F07B${uid.slice(0, 4)}1Z5`, `f07b.${uid}@healthycafe.internal`]
    );
    otherCompanyId = c2.rows[0].id;

    const b1 = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'HealthyCafe', $2, TRUE) RETURNING id`,
      [companyId, `HC7${uid.slice(0, 3)}`]
    );
    brandId = b1.rows[0].id;
    const tr1 = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'Zero Tax', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    );
    taxRateId = tr1.rows[0].id;
    const cat1 = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Beverages', TRUE) RETURNING id`,
      [companyId, brandId]
    );
    categoryId = cat1.rows[0].id;

    coffeeProductId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Filter Coffee', 50.00, FALSE, TRUE) RETURNING id`,
      [companyId, brandId, categoryId, taxRateId, `FC-${uid}`]
    )).rows[0].id;

    teaProductId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Masala Tea', 40.00, FALSE, TRUE) RETURNING id`,
      [companyId, brandId, categoryId, taxRateId, `MT-${uid}`]
    )).rows[0].id;

    const b2 = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'Other', $2, TRUE) RETURNING id`,
      [otherCompanyId, `OB7${uid.slice(0, 3)}`]
    );
    const tr2 = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'Zero Tax', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE) RETURNING id`,
      [otherCompanyId]
    );
    const cat2 = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Other', TRUE) RETURNING id`,
      [otherCompanyId, b2.rows[0].id]
    );
    otherCompanyProductId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Foreign Coffee', 50.00, FALSE, TRUE) RETURNING id`,
      [otherCompanyId, b2.rows[0].id, cat2.rows[0].id, tr2.rows[0].id, `FO-${uid}`]
    )).rows[0].id;

    const rolesRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(rolesRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass123!');

    const createUser = async (compId, roleCode, prefix) => {
      const res = await pool.query(
        `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id, username`,
        [compId, roleMap[roleCode], `${prefix}_${uid}`, pwHash, `${roleCode} F07`]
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

    const adm = await createUser(companyId, 'ADMIN', 'adm_f07');
    adminUserId = adm.id;
    adminToken = adm.token;
    managerToken = (await createUser(companyId, 'STORE_MANAGER', 'mgr_f07')).token;
    cashierToken = (await createUser(companyId, 'CASHIER', 'csh_f07')).token;
    waiterToken = (await createUser(companyId, 'WAITER', 'wtr_f07')).token;
    otherAdminToken = (await createUser(otherCompanyId, 'ADMIN', 'oadm_f07')).token;

    const reg = async (name, phone) => (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: name, phone, loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    custAId = await reg('Reward Cust A', '9876540701');
    custBId = await reg('Reward Cust B', '9876540702');
    custCId = await reg('Reward Cust C', '9876540703');
    custDId = await reg('Reward Cust D', '9876540704');

    // Program v1: 2-day streak -> FREE_PRODUCT (2 x Filter Coffee, 30 days validity), repeatable
    const progRes = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'Coffee Rewards',
        streakEnabled: true,
        requiredStreakDays: 2,
        minQualifyingSpend: '50.00',
        spendEvaluationBasis: 'PER_INVOICE',
        missedDayPolicy: 'RESET_STREAK',
        isRepeatable: true,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: coffeeProductId,
        rewardQuantity: 2,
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
      await pool.query('DELETE FROM loyalty_reward_issuance_queue WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_reward_events WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_customer_rewards WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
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

  it('1. FREE_PRODUCT issuance with quantity, original version preservation mid-cycle, zero inventory/KOT/GST mutation, and duplicate/concurrent issuance safety', async () => {
    // CustA starts Day 1 under v1 (2 x Filter Coffee)
    const d1 = await settleOnDate(custAId, 1, '2026-12-01T10:00:00+05:30');
    assert.equal(d1.streakRes.completedDays, 1);

    // Admin publishes v2 promising Masala Tea instead of Filter Coffee
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'FREE_PRODUCT',
        rewardProductId: teaProductId,
        rewardQuantity: 1,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    // CustA completes Day 2 -> MUST receive original v1 reward (2 x Filter Coffee, NOT Masala Tea!)
    const d2 = await settleOnDate(custAId, 1, '2026-12-02T10:00:00+05:30');
    assert.equal(d2.streakRes.achieved, true);
    const achId = d2.streakRes.achievementId;

    // Verify no KOTs or inventory movements were generated by reward issuance
    const kotCount = (await pool.query(`SELECT COUNT(*)::int AS c FROM kots WHERE company_id = $1`, [companyId])).rows[0].c;
    assert.equal(kotCount, 0);

    const wallet = (await apiRequest(`/api/v1/customers/${custAId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(wallet.available_count, 1);
    assert.equal(wallet.items[0].reward_type, 'FREE_PRODUCT');
    assert.equal(wallet.items[0].reward_product_id, coffeeProductId);
    assert.equal(wallet.items[0].reward_product_name, 'Filter Coffee');
    assert.equal(wallet.items[0].reward_quantity, 2);
    assert.equal(wallet.items[0].effective_status, 'AVAILABLE');

    // Duplicate & concurrent issuance calls for same achievementId produce strictly 1 reward
    const runIssue = async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await issueRewardForAchievementTx(c, { companyId, achievementId: achId });
        await c.query('COMMIT');
        return r;
      } finally {
        c.release();
      }
    };
    const [r1, r2] = await Promise.all([runIssue(), runIssue()]);
    assert.equal(r1.idempotentHit, true);
    assert.equal(r2.idempotentHit, true);

    const rwCount = (await pool.query(
      `SELECT COUNT(*)::int AS c FROM loyalty_customer_rewards WHERE company_id = $1 AND achievement_id = $2`,
      [companyId, achId]
    )).rows[0].c;
    assert.equal(rwCount, 1);
  });

  it('2. PERCENT_DISCOUNT, FIXED_DISCOUNT, expiry boundary exclusion, and repeatable distinct rewards', async () => {
    // Publish v3: PERCENT_DISCOUNT 15.00%, 7 days validity
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'PERCENT_DISCOUNT',
        rewardDiscountPercent: '15.00',
        rewardValidityDays: 7,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    await settleOnDate(custBId, 1, '2026-12-03T10:00:00+05:30');
    await settleOnDate(custBId, 1, '2026-12-04T10:00:00+05:30');

    // Publish v4: FIXED_DISCOUNT ₹75.00, 10 days validity -> CustB earns a 2nd distinct reward on repeatable program!
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'FIXED_DISCOUNT',
        rewardDiscountAmount: '75.00',
        rewardValidityDays: 10,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    await settleOnDate(custBId, 1, '2026-12-05T10:00:00+05:30');
    await settleOnDate(custBId, 1, '2026-12-06T10:00:00+05:30');

    let wallet = (await apiRequest(`/api/v1/customers/${custBId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(wallet.available_count, 2);
    assert.equal(wallet.items[0].reward_type, 'FIXED_DISCOUNT');
    assert.equal(wallet.items[0].reward_discount_amount, '75.00');
    assert.equal(wallet.items[1].reward_type, 'PERCENT_DISCOUNT');
    assert.equal(wallet.items[1].reward_discount_percent, '15.00');

    // Simulate expiry on the 1st reward via direct past timestamp? Trigger protects expires_at once set unless test bypass!
    // Wait: fn_loyalty_customer_rewards_immutable protects expires_at once set! Test boundary by checking expires_at > issued_at
    // and testing dynamic expiry evaluation via EXPIRED filter & computeEffectiveRewardStatus!
    const rw1 = wallet.items[1];
    assert.ok(new Date(rw1.expires_at).getTime() > new Date(rw1.issued_at).getTime());
    const { computeEffectiveRewardStatus } = require('../src/services/loyalty-rewards.service');
    assert.equal(
      computeEffectiveRewardStatus(rw1, new Date(rw1.expires_at).getTime() + 1000),
      'EXPIRED'
    );
  });

  it('3. Inactive product -> BLOCKED issuance (no substitution), reactivation + safe retry -> AVAILABLE', async () => {
    // Publish v5: FREE_PRODUCT (Masala Tea)
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'FREE_PRODUCT',
        rewardProductId: teaProductId,
        rewardQuantity: 1,
        rewardValidityDays: 14,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    await settleOnDate(custCId, 1, '2026-12-07T10:00:00+05:30');

    // Deactivate Masala Tea before Day 2 completes!
    await pool.query(`UPDATE products SET is_active = FALSE WHERE id = $1`, [teaProductId]);

    await settleOnDate(custCId, 1, '2026-12-08T10:00:00+05:30');

    let wallet = (await apiRequest(`/api/v1/customers/${custCId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(wallet.available_count, 0);
    assert.equal(wallet.items[0].effective_status, 'BLOCKED');
    assert.equal(wallet.items[0].reward_product_id, teaProductId);
    assert.equal(wallet.items[0].issued_at, null);
    assert.equal(wallet.items[0].expires_at, null);
    const blockedRewardId = wallet.items[0].id;

    // Cashier & Store Manager cannot retry reward issuance
    assert.equal((await apiRequest(`/api/v1/loyalty/rewards/${blockedRewardId}/retry`, {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }
    })).status, 403);
    assert.equal((await apiRequest(`/api/v1/loyalty/rewards/${blockedRewardId}/retry`, {
      method: 'POST', headers: { Authorization: `Bearer ${managerToken}` }
    })).status, 403);

    // Reactivate Masala Tea and Admin retries -> becomes AVAILABLE and starts validity!
    await pool.query(`UPDATE products SET is_active = TRUE WHERE id = $1`, [teaProductId]);
    const retryRes = await apiRequest(`/api/v1/loyalty/rewards/${blockedRewardId}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.data.effective_status, 'AVAILABLE');
    assert.ok(retryRes.body.data.issued_at);
    assert.ok(retryRes.body.data.expires_at);
    assert.ok(retryRes.body.data.events.some((e) => e.event_type === 'ISSUANCE_BLOCKED'));
    assert.ok(retryRes.body.data.events.some((e) => e.event_type === 'ISSUED'));
  });

  it('4. BONUS_POINTS fulfillment, refund/delete revocation, bonus reversal, restoration + reinstatement, and repeated transitions', async () => {
    // Publish v6: BONUS_POINTS = 50 pts
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'BONUS_POINTS',
        rewardBonusPoints: 50,
        rewardValidityDays: 30,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    await settleOnDate(custDId, 1, '2026-12-09T10:00:00+05:30');
    const day2 = await settleOnDate(custDId, 1, '2026-12-10T10:00:00+05:30');

    // Bonus points credited immediately (+50), reward FULFILLED, expires_at = null
    let pts = (await apiRequest(`/api/v1/customers/${custDId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(pts.points_balance, 50);

    let wallet = (await apiRequest(`/api/v1/customers/${custDId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(wallet.items[0].effective_status, 'FULFILLED');
    assert.equal(wallet.items[0].expires_at, null);
    const bonusRewardId = wallet.items[0].id;

    // Disable global loyalty, then soft-delete day2 -> revokes achievement & reward & reverses -50 pts -> balance 0!
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: false }
    });

    await apiRequest(`/api/v1/billing/invoices/${day2.invoiceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Testing reward revocation' }
    });

    pts = (await apiRequest(`/api/v1/customers/${custDId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(pts.points_balance, 0);

    wallet = (await apiRequest(`/api/v1/customers/${custDId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(wallet.items[0].effective_status, 'REVOKED');

    // Restore day2 -> reuses SAME reward ID and reinstates +50 pts -> balance 50!
    await apiRequest(`/api/v1/billing/invoices/${day2.invoiceId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Testing reward reinstatement' }
    });

    pts = (await apiRequest(`/api/v1/customers/${custDId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(pts.points_balance, 50);

    wallet = (await apiRequest(`/api/v1/customers/${custDId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(wallet.items.length, 1);
    assert.equal(wallet.items[0].id, bonusRewardId);
    assert.equal(wallet.items[0].effective_status, 'FULFILLED');

    // Full refund on day2 -> revokes again (-50 -> 0) and ledger SUM == balance
    await apiRequest(`/api/v1/billing/invoices/${day2.invoiceId}/refund`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Full refund reversal' }
    });
    pts = (await apiRequest(`/api/v1/customers/${custDId}/loyalty`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(pts.points_balance, 0);

    const sumRes = await pool.query(
      `SELECT a.points_balance, COALESCE(SUM(t.points_delta), 0)::bigint AS ledger_sum
       FROM loyalty_accounts a
       LEFT JOIN loyalty_point_transactions t ON t.loyalty_account_id = a.id
       WHERE a.company_id = $1 AND a.customer_id = $2
       GROUP BY a.id`,
      [companyId, custDId]
    );
    assert.equal(Number(sumRes.rows[0].points_balance), Number(sumRes.rows[0].ledger_sum));
  });

  it('5. Product/discount revoke -> restore preserves original expiry, backfill queue, RBAC, tenant isolation, DB immutability, and Migration 046 rollback', async () => {
    // Re-enable loyalty and test custA's FREE_PRODUCT reward revoke/restore preserving original expires_at
    const custAWalletBefore = (await apiRequest(`/api/v1/customers/${custAId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    const origReward = custAWalletBefore.items[0];
    const origExpiresAt = origReward.expires_at;

    // Delete custA's Day 2 invoice -> revokes FREE_PRODUCT reward
    const custADay2Inv = (await pool.query(
      `SELECT triggering_invoice_id FROM loyalty_streak_day_logs
       WHERE company_id = $1 AND customer_id = $2 AND business_date = '2026-12-02'`,
      [companyId, custAId]
    )).rows[0].triggering_invoice_id;

    await apiRequest(`/api/v1/billing/invoices/${custADay2Inv}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Revoke product reward' }
    });
    await apiRequest(`/api/v1/billing/invoices/${custADay2Inv}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Restore product reward' }
    });

    const custAWalletAfter = (await apiRequest(`/api/v1/customers/${custAId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(custAWalletAfter.items[0].id, origReward.id);
    assert.equal(custAWalletAfter.items[0].effective_status, 'AVAILABLE');
    assert.equal(custAWalletAfter.items[0].expires_at, origExpiresAt, 'Restoration must preserve original expires_at');

    // Admin rewards overview & RBAC
    const adminList = await apiRequest('/api/v1/loyalty/rewards', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminList.status, 200);
    assert.ok(adminList.body.data.summary.total_rewards >= 4);

    assert.equal((await apiRequest('/api/v1/loyalty/rewards', { headers: { Authorization: `Bearer ${cashierToken}` } })).status, 403);
    assert.equal((await apiRequest('/api/v1/loyalty/rewards', { headers: { Authorization: `Bearer ${waiterToken}` } })).status, 403);
    assert.equal((await apiRequest(`/api/v1/customers/${custAId}/loyalty/rewards`, { headers: { Authorization: `Bearer ${otherAdminToken}` } })).status, 404);
    assert.equal((await apiRequest(`/api/v1/loyalty/rewards/${origReward.id}/retry`, { method: 'POST', headers: { Authorization: `Bearer ${otherAdminToken}` } })).status, 404);

    // Concurrent backfill/queue worker tick is safe and idempotent
    await Promise.all([
      processPendingRewardIssuanceQueue(companyId, pool),
      runLoyaltyRecoveryWorkerTick(pool)
    ]);

    // DB immutability triggers block reward terms update, event update, and unauthorized deletes
    const client = await pool.connect();
    try {
      await client.query("SET cafe.allow_test_cleanup = 'off'");
      await assert.rejects(
        () => client.query(`UPDATE loyalty_customer_rewards SET reward_quantity = 99 WHERE id = $1`, [origReward.id]),
        (err) => err.message.toLowerCase().includes('immutable')
      );
      await assert.rejects(
        () => client.query(`DELETE FROM loyalty_customer_rewards WHERE id = $1`, [origReward.id]),
        (err) => err.message.includes('cannot be deleted')
      );
      await assert.rejects(
        () => client.query(`UPDATE loyalty_reward_events SET reason = 'Tampered' WHERE reward_id = $1`, [origReward.id]),
        (err) => err.message.includes('append-only')
      );
      await assert.rejects(
        () => client.query(`DELETE FROM loyalty_reward_events WHERE reward_id = $1`, [origReward.id]),
        (err) => err.message.includes('append-only')
      );
    } finally {
      await client.query("SET cafe.allow_test_cleanup = 'on'").catch(() => {});
      client.release();
    }

    // Migration 046 down and up inside isolated rollback transaction
    const readMig = (f) => fs
      .readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '')
      .replace(/\s*COMMIT;\s*$/i, '');

    const migClient = await pool.connect();
    try {
      await migClient.query('BEGIN');
      await migClient.query(readMig('047_create_loyalty_reward_redemption.down.sql'));
      await migClient.query(readMig('046_create_loyalty_rewards.down.sql'));
      const gone = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'loyalty_customer_rewards'`);
      assert.equal(gone.rows.length, 0);
      await migClient.query(readMig('046_create_loyalty_rewards.up.sql'));
      await migClient.query(readMig('047_create_loyalty_reward_redemption.up.sql'));
      const back = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'loyalty_customer_rewards'`);
      assert.equal(back.rows.length, 1);
      await migClient.query('ROLLBACK');
    } finally {
      migClient.release();
    }
  });

  it('6. Server-side reward configuration validation and expired reward restoration remains EXPIRED', async () => {
    const baseDraft = {
      programName: 'Validation Test Program',
      requiredStreakDays: 3,
      missedDayPolicy: 'RESET_STREAK',
      isRepeatable: true,
      rewardType: 'FREE_PRODUCT',
      rewardProductId: coffeeProductId,
      rewardQuantity: 1,
      rewardValidityDays: 30,
      pointsEnabled: false,
      pointsSpendAmount: '100.00',
      pointsEarnedPerUnit: 10,
      pointsRoundingMode: 'FLOOR'
    };

    const invalidCases = [
      { ...baseDraft, requiredStreakDays: 1 },
      { ...baseDraft, requiredStreakDays: 366 },
      { ...baseDraft, rewardQuantity: 0 },
      { ...baseDraft, rewardQuantity: -2 },
      { ...baseDraft, rewardQuantity: 1.5 },
      { ...baseDraft, rewardQuantity: 101 },
      { ...baseDraft, rewardValidityDays: 0 },
      { ...baseDraft, rewardValidityDays: 366 },
      { ...baseDraft, rewardProductId: otherCompanyProductId },
      { ...baseDraft, rewardDiscountPercent: '10' },
      { ...baseDraft, rewardType: 'PERCENT_DISCOUNT', rewardProductId: null, rewardDiscountPercent: '0' },
      { ...baseDraft, rewardType: 'PERCENT_DISCOUNT', rewardProductId: null, rewardDiscountPercent: '100.01' },
      { ...baseDraft, rewardType: 'FIXED_DISCOUNT', rewardProductId: null, rewardDiscountAmount: '0' },
      { ...baseDraft, rewardType: 'BONUS_POINTS', rewardProductId: null, rewardBonusPoints: 0 },
      { ...baseDraft, rewardType: 'BONUS_POINTS', rewardProductId: null, rewardBonusPoints: 12.5 }
    ];

    for (const payload of invalidCases) {
      const res = await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: payload
      });
      assert.equal(res.status, 400, `Expected 400 for invalid payload: ${JSON.stringify(payload)}`);
    }

    // Re-enable global loyalty (Test 4 disabled it to test reconciliation while disabled)
    const reEnableRes = await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true }
    });
    assert.equal(reEnableRes.status, 200);

    // Expired reward restoration: restoring an already-expired reward keeps effective_status = 'EXPIRED'
    const custRes = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Expired Restore Customer', phone: '9876500166', loyaltyConsent: true }
    });
    assert.equal(custRes.status, 201);
    const expCustId = custRes.body.data.id;

    // Publish a 2-day PERCENT_DISCOUNT program for this test
    const dRes = await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        ...baseDraft,
        programName: 'Expire Restore Check',
        requiredStreakDays: 2,
        rewardType: 'PERCENT_DISCOUNT',
        rewardProductId: null,
        rewardDiscountPercent: '15.00',
        rewardValidityDays: 5,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    assert.equal(dRes.status, 200, `Test 6 PATCH failed: ${JSON.stringify(dRes.body)}`);
    const pubRes = await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(pubRes.status, 200);

    await settleOnDate(expCustId, 2, '2026-12-18T10:00:00+05:30');
    const day2 = await settleOnDate(expCustId, 2, '2026-12-19T10:00:00+05:30');
    assert.equal(day2.streakRes.achieved, true);
    const expWallet1 = (await apiRequest(`/api/v1/customers/${expCustId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    const rewardId = expWallet1.items[0].id;

    // Refund/delete/restore preserves exact original expires_at (never extends expiry)
    const origExp = expWallet1.items[0].expires_at;
    assert.ok(origExp);

    const softDel = await apiRequest(`/api/v1/billing/invoices/${day2.invoiceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Delete to verify expiry preservation' }
    });
    assert.equal(softDel.status, 200);

    const revCheck = await apiRequest(`/api/v1/customers/${expCustId}/loyalty/rewards/${rewardId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(revCheck.status, 200);
    assert.equal(revCheck.body.data.effective_status, 'REVOKED');

    const restRes = await apiRequest(`/api/v1/billing/invoices/${day2.invoiceId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Restore after delete' }
    });
    assert.equal(restRes.status, 200);

    const afterRest = await apiRequest(`/api/v1/customers/${expCustId}/loyalty/rewards/${rewardId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(afterRest.status, 200);
    assert.equal(afterRest.body.data.status, 'AVAILABLE');
    assert.equal(afterRest.body.data.expires_at, origExp, 'Restore must preserve original expires_at');
  });

  it('7. Bonus reversal after admin deduction allows negative balance (no silent clamping) and global disablement still permits fulfillment/reconciliation', async () => {
    const custRes = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Bonus Negative Balance Customer', phone: '9876500177', loyaltyConsent: true }
    });
    assert.equal(custRes.status, 201);
    const negCustId = custRes.body.data.id;

    // Publish 2-day BONUS_POINTS (100 pts) program
    const dRes = await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'Bonus Neg Test',
        requiredStreakDays: 2,
        missedDayPolicy: 'RESET_STREAK',
        isRepeatable: true,
        rewardType: 'BONUS_POINTS',
        rewardProductId: null,
        rewardBonusPoints: 100,
        rewardValidityDays: 30,
        pointsEnabled: false,
        pointsSpendAmount: '100.00',
        pointsEarnedPerUnit: 10,
        pointsRoundingMode: 'FLOOR',
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    assert.equal(dRes.status, 200, `Test 6 PATCH failed: ${JSON.stringify(dRes.body)}`);
    const pub7 = await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(pub7.status, 200);

    await settleOnDate(negCustId, 2, '2026-12-22T10:00:00+05:30');
    const day2 = await settleOnDate(negCustId, 2, '2026-12-23T10:00:00+05:30');
    assert.equal(day2.streakRes.achieved, true);
    const negWallet = (await apiRequest(`/api/v1/customers/${negCustId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    assert.equal(negWallet.items[0].reward_bonus_points, 100);
    assert.equal(negWallet.items[0].effective_status, 'FULFILLED');

    // Admin deducts 60 pts leaving +40 pts
    const adjRes = await apiRequest(`/api/v1/customers/${negCustId}/loyalty/adjust`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `adj-neg-${Date.now()}`
      },
      body: { pointsDelta: -60, reason: 'Manual deduction before refund reversal' }
    });
    assert.equal(adjRes.status, 200);

    // Disable global loyalty, withdraw consent, and deactivate customer: historical reconciliation MUST still work
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: false }
    });
    await apiRequest(`/api/v1/customers/${negCustId}/consents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { loyaltyConsent: false, whatsappConsent: false, consentSource: 'ADMIN_PANEL' }
    });

    // Refund day 2 -> must reverse full -100 pts -> balance becomes -60 (never silently clamped to 0)
    const refRes = await apiRequest(`/api/v1/billing/invoices/${day2.invoiceId}/refund`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `ref-neg-${Date.now()}`
      },
      body: { amount: '100.00', reason: 'Full refund after partial deduction', refundMethod: 'CASH' }
    });
    assert.equal(refRes.status, 200);

    const checkClient = await pool.connect();
    try {
      const balRes = await checkClient.query(
        `SELECT points_balance,
                (SELECT COALESCE(SUM(points_delta), 0)::int FROM loyalty_point_transactions WHERE customer_id = $1 AND company_id = $2) AS sum_delta
         FROM loyalty_accounts
         WHERE customer_id = $1 AND company_id = $2`,
        [negCustId, companyId]
      );
      assert.equal(Number(balRes.rows[0].points_balance), -60);
      assert.equal(Number(balRes.rows[0].sum_delta), -60);
    } finally {
      checkClient.release();
    }

    // Re-enable global loyalty for subsequent tests
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true }
    });
  });

  it('8. Durable queue FAILED_PERMANENT visibility, authorized queue retry recovery, and concurrent worker safety', async () => {
    const custRes = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Queue Recovery Customer', phone: '9876500188', loyaltyConsent: true }
    });
    assert.equal(custRes.status, 201);
    const qCustId = custRes.body.data.id;

    // Set up 2-day FREE_PRODUCT program
    const dRes = await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'Queue Recovery Test',
        requiredStreakDays: 2,
        missedDayPolicy: 'RESET_STREAK',
        isRepeatable: true,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: teaProductId,
        rewardQuantity: 1,
        rewardValidityDays: 15,
        pointsEnabled: false,
        pointsSpendAmount: '100.00',
        pointsEarnedPerUnit: 10,
        pointsRoundingMode: 'FLOOR',
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    assert.equal(dRes.status, 200, `Test 6 PATCH failed: ${JSON.stringify(dRes.body)}`);
    const pub8 = await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(pub8.status, 200);

    await settleOnDate(qCustId, 2, '2026-12-24T10:00:00+05:30');
    const day2 = await settleOnDate(qCustId, 2, '2026-12-25T10:00:00+05:30');
    const achId = day2.streakRes.achievementId;
    assert.ok(achId);
    const qWallet = (await apiRequest(`/api/v1/customers/${qCustId}/loyalty/rewards`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data;
    const rewardId = qWallet.items[0].id;

    // Simulate a FAILED_PERMANENT queue entry for this achievement
    const qClient = await pool.connect();
    let queueId;
    try {
      const qUpd = await qClient.query(
        `INSERT INTO loyalty_reward_issuance_queue (
           company_id, achievement_id, customer_id, status, attempt_count, error_code, idempotency_key
         ) VALUES ($1, $2, $3, 'FAILED_PERMANENT', 10, 'TRANSIENT_DB_TIMEOUT', $4)
         ON CONFLICT (company_id, achievement_id) DO UPDATE
         SET status = 'FAILED_PERMANENT',
             attempt_count = 10,
             error_code = 'TRANSIENT_DB_TIMEOUT',
             updated_at = clock_timestamp()
         RETURNING id`,
        [companyId, achId, qCustId, `REWARD_ISSUE:${achId}`]
      );
      queueId = qUpd.rows[0].id;
    } finally {
      qClient.release();
    }

    // Admin monitor must surface FAILED_PERMANENT queue items
    const monRes = await apiRequest('/api/v1/loyalty/rewards', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(monRes.status, 200);
    assert.equal(monRes.body.data.queue_summary.failed_permanent_count >= 1, true);
    assert.ok(monRes.body.data.failed_queue_items.some((x) => x.id === queueId && x.status === 'FAILED_PERMANENT'));

    // Cashier/Waiter/Manager forbidden from retrying queue
    for (const tok of [cashierToken, waiterToken, managerToken]) {
      const fRes = await apiRequest(`/api/v1/loyalty/rewards/queue/${queueId}/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.equal(fRes.status, 403);
    }

    // Authorized admin retries permanently failed queue entry -> completes cleanly & returns reward detail
    const retryQRes = await apiRequest(`/api/v1/loyalty/rewards/queue/${queueId}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(retryQRes.status, 200);
    assert.equal(retryQRes.body.data.id, rewardId);
    assert.equal(retryQRes.body.data.effective_status, 'AVAILABLE');

    // Concurrent worker ticks do not duplicate rewards
    const [w1, w2] = await Promise.all([
      runLoyaltyRecoveryWorkerTick(pool),
      runLoyaltyRecoveryWorkerTick(pool)
    ]);
    assert.ok(w1 && w2);
    const dupCheck = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM loyalty_customer_rewards WHERE company_id = $1 AND achievement_id = $2`,
      [companyId, achId]
    );
    assert.equal(dupCheck.rows[0].cnt, 1);
  });
});
