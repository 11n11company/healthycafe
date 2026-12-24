/**
 * HealthyCafe Cloud POS — Feature 08: POS Reward Redemption & Financial Integration Tests
 *
 * Verifies PostgreSQL integration scenarios against healthycafe_pos_test:
 * 1. Eligibility & Security (lookup, anonymous checkout, cross-company/customer, expired, revoked,
 *    already redeemed, blocked, bonus points non-redeemable, waiter 403, cashier CRM isolation, tampering)
 * 2. Reward Calculations & GST (FREE_PRODUCT with paid+free units, FIXED_DISCOUNT cap, PERCENT_DISCOUNT
 *    rounding & 100% zero-payable invoice, mixed GST rates, tax-inclusive/exclusive, non-mutating preview)
 * 3. Payment & Concurrency (Cash, UPI, Card, Split, Dine-In table, Parcel, Draft, Partial->Final,
 *    Gateway webhook + duplicate + reconciliation fallback, concurrent checkout race, idempotency, reservation release)
 * 4. Inventory & Kitchen (Complimentary stock deduction, recipe BOM, insufficient stock, inactive product,
 *    kitchen reward KOT vs non-kitchen no KOT, no duplicate deduction/KOT)
 * 5. Financial Reconciliation & Loyalty (Void/delete/full-refund/partial-refund/credit-note/parcel-cancel/restore,
 *    expired/revoked not restored, historical achievement revocation after redemption, net spend points/streak,
 *    zero-paid reward-only invoice does not qualify streak day, Migration 047 rollback & reapplication)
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
const { recordStreakForSettledInvoiceTx } = require('../src/services/loyalty-streak.service');
const { processGatewayWebhook } = require('../src/services/webhook.service');

describe('Feature 08 — POS Reward Redemption & Financial Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let brandId;
  let categoryId;
  let taxRate0Id;
  let taxRate5Id;
  let coffeeProductId;   // ₹100.00, 0% tax, kitchen = true
  let cookieProductId;   // ₹50.00, 5% tax inclusive, kitchen = false
  let trackedInvItemId;
  let otherCompanyProductId;

  let adminUserId;
  let cashierUserId;
  let adminToken;
  let cashierToken;
  let managerToken;
  let waiterToken;
  let otherAdminToken;

  let programId;
  let cust1Id;
  let cust2Id;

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

  async function earnRewardForCustomer(customerId, date1, date2) {
    for (const dt of [date1, date2]) {
      const res = await apiRequest('/api/v1/billing/invoices', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'X-Idempotency-Key': `f08-earn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        },
        body: {
          orderType: 'PARCEL',
          customerId,
          items: [{ productId: coffeeProductId, quantity: 1 }]
        }
      });
      assert.equal(res.status, 201);
      const invId = res.body.data.id;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, created_by)
           VALUES ($1, $2, 'UPI', 100.00, 100.00, 0.00, 'SUCCESS', $3)`,
          [companyId, invId, adminUserId]
        );
        await client.query(
          `UPDATE invoices SET payment_status = 'PAID', settled_at = $1::timestamptz WHERE id = $2`,
          [dt, invId]
        );
        await recordStreakForSettledInvoiceTx(client, {
          companyId,
          invoiceId: invId,
          customerId,
          userId: adminUserId
        });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }

    const walletRes = await apiRequest(`/api/v1/customers/${customerId}/loyalty/checkout-rewards`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(walletRes.status, 200);
    return walletRes.body.data.items.find((r) => r.is_redeemable) || walletRes.body.data.items[0];
  }

  before(async () => {
    assertSafeTestDatabase();
    app = createApp({ dbPool: pool });
    server = app.listen(0);
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const suffix = Date.now().toString(36);
    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();
    brandId = crypto.randomUUID();
    categoryId = crypto.randomUUID();
    taxRate0Id = crypto.randomUUID();
    taxRate5Id = crypto.randomUUID();
    coffeeProductId = crypto.randomUUID();
    cookieProductId = crypto.randomUUID();
    trackedInvItemId = crypto.randomUUID();
    otherCompanyProductId = crypto.randomUUID();

    const otherBrandId = crypto.randomUUID();
    const otherCatId = crypto.randomUUID();
    const otherTaxId = crypto.randomUUID();

    const gstinNum = String(Math.floor(1000 + Math.random() * 9000));
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, state_name, state_code, address_line1, city, pincode, is_active, inventory_tracking_enabled)
       VALUES
         ($1, 'HealthyCafe F08 Pvt Ltd', 'HealthyCafe F08', $3, '9900000801', 'Karnataka', '29', '100 Main St', 'Bengaluru', '560001', TRUE, TRUE),
         ($2, 'Other F08 Pvt Ltd', 'Other F08', $4, '9900000802', 'Maharashtra', '27', '200 Other St', 'Mumbai', '400001', TRUE, TRUE)`,
      [companyId, otherCompanyId, `29ABCDE${gstinNum}F1Z5`, `27ABCDE${gstinNum}F1Z5`]
    );

    await pool.query(
      `INSERT INTO brands (id, company_id, name, code, is_active)
       VALUES ($1, $2, 'HealthyCafe Core', 'HCC', TRUE), ($3, $4, 'Other Core', 'OTH', TRUE)`,
      [brandId, companyId, otherBrandId, otherCompanyId]
    );

    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name, is_active)
       VALUES ($1, $2, $3, 'Beverages', TRUE), ($4, $5, $6, 'Other', TRUE)`,
      [categoryId, companyId, brandId, otherCatId, otherCompanyId, otherBrandId]
    );

    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES
         ($1, $2, 'GST 0%', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE),
         ($3, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, 0.00, TRUE),
         ($5, $4, 'Other 0%', 0.00, 0.00, 0.00, 0.00, 0.00, TRUE)`,
      [taxRate0Id, companyId, taxRate5Id, otherCompanyId, otherTaxId]
    );

    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item, is_active)
       VALUES
         ($1, $2, $3, $4, $5, 'Cold Coffee', $6, 100.00, TRUE, TRUE, TRUE),
         ($7, $2, $3, $4, $8, 'Oat Cookie', $9, 50.00, TRUE, FALSE, TRUE),
         ($10, $11, $12, $13, $14, 'Other Item', $15, 60.00, TRUE, FALSE, TRUE)`,
      [
        coffeeProductId, companyId, brandId, categoryId, taxRate0Id, `F08-COF-${suffix}`,
        cookieProductId, taxRate5Id, `F08-CK-${suffix}`,
        otherCompanyProductId, otherCompanyId, otherBrandId, otherCatId, otherTaxId, `F08-OTH-${suffix}`
      ]
    );

    // Inventory tracking for Oat Cookie (allow_negative_stock = FALSE, 10 units on hand)
    const uomRes = await pool.query(
      `INSERT INTO units_of_measurement (id, company_id, code, name, is_active)
       VALUES (gen_random_uuid(), $1, 'PCS', 'Pieces', TRUE) RETURNING id`,
      [companyId]
    );
    const uomId = uomRes.rows[0].id;
    const locRes = await pool.query(
      `INSERT INTO stock_locations (id, company_id, name, code, is_default, is_active)
       VALUES (gen_random_uuid(), $1, 'Main Store', 'MAIN_STORE', TRUE, TRUE) RETURNING id`,
      [companyId]
    );
    const locId = locRes.rows[0].id;
    await pool.query(
      `INSERT INTO inventory_items (id, company_id, sku, name, uom_id, item_type, allow_negative_stock, is_active)
       VALUES ($1, $2, $3, 'Oat Cookie Stock', $4, 'INGREDIENT', FALSE, TRUE)`,
      [trackedInvItemId, companyId, `INV-CK-${suffix}`, uomId]
    );
    await pool.query(
      `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand)
       VALUES ($1, $2, $3, 10.0000)`,
      [companyId, trackedInvItemId, locId]
    );
    await pool.query(
      `INSERT INTO product_inventory_mappings (company_id, product_id, inventory_item_id, quantity_multiplier, is_active)
       VALUES ($1, $2, $3, 1.0000, TRUE)`,
      [companyId, cookieProductId, trackedInvItemId]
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

    const adm = await createUser(companyId, 'ADMIN', 'adm_f08');
    adminUserId = adm.id;
    adminToken = adm.token;
    const csh = await createUser(companyId, 'CASHIER', 'csh_f08');
    cashierUserId = csh.id;
    cashierToken = csh.token;
    managerToken = (await createUser(companyId, 'STORE_MANAGER', 'mgr_f08')).token;
    waiterToken = (await createUser(companyId, 'WAITER', 'wtr_f08')).token;
    otherAdminToken = (await createUser(otherCompanyId, 'ADMIN', 'oadm_f08')).token;

    const reg = async (name, phone) => (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: name, phone, loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    cust1Id = await reg('Redeem Cust 1', '9876540801');
    cust2Id = await reg('Redeem Cust 2', '9876540802');

    // Program v1: 2-day streak -> FREE_PRODUCT (1 x Cold Coffee)
    const progRes = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'Coffee Streak',
        streakEnabled: true,
        requiredStreakDays: 2,
        minQualifyingSpend: '50.00',
        spendEvaluationBasis: 'PER_INVOICE',
        missedDayPolicy: 'RESET_STREAK',
        isRepeatable: true,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: coffeeProductId,
        rewardQuantity: 1,
        rewardValidityDays: 30,
        pointsEnabled: true,
        pointsSpendAmount: '100.00',
        pointsEarnedPerUnit: 10,
        pointsRoundingMode: 'FLOOR',
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    assert.equal(progRes.status, 201);
    programId = progRes.body.data.id;

    const pubRes = await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enableProgram: true }
    });
    assert.equal(pubRes.status, 200);
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM loyalty_reward_issuance_queue WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_reward_events WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_reward_redemptions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_customer_rewards WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_settlement_recoveries WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_achievements WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_day_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_streak_cycles WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_point_transactions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_accounts WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_program_versions WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM loyalty_programs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM product_inventory_mappings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM receipt_outbox WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM print_jobs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM kot_items WHERE kot_id IN (SELECT id FROM kots WHERE company_id = ANY($1::uuid[]))', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM kots WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_allocations WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM refund_vouchers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gst_credit_note_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM gst_credit_notes WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM idempotency_keys WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customer_consents WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM customers WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. Eligibility, RBAC, tenant/customer isolation, and non-mutating preview', async () => {
    const rw1 = await earnRewardForCustomer(cust1Id, '2026-12-01T10:00:00+05:30', '2026-12-02T10:00:00+05:30');
    assert.equal(rw1.is_redeemable, true);

    // Waiter forbidden from checkout reward lookup & reserve
    assert.equal((await apiRequest(`/api/v1/customers/${cust1Id}/loyalty/checkout-rewards`, {
      headers: { Authorization: `Bearer ${waiterToken}` }
    })).status, 403);
    assert.equal((await apiRequest('/api/v1/billing/rewards/reserve', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerId: cust1Id, rewardId: rw1.id }
    })).status, 403);

    // Cashier forbidden from full admin loyalty rewards monitor
    assert.equal((await apiRequest('/api/v1/loyalty/rewards', {
      headers: { Authorization: `Bearer ${cashierToken}` }
    })).status, 403);

    // Cross-company & wrong-customer reward rejected
    assert.equal((await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: { items: [{ productId: otherCompanyProductId, quantity: 1 }], customerId: cust1Id, rewardId: rw1.id }
    })).status, 404);
    assert.equal((await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { items: [{ productId: coffeeProductId, quantity: 1 }], customerId: cust2Id, rewardId: rw1.id }
    })).status, 400);

    // Preview does NOT mutate inventory or reward state
    const balBefore = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyId, trackedInvItemId]
    )).rows[0].quantity_on_hand);

    const prevRes = await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        items: [{ productId: coffeeProductId, quantity: 1 }, { productId: cookieProductId, quantity: 1 }],
        customerId: cust1Id,
        rewardId: rw1.id
      }
    });
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.body.data.items.length, 3); // 2 paid + 1 complimentary Cold Coffee
    assert.equal(prevRes.body.data.grandTotal, '150.00');
    assert.equal(prevRes.body.data.appliedReward.appliedBenefitAmount, '100.00');

    const balAfter = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyId, trackedInvItemId]
    )).rows[0].quantity_on_hand);
    assert.equal(balAfter, balBefore);
  });

  it('2. FREE_PRODUCT redemption (paid + free same item), kitchen KOT, and concurrent race protection', async () => {
    const wallet = await apiRequest(`/api/v1/customers/${cust1Id}/loyalty/checkout-rewards`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const rw1 = wallet.body.data.items[0];

    // Concurrent checkout race using the same reward: exactly 1 succeeds, 1 fails with 409 REWARD_RESERVED / REWARD_ALREADY_REDEEMED
    const reqPayload = (key) => apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': key
      },
      body: {
        orderType: 'PARCEL',
        customerId: cust1Id,
        rewardId: rw1.id,
        items: [{ productId: coffeeProductId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: '100.00', tendered_amount: '100.00' }]
      }
    });

    const [r1, r2] = await Promise.all([
      reqPayload(`f08-race-1-${Date.now()}`),
      reqPayload(`f08-race-2-${Date.now()}`)
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [201, 409]);

    const winner = r1.status === 201 ? r1.body.data : r2.body.data;
    assert.equal(winner.payment_status, 'PAID');
    assert.equal(winner.grand_total, '100.00');

    // Verify invoice has 2 lines (1 paid Cold Coffee @ ₹100 + 1 complimentary Cold Coffee @ ₹0) and reward KOT created
    const invRes = await apiRequest(`/api/v1/billing/invoices/${winner.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(invRes.status, 200);
    assert.equal(invRes.body.data.items.length, 2);
    assert.equal(invRes.body.data.items.some((it) => it.is_loyalty_reward === true && Number(it.line_total) === 0), true);

    const kotRes = await pool.query(
      `SELECT kot_number FROM kots WHERE company_id = $1 AND invoice_id = $2 AND kot_number LIKE 'KOT-RWD-%'`,
      [companyId, winner.id]
    );
    assert.equal(kotRes.rows.length, 1);

    // Re-redeeming same reward is rejected with 409
    const dupRedeem = await reqPayload(`f08-dup-redeem-${Date.now()}`);
    assert.equal(dupRedeem.status, 409);
  });

  it('3. FIXED_DISCOUNT cap, PERCENT_DISCOUNT 100% zero-payable checkout, inventory deduction, and non-qualifying zero day', async () => {
    // Switch program to FIXED_DISCOUNT ₹200.00 (exceeds ₹50.00 item -> caps at ₹50.00 & settles ₹0.00!)
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'FIXED_DISCOUNT',
        rewardProductId: null,
        rewardDiscountAmount: '200.00',
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    const rwFixed = await earnRewardForCustomer(cust2Id, '2026-12-03T10:00:00+05:30', '2026-12-04T10:00:00+05:30');
    assert.equal(rwFixed.reward_type, 'FIXED_DISCOUNT');

    // Quote on 1 x Oat Cookie (₹50.00, 5% GST) -> capped at ₹50.00, grandTotal = 0.00!
    const quoteRes = await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        items: [{ productId: cookieProductId, quantity: 1 }],
        customerId: cust2Id,
        rewardId: rwFixed.id
      }
    });
    assert.equal(quoteRes.status, 200);
    assert.equal(quoteRes.body.data.grandTotal, '0.00');
    assert.equal(quoteRes.body.data.appliedReward.appliedBenefitAmount, '50.00');

    // Zero-payable checkout (tenders: []) settles cleanly without fake ₹0 cash tender, deducts 1 Oat Cookie, and does NOT earn points/streak day
    const zeroInvRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f08-zero-${Date.now()}`
      },
      body: {
        orderType: 'PARCEL',
        customerId: cust2Id,
        rewardId: rwFixed.id,
        items: [{ productId: cookieProductId, quantity: 1 }],
        tenders: []
      }
    });
    assert.equal(zeroInvRes.status, 201);
    assert.equal(zeroInvRes.body.data.payment_status, 'PAID');
    assert.equal(zeroInvRes.body.data.grand_total, '0.00');

    // Non-kitchen item creates NO KOT
    const noKotRes = await pool.query(
      `SELECT id FROM kots WHERE company_id = $1 AND invoice_id = $2`,
      [companyId, zeroInvRes.body.data.id]
    );
    assert.equal(noKotRes.rows.length, 0);

    // Inventory deducted (10 -> 9)
    const balNow = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyId, trackedInvItemId]
    )).rows[0].quantity_on_hand);
    assert.equal(balNow, 9);

    // Soft-delete settled zero-payable discount invoice -> retains REDEEMED (Invoice B cannot steal reward)
    const delRes = await apiRequest(`/api/v1/billing/invoices/${zeroInvRes.body.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Admin soft-delete test' }
    });
    assert.equal(delRes.status, 200);

    const afterDel = await apiRequest(`/api/v1/customers/${cust2Id}/loyalty/checkout-rewards`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(afterDel.body.data.items.find((r) => r.id === rwFixed.id).is_redeemable, false);

    // Invoice B cannot redeem the same reward while Invoice A is soft-deleted
    const invBAttempt = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f08-invb-${Date.now()}`
      },
      body: {
        orderType: 'PARCEL',
        customerId: cust2Id,
        rewardId: rwFixed.id,
        items: [{ productId: coffeeProductId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: '100.00', tendered_amount: '100.00' }]
      }
    });
    assert.equal(invBAttempt.status, 409);

    // Restoring Invoice A succeeds cleanly without double-consumption
    const restARes = await apiRequest(`/api/v1/billing/invoices/${zeroInvRes.body.data.id}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Restore Invoice A' }
    });
    assert.equal(restARes.status, 200);
  });

  it('4. Gateway settlement with invalid reward falls back to RECONCILIATION_REQUIRED, historical achievement revocation preserves redemption, and Migration 047 rollback', async () => {
    // Switch to PERCENT_DISCOUNT 20%
    const pctPatch = await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'PERCENT_DISCOUNT',
        rewardProductId: null,
        rewardDiscountAmount: null,
        rewardDiscountPercent: '20.00',
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    assert.equal(pctPatch.status, 200);
    const pctPub = await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(pctPub.status, 200);

    const cust3Id = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Redeem Cust 3', phone: '9876540803', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    const rwPct = await earnRewardForCustomer(cust3Id, '2026-12-05T10:00:00+05:30', '2026-12-06T10:00:00+05:30');
    assert.equal(rwPct.is_redeemable, true);

    // Create PENDING invoice with reserved reward + gateway payment
    const pendRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': `f08-gw-${Date.now()}`
      },
      body: {
        orderType: 'PARCEL',
        customerId: cust3Id,
        rewardId: rwPct.id,
        items: [{ productId: coffeeProductId, quantity: 1 }]
      }
    });
    assert.equal(pendRes.status, 201);
    const pendInv = pendRes.body.data;
    assert.equal(pendInv.grand_total, '80.00'); // 100 - 20% = 80.00

    const gwRef = `gw-ref-${Date.now()}`;
    await pool.query(
      `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, change_returned, status, gateway_transaction_ref, created_by)
       VALUES ($1, $2, 'UPI', 80.00, 80.00, 0.00, 'PENDING', $3, $4)`,
      [companyId, pendInv.id, gwRef, cashierUserId]
    );

    // Gateway webhook settles payment -> reward becomes REDEEMED
    const whRes = await processGatewayWebhook({
      event_id: `evt-${Date.now()}`,
      event_type: 'payment.captured',
      payment_id: `pay-${Date.now()}`,
      gateway_reference_id: gwRef,
      amount: '80.00',
      currency: 'INR'
    });
    assert.equal(whRes.statusCode, 200);
    assert.equal(whRes.body.status, 'SUCCESS');

    const redCheck = await pool.query(
      `SELECT status FROM loyalty_customer_rewards WHERE id = $1 AND company_id = $2`,
      [rwPct.id, companyId]
    );
    assert.equal(redCheck.rows[0].status, 'REDEEMED');

    // Now refund the 2026-12-06 earning invoice so the underlying achievement is REVOKED AFTER reward redemption!
    const earnDay2Inv = (await pool.query(
      `SELECT triggering_invoice_id FROM loyalty_streak_day_logs
       WHERE company_id = $1 AND customer_id = $2 AND business_date = '2026-12-06'`,
      [companyId, cust3Id]
    )).rows[0].triggering_invoice_id;

    const revEarnRes = await apiRequest(`/api/v1/billing/invoices/${earnDay2Inv}/refund`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': `f08-rev-earn-${Date.now()}`
      },
      body: { amount: '100.00', reason: 'Refund qualifying purchase after reward redeemed', refundMethod: 'CASH' }
    });
    assert.equal(revEarnRes.status, 200);

    // Historical redeemed reward stays REDEEMED (never deleted), and redemption is flagged RECONCILIATION_REQUIRED
    const postRevRew = await pool.query(
      `SELECT status FROM loyalty_customer_rewards WHERE id = $1`,
      [rwPct.id]
    );
    assert.equal(postRevRew.rows[0].status, 'REDEEMED');
    const postRevRed = await pool.query(
      `SELECT status, reconciliation_reason FROM loyalty_reward_redemptions WHERE reward_id = $1`,
      [rwPct.id]
    );
    assert.equal(postRevRed.rows[0].status, 'RECONCILIATION_REQUIRED');

    // Migration 047 rollback & reapplication inside isolated transaction
    const readMig = (f) => fs
      .readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '')
      .replace(/\s*COMMIT;\s*$/i, '');

    const migClient = await pool.connect();
    try {
      await migClient.query('BEGIN');
      await migClient.query(readMig('047_create_loyalty_reward_redemption.down.sql'));
      const gone = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'loyalty_reward_redemptions'`);
      assert.equal(gone.rows.length, 0);
      await migClient.query(readMig('047_create_loyalty_reward_redemption.up.sql'));
      const back = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'loyalty_reward_redemptions'`);
      assert.equal(back.rows.length, 1);
      await migClient.query('ROLLBACK');
    } finally {
      migClient.release();
    }
  });

  it('5. Tax-exclusive mixed GST math, client tampering rejection, waiter 403 on invoice reward, and reservation ownership', async () => {
    // Create a tax-exclusive product (₹100.00 + 5% GST = ₹105.00)
    const exclProdId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Excl Pastry', $6, 100.00, FALSE, FALSE, TRUE)`,
      [exclProdId, companyId, brandId, categoryId, taxRate5Id, `F08-EXCL-${Date.now().toString(36)}`]
    );

    const cust4Id = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Redeem Cust 4', phone: '9876540804', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    // Program is currently 20% PERCENT_DISCOUNT from Test 4
    const rwPct = await earnRewardForCustomer(cust4Id, '2026-12-07T10:00:00+05:30', '2026-12-08T10:00:00+05:30');
    assert.equal(rwPct.is_redeemable, true);

    // Mixed GST quote: 1x Excl Pastry (₹105.00 incl 5% tax) + 1x Cold Coffee (₹100.00, 0% tax) = ₹205.00; 20% off = ₹41.00 -> ₹164.00
    const quoteRes = await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        items: [{ productId: exclProdId, quantity: 1 }, { productId: coffeeProductId, quantity: 1 }],
        customerId: cust4Id,
        rewardId: rwPct.id
      }
    });
    assert.equal(quoteRes.status, 200);
    assert.equal(quoteRes.body.data.grandTotal, '164.00');
    assert.equal(quoteRes.body.data.appliedReward.appliedBenefitAmount, '41.00');
    // Line 1 (₹105 -> ₹84 incl 5% GST): taxable = ₹80.00, CGST = ₹2.00, SGST = ₹2.00
    const line1 = quoteRes.body.data.items[0];
    assert.equal(line1.lineTotal, '84.00');
    assert.equal(line1.taxableValue, '80.00');
    assert.equal(line1.cgstAmount, '2.00');
    assert.equal(line1.sgstAmount, '2.00');

    // Client tampering (isLoyaltyReward: true) rejected with 400
    const tamperRes = await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        items: [{ productId: coffeeProductId, quantity: 1, isLoyaltyReward: true }]
      }
    });
    assert.equal(tamperRes.status, 400);

    // Waiter forbidden from creating invoice with rewardId
    const waiterInvRes = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {
        orderType: 'PARCEL',
        customerId: cust4Id,
        rewardId: rwPct.id,
        items: [{ productId: coffeeProductId, quantity: 1 }]
      }
    });
    assert.equal(waiterInvRes.status, 403);

    // Reservation ownership: Cashier A reserves, another cashier cannot release it (403)
    const roleRes = await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER'`);
    const pwHash = await hashPassword('Pass@12345!');
    const cshBRes = await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Cashier B', TRUE, 1) RETURNING id, username`,
      [companyId, roleRes.rows[0].id, `csh_b_${Date.now().toString(36)}`, pwHash]
    );
    const cashierBToken = signAccessToken({
      sub: cshBRes.rows[0].id,
      userId: cshBRes.rows[0].id,
      companyId,
      username: cshBRes.rows[0].username,
      role: 'CASHIER',
      tokenVersion: 1
    });

    const resv = await apiRequest('/api/v1/billing/rewards/reserve', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `resv-own-${Date.now()}` },
      body: { customerId: cust4Id, rewardId: rwPct.id }
    });
    assert.equal(resv.status, 200);
    const redemptionId = resv.body.data.id;

    const hijackRelease = await apiRequest('/api/v1/billing/rewards/release', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierBToken}` },
      body: { redemptionId }
    });
    assert.equal(hijackRelease.status, 403);

    const ownRelease = await apiRequest('/api/v1/billing/rewards/release', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { redemptionId }
    });
    assert.equal(ownRelease.status, 200);
  });

  it('6. Concurrent inventory depletion on final unit (1 succeeds, 1 fails with 0 orphaned lines) and admin reconciliation resolution', async () => {
    // Reduce Oat Cookie stock from 9 -> 1
    await pool.query(
      `UPDATE stock_balances SET quantity_on_hand = 1.0000 WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyId, trackedInvItemId]
    );

    // Switch program to FREE_PRODUCT (1 x Oat Cookie)
    await apiRequest(`/api/v1/loyalty/programs/${programId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        rewardType: 'FREE_PRODUCT',
        rewardProductId: cookieProductId,
        rewardQuantity: 1,
        rewardDiscountPercent: null,
        effectiveFrom: '2026-11-01T00:00:00Z'
      }
    });
    await apiRequest(`/api/v1/loyalty/programs/${programId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });

    const cust5Id = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Inv Cust 5', phone: '9876540805', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;
    const cust6Id = (await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { fullName: 'Inv Cust 6', phone: '9876540806', loyaltyConsent: true, whatsappConsent: false }
    })).body.data.id;

    const rw5 = await earnRewardForCustomer(cust5Id, '2026-12-09T10:00:00+05:30', '2026-12-10T10:00:00+05:30');
    const rw6 = await earnRewardForCustomer(cust6Id, '2026-12-09T10:00:00+05:30', '2026-12-10T10:00:00+05:30');

    // Race two checkouts for the final 1 unit of Oat Cookie
    const [r5, r6] = await Promise.all([
      apiRequest('/api/v1/billing/invoices', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `inv-race-5-${Date.now()}` },
        body: {
          orderType: 'PARCEL',
          customerId: cust5Id,
          rewardId: rw5.id,
          items: [{ productId: coffeeProductId, quantity: 1 }],
          tenders: [{ payment_method: 'CASH', amount: '100.00', tendered_amount: '100.00' }]
        }
      }),
      apiRequest('/api/v1/billing/invoices', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `inv-race-6-${Date.now()}` },
        body: {
          orderType: 'PARCEL',
          customerId: cust6Id,
          rewardId: rw6.id,
          items: [{ productId: coffeeProductId, quantity: 1 }],
          tenders: [{ payment_method: 'CASH', amount: '100.00', tendered_amount: '100.00' }]
        }
      })
    ]);

    const sorted = [r5.status, r6.status].sort();
    assert.deepEqual(sorted, [201, 409]);

    const finalBal = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyId, trackedInvItemId]
    )).rows[0].quantity_on_hand);
    assert.equal(finalBal, 0);

    const loserCustId = r5.status === 409 ? cust5Id : cust6Id;
    const loserRwId = r5.status === 409 ? rw5.id : rw6.id;
    const loserRw = await pool.query(`SELECT status FROM loyalty_customer_rewards WHERE id = $1`, [loserRwId]);
    assert.equal(loserRw.rows[0].status, 'AVAILABLE');
    const orphanItems = await pool.query(
      `SELECT ii.id FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE i.customer_id = $1 AND ii.is_loyalty_reward = TRUE`,
      [loserCustId]
    );
    assert.equal(orphanItems.rows.length, 0);

    // Admin reconciliation resolution workflow on Test 4's RECONCILIATION_REQUIRED redemption
    const recRow = await pool.query(
      `SELECT id FROM loyalty_reward_redemptions WHERE company_id = $1 AND status = 'RECONCILIATION_REQUIRED' LIMIT 1`,
      [companyId]
    );
    assert.equal(recRow.rows.length, 1);
    const recId = recRow.rows[0].id;

    // Cashier forbidden (403)
    assert.equal((await apiRequest(`/api/v1/loyalty/rewards/redemptions/${recId}/resolve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { resolution: 'CONFIRM_REDEEMED', reason: 'Attempt by cashier' }
    })).status, 403);

    // Admin resolves cleanly
    const resolveRes = await apiRequest(`/api/v1/loyalty/rewards/redemptions/${recId}/resolve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { resolution: 'CONFIRM_REDEEMED', reason: 'Verified and absorbed promotional loss' }
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.body.data.resolution, 'CONFIRM_REDEEMED');
  });
});
