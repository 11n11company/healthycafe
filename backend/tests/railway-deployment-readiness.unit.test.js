/**
 * Railway Deployment Readiness & Secret Isolation Unit Tests
 */

const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  isStrictSecretEnvironment,
  validateIndependentHmacSecret,
  resolveIndependentHmacSecret
} = require('../src/utils/secret-config');
const { validateEnv } = require('../src/config/env');
const groupCheckinService = require('../src/services/group-checkin.service');
const { requestPortalOtpChallenge } = require('../src/services/customer-portal.service');
const { validateBootstrapConfig, runBootstrap } = require('../../database/bootstrap');

const ROOT_DIR = path.join(__dirname, '..', '..');

describe('Railway Deployment Readiness & Secret Isolation', () => {
  describe('Independent CUSTOMER_PORTAL_HMAC_SECRET enforcement', () => {
    const strongJwt = 'jwt_prod_key_9f8e7d6c5b4a32109876543210abcdef';
    const strongHmac = 'hmac_prod_key_0123456789abcdef0123456789abcdef';

    it('treats both NODE_ENV=production and APP_ENV=staging as strict secret environments', () => {
      assert.strictEqual(isStrictSecretEnvironment({ NODE_ENV: 'production' }), true);
      assert.strictEqual(isStrictSecretEnvironment({ NODE_ENV: 'development', APP_ENV: 'staging' }), true);
      assert.strictEqual(isStrictSecretEnvironment({ NODE_ENV: 'test', APP_ENV: 'test' }), false);
    });

    it('never falls back to JWT_SECRET in production or staging', () => {
      for (const envCase of [
        { NODE_ENV: 'production', JWT_SECRET: strongJwt },
        { NODE_ENV: 'development', APP_ENV: 'staging', JWT_SECRET: strongJwt }
      ]) {
        assert.throws(
          () =>
            resolveIndependentHmacSecret({
              env: envCase,
              testFallback: 'test-only-fallback',
              createError: (reason) => new Error(reason)
            }),
          /CUSTOMER_PORTAL_HMAC_SECRET must be configured/
        );
      }
    });

    it('rejects CUSTOMER_PORTAL_HMAC_SECRET when shared with JWT_SECRET, too short, or weak placeholder', () => {
      assert.strictEqual(
        validateIndependentHmacSecret({ secret: strongJwt, jwtSecret: strongJwt }).valid,
        false
      );
      assert.strictEqual(
        validateIndependentHmacSecret({ secret: 'short_secret', jwtSecret: strongJwt }).valid,
        false
      );
      assert.strictEqual(
        validateIndependentHmacSecret({ secret: 'change_this_placeholder_secret_value_32_chars', jwtSecret: strongJwt }).valid,
        false
      );
      assert.strictEqual(
        validateIndependentHmacSecret({ secret: strongHmac, jwtSecret: strongJwt }).valid,
        true
      );
    });

    it('removes legacy Bill OTP receipt encryption and enforces independent secret in mobile portal OTP under staging/production', async () => {
      assert.equal(groupCheckinService.encryptEphemeralReceiptOtp, undefined);
      assert.equal(groupCheckinService.decryptEphemeralReceiptOtp, undefined);

      const prevNodeEnv = process.env.NODE_ENV;
      const prevAppEnv = process.env.APP_ENV;
      const prevJwt = process.env.JWT_SECRET;
      const prevHmac = process.env.CUSTOMER_PORTAL_HMAC_SECRET;

      try {
        process.env.NODE_ENV = 'development';
        process.env.APP_ENV = 'staging';
        process.env.JWT_SECRET = strongJwt;
        delete process.env.CUSTOMER_PORTAL_HMAC_SECRET;

        await assert.rejects(
          () => requestPortalOtpChallenge('bad-token-placeholder', { phone: '9876543210' }),
          (err) => err && (err.code === 'PORTAL_SECRET_MISCONFIGURED' || err.code === 'PORTAL_NOT_FOUND' || err.statusCode === 503 || err.statusCode === 404)
        );

        assert.throws(
          () =>
            resolveIndependentHmacSecret({
              env: { NODE_ENV: 'development', APP_ENV: 'staging', JWT_SECRET: strongJwt, CUSTOMER_PORTAL_HMAC_SECRET: strongJwt },
              testFallback: 'test-only-fallback',
              createError: (reason) => Object.assign(new Error(reason), { code: 'PORTAL_SECRET_MISCONFIGURED', statusCode: 503 })
            }),
          { code: 'PORTAL_SECRET_MISCONFIGURED', statusCode: 503 }
        );

        const okSecret = resolveIndependentHmacSecret({
          env: { NODE_ENV: 'development', APP_ENV: 'staging', JWT_SECRET: strongJwt, CUSTOMER_PORTAL_HMAC_SECRET: strongHmac },
          testFallback: 'test-only-fallback',
          createError: (reason) => new Error(reason)
        });
        assert.equal(okSecret, strongHmac);
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevAppEnv === undefined) delete process.env.APP_ENV;
        else process.env.APP_ENV = prevAppEnv;
        if (prevJwt === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevJwt;
        if (prevHmac === undefined) delete process.env.CUSTOMER_PORTAL_HMAC_SECRET;
        else process.env.CUSTOMER_PORTAL_HMAC_SECRET = prevHmac;
      }
    });

    it('rejects CUSTOMER_PORTAL_HMAC_SECRET matching JWT_SECRET in validateEnv()', () => {
      assert.throws(
        () =>
          validateEnv({
            NODE_ENV: 'production',
            CORS_ORIGIN: 'https://staging.healthycafe.example.com',
            DATABASE_URL: 'postgresql://user:pass@postgres.railway.internal:5432/healthycafe_pos',
            JWT_SECRET: strongJwt,
            CUSTOMER_PORTAL_HMAC_SECRET: strongJwt
          }),
        /CUSTOMER_PORTAL_HMAC_SECRET must be independent from JWT_SECRET/
      );
    });
  });

  describe('Packaging & Railway configuration contract', () => {
    it('declares Node 24 LTS engine and keeps Vite toolchain cleanly in devDependencies', () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
      assert.strictEqual(pkg.engines?.node, '24.x');
      assert.ok(pkg.devDependencies?.vite, 'vite should remain in devDependencies');
      assert.ok(pkg.devDependencies?.['@vitejs/plugin-react'], '@vitejs/plugin-react should remain in devDependencies');
      assert.ok(!String(pkg.scripts?.build || '').includes('db:up'), 'build script must not run migrations');
    });

    it('defines valid railway.json with non-redundant buildCommand, preDeploy migrations, healthcheck, and single replica', () => {
      const railwayCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'railway.json'), 'utf8'));
      assert.strictEqual(railwayCfg.$schema, 'https://railway.com/railway.schema.json');
      assert.strictEqual(railwayCfg.build?.builder, 'RAILPACK');
      assert.strictEqual(railwayCfg.build?.buildCommand, 'npm run build');
      assert.doesNotMatch(railwayCfg.build?.buildCommand || '', /\bnpm\s+(ci|install)\b/);
      assert.doesNotMatch(railwayCfg.build?.buildCommand || '', /\.vite/);
      assert.deepStrictEqual(railwayCfg.deploy?.preDeployCommand, ['npm run db:up']);
      assert.strictEqual(railwayCfg.deploy?.startCommand, 'npm start');
      assert.strictEqual(railwayCfg.deploy?.healthcheckPath, '/api/v1/health/ready');
      assert.strictEqual(railwayCfg.deploy?.numReplicas, 1);
    });
  });

  describe('Bootstrap validation & concurrency safety', () => {
    it('rejects weak passwords, invalid GSTIN, or missing required bootstrap env variables', () => {
      assert.throws(() => validateBootstrapConfig({}), /Missing required bootstrap variable: BOOTSTRAP_COMPANY_LEGAL_NAME/);

      assert.throws(
        () =>
          validateBootstrapConfig({
            BOOTSTRAP_COMPANY_LEGAL_NAME: 'HealthyCafe Foods LLP',
            BOOTSTRAP_COMPANY_GSTIN: 'INVALID',
            BOOTSTRAP_ADMIN_USERNAME: 'hc_admin',
            BOOTSTRAP_ADMIN_PASSWORD: 'StrongPassword!987'
          }),
        /valid 15-character Indian GSTIN/
      );

      assert.throws(
        () =>
          validateBootstrapConfig({
            BOOTSTRAP_COMPANY_LEGAL_NAME: 'HealthyCafe Foods LLP',
            BOOTSTRAP_COMPANY_GSTIN: '32AABCH1234F1Z5',
            BOOTSTRAP_ADMIN_USERNAME: 'hc_admin',
            BOOTSTRAP_ADMIN_PASSWORD: 'password123456'
          }),
        /too weak or uses a prohibited placeholder/
      );
    });

    it('executes advisory lock and idempotent ON CONFLICT statements without overwriting existing admin', async () => {
      const queries = [];
      const mockClient = {
        async query(sql, params) {
          queries.push({ sql, params });
          if (sql.includes('FROM roles WHERE id = $1')) return { rowCount: 1, rows: [{ id: 'e2b8c001-0000-4000-a000-000000000001' }] };
          if (sql.includes('FROM companies WHERE gstin = $1')) return { rowCount: 1, rows: [{ id: 'comp-1', legal_name: 'HealthyCafe Foods LLP', gstin: '32AABCH1234F1Z5' }] };
          if (sql.includes('FROM brands WHERE company_id = $1')) return { rowCount: 1, rows: [{ id: 'brand-1', name: 'HealthyCafe', code: 'HC' }] };
          if (sql.includes('INSERT INTO users')) return { rowCount: 0, rows: [] };
          return { rowCount: 1, rows: [] };
        }
      };

      const res = await runBootstrap(
        {
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/healthycafe_pos',
          BOOTSTRAP_COMPANY_LEGAL_NAME: 'HealthyCafe Foods LLP',
          BOOTSTRAP_COMPANY_GSTIN: '32AABCH1234F1Z5',
          BOOTSTRAP_ADMIN_USERNAME: 'hc_admin',
          BOOTSTRAP_ADMIN_PASSWORD: 'Str0ngUnique!AdminKey#2026',
          BCRYPT_SALT_ROUNDS: '10'
        },
        mockClient
      );

      assert.strictEqual(res.adminCreated, false);
      assert.ok(queries.some((q) => q.sql.includes('pg_advisory_xact_lock')), 'Must acquire transaction advisory lock');
      assert.ok(
        queries.some((q) => q.sql.includes('INSERT INTO users') && q.sql.includes('ON CONFLICT (company_id, username) DO NOTHING')),
        'Must never overwrite existing admin credentials'
      );
    });
  });
});
