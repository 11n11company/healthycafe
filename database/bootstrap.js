/**
 * HealthyCafe Cloud POS — Idempotent Production/Staging Bootstrap Initializer
 *
 * Safely initializes the first tenant company, default operating brand,
 * default stock location, baseline Indian GST slabs, and initial ADMIN user
 * using explicit environment configuration (zero demo customers, zero dummy passwords).
 *
 * Usage:
 *   node database/bootstrap.js
 */

const path = require('path');
const bcrypt = require('bcryptjs');
const { Client } = require('pg');
const { getDatabaseConfig, getSanitizedDbInfo } = require('./db-config');
const { assertSafeTestDatabase } = require('../backend/src/config/test-db-guard');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const SYSTEM_ADMIN_ROLE_ID = 'e2b8c001-0000-4000-a000-000000000001';
const BOOTSTRAP_LOCK_KEY = 842901054;
const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const STATE_CODE_REGEX = /^[0-9]{2}$/;
const WEAK_PASSWORD_PATTERNS = [/change_me/i, /password/i, /^admin123/i, /^123456/, /dummy/i];

function readRequiredEnv(env, key) {
  const val = String(env[key] || '').trim();
  if (!val) {
    throw new Error(`Missing required bootstrap variable: ${key}`);
  }
  return val;
}

function validateBootstrapConfig(env = process.env) {
  const legalName = readRequiredEnv(env, 'BOOTSTRAP_COMPANY_LEGAL_NAME');
  const tradeName = String(env.BOOTSTRAP_COMPANY_TRADE_NAME || legalName).trim();
  const gstin = readRequiredEnv(env, 'BOOTSTRAP_COMPANY_GSTIN').toUpperCase();
  if (!GSTIN_REGEX.test(gstin)) {
    throw new Error('BOOTSTRAP_COMPANY_GSTIN must be a valid 15-character Indian GSTIN.');
  }

  const stateCode = String(env.BOOTSTRAP_COMPANY_STATE_CODE || gstin.slice(0, 2)).trim();
  if (!STATE_CODE_REGEX.test(stateCode)) {
    throw new Error('BOOTSTRAP_COMPANY_STATE_CODE must be a 2-digit GST state code.');
  }

  const adminUsername = readRequiredEnv(env, 'BOOTSTRAP_ADMIN_USERNAME').toLowerCase();
  if (!/^[a-z0-9._-]{3,50}$/.test(adminUsername)) {
    throw new Error('BOOTSTRAP_ADMIN_USERNAME must be 3-50 lowercase alphanumeric/._- characters.');
  }

  const adminPassword = readRequiredEnv(env, 'BOOTSTRAP_ADMIN_PASSWORD');
  if (adminPassword.length < 12) {
    throw new Error('BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters.');
  }
  if (WEAK_PASSWORD_PATTERNS.some((rx) => rx.test(adminPassword))) {
    throw new Error('BOOTSTRAP_ADMIN_PASSWORD is too weak or uses a prohibited placeholder.');
  }

  const saltRoundsRaw = Number.parseInt(String(env.BCRYPT_SALT_ROUNDS || '12'), 10);
  const bcryptRounds = Number.isInteger(saltRoundsRaw) && saltRoundsRaw >= 10 && saltRoundsRaw <= 16 ? saltRoundsRaw : 12;

  return {
    company: {
      legalName,
      tradeName,
      gstin,
      pan: gstin.slice(2, 12),
      phone: String(env.BOOTSTRAP_COMPANY_PHONE || '+910000000000').trim(),
      email: String(env.BOOTSTRAP_COMPANY_EMAIL || 'admin@healthycafe.local').trim(),
      addressLine1: String(env.BOOTSTRAP_COMPANY_ADDRESS || 'Main Store Address').trim(),
      city: String(env.BOOTSTRAP_COMPANY_CITY || 'Kochi').trim(),
      stateName: String(env.BOOTSTRAP_COMPANY_STATE || 'Kerala').trim(),
      stateCode,
      pincode: String(env.BOOTSTRAP_COMPANY_PINCODE || '682001').trim(),
      currencyCode: String(env.BOOTSTRAP_CURRENCY_CODE || 'INR').trim().toUpperCase()
    },
    brand: {
      name: String(env.BOOTSTRAP_BRAND_NAME || tradeName).trim(),
      code: String(env.BOOTSTRAP_BRAND_CODE || 'HC').trim().toUpperCase().slice(0, 10)
    },
    admin: {
      username: adminUsername,
      password: adminPassword,
      fullName: String(env.BOOTSTRAP_ADMIN_FULL_NAME || 'Store Administrator').trim(),
      email: String(env.BOOTSTRAP_ADMIN_EMAIL || env.BOOTSTRAP_COMPANY_EMAIL || 'admin@healthycafe.local').trim(),
      phone: env.BOOTSTRAP_ADMIN_PHONE ? String(env.BOOTSTRAP_ADMIN_PHONE).trim() : null
    },
    bcryptRounds
  };
}

