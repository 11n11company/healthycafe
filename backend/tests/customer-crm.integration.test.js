/**
 * HealthyCafe Cloud POS — Feature 01: Customer CRM PostgreSQL Integration Tests
 * Requires an isolated local *_test PostgreSQL database (enforced by test-db-guard).
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createCustomer, listCustomers, updateCustomerStatus, recordCustomerConsent } = require('../src/services/customer.service');

describe('Feature 01 — Customer CRM Database Integration Tests', () => {
  let companyId;
  let userId;

  before(async () => {
    assertSafeTestDatabase(pool.options, process.env);

    companyId = crypto.randomUUID();
    userId = crypto.randomUUID();
    const uniqueTag = companyId.replace(/-/g, '').slice(0, 5).toUpperCase();
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ($1, 'HealthyCafe Test Co', 'HealthyCafe', $2, '+919999999999', 'test@healthycafe.internal', 'Test St', 'Bengaluru', 'Karnataka', '29', '560001')`,
      [companyId, `29CRMA${uniqueTag}1Z5`]
    );
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active)
       VALUES ($1, $2, 'e2b8c001-0000-4000-a000-000000000001', $3, '$2b$10$dummy', 'Test Admin', TRUE)`,
      [userId, companyId, `admin_${companyId.slice(0, 8)}`]
    );
  });

  after(async () => {
    if (companyId) {
      await pool.query('DELETE FROM customer_consents WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM customers WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
    }
    await closePool();
  });

  it('enforces company-scoped unique phone_e164 under concurrent creation', async () => {
    const results = await Promise.allSettled([
      createCustomer(companyId, userId, { fullName: 'Concurrent One', phone: '9876543219' }, pool),
      createCustomer(companyId, userId, { fullName: 'Concurrent Two', phone: '+919876543219' }, pool)
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.strictEqual(fulfilled.length, 1);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].reason.code, 'DUPLICATE_CUSTOMER');
  });

  it('persists status updates and consent history rows', async () => {
    const created = await createCustomer(companyId, userId, { fullName: 'Consent User', phone: '9876543220' }, pool);
    await updateCustomerStatus(companyId, userId, created.id, false, pool);
    const withConsent = await recordCustomerConsent(
      companyId,
      userId,
      created.id,
      { consentType: 'WHATSAPP_PROMOTIONAL', isGranted: true },
      pool
    );
    assert.strictEqual(withConsent.is_active, false);
    assert.strictEqual(withConsent.whatsapp_consent, true);

    const listed = await listCustomers(companyId, { search: 'Consent User', status: 'inactive' }, pool);
    assert.strictEqual(listed.items.length, 1);
  });

  it('enforces composite FK fk_customer_consents_customer_company against cross-company consent association', async () => {
    const otherCompanyId = crypto.randomUUID();
    const otherTag = otherCompanyId.replace(/-/g, '').slice(0, 5).toUpperCase();
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ($1, 'Other Co', 'Other', $2, '+919999999998', 'other@healthycafe.internal', 'Test St', 'Bengaluru', 'Karnataka', '29', '560001')`,
      [otherCompanyId, `29CRMB${otherTag}1Z5`]
    );
    try {
      const cust = await createCustomer(companyId, userId, { fullName: 'Tenant A Cust', phone: '9876543221' }, pool);
      // Same phone allowed in different company
      const otherCust = await createCustomer(otherCompanyId, null, { fullName: 'Tenant B Cust', phone: '9876543221' }, pool);
      assert.strictEqual(otherCust.phone_e164, cust.phone_e164);

      // Cross-company consent row referencing Company A's customer with Company B's company_id must fail
      await assert.rejects(
        () => pool.query(
          `INSERT INTO customer_consents (company_id, customer_id, consent_type, is_granted, collection_source)
           VALUES ($1, $2, 'LOYALTY', TRUE, 'ADMIN')`,
          [otherCompanyId, cust.id]
        ),
        (err) => err.code === '23503'
      );
    } finally {
      await pool.query('DELETE FROM customer_consents WHERE company_id = $1', [otherCompanyId]);
      await pool.query('DELETE FROM customers WHERE company_id = $1', [otherCompanyId]);
      await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [otherCompanyId]);
      await pool.query('DELETE FROM companies WHERE id = $1', [otherCompanyId]);
    }
  });

  it('computes directory KPIs, net_spending, sorting, reward filters, published program metadata, and read-only reconciliation audit', async () => {
    const {
      listCustomers,
      getCustomerById,
      auditCustomerLoyaltyReconciliation
    } = require('../src/services/customer.service');

    const res = await listCustomers(companyId, { page: 1, limit: 10, sortBy: 'spending', rewardFilter: 'all' }, pool);
    assert.ok(res.summary);
    assert.strictEqual(typeof res.summary.total_customers, 'number');
    assert.strictEqual(typeof res.summary.active_customers, 'number');
    assert.strictEqual(typeof res.summary.total_attributed_spending, 'string');
    if (res.items.length > 0) {
      assert.ok('net_spending' in res.items[0]);
      assert.ok('group_participations_count' in res.items[0]);
      assert.ok('last_visit_at' in res.items[0]);
      const detail = await getCustomerById(companyId, res.items[0].id, pool);
      assert.ok('published_loyalty_program' in detail);
    }

    const audit = await auditCustomerLoyaltyReconciliation(companyId, pool);
    assert.strictEqual(typeof audit.total_paid_customer_invoices, 'number');
    assert.strictEqual(typeof audit.paid_invoices_missing_loyalty, 'number');
    assert.strictEqual(typeof audit.is_clean, 'boolean');
  });
});
