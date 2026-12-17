/**
 * Independent Cryptographic Secret Validation Utilities
 *
 * Ensures customer portal OTP / session / group bill OTP HMAC secrets
 * remain strictly independent from JWT signing secrets and fail closed
 * in production or staging environments.
 */

const WEAK_SECRET_PATTERNS = [
  /dev[-_]?key/i,
  /change[-_]?this/i,
  /change[-_]?me/i,
  /test[-_]?only/i,
  /placeholder/i
];

/**
 * Checks whether strict cryptographic enforcement applies (production or staging).
 * @param {Record<string, any>} [env]
 * @returns {boolean}
 */
function isStrictSecretEnvironment(env = process.env) {
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  const appEnv = String(env.APP_ENV || '').trim().toLowerCase();
  return nodeEnv === 'production' || appEnv === 'staging';
}

/**
 * Validates an independent HMAC secret without leaking secret values.
 * @param {Object} params
 * @param {string} [params.secret]
 * @param {string} [params.jwtSecret]
 * @param {string} [params.label]
 * @returns {{ valid: boolean, reason: string | null }}
 */
function validateIndependentHmacSecret({ secret = '', jwtSecret = '', label = 'CUSTOMER_PORTAL_HMAC_SECRET' } = {}) {
  const normalized = String(secret || '').trim();
  if (!normalized) {
    return { valid: false, reason: `${label} must be configured.` };
  }
  if (normalized.length < 32) {
    return { valid: false, reason: `${label} must be at least 32 characters.` };
  }
  if (WEAK_SECRET_PATTERNS.some((rx) => rx.test(normalized))) {
    return { valid: false, reason: `${label} cannot use a development or placeholder value.` };
  }
  const normalizedJwt = String(jwtSecret || '').trim();
  if (normalizedJwt && normalized === normalizedJwt) {
    return { valid: false, reason: `${label} must be independent from JWT_SECRET.` };
  }
  return { valid: true, reason: null };
}

/**
 * Resolves CUSTOMER_PORTAL_HMAC_SECRET cleanly without ever falling back to JWT_SECRET.
 * Fails closed when NODE_ENV=production or APP_ENV=staging.
 *
 * @param {Object} options
 * @param {Record<string, any>} [options.env]
 * @param {string} options.testFallback
 * @param {(message: string) => Error} options.createError
 * @returns {string}
 */
function resolveIndependentHmacSecret({ env = process.env, testFallback, createError }) {
  const configured = String(env.CUSTOMER_PORTAL_HMAC_SECRET || '').trim();
  if (isStrictSecretEnvironment(env)) {
    const check = validateIndependentHmacSecret({
      secret: configured,
      jwtSecret: env.JWT_SECRET,
      label: 'CUSTOMER_PORTAL_HMAC_SECRET'
    });
    if (!check.valid) {
      throw createError(check.reason);
    }
    return configured;
  }
  return configured || testFallback;
}

module.exports = {
  isStrictSecretEnvironment,
  validateIndependentHmacSecret,
  resolveIndependentHmacSecret
};