async function runBootstrap(env = process.env, existingClient = null) {
  const cfg = validateBootstrapConfig(env);
  const dbConfig = getDatabaseConfig(env);
  const sanitizedDb = getSanitizedDbInfo(dbConfig);

  if (env.NODE_ENV === 'test') {
    assertSafeTestDatabase(dbConfig, env);
  }

  const ownClient = !existingClient;
  const client = existingClient || new Client(dbConfig);
  if (ownClient) {
    console.log(`Bootstrapping HealthyCafe on ${sanitizedDb.host}:${sanitizedDb.port}/${sanitizedDb.database}...`);
    await client.connect();
  }

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_LOCK_KEY]);

    // Verify ADMIN role exists (created by migration 012)
    const roleCheck = await client.query('SELECT id FROM roles WHERE id = $1', [SYSTEM_ADMIN_ROLE_ID]);
    if (roleCheck.rowCount === 0) {
      throw new Error('System ADMIN role not found. Run database migrations (001-053) before bootstrapping.');
    }

    // 1. Idempotent Company
    await client.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, pan, phone, email,
         address_line1, city, state_name, state_code, pincode, currency_code, is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, TRUE)
       ON CONFLICT (gstin) DO NOTHING`,
      [
        cfg.company.legalName,
        cfg.company.tradeName,
        cfg.company.gstin,
        cfg.company.pan,
        cfg.company.phone,
        cfg.company.email,
        cfg.company.addressLine1,
        cfg.company.city,
        cfg.company.stateName,
        cfg.company.stateCode,
        cfg.company.pincode,
        cfg.company.currencyCode
      ]
    );
    const compRes = await client.query('SELECT id, legal_name, trade_name, gstin FROM companies WHERE gstin = $1', [
      cfg.company.gstin
    ]);
    const company = compRes.rows[0];

    // 2. Idempotent Primary Brand
    await client.query(
      `INSERT INTO brands (company_id, name, code, display_order, is_active)
       VALUES ($1, $2, $3, 1, TRUE)
       ON CONFLICT (company_id, code) DO NOTHING`,
      [company.id, cfg.brand.name, cfg.brand.code]
    );
    const brandRes = await client.query('SELECT id, name, code FROM brands WHERE company_id = $1 AND code = $2', [
      company.id,
      cfg.brand.code
    ]);
    const brand = brandRes.rows[0];

    // 3. Idempotent Default Stock Location
    await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active)
       VALUES ($1, 'Main Store', 'MAIN', TRUE, TRUE)
       ON CONFLICT (company_id, code) DO NOTHING`,
      [company.id]
    );

    // 4. Idempotent Standard Indian GST Slabs
    const taxSlabs = [
      ['Exempt (0% GST)', 0, 0, 0, 0, 0, 'Zero-rated / GST exempt items'],
      ['GST 5%', 5, 2.5, 2.5, 5, 0, 'Standard restaurant & cafe 5% GST'],
      ['GST 12%', 12, 6, 6, 12, 0, 'Standard 12% GST slab'],
      ['GST 18%', 18, 9, 9, 18, 0, 'Standard 18% GST slab']
    ];
    for (const slab of taxSlabs) {
      await client.query(
        `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
         ON CONFLICT (company_id, rate_percentage, cess_rate) DO NOTHING`,
        [company.id, ...slab]
      );
    }

    // 5. Idempotent Initial ADMIN User (never overwrites existing credentials)
    const passwordHash = await bcrypt.hash(cfg.admin.password, cfg.bcryptRounds);
    const userInsert = await client.query(
      `INSERT INTO users (
         company_id, role_id, username, password_hash, full_name, phone, email, is_active, token_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, 1)
       ON CONFLICT (company_id, username) DO NOTHING
       RETURNING id, username`,
      [
        company.id,
        SYSTEM_ADMIN_ROLE_ID,
        cfg.admin.username,
        passwordHash,
        cfg.admin.fullName,
        cfg.admin.phone,
        cfg.admin.email
      ]
    );

    await client.query('COMMIT');
    return {
      companyId: company.id,
      companyLegalName: company.legal_name,
      brandId: brand.id,
      brandCode: brand.code,
      adminUsername: cfg.admin.username,
      adminCreated: userInsert.rowCount === 1
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (ownClient) {
      await client.end().catch(() => {});
    }
  }
}

if (require.main === module) {
  runBootstrap(process.env)
    .then((res) => {
      console.log('Bootstrap complete:', {
        companyId: res.companyId,
        brandId: res.brandId,
        adminUsername: res.adminUsername,
        adminCreated: res.adminCreated
      });
    })
    .catch((err) => {
      console.error('Bootstrap failed:', err.message);
      process.exit(1);
    });
}

module.exports = {
  validateBootstrapConfig,
  runBootstrap
};
