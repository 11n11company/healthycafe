/**
 * Cafe Cloud POS - Environment Configuration & Validation
 * Centralizes and validates all environment variables with fail-fast guarantees.
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
const {
  resolveDatabaseConfig,
  getDatabaseConfig,
  getSanitizedDbInfo
} = require('./db-config');

// Load .env from root or backend directory if present
const rootEnvPath = path.resolve(process.cwd(), '.env');
const backendEnvPath = path.resolve(__dirname, '..', '..', '.env');

if (fs.existsSync(rootEnvPath)) {
  dotenv.config({ path: rootEnvPath });
} else if (fs.existsSync(backendEnvPath)) {
  dotenv.config({ path: backendEnvPath });
} else {
  dotenv.config(); // fallback to standard lookup
}

// Read version from package.json
let appVersion = '0.1.0';
try {
  const pkgPath = path.resolve(__dirname, '..', '..', '..', 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.version) appVersion = pkg.version;
  }
} catch {
  // Use fallback if package.json cannot be read
}

/**
 * Validates and normalizes environment variables.
 * @param {Object} [customEnv] Optional environment object for isolated testing.
 * @returns {Object} Validated and typed configuration object.
 */
function validateEnv(customEnv = process.env) {
  const errors = [];

  // 1. NODE_ENV
  const validEnvs = ['development', 'production', 'test'];
  const rawNodeEnv = customEnv.NODE_ENV || 'development';
  if (!validEnvs.includes(rawNodeEnv)) {
    errors.push(`NODE_ENV must be one of: ${validEnvs.join(', ')}. Received: "${rawNodeEnv}"`);
  }
  const isProduction = rawNodeEnv === 'production';

  // 2. PORT
  const rawPort = customEnv.PORT || '5000';
  const port = parseInt(rawPort, 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    errors.push(`PORT must be a valid port number between 1 and 65535. Received: "${rawPort}"`);
  }

  // 3. CORS_ORIGIN
  let corsOrigin = customEnv.CORS_ORIGIN;
  if (!corsOrigin) {
    if (isProduction) {
      errors.push('CORS_ORIGIN is required in production environment.');
    } else {
      corsOrigin = 'http://localhost:5173';
    }
  } else if (isProduction && corsOrigin.trim() === '*') {
    errors.push('Unrestricted CORS wildcard "*" is not permitted in production environment.');
  }

  // Parse CORS allowed origins (supports comma-separated list or single origin)
  const allowedOrigins = corsOrigin
    ? corsOrigin.split(',').map((o) => o.trim()).filter(Boolean)
    : ['http://localhost:5173'];

  // 4. Database configuration
  const { dbConfig, errors: dbErrors } = resolveDatabaseConfig(customEnv, isProduction);
  if (dbErrors && dbErrors.length > 0) {
    errors.push(...dbErrors);
  }

  // 5. Connection pool options (25 default supports concurrent POS + SSE + workers within Railway PG limits)
  const poolMax = parseInt(customEnv.DB_POOL_MAX || '25', 10);
  const idleTimeoutMillis = parseInt(customEnv.DB_IDLE_TIMEOUT_MS || '30000', 10);
  const connectionTimeoutMillis = parseInt(customEnv.DB_CONN_TIMEOUT_MS || '10000', 10);
  const rawStatementTimeout = customEnv.DB_STATEMENT_TIMEOUT_MS !== undefined
    ? String(customEnv.DB_STATEMENT_TIMEOUT_MS).trim()
    : '15000';
  const statementTimeoutMs = parseInt(rawStatementTimeout, 10);

  if (isNaN(poolMax) || poolMax < 1 || poolMax > 100) {
    errors.push(`DB_POOL_MAX must be a number between 1 and 100. Received: "${customEnv.DB_POOL_MAX}"`);
  }
  if (!/^\d+$/.test(rawStatementTimeout) || isNaN(statementTimeoutMs) || (statementTimeoutMs !== 0 && (statementTimeoutMs < 1000 || statementTimeoutMs > 120000))) {
    errors.push(`DB_STATEMENT_TIMEOUT_MS must be 0 or between 1000 and 120000. Received: "${rawStatementTimeout}"`);
  }

  // 6. JWT and Authentication Configuration
  const DEV_DEFAULT_JWT_SECRET = 'dev_jwt_secret_cafe_cloud_pos_super_secure_32chars';
  let jwtSecret = customEnv.JWT_SECRET;
  if (!jwtSecret) {
    if (isProduction) {
      errors.push('JWT_SECRET is required in production environment.');
    } else {
      jwtSecret = DEV_DEFAULT_JWT_SECRET;
    }
  } else {
    jwtSecret = jwtSecret.trim();
    if (isProduction) {
      if (jwtSecret === DEV_DEFAULT_JWT_SECRET) {
        errors.push('JWT_SECRET cannot use the default development secret in production. A strong, unique secret is required.');
      }
      if (jwtSecret.length < 32) {
        errors.push('JWT_SECRET must be at least 32 characters in production.');
      }
    }
  }

  const rawPortalHmacSecret = String(customEnv.CUSTOMER_PORTAL_HMAC_SECRET || '').trim();
  const isStrictHmacEnv = isProduction || String(customEnv.APP_ENV || '').trim().toLowerCase() === 'staging';
  if (rawPortalHmacSecret && isStrictHmacEnv) {
    const { validateIndependentHmacSecret } = require('../utils/secret-config');
    const hmacCheck = validateIndependentHmacSecret({
      secret: rawPortalHmacSecret,
      jwtSecret,
      label: 'CUSTOMER_PORTAL_HMAC_SECRET'
    });
    if (!hmacCheck.valid) {
      errors.push(hmacCheck.reason);
    }
  }

  const jwtExpiresIn = customEnv.JWT_EXPIRES_IN || '8h';

  const rawBcryptRounds = customEnv.BCRYPT_SALT_ROUNDS || '12';
  const bcryptRounds = parseInt(rawBcryptRounds, 10);
  if (isNaN(bcryptRounds) || bcryptRounds < 10 || bcryptRounds > 16) {
    errors.push(`BCRYPT_SALT_ROUNDS must be a number between 10 and 16. Received: "${rawBcryptRounds}"`);
  }

  const rawRateLimitWindow = customEnv.LOGIN_RATE_LIMIT_WINDOW_MS || '900000'; // 15 mins
  const rateLimitWindowMs = parseInt(rawRateLimitWindow, 10);
  if (isNaN(rateLimitWindowMs) || rateLimitWindowMs < 1000) {
    errors.push(`LOGIN_RATE_LIMIT_WINDOW_MS must be at least 1000 ms. Received: "${rawRateLimitWindow}"`);
  }

  const rawRateLimitMax = customEnv.LOGIN_RATE_LIMIT_MAX || '10';
  const rateLimitMax = parseInt(rawRateLimitMax, 10);
  if (isNaN(rateLimitMax) || rateLimitMax < 1) {
    errors.push(`LOGIN_RATE_LIMIT_MAX must be at least 1. Received: "${rawRateLimitMax}"`);
  }

  // 7. Reverse Proxy Trust (TRUST_PROXY) & Multi-instance Rate Limiting
  const ALLOWED_TRUST_PROXY_PRESETS = ['loopback', 'linklocal', 'uniquelocal'];
  let trustProxy = 1;
  if (customEnv.TRUST_PROXY !== undefined && String(customEnv.TRUST_PROXY).trim() !== '') {
    const rawTrustProxy = String(customEnv.TRUST_PROXY).trim();
    const lowerTrustProxy = rawTrustProxy.toLowerCase();
    if (lowerTrustProxy === 'true') {
      errors.push('TRUST_PROXY="true" is forbidden because it trusts arbitrary X-Forwarded-For headers. Use an integer hop count (e.g. 0, 1, 2) or loopback/linklocal/uniquelocal.');
    } else if (lowerTrustProxy === 'false') {
      trustProxy = false;
    } else if (/^\d+$/.test(rawTrustProxy)) {
      const hops = parseInt(rawTrustProxy, 10);
      if (hops < 0 || hops > 10) {
        errors.push(`TRUST_PROXY integer hop count must be between 0 and 10. Received: "${rawTrustProxy}"`);
      } else {
        trustProxy = hops;
      }
    } else if (ALLOWED_TRUST_PROXY_PRESETS.includes(lowerTrustProxy)) {
      trustProxy = lowerTrustProxy;
    } else {
      errors.push(`TRUST_PROXY must be false, an integer hop count (0-10), or one of ${ALLOWED_TRUST_PROXY_PRESETS.join(', ')}. Received: "${rawTrustProxy}"`);
    }
  }

  const rawMultiInstance = customEnv.MULTI_INSTANCE !== undefined
    ? String(customEnv.MULTI_INSTANCE).trim().toLowerCase()
    : 'false';
  if (rawMultiInstance !== 'true' && rawMultiInstance !== 'false') {
    errors.push(`MULTI_INSTANCE must be "true" or "false". Received: "${customEnv.MULTI_INSTANCE}"`);
  }
  const multiInstance = rawMultiInstance === 'true';

  const redisUrl = customEnv.REDIS_URL ? String(customEnv.REDIS_URL).trim() : null;
  if (redisUrl && !/^rediss?:\/\//i.test(redisUrl)) {
    errors.push('REDIS_URL must start with redis:// or rediss://.');
  }
  if (isProduction && multiInstance && !redisUrl) {
    errors.push('MULTI_INSTANCE=true in production requires REDIS_URL for shared rate limiting.');
  }

  // 8. Media Storage Configuration (local disk or Cloudflare R2)
  const rawStorageDriver = customEnv.STORAGE_DRIVER !== undefined
    ? String(customEnv.STORAGE_DRIVER).trim().toLowerCase()
    : 'local';
  if (rawStorageDriver !== 'local' && rawStorageDriver !== 'r2') {
    errors.push(`STORAGE_DRIVER must be "local" or "r2". Received: "${customEnv.STORAGE_DRIVER}"`);
  }

  const r2AccountId = customEnv.R2_ACCOUNT_ID ? String(customEnv.R2_ACCOUNT_ID).trim() : null;
  const r2AccessKeyId = customEnv.R2_ACCESS_KEY_ID ? String(customEnv.R2_ACCESS_KEY_ID).trim() : null;
  const r2SecretAccessKey = customEnv.R2_SECRET_ACCESS_KEY ? String(customEnv.R2_SECRET_ACCESS_KEY).trim() : null;
  const r2MediaBucket = customEnv.R2_MEDIA_BUCKET ? String(customEnv.R2_MEDIA_BUCKET).trim() : null;
  const r2PrivateBucket = customEnv.R2_PRIVATE_BUCKET ? String(customEnv.R2_PRIVATE_BUCKET).trim() : null;
  const r2MediaPublicUrl = customEnv.R2_MEDIA_PUBLIC_URL
    ? String(customEnv.R2_MEDIA_PUBLIC_URL).trim().replace(/\/+$/, '')
    : null;

  if (rawStorageDriver === 'r2') {
    if (!r2AccountId) errors.push('R2_ACCOUNT_ID is required when STORAGE_DRIVER=r2.');
    if (!r2AccessKeyId) errors.push('R2_ACCESS_KEY_ID is required when STORAGE_DRIVER=r2.');
    if (!r2SecretAccessKey) errors.push('R2_SECRET_ACCESS_KEY is required when STORAGE_DRIVER=r2.');
    if (!r2MediaBucket) errors.push('R2_MEDIA_BUCKET is required when STORAGE_DRIVER=r2.');
    if (!r2MediaPublicUrl || !/^https:\/\/.+/i.test(r2MediaPublicUrl)) {
      errors.push('R2_MEDIA_PUBLIC_URL must be an https:// URL when STORAGE_DRIVER=r2.');
    }
  }

  // Fail fast if any configuration errors detected
  if (errors.length > 0) {
    const message = `[FATAL] Environment configuration validation failed:\n  - ${errors.join('\n  - ')}`;
    throw new Error(message);
  }

  return {
    NODE_ENV: rawNodeEnv,
    PORT: port,
    API_PREFIX: '/api/v1',
    APP_VERSION: appVersion,
    CORS_ORIGIN: corsOrigin,
    allowedOrigins,
    db: {
      ...dbConfig,
      max: poolMax,
      idleTimeoutMillis,
      connectionTimeoutMillis,
      statement_timeout: statementTimeoutMs
    },
    jwt: {
      secret: jwtSecret,
      expiresIn: jwtExpiresIn
    },
    auth: {
      bcryptRounds,
      rateLimitWindowMs,
      rateLimitMax
    },
    trustProxy,
    rateLimit: {
      multiInstance,
      redisUrl
    },
    storage: {
      driver: rawStorageDriver,
      uploadDir: customEnv.UPLOAD_DIR ? String(customEnv.UPLOAD_DIR).trim() : null,
      r2: {
        accountId: r2AccountId,
        accessKeyId: r2AccessKeyId,
        secretAccessKey: r2SecretAccessKey,
        mediaBucket: r2MediaBucket,
        privateBucket: r2PrivateBucket || r2MediaBucket,
        mediaPublicUrl: r2MediaPublicUrl
      }
    },
    printAgent: {
      // Short-lived on purpose: agents renew by re-authenticating with their
      // provisioned credential (POST /printers/agents/token).
      tokenExpiresIn: customEnv.PRINT_AGENT_TOKEN_EXPIRES_IN || '15m'
    }
  };
}

// Validate default configuration on module load
const config = validateEnv(process.env);

module.exports = {
  config,
  validateEnv,
  getDatabaseConfig,
  getSanitizedDbInfo,
  resolveDatabaseConfig
};

