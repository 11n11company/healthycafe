/**
 * HealthyCafe Cloud POS — Feature 01: Customer CRM Unit & API Tests
 * Tests phone normalization, CRM service logic, RBAC, tenant isolation, and HTTP contracts.
 */

process.env.NODE_ENV = 'test';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_NAME = process.env.DB_NAME || 'healthycafe_pos_test';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { normalizePhoneNumber } = require('../src/utils/phone');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '55555555-5555-4555-8555-555555555501';
const CASHIER_ID = '55555555-5555-4555-8555-555555555502';
const WAITER_ID = '55555555-5555-4555-8555-555555555503';
const CUST_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeToken(userId, role) {
  return signAccessToken({
    sub: userId,
    companyId: COMPANY_A,
    role,
    tokenVersion: 1
  });
}

function createMockDbPool() {
  const customers = new Map();
  const consents = [];
  const auditLogs = [];

  const runQuery = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();

    // Auth middleware queries
    if (q.includes('FROM revoked_tokens')) return { rows: [], rowCount: 0 };
    if (q.includes('FROM users u') && q.includes('JOIN roles r')) {
      const uid = params[0];
      const roleMap = {
        [ADMIN_ID]: { code: 'ADMIN', perms: ['customer:read', 'customer:create', 'customer:update', 'customer:manage_status', 'customer:manage_consent'] },
        [CASHIER_ID]: { code: 'CASHIER', perms: ['customer:read', 'customer:create'] },
        [WAITER_ID]: { code: 'WAITER', perms: [] }
      };
      const entry = roleMap[uid];
      if (!entry) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          id: uid,
          company_id: COMPANY_A,
          role_id: `role-${entry.code}`,
          username: entry.code.toLowerCase(),
          full_name: `${entry.code} User`,
          is_active: true,
          token_version: 1,
          role_code: entry.code,
          role_name: entry.code,
          company_active: true,
          legal_name: 'HealthyCafe Pvt Ltd',
          trade_name: 'HealthyCafe'
        }],
        rowCount: 1
      };
    }

    if (q.includes('FROM role_permissions rp')) {
      const roleId = params[0];
      const permMap = {
        'role-ADMIN': ['customer:read', 'customer:lookup', 'customer:create', 'customer:update', 'customer:manage_status', 'customer:manage_consent'],
        'role-CASHIER': ['customer:lookup', 'customer:create'],
        'role-WAITER': []
      };
      const codes = permMap[roleId] || [];
      return { rows: codes.map((code) => ({ code })), rowCount: codes.length };
    }

    // Audit log insert
    if (q.startsWith('INSERT INTO audit_logs')) {
      auditLogs.push({ sql: q, params });
      return { rows: [{ id: `audit-${auditLogs.length}` }], rowCount: 1 };
    }

    // Transaction control
    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }

    // Insert customer
    if (q.startsWith('INSERT INTO customers')) {
      const [companyId, fullName, phoneE164, email, regSource, loyaltyConsent, whatsappConsent, userId] = params;
      for (const c of customers.values()) {
        if (c.company_id === companyId && c.phone_e164 === phoneE164) {
          const dupErr = new Error('duplicate key value violates unique constraint "uq_customers_company_phone"');
          dupErr.code = '23505';
          throw dupErr;
        }
      }
      const id = customers.size === 0 ? CUST_1_ID : `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${customers.size + 1}`;
      const row = {
        id,
        company_id: companyId,
        full_name: fullName,
        phone_e164: phoneE164,
        email,
        registration_source: regSource,
        is_active: true,
        loyalty_consent: loyaltyConsent,
        whatsapp_consent: whatsappConsent,
        created_by: userId,
        updated_by: userId,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      customers.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    // Insert consent
    if (q.startsWith('INSERT INTO customer_consents')) {
      const [companyId, customerId, consentType, isGranted, collectionSource, grantedAt, withdrawnAt, recordedBy, notes] = params;
      const cRow = {
        id: `consent-${consents.length + 1}`,
        company_id: companyId,
        customer_id: customerId,
        consent_type: consentType,
        is_granted: isGranted,
        collection_source: collectionSource,
        granted_at: grantedAt,
        withdrawn_at: withdrawnAt,
        recorded_by: recordedBy,
        notes,
        created_at: new Date().toISOString()
      };
      consents.push(cRow);
      return { rows: [cRow], rowCount: 1 };
    }

    // List count & items
    if (q.startsWith('SELECT COUNT(*)::int AS total FROM customers')) {
      const companyId = params[0];
      let list = Array.from(customers.values()).filter((c) => c.company_id === companyId);
      if (q.includes('is_active = TRUE')) list = list.filter((c) => c.is_active);
      if (q.includes('is_active = FALSE')) list = list.filter((c) => !c.is_active);
      if (params.length > 1) {
        const needle = String(params[1]).replace(/%/g, '').toLowerCase();
        list = list.filter((c) => c.full_name.toLowerCase().includes(needle) || c.phone_e164.includes(needle));
      }
      return { rows: [{ total: list.length }], rowCount: 1 };
    }

    if (q.startsWith('SELECT * FROM customers WHERE company_id = $1') && q.includes('OFFSET')) {
      const companyId = params[0];
      const limit = params[params.length - 2];
      const offset = params[params.length - 1];
      let list = Array.from(customers.values()).filter((c) => c.company_id === companyId);
      if (q.includes('is_active = TRUE')) list = list.filter((c) => c.is_active);
      if (q.includes('is_active = FALSE')) list = list.filter((c) => !c.is_active);
      if (params.length > 3) {
        const needle = String(params[1]).replace(/%/g, '').toLowerCase();
        list = list.filter((c) => c.full_name.toLowerCase().includes(needle) || c.phone_e164.includes(needle));
      }
      return { rows: list.slice(offset, offset + limit), rowCount: list.length };
    }

    // Lookup by phone
    if (q.includes('FROM customers WHERE company_id = $1 AND phone_e164 = $2')) {
      const [companyId, phone] = params;
      const found = Array.from(customers.values()).find((c) => c.company_id === companyId && c.phone_e164 === phone);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }

    // Get by ID
    if (q.includes('FROM customers WHERE id = $1 AND company_id = $2')) {
      const [id, companyId] = params;
      const found = customers.get(id);
      if (!found || found.company_id !== companyId) return { rows: [], rowCount: 0 };
      return { rows: [found], rowCount: 1 };
    }

    // Consent history
    if (q.includes('FROM customer_consents WHERE customer_id = $1 AND company_id = $2')) {
      const [customerId, companyId] = params;
      const rows = consents.filter((c) => c.customer_id === customerId && c.company_id === companyId);
      return { rows, rowCount: rows.length };
    }

    // Update customer details
    if (q.startsWith('UPDATE customers SET full_name = $1')) {
      const [fullName, phoneE164, email, updatedBy, id, companyId] = params;
      const existing = customers.get(id);
      if (!existing || existing.company_id !== companyId) return { rows: [], rowCount: 0 };
      for (const c of customers.values()) {
        if (c.id !== id && c.company_id === companyId && c.phone_e164 === phoneE164) {
          const dupErr = new Error('duplicate key');
          dupErr.code = '23505';
          throw dupErr;
        }
      }
      const updated = { ...existing, full_name: fullName, phone_e164: phoneE164, email, updated_by: updatedBy };
      customers.set(id, updated);
      return { rows: [updated], rowCount: 1 };
    }

    // Update status
    if (q.startsWith('UPDATE customers SET is_active = $1')) {
      const [isActive, updatedBy, id, companyId] = params;
      const existing = customers.get(id);
      if (!existing || existing.company_id !== companyId) return { rows: [], rowCount: 0 };
      const updated = { ...existing, is_active: isActive, updated_by: updatedBy };
      customers.set(id, updated);
      return { rows: [updated], rowCount: 1 };
    }

    // Update consents
    if (q.startsWith('UPDATE customers SET loyalty_consent = $1')) {
      const [loyaltyConsent, whatsappConsent, updatedBy, id, companyId] = params;
      const existing = customers.get(id);
      if (!existing || existing.company_id !== companyId) return { rows: [], rowCount: 0 };
      const updated = { ...existing, loyalty_consent: loyaltyConsent, whatsapp_consent: whatsappConsent, updated_by: updatedBy };
      customers.set(id, updated);
      return { rows: [updated], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  return {
    query: runQuery,
    connect: async () => ({
      query: runQuery,
      release: () => {}
    }),
    _auditLogs: auditLogs,
    _customers: customers
  };
}

describe('Feature 01 — Customer CRM Foundation Unit & API Tests', () => {
  describe('1. Mobile Number Normalization', () => {
    it('normalizes 10-digit Indian mobile numbers to +91 E.164', () => {
      assert.deepStrictEqual(normalizePhoneNumber('9876543210'), { valid: true, normalized: '+919876543210' });
      assert.deepStrictEqual(normalizePhoneNumber('098765-43210'), { valid: true, normalized: '+919876543210' });
      assert.deepStrictEqual(normalizePhoneNumber('+91 98765 43210'), { valid: true, normalized: '+919876543210' });
      assert.deepStrictEqual(normalizePhoneNumber('919876543210'), { valid: true, normalized: '+919876543210' });
    });

    it('normalizes international E.164 numbers and 00-prefixed numbers', () => {
      assert.deepStrictEqual(normalizePhoneNumber('+14155552671'), { valid: true, normalized: '+14155552671' });
      assert.deepStrictEqual(normalizePhoneNumber('00447700900123'), { valid: true, normalized: '+447700900123' });
    });

    it('rejects invalid mobile numbers', () => {
      assert.strictEqual(normalizePhoneNumber('').valid, false);
      assert.strictEqual(normalizePhoneNumber('12345').valid, false);
      assert.strictEqual(normalizePhoneNumber('5123456789').valid, false);
      assert.strictEqual(normalizePhoneNumber('98765abc10').valid, false);
      assert.strictEqual(normalizePhoneNumber('+911234567890').valid, false);
    });
  });

  describe('2. Customer CRM API Lifecycle, Concurrency & RBAC', () => {
    const dbPool = createMockDbPool();
    const app = createApp({ dbPool });
    const adminToken = makeToken(ADMIN_ID, 'ADMIN');
    const cashierToken = makeToken(CASHIER_ID, 'CASHIER');
    const waiterToken = makeToken(WAITER_ID, 'WAITER');

    it('rejects unauthenticated requests with 401', async () => {
      const res = await request(app).get('/api/v1/customers');
      assert.strictEqual(res.status, 401);
    });

    it('rejects WAITER access with 403', async () => {
      const res = await request(app)
        .get('/api/v1/customers')
        .set('Authorization', `Bearer ${waiterToken}`);
      assert.strictEqual(res.status, 403);
    });

    it('rejects cross-company customer creation with 403 TENANT_ACCESS_DENIED', async () => {
      const res = await request(app)
        .post('/api/v1/customers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ companyId: COMPANY_B, fullName: 'Cross Tenant', phone: '9876543210' });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.error.code, 'TENANT_ACCESS_DENIED');
    });

    it('creates a customer, normalizes phone, defaults WhatsApp consent to false, and records audit log', async () => {
      const res = await request(app)
        .post('/api/v1/customers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          fullName: 'Aarav Menon',
          phone: '98765 43210',
          email: 'aarav@example.com',
          loyaltyConsent: true
        });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.data.phone_e164, '+919876543210');
      assert.strictEqual(res.body.data.loyalty_consent, true);
      assert.strictEqual(res.body.data.whatsapp_consent, false);
      assert.ok(dbPool._auditLogs.some((a) => a.params.includes('CUSTOMER_CREATED')));
    });

    it('prevents duplicate customer creation and handles concurrent duplicate requests', async () => {
      const [r1, r2] = await Promise.all([
        request(app)
          .post('/api/v1/customers')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ fullName: 'Meera Nair', phone: '9876500001' }),
        request(app)
          .post('/api/v1/customers')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ fullName: 'Meera Nair', phone: '+919876500001' })
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepStrictEqual(statuses, [201, 409]);
    });

    it('supports list, search, pagination, and phone lookup', async () => {
      const listRes = await request(app)
        .get('/api/v1/customers?search=Aarav&status=active&page=1&limit=10')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.strictEqual(listRes.status, 200);
      assert.strictEqual(listRes.body.data.items.length, 1);
      assert.strictEqual(listRes.body.data.pagination.total, 1);

      const lookupRes = await request(app)
        .get('/api/v1/customers/lookup?phone=09876543210')
        .set('Authorization', `Bearer ${cashierToken}`);
      assert.strictEqual(lookupRes.status, 200);
      assert.strictEqual(lookupRes.body.data.id, CUST_1_ID);

      // Least-privilege: CASHIER cannot list entire customer DB or view full consent history
      const cashierListRes = await request(app)
        .get('/api/v1/customers')
        .set('Authorization', `Bearer ${cashierToken}`);
      assert.strictEqual(cashierListRes.status, 403);

      const cashierDetailRes = await request(app)
        .get(`/api/v1/customers/${CUST_1_ID}`)
        .set('Authorization', `Bearer ${cashierToken}`);
      assert.strictEqual(cashierDetailRes.status, 403);
    });

    it('forbids CASHIER from updating details, status, or consents while allowing ADMIN', async () => {
      const cashierPatch = await request(app)
        .patch(`/api/v1/customers/${CUST_1_ID}`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ fullName: 'Blocked' });
      assert.strictEqual(cashierPatch.status, 403);

      const adminPatch = await request(app)
        .patch(`/api/v1/customers/${CUST_1_ID}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ fullName: 'Aarav K Menon' });
      assert.strictEqual(adminPatch.status, 200);
      assert.strictEqual(adminPatch.body.data.full_name, 'Aarav K Menon');

      const deactivateRes = await request(app)
        .patch(`/api/v1/customers/${CUST_1_ID}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isActive: false });
      assert.strictEqual(deactivateRes.status, 200);
      assert.strictEqual(deactivateRes.body.data.is_active, false);

      const consentRes = await request(app)
        .post(`/api/v1/customers/${CUST_1_ID}/consents`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ consentType: 'WHATSAPP_PROMOTIONAL', isGranted: true });
      assert.strictEqual(consentRes.status, 200);
      assert.strictEqual(consentRes.body.data.whatsapp_consent, true);
      assert.ok(consentRes.body.data.consent_history.length >= 3);
    });
  });
});
