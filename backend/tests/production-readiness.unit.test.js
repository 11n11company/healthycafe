/**
 * Phase 2.1 Production Readiness Regression Tests:
 * - Task 1: getPaymentMethodReport accuracy (VOIDED, soft-deleted, split payments, multi-method, empty period, tenant isolation)
 * - Task 2: Automated backup scheduling & overlap/config validation
 * - Task 3: TRUST_PROXY validation & spoofing guard
 * - Task 4: Multi-instance rate-limiter validation
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { pool } = require('../src/config/database');
const { getPaymentMethodReport } = require('../src/services/reports.service');
const {
  startScheduledBackups,
  stopScheduledBackups,
  isDirectBackupMode
} = require('../src/services/backup.service');
const { validateEnv } = require('../src/config/env');
const { createApp } = require('../src/app');
const { createLoginRateLimiter } = require('../src/middleware/rate-limiter');

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const BRAND_1 = '33333333-3333-4333-8333-333333333333';

describe('Phase 2.1 Production Readiness Regression Suite', () => {
  describe('Task 1: getPaymentMethodReport accuracy & tenant isolation', () => {
    it('executes SQL filtering VOIDED and soft-deleted invoices and accurately sums split & multi-method payments', async () => {
      const invoices = [
        // Normal completed invoice with single CASH payment
        { id: 'inv-1', company_id: COMPANY_A, payment_status: 'PAID', is_deleted: false, grand_total: 500, created_at: '2026-12-05T10:00:00Z' },
        // Normal completed invoice with split payment (UPI + CARD)
        { id: 'inv-2', company_id: COMPANY_A, payment_status: 'PAID', is_deleted: false, grand_total: 400, created_at: '2026-12-05T11:00:00Z' },
        // VOIDED invoice (must be excluded even if payment row is SUCCESS)
        { id: 'inv-3', company_id: COMPANY_A, payment_status: 'VOIDED', is_deleted: false, grand_total: 999, created_at: '2026-12-05T12:00:00Z' },
        // Soft-deleted invoice (must be excluded even if payment_status = PAID)
        { id: 'inv-4', company_id: COMPANY_A, payment_status: 'PAID', is_deleted: true, grand_total: 888, created_at: '2026-12-05T13:00:00Z' },
        // Different company (tenant isolation)
        { id: 'inv-5', company_id: COMPANY_B, payment_status: 'PAID', is_deleted: false, grand_total: 777, created_at: '2026-12-05T14:00:00Z' }
      ];

      const payments = [
        { id: 'p-1', invoice_id: 'inv-1', company_id: COMPANY_A, payment_method: 'CASH', status: 'SUCCESS', amount: 500, tendered_amount: 500, change_returned: 0, created_at: '2026-12-05T10:00:00Z' },
        { id: 'p-2a', invoice_id: 'inv-2', company_id: COMPANY_A, payment_method: 'UPI', status: 'SUCCESS', amount: 250, tendered_amount: 250, change_returned: 0, created_at: '2026-12-05T11:00:00Z' },
        { id: 'p-2b', invoice_id: 'inv-2', company_id: COMPANY_A, payment_method: 'CARD', status: 'SUCCESS', amount: 150, tendered_amount: 150, change_returned: 0, created_at: '2026-12-05T11:00:00Z' },
        // Failed payment on inv-2 (must be excluded)
        { id: 'p-2f', invoice_id: 'inv-2', company_id: COMPANY_A, payment_method: 'CARD', status: 'FAILED', amount: 150, tendered_amount: 150, change_returned: 0, created_at: '2026-12-05T11:00:00Z' },
        // Payment on VOIDED invoice
        { id: 'p-3', invoice_id: 'inv-3', company_id: COMPANY_A, payment_method: 'CASH', status: 'SUCCESS', amount: 999, tendered_amount: 1000, change_returned: 1, created_at: '2026-12-05T12:00:00Z' },
        // Payment on soft-deleted invoice
        { id: 'p-4', invoice_id: 'inv-4', company_id: COMPANY_A, payment_method: 'UPI', status: 'SUCCESS', amount: 888, tendered_amount: 888, change_returned: 0, created_at: '2026-12-05T13:00:00Z' },
        // Payment on Company B invoice
        { id: 'p-5', invoice_id: 'inv-5', company_id: COMPANY_B, payment_method: 'CASH', status: 'SUCCESS', amount: 777, tendered_amount: 777, change_returned: 0, created_at: '2026-12-05T14:00:00Z' }
      ];

      const capturedSql = [];
      const origQuery = pool.query;
      pool.query = async (sql, params) => {
        capturedSql.push(sql);

        if (sql.includes('FROM payments p')) {
          const [compId, start, end] = params;
          const startMs = new Date(start).getTime();
          const endMs = new Date(end).getTime();

          // Simulate exact SQL filter semantics
          const grouped = new Map();
          for (const p of payments) {
            const inv = invoices.find((i) => i.id === p.invoice_id);
            if (!inv) continue;
            const pTime = new Date(p.created_at).getTime();
            if (
              p.company_id === compId &&
              inv.company_id === compId &&
              p.status === 'SUCCESS' &&
              inv.payment_status !== 'VOIDED' &&
              !inv.is_deleted &&
              pTime >= startMs &&
              pTime < endMs
            ) {
              const curr = grouped.get(p.payment_method) || {
                payment_method: p.payment_method,
                transaction_count: 0,
                total_collected: 0,
                total_tendered: 0,
                total_change_returned: 0
              };
              curr.transaction_count += 1;
              curr.total_collected += p.amount;
              curr.total_tendered += p.tendered_amount;
              curr.total_change_returned += p.change_returned;
              grouped.set(p.payment_method, curr);
            }
          }

          const rows = [...grouped.values()]
            .sort((a, b) => b.total_collected - a.total_collected)
            .map((r) => ({
              ...r,
              total_collected: r.total_collected.toFixed(2),
              total_tendered: r.total_tendered.toFixed(2),
              total_change_returned: r.total_change_returned.toFixed(2)
            }));
          return { rows };
        }

        if (sql.includes('FROM brands b')) {
          return {
            rows: [{ brand_id: BRAND_1, brand_name: '8it Cafe', brand_code: '8IT', total_sales: '900.00' }]
          };
        }

        return { rows: [] };
      };

      try {
        const report = await getPaymentMethodReport(COMPANY_A, {
          preset: 'custom',
          startDate: '2026-12-05',
          endDate: '2026-12-05'
        });

        // Verify SQL guards exist in generated query
        assert.match(capturedSql[0], /JOIN invoices inv ON p\.invoice_id = inv\.id/);
        assert.match(capturedSql[0], /inv\.payment_status != 'VOIDED'/);
        assert.match(capturedSql[0], /COALESCE\(inv\.is_deleted, FALSE\) = FALSE/);
        assert.match(capturedSql[0], /inv\.company_id = \$1/);
        assert.match(capturedSql[1], /COALESCE\(inv\.is_deleted, FALSE\) = FALSE/);

        // Verify exact totals: 500 (CASH) + 250 (UPI) + 150 (CARD) = 900.00
        assert.strictEqual(report.summary.totalCollected, '900.00');
        assert.strictEqual(report.summary.totalTransactions, 3);
        assert.deepStrictEqual(
          report.methods.map((m) => ({
            method: m.paymentMethod,
            count: m.transactionCount,
            collected: m.totalCollected
          })),
          [
            { method: 'CASH', count: 1, collected: '500.00' },
            { method: 'UPI', count: 1, collected: '250.00' },
            { method: 'CARD', count: 1, collected: '150.00' }
          ]
        );

        // Verify empty reporting period returns zeroed summary
        const emptyReport = await getPaymentMethodReport(COMPANY_A, {
          preset: 'custom',
          startDate: '2025-01-01',
          endDate: '2025-01-02'
        });
        assert.strictEqual(emptyReport.summary.totalCollected, '0.00');
        assert.strictEqual(emptyReport.summary.totalTransactions, 0);
        assert.deepStrictEqual(emptyReport.methods, []);
      } finally {
        pool.query = origQuery;
      }
    });

    it('includes VOIDED and soft-deleted exclusions in brand-filtered payment report query', async () => {
      const capturedSql = [];
      const origQuery = pool.query;
      pool.query = async (sql) => {
        capturedSql.push(sql);
        if (sql.includes('FROM brands WHERE id = $1')) {
          return { rows: [{ id: BRAND_1, company_id: COMPANY_A, name: '8it Cafe' }] };
        }
        return { rows: [] };
      };

      try {
        await getPaymentMethodReport(COMPANY_A, {
          preset: 'custom',
          startDate: '2026-12-05',
          endDate: '2026-12-05',
          brandId: BRAND_1
        });

        const paymentQuery = capturedSql.find((s) => s.includes('FROM payments p'));
        assert.ok(paymentQuery, 'Expected brand-filtered payments query');
        assert.match(paymentQuery, /inv\.company_id = \$1/);
        assert.match(paymentQuery, /inv\.payment_status != 'VOIDED'/);
        assert.match(paymentQuery, /COALESCE\(inv\.is_deleted, FALSE\) = FALSE/);
      } finally {
        pool.query = origQuery;
      }
    });
  });

  describe('Task 2: Automated backup scheduling & direct mode', () => {
    it('does not start in-process interval unless BACKUP_SCHEDULE_ENABLED=true', () => {
      assert.strictEqual(startScheduledBackups({ BACKUP_SCHEDULE_ENABLED: 'false' }), null);
    });

    it('validates BACKUP_INTERVAL_MINUTES bounds and starts/stops cleanly', () => {
      assert.throws(
        () => startScheduledBackups({ BACKUP_SCHEDULE_ENABLED: 'true', BACKUP_INTERVAL_MINUTES: '1' }),
        /BACKUP_INTERVAL_MINUTES must be between 5 and 10080/
      );

      const timer = startScheduledBackups({ BACKUP_SCHEDULE_ENABLED: 'true', BACKUP_INTERVAL_MINUTES: '60' });
      assert.ok(timer, 'Expected scheduled backup timer handle');
      stopScheduledBackups();
    });

    it('detects direct pg_dump mode when BACKUP_MODE=direct or DATABASE_URL is set', () => {
      const prevMode = process.env.BACKUP_MODE;
      const prevUrl = process.env.DATABASE_URL;
      try {
        process.env.BACKUP_MODE = 'direct';
        assert.strictEqual(isDirectBackupMode(), true);
        delete process.env.BACKUP_MODE;
        process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
        assert.strictEqual(isDirectBackupMode(), true);
      } finally {
        if (prevMode === undefined) delete process.env.BACKUP_MODE;
        else process.env.BACKUP_MODE = prevMode;
        if (prevUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevUrl;
      }
    });
  });

  describe('Task 3: TRUST_PROXY validation & spoofing protection', () => {
    const baseProdEnv = {
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://pos.8itcafe.in',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/cafe_cloud_pos',
      JWT_SECRET: 'prod_secret_key_at_least_32_characters_long_12345'
    };

    it('rejects TRUST_PROXY=true and out-of-range or invalid values', () => {
      assert.throws(
        () => validateEnv({ ...baseProdEnv, TRUST_PROXY: 'true' }),
        /TRUST_PROXY="true" is forbidden/
      );
      assert.throws(
        () => validateEnv({ ...baseProdEnv, TRUST_PROXY: '11' }),
        /TRUST_PROXY integer hop count must be between 0 and 10/
      );
      assert.throws(
        () => validateEnv({ ...baseProdEnv, TRUST_PROXY: 'invalid-proxy' }),
        /TRUST_PROXY must be false, an integer hop count/
      );
    });

    it('accepts valid hop counts, false, and Express subnet presets', () => {
      assert.strictEqual(validateEnv({ ...baseProdEnv }).trustProxy, 1);
      assert.strictEqual(validateEnv({ ...baseProdEnv, TRUST_PROXY: '2' }).trustProxy, 2);
      assert.strictEqual(validateEnv({ ...baseProdEnv, TRUST_PROXY: '0' }).trustProxy, 0);
      assert.strictEqual(validateEnv({ ...baseProdEnv, TRUST_PROXY: 'false' }).trustProxy, false);
      assert.strictEqual(validateEnv({ ...baseProdEnv, TRUST_PROXY: 'loopback' }).trustProxy, 'loopback');
    });

    it('applies configured trustProxy to Express app', async () => {
      const app2 = createApp({ trustProxy: 2 });
      assert.strictEqual(app2.get('trust proxy'), 2);
      const res = await request(app2)
        .get('/api/v1/health')
        .set('X-Forwarded-For', '198.51.100.1, 10.0.0.2, 10.0.0.1');
      assert.strictEqual(res.status, 200);
    });
  });

  describe('Task 4: Multi-instance rate-limiter validation', () => {
    const baseProdEnv = {
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://pos.8itcafe.in',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/cafe_cloud_pos',
      JWT_SECRET: 'prod_secret_key_at_least_32_characters_long_12345'
    };

    it('allows single-instance production without REDIS_URL', () => {
      const cfg = validateEnv({ ...baseProdEnv, MULTI_INSTANCE: 'false' });
      assert.strictEqual(cfg.rateLimit.multiInstance, false);
    });

    it('rejects MULTI_INSTANCE=true in production without REDIS_URL', () => {
      assert.throws(
        () => validateEnv({ ...baseProdEnv, MULTI_INSTANCE: 'true' }),
        /MULTI_INSTANCE=true in production requires REDIS_URL/
      );
    });

    it('validates REDIS_URL scheme when provided', () => {
      assert.throws(
        () => validateEnv({ ...baseProdEnv, MULTI_INSTANCE: 'true', REDIS_URL: 'http://localhost:6379' }),
        /REDIS_URL must start with redis:\/\/ or rediss:\/\//
      );
      const cfg = validateEnv({ ...baseProdEnv, MULTI_INSTANCE: 'true', REDIS_URL: 'rediss://cache.example.com:6380' });
      assert.strictEqual(cfg.rateLimit.multiInstance, true);
      assert.strictEqual(cfg.rateLimit.redisUrl, 'rediss://cache.example.com:6380');
    });

    it('accepts an explicit shared store in createLoginRateLimiter', () => {
      const mockStore = {
        increment: async () => ({ totalHits: 1, resetTime: new Date(Date.now() + 60000) }),
        decrement: async () => {},
        resetKey: async () => {}
      };
      const limiter = createLoginRateLimiter({ store: mockStore, multiInstance: true });
      assert.strictEqual(typeof limiter, 'function');
    });
  });
});
