/**
 * HealthyCafe Cloud POS — Feature 04: Admin Loyalty Program Customization Integration Tests
 *
 * Verifies all 30 database, validation, versioning, concurrency, RBAC, audit,
 * tenant-isolation, and POS regression-protection requirements against healthycafe_pos_test.
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');

describe('Feature 04 — Admin Loyalty Program Customization Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let brandId;
  let categoryId;
  let taxRateId;
  let activeProductId;
  let inactiveProductId;
  let otherCompanyProductId;
  let adminUserId;

  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let primaryProgramId;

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
    assertSafeTestDatabase(pool.options, process.env);

    app = createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const uid = Date.now().toString(36).slice(-5).toUpperCase();

    const c1 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'HealthyCafe', $2, '+919900000021', $3, '101 Health St', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)
       RETURNING id`,
      [`HealthyCafe F04 Primary ${uid}`, `29F04A${uid.slice(0, 4)}1Z5`, `f04a.${uid}@healthycafe.internal`]
    );
    companyId = c1.rows[0].id;

    const c2 = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, 'Other Cafe', $2, '+919900000022', $3, '202 Other St', 'Bengaluru', 'Karnataka', '29', '560002', TRUE)
       RETURNING id`,
      [`HealthyCafe F04 Other ${uid}`, `29F04B${uid.slice(0, 4)}1Z5`, `f04b.${uid}@healthycafe.internal`]
    );
    otherCompanyId = c2.rows[0].id;

    // Setup Company 1 Catalog
    const b1 = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'HealthyCafe', $2, TRUE) RETURNING id`,
      [companyId, `HC4${uid.slice(0, 3)}`]
    );
    brandId = b1.rows[0].id;

    const tr1 = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    );
    taxRateId = tr1.rows[0].id;

    const cat1 = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Chai & Teas', TRUE) RETURNING id`,
      [companyId, brandId]
    );
    categoryId = cat1.rows[0].id;

    const pAct = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Masala Tea', 40.00, FALSE, TRUE) RETURNING id`,
      [companyId, brandId, categoryId, taxRateId, `MT-${uid}`]
    );
    activeProductId = pAct.rows[0].id;

    const pInact = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Discontinued Drink', 50.00, FALSE, FALSE) RETURNING id`,
      [companyId, brandId, categoryId, taxRateId, `DD-${uid}`]
    );
    inactiveProductId = pInact.rows[0].id;

    // Setup Company 2 Catalog Product
    const b2 = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'Other Brand', $2, TRUE) RETURNING id`,
      [otherCompanyId, `OB4${uid.slice(0, 3)}`]
    );
    const tr2 = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, 0.00, TRUE) RETURNING id`,
      [otherCompanyId]
    );
    const cat2 = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Other', TRUE) RETURNING id`,
      [otherCompanyId, b2.rows[0].id]
    );
    const pOther = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Foreign Tea', 45.00, FALSE, TRUE) RETURNING id`,
      [otherCompanyId, b2.rows[0].id, cat2.rows[0].id, tr2.rows[0].id, `FT-${uid}`]
    );
    otherCompanyProductId = pOther.rows[0].id;

    // Users
    const rolesRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER')`);
    const roleMap = Object.fromEntries(rolesRes.rows.map((r) => [r.code, r.id]));
    const pwHash = await hashPassword('TestPass123!');

    const createUser = async (compId, roleCode, prefix) => {
      const res = await pool.query(
        `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active)
         VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id, username`,
        [compId, roleMap[roleCode], `${prefix}_${uid}`, pwHash, `${roleCode} F04`]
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

    const adm = await createUser(companyId, 'ADMIN', 'adm_f04');
    adminUserId = adm.id;
    adminToken = adm.token;
    managerToken = (await createUser(companyId, 'STORE_MANAGER', 'mgr_f04')).token;
    cashierToken = (await createUser(companyId, 'CASHIER', 'csh_f04')).token;
    waiterToken = (await createUser(companyId, 'WAITER', 'wtr_f04')).token;
    otherAdminToken = (await createUser(otherCompanyId, 'ADMIN', 'oadm_f04')).token;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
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

  it('1 & 2: loyalty is disabled by default and enabling before publishing is rejected', async () => {
    const res = await apiRequest('/api/v1/loyalty/settings', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.is_loyalty_enabled, false);
    assert.equal(res.body.data.published_version, null);
    assert.equal(res.body.data.draft_version, null);

    // Cannot enable loyalty globally before a program configuration is published
    const enableEarly = await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true }
    });
    assert.equal(enableEarly.status, 400);
    assert.equal(enableEarly.body.error.code, 'NO_PUBLISHED_LOYALTY_PROGRAM');
  });

  it('3, 4, 5, 6, 7 & 10: admin creates program, saves drafts for 3-day, 5-day, and 14-day streaks with active product', async () => {
    const createRes = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'HealthyCafe Chai Club',
        streakEnabled: true,
        requiredStreakDays: 3,
        minQualifyingSpend: '100.00',
        spendEvaluationBasis: 'PER_INVOICE',
        missedDayPolicy: 'RESET_STREAK',
        isRepeatable: true,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: activeProductId,
        rewardQuantity: 1,
        rewardValidityDays: 14,
        pointsEnabled: false
      }
    });
    assert.equal(createRes.status, 201);
    primaryProgramId = createRes.body.data.id;
    assert.equal(createRes.body.data.is_enabled, false);
    assert.equal(createRes.body.data.draft_version.version_number, 1);
    assert.equal(createRes.body.data.draft_version.required_streak_days, 3);
    assert.equal(createRes.body.data.draft_version.reward_product_name, 'Masala Tea');

    // Update draft to 5 days & cumulative spend
    const upd5 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        requiredStreakDays: 5,
        minQualifyingSpend: '150.00',
        spendEvaluationBasis: 'DAILY_CUMULATIVE',
        rewardValidityDays: 30
      }
    });
    assert.equal(upd5.status, 200);
    assert.equal(upd5.body.data.draft_version.required_streak_days, 5);
    assert.equal(upd5.body.data.draft_version.spend_evaluation_basis, 'DAILY_CUMULATIVE');

    // Update draft to 14 days (arbitrary supported duration)
    const upd14 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { requiredStreakDays: 14, rewardQuantity: 2 }
    });
    assert.equal(upd14.status, 200);
    assert.equal(upd14.body.data.draft_version.required_streak_days, 14);
    assert.equal(upd14.body.data.draft_version.reward_quantity, 2);
  });

  it('8, 9, 11, 12, 13, 14, 15, 16 & 17: enforces strict server-side validation and database composite FK for products', async () => {
    const patchDraft = (body) =>
      apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` },
        body
      });

    // 8. Invalid streak durations
    for (const badDays of [0, 1, -2, 366, 2.5, 'abc']) {
      const r = await patchDraft({ requiredStreakDays: badDays });
      assert.equal(r.status, 400, `Expected 400 for days=${badDays}`);
    }

    // 9. Negative min spend
    const negSpend = await patchDraft({ minQualifyingSpend: '-1.00' });
    assert.equal(negSpend.status, 400);

    // 11. Cross-company reward product rejected by API and DB FK
    const crossProd = await patchDraft({ rewardProductId: otherCompanyProductId });
    assert.equal(crossProd.status, 400);
    assert.equal(crossProd.body.error.code, 'INVALID_REWARD_PRODUCT');

    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO loyalty_program_versions (
             company_id, program_id, version_number, status, program_name,
             reward_type, reward_product_id
           ) VALUES ($1, $2, 999, 'ARCHIVED', 'Direct FK Test', 'FREE_PRODUCT', $3)`,
          [companyId, primaryProgramId, otherCompanyProductId]
        ),
      (err) => err.code === '23503'
    );

    // 12. Inactive product rejected
    const inactProd = await patchDraft({ rewardProductId: inactiveProductId });
    assert.equal(inactProd.status, 400);
    assert.equal(inactProd.body.error.code, 'INACTIVE_REWARD_PRODUCT');

    // 13. Reward quantity validation
    for (const badQty of [0, -1, 101, 1.5]) {
      assert.equal((await patchDraft({ rewardQuantity: badQty })).status, 400);
    }

    // 14. Discount percentage validation & consistency
    assert.equal((await patchDraft({ rewardType: 'PERCENT_DISCOUNT', rewardDiscountPercent: 0 })).status, 400);
    assert.equal((await patchDraft({ rewardType: 'PERCENT_DISCOUNT', rewardDiscountPercent: 100.01 })).status, 400);
    assert.equal((await patchDraft({ rewardType: 'PERCENT_DISCOUNT', rewardDiscountPercent: 15, rewardProductId: activeProductId })).status, 400);
    const pctOk = await patchDraft({ rewardType: 'PERCENT_DISCOUNT', rewardDiscountPercent: '15.50', rewardProductId: null });
    assert.equal(pctOk.status, 200);
    assert.equal(pctOk.body.data.draft_version.reward_discount_percent, '15.50');

    // 15. Fixed discount validation
    assert.equal((await patchDraft({ rewardType: 'FIXED_DISCOUNT', rewardDiscountAmount: 0 })).status, 400);
    assert.equal((await patchDraft({ rewardType: 'FIXED_DISCOUNT', rewardDiscountAmount: '-25.00' })).status, 400);
    const fixOk = await patchDraft({ rewardType: 'FIXED_DISCOUNT', rewardDiscountAmount: '50.00' });
    assert.equal(fixOk.status, 200);
    assert.equal(fixOk.body.data.draft_version.reward_discount_amount, '50.00');

    // 16. Reward validity validation
    for (const badVal of [0, -5, 366]) {
      assert.equal((await patchDraft({ rewardValidityDays: badVal })).status, 400);
    }

    // 17. Points earning ratio validation & unknown field rejection
    assert.equal((await patchDraft({ pointsEnabled: true, pointsSpendAmount: '0.00' })).status, 400);
    assert.equal((await patchDraft({ pointsEnabled: true, pointsEarnedPerUnit: 0 })).status, 400);
    assert.equal((await patchDraft({ pointsEnabled: true, pointsRoundingMode: 'INVALID' })).status, 400);
    assert.equal((await patchDraft({ unsupportedRule: true })).status, 400);

    // Restore primary draft to FREE_PRODUCT 5-day streak + valid points ratio
    const cleanDraft = await patchDraft({
      requiredStreakDays: 5,
      minQualifyingSpend: '0.00',
      rewardType: 'FREE_PRODUCT',
      rewardProductId: activeProductId,
      rewardQuantity: 1,
      rewardValidityDays: 30,
      pointsEnabled: true,
      pointsSpendAmount: '50.00',
      pointsEarnedPerUnit: 5,
      pointsRoundingMode: 'FLOOR'
    });
    assert.equal(cleanDraft.status, 200);
  });

  it('18, 19, 20, 21, 22, 27 & 28: publishing creates immutable versions, preserves history, prevents concurrent publish conflicts, supports disable, and audits', async () => {
    // 19. Publish v1 without enableProgram -> stays globally disabled (never unexpectedly enabled)
    const pub1 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(pub1.status, 200);
    assert.equal(pub1.body.data.is_enabled, false);
    assert.equal(pub1.body.data.published_version.version_number, 1);
    assert.equal(pub1.body.data.published_version.required_streak_days, 5);
    assert.equal(pub1.body.data.draft_version, null);

    // Explicitly enable global loyalty after publish
    const enableRes = await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true }
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.body.data.is_loyalty_enabled, true);
    assert.equal(enableRes.body.data.is_effective_now, true);
    assert.equal(enableRes.body.data.effective_status, 'ACTIVE');

    // 18. Save new draft v2 (7 days) -> MUST NOT alter published v1!
    const draft2 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { requiredStreakDays: 7, minQualifyingSpend: '120.00' }
    });
    assert.equal(draft2.status, 200);
    assert.equal(draft2.body.data.draft_version.version_number, 2);
    assert.equal(draft2.body.data.draft_version.required_streak_days, 7);
    assert.equal(draft2.body.data.published_version.version_number, 1);
    assert.equal(draft2.body.data.published_version.required_streak_days, 5);

    // Optimistic concurrency check: stale expectedUpdatedAt is rejected with 409 CONCURRENT_MODIFICATION
    const staleOverwrite = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        requiredStreakDays: 3,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z'
      }
    });
    assert.equal(staleOverwrite.status, 409);
    assert.equal(staleOverwrite.body.error.code, 'CONCURRENT_MODIFICATION');

    // 21. Concurrent publication of draft v2 -> exactly 1 succeeds (200), 1 gets 409 NO_DRAFT_TO_PUBLISH
    const [pA, pB] = await Promise.all([
      apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {}
      }),
      apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {}
      })
    ]);
    const pubStatuses = [pA.status, pB.status].sort();
    assert.deepEqual(pubStatuses, [200, 409]);

    // 20 & 28. Version history retains immutable v1 SUPERSEDED and v2 PUBLISHED; DB trigger blocks rule mutation
    const versionsRes = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/versions`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(versionsRes.status, 200);
    assert.equal(versionsRes.body.data.length, 2);
    const v2 = versionsRes.body.data.find((v) => v.version_number === 2);
    const v1 = versionsRes.body.data.find((v) => v.version_number === 1);
    assert.equal(v2.status, 'PUBLISHED');
    assert.equal(v2.required_streak_days, 7);
    assert.equal(v1.status, 'SUPERSEDED');
    assert.equal(v1.required_streak_days, 5);

    await assert.rejects(
      () => pool.query(`UPDATE loyalty_program_versions SET required_streak_days = 99 WHERE id = $1`, [v1.id]),
      (err) => err.message.includes('immutable')
    );
    await assert.rejects(
      () => pool.query(`UPDATE loyalty_program_versions SET required_streak_days = 99 WHERE id = $1`, [v2.id]),
      (err) => err.message.includes('immutable')
    );

    // 22. Disable global loyalty, then publish v3 WITHOUT enableProgram -> stays globally disabled!
    const disableRes = await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: false }
    });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.body.data.is_loyalty_enabled, false);

    // Future-dated v3 published while globally disabled must preserve disabled state
    const futureIso = new Date(Date.now() + 7 * 86400000).toISOString();
    const draft3 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { requiredStreakDays: 6, effectiveFrom: futureIso }
    });
    assert.equal(draft3.status, 200);
    const pub3 = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.equal(pub3.status, 200);
    assert.equal(pub3.body.data.is_enabled, false);

    const settingsPaused = await apiRequest('/api/v1/loyalty/settings', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(settingsPaused.body.data.is_loyalty_enabled, false);
    assert.equal(settingsPaused.body.data.is_effective_now, false);

    // Enabling while active v2 is published and future v3 is SCHEDULED stays ACTIVE on v2 (zero earning gap)
    const reEnableRes = await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true }
    });
    assert.equal(reEnableRes.status, 200);
    assert.equal(reEnableRes.body.data.is_loyalty_enabled, true);
    assert.equal(reEnableRes.body.data.is_effective_now, true);
    assert.equal(reEnableRes.body.data.effective_status, 'ACTIVE');
    assert.equal(reEnableRes.body.data.published_version.version_number, 2);
    assert.equal(reEnableRes.body.data.scheduled_version.version_number, 3);
    assert.equal(reEnableRes.body.data.scheduled_version.status, 'SCHEDULED');

    // A brand-new company/program with ONLY a future-dated scheduled version reports SCHEDULED and is_effective_now: false
    const secFutureProg = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: {
        programName: 'Tenant B Future Program',
        streakEnabled: true,
        requiredStreakDays: 3,
        rewardType: 'PERCENT_DISCOUNT',
        rewardDiscountPercent: '10.00',
        rewardValidityDays: 30,
        effectiveFrom: futureIso
      }
    });
    assert.equal(secFutureProg.status, 201);
    const secPub = await apiRequest(`/api/v1/loyalty/programs/${secFutureProg.body.data.id}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherAdminToken}` },
      body: { enableProgram: true }
    });
    assert.equal(secPub.status, 200);
    const secSettings = await apiRequest('/api/v1/loyalty/settings', {
      headers: { Authorization: `Bearer ${otherAdminToken}` }
    });
    assert.equal(secSettings.body.data.is_loyalty_enabled, true);
    assert.equal(secSettings.body.data.is_effective_now, false);
    assert.equal(secSettings.body.data.effective_status, 'SCHEDULED');
    assert.equal(secSettings.body.data.scheduled_version.version_number, 1);

    // Check audit logs + existing tests continue below
    const auditRes = await pool.query(
      `SELECT action FROM audit_logs WHERE company_id = $1 AND entity_type IN ('LOYALTY_PROGRAM', 'LOYALTY_SETTINGS')`,
      [companyId]
    );
    const actions = new Set(auditRes.rows.map((r) => r.action));
    assert.ok(actions.has('LOYALTY_PROGRAM_CREATED'));
    assert.ok(actions.has('LOYALTY_DRAFT_UPDATED'));
    assert.ok(actions.has('LOYALTY_PROGRAM_PUBLISHED'));
    assert.ok(actions.has('LOYALTY_SETTINGS_UPDATED'));
  });

  it('31 & 32: concurrent publications of different programs in the same company leave at most one active program, and deactivated reward products remain traceable in history', async () => {
    // Create a second program for the same company and publish both concurrently
    const secProgRes = await apiRequest('/api/v1/loyalty/programs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        programName: 'Secondary Promo Program',
        code: 'SECOND_PROMO',
        streakEnabled: true,
        requiredStreakDays: 4,
        rewardType: 'PERCENT_DISCOUNT',
        rewardDiscountPercent: '10.00',
        rewardValidityDays: 15
      }
    });
    assert.equal(secProgRes.status, 201);
    const secProgId = secProgRes.body.data.id;

    // Also add a draft on primaryProgramId
    const primDraft = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { requiredStreakDays: 5, effectiveFrom: new Date(Date.now() - 60000).toISOString() }
    });
    assert.equal(primDraft.status, 200);

    // Concurrent publication of DIFFERENT programs in the same company
    const [pubPrimary, pubSecondary] = await Promise.all([
      apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { enableProgram: true }
      }),
      apiRequest(`/api/v1/loyalty/programs/${secProgId}/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { enableProgram: true }
      })
    ]);
    assert.equal(pubPrimary.status, 200);
    assert.equal(pubSecondary.status, 200);

    const progsRes = await pool.query(
      `SELECT id, is_enabled FROM loyalty_programs WHERE company_id = $1 AND is_enabled = TRUE`,
      [companyId]
    );
    assert.equal(progsRes.rows.length, 1, 'At most one program in the company can remain enabled concurrently');

    // Re-activate primaryProgramId (with activeProductId) then deactivate activeProductId -> history remains traceable!
    await apiRequest('/api/v1/loyalty/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { isLoyaltyEnabled: true, activeProgramId: primaryProgramId }
    });

    await pool.query(`UPDATE products SET is_active = FALSE WHERE id = $1`, [activeProductId]);
    try {
      const histRes = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/versions`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(histRes.status, 200);
      const latestPub = histRes.body.data.find((v) => v.status === 'PUBLISHED');
      assert.equal(latestPub.reward_product_id, activeProductId);
      assert.equal(latestPub.reward_product_name, 'Masala Tea');
      assert.equal(latestPub.reward_product_is_active, false);

      // Saving a new draft with the now-inactive product must be rejected
      const badNewDraft = await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { requiredStreakDays: 8 }
      });
      assert.equal(badNewDraft.status, 400);
      assert.equal(badNewDraft.body.error.code, 'INACTIVE_REWARD_PRODUCT');
    } finally {
      await pool.query(`UPDATE products SET is_active = TRUE WHERE id = $1`, [activeProductId]);
    }
  });

  it('23, 24, 25 & 26: enforces RBAC (CASHIER & WAITER blocked, STORE_MANAGER read-only) and cross-company isolation', async () => {
    // Cashier & Waiter denied even on GET
    for (const tok of [cashierToken, waiterToken]) {
      assert.equal((await apiRequest('/api/v1/loyalty/settings', { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
      assert.equal((await apiRequest('/api/v1/loyalty/programs', { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
      assert.equal(
        (await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/publish`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}` },
          body: {}
        })).status,
        403
      );
    }

    // Store Manager: read allowed, configure/publish forbidden
    assert.equal(
      (await apiRequest('/api/v1/loyalty/settings', { headers: { Authorization: `Bearer ${managerToken}` } })).status,
      200
    );
    assert.equal(
      (await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}/versions`, { headers: { Authorization: `Bearer ${managerToken}` } })).status,
      200
    );
    assert.equal(
      (await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${managerToken}` },
        body: { requiredStreakDays: 9 }
      })).status,
      403
    );
    assert.equal(
      (await apiRequest('/api/v1/loyalty/settings', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${managerToken}` },
        body: { isLoyaltyEnabled: false }
      })).status,
      403
    );

    // Cross-company access rejected
    assert.equal(
      (await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, { headers: { Authorization: `Bearer ${otherAdminToken}` } })).status,
      404
    );
    assert.equal(
      (await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${otherAdminToken}` },
        body: { requiredStreakDays: 4 }
      })).status,
      404
    );
    assert.equal(
      (await apiRequest(`/api/v1/loyalty/programs/${primaryProgramId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { companyId: otherCompanyId, requiredStreakDays: 4 }
      })).status,
      403
    );
  });

  it('29: active loyalty configuration does not alter anonymous or customer-associated POS checkout', async () => {
    const custRes = await apiRequest('/api/v1/customers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { fullName: 'Checkout Unaffected', phone: '9844400001', registrationSource: 'POS_CHECKOUT' }
    });
    assert.equal(custRes.status, 201);

    const calcRes = await apiRequest('/api/v1/billing/calculate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { items: [{ productId: activeProductId, quantity: 1 }] }
    });
    assert.equal(calcRes.status, 200);
    const total = calcRes.body.data.grandTotal;

    const anonInv = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f04-anon-${crypto.randomUUID()}` },
      body: {
        orderType: 'PARCEL',
        items: [{ productId: activeProductId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(anonInv.status, 201);
    assert.equal(anonInv.body.data.grand_total, total);

    const custInv = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}`, 'X-Idempotency-Key': `f04-cust-${crypto.randomUUID()}` },
      body: {
        customerId: custRes.body.data.id,
        orderType: 'PARCEL',
        items: [{ productId: activeProductId, quantity: 1 }],
        tenders: [{ payment_method: 'CASH', amount: total, tendered_amount: total }]
      }
    });
    assert.equal(custInv.status, 201);
    assert.equal(custInv.body.data.grand_total, total);
    assert.equal(custInv.body.data.customer_id, custRes.body.data.id);
  });

  it('30: migration 043 down and up scripts execute cleanly inside an isolated rollback transaction', async () => {
    const readMig = (file) => fs
      .readFileSync(path.join(__dirname, `../../database/migrations/${file}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '')
      .replace(/\s*COMMIT;\s*$/i, '');

    const down060Sql = readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.down.sql');
    const up060Sql = readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.up.sql');
    const down052Sql = readMig('052_create_customer_loyalty_portal.down.sql');
    const up052Sql = readMig('052_create_customer_loyalty_portal.up.sql');
    const down051Sql = readMig('051_create_qr_self_ordering.down.sql');
    const up051Sql = readMig('051_create_qr_self_ordering.up.sql');
    const down050Sql = readMig('050_create_digital_menu.down.sql');
    const up050Sql = readMig('050_create_digital_menu.up.sql');
    const down049Sql = readMig('049_create_invoice_group_checkins.down.sql');
    const up049Sql = readMig('049_create_invoice_group_checkins.up.sql');
    const down047Sql = readMig('047_create_loyalty_reward_redemption.down.sql');
    const up047Sql = readMig('047_create_loyalty_reward_redemption.up.sql');
    const down046Sql = readMig('046_create_loyalty_rewards.down.sql');
    const up046Sql = readMig('046_create_loyalty_rewards.up.sql');
    const down045Sql = readMig('045_create_loyalty_streak_engine.down.sql');
    const up045Sql = readMig('045_create_loyalty_streak_engine.up.sql');
    const down044Sql = readMig('044_create_loyalty_points_engine.down.sql');
    const up044Sql = readMig('044_create_loyalty_points_engine.up.sql');
    const downSql = readMig('043_create_loyalty_configuration.down.sql');
    const upSql = readMig('043_create_loyalty_configuration.up.sql');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM qr_customer_orders`);
      await client.query(`DELETE FROM qr_table_ordering_sessions`);
      await client.query(down060Sql);
      await client.query(down052Sql);
      await client.query(down051Sql);
      await client.query(down050Sql);
      await client.query(down049Sql);
      await client.query(down047Sql);
      await client.query(down046Sql);
      await client.query(down045Sql);
      await client.query(down044Sql);
      await client.query(downSql);

      const tblGone = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_name = 'loyalty_program_versions'`
      );
      assert.equal(tblGone.rows.length, 0);

      await client.query(upSql);
      await client.query(up044Sql);
      await client.query(up045Sql);
      await client.query(up046Sql);
      await client.query(up047Sql);
      await client.query(up049Sql);
      await client.query(up050Sql);
      await client.query(up051Sql);
      await client.query(up052Sql);
      await client.query(up060Sql);

      const tblBack = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_name IN ('loyalty_programs', 'loyalty_program_versions', 'loyalty_settings')`
      );
      assert.equal(tblBack.rows.length, 3);

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
