/**
 * Cafe Cloud POS - Rate Limiting Middleware
 * Protects login and PIN endpoints against credential stuffing and brute-force attacks.
 */

const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { config } = require('../config/env');
const { verifyAccessToken } = require('../utils/jwt');

/**
 * Optional shared store hook for multi-instance deployments (e.g. Redis store).
 * Single-instance deployments safely use the default in-memory store with zero extra dependencies.
 * Multi-instance production deployments fail fast unless a shared store is explicitly supplied.
 */
function resolveOptionalStore(options = {}) {
  if (options.store) return options.store;

  const isMultiInstance = Boolean(options.multiInstance ?? config.rateLimit?.multiInstance);
  if (isMultiInstance && config.NODE_ENV === 'production') {
    throw new Error(
      'MULTI_INSTANCE=true requires a shared rate-limit store (pass options.store / Redis store). Independent in-memory stores are not allowed in multi-instance production.'
    );
  }

  return undefined;
}

/**
 * Creates login rate limiter instance with optional overrides for testing.
 * @param {Object} [options]
 * @returns {import('express').RequestHandler}
 */
function createLoginRateLimiter(options = {}) {
  const { multiInstance: _multiInstance, ...rateLimitOptions } = options;
  const windowMs = rateLimitOptions.windowMs || config.auth?.rateLimitWindowMs || 15 * 60 * 1000;
  const max = rateLimitOptions.max || (process.env.NODE_ENV === 'test' ? 10000 : (config.auth?.rateLimitMax || 10));

  const store = resolveOptionalStore(options);

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    keyGenerator: (req) => {
      return req.ip || req.socket?.remoteAddress || 'unknown';
    },
    handler: (req, res) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;

      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many login attempts. Please try again later.'
        },
        meta: { timestamp, requestId }
      });
    },
    ...rateLimitOptions
  });
}

/**
 * Creates PIN and cashier switch rate limiter per initiating user and IP.
 * @param {Object} [options]
 * @returns {import('express').RequestHandler}
 */
function createPinRateLimiter(options = {}) {
  const { multiInstance: _multiInstance, ...rateLimitOptions } = options;
  const windowMs = rateLimitOptions.windowMs || 15 * 60 * 1000;
  const max = rateLimitOptions.max || (process.env.NODE_ENV === 'test' ? 10000 : 30);

  const store = resolveOptionalStore(options);

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    keyGenerator: (req) => {
      const userId = req.user?.id || 'anonymous';
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      return `${ip}:${userId}`;
    },
    handler: (req, res) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;

      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many PIN switch attempts. Please try again later.'
        },
        meta: { timestamp, requestId }
      });
    },
    ...rateLimitOptions
  });
}

/**
 * Creates general API rate limiter protecting all /api/v1 endpoints against volumetric DoS.
 * @param {Object} [options]
 * @returns {import('express').RequestHandler}
 */
function createApiRateLimiter(options = {}) {
  const { multiInstance: _multiInstance, ...rateLimitOptions } = options;
  const windowMs = rateLimitOptions.windowMs || 60 * 1000;
  // Generous limit for development/test; 300 req/min for production
  const max = rateLimitOptions.max || (process.env.NODE_ENV === 'production' ? 300 : 5000);

  const store = resolveOptionalStore(options);

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    keyGenerator: (req) => {
      if (req.user?.id) {
        return `user:${req.user.id}`;
      }
      const authHeader = req.headers?.authorization;
      if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        try {
          const decoded = verifyAccessToken(authHeader.slice(7).trim());
          const verifiedUserId = decoded?.userId || decoded?.sub;
          if (verifiedUserId) {
            return `user:${verifiedUserId}`;
          }
        } catch {
          // Invalid or spoofed bearer token falls back strictly to client IP bucket
        }
      }
      return req.ip || req.socket?.remoteAddress || 'unknown';
    },
    handler: (req, res) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;

      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'API rate limit exceeded. Please throttle your requests.'
        },
        meta: { timestamp, requestId }
      });
    },
    ...rateLimitOptions
  });
}

const defaultLoginRateLimiter = createLoginRateLimiter();
const defaultPinRateLimiter = createPinRateLimiter();
const defaultApiRateLimiter = createApiRateLimiter();

/**
 * Creates media upload rate limiter per authenticated user and IP.
 */
function createMediaUploadRateLimiter(options = {}) {
  const { multiInstance: _multiInstance, ...rateLimitOptions } = options;
  const windowMs = rateLimitOptions.windowMs || 15 * 60 * 1000;
  const max = rateLimitOptions.max || (process.env.NODE_ENV === 'production' ? 30 : 5000);
  const store = resolveOptionalStore(options);

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    keyGenerator: (req) => {
      const userId = req.user?.id || 'anonymous';
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      return `media:${ip}:${userId}`;
    },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many image uploads. Please try again later.'
        },
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    },
    ...rateLimitOptions
  });
}

const defaultMediaUploadRateLimiter = createMediaUploadRateLimiter();

/**
 * Creates customer phone lookup rate limiter per authenticated user and IP
 * to prevent enumeration of customer mobile numbers at checkout.
 * @param {Object} [options]
 * @returns {import('express').RequestHandler}
 */
function createCustomerLookupRateLimiter(options = {}) {
  const { multiInstance: _multiInstance, ...rateLimitOptions } = options;
  const windowMs = rateLimitOptions.windowMs || 5 * 60 * 1000;
  const max = rateLimitOptions.max || (process.env.NODE_ENV === 'test' ? 10000 : 120);
  const store = resolveOptionalStore(options);

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    keyGenerator: (req) => {
      const userId = req.user?.id || 'anonymous';
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      return `cust-lookup:${ip}:${userId}`;
    },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many customer lookup requests. Please slow down.'
        },
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    },
    ...rateLimitOptions
  });
}

const defaultCustomerLookupRateLimiter = createCustomerLookupRateLimiter();

/**
 * Layered rate limiter for public QR self-registration.
 * Keys by (IP, QR token, hashed phone fingerprint) so shared café Wi-Fi
 * does not block unrelated customers while protecting against targeted floods.
 */
function createPublicRegistrationRateLimiter(options = {}) {
  const { multiInstance: _multiInstance, ...rateLimitOptions } = options;
  const windowMs = rateLimitOptions.windowMs || 15 * 60 * 1000;
  const max = rateLimitOptions.max || (process.env.NODE_ENV === 'test' ? 10000 : 12);
  const store = resolveOptionalStore(options);

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    keyGenerator: (req) => {
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      const rawToken = String(req.params?.publicToken || req.params?.token || '');
      const tokenBucket = /^[A-Za-z0-9_-]{16,80}$/.test(rawToken) ? rawToken.slice(0, 32) : 'invalid';
      const rawPhone = String(req.body?.phone || req.body?.mobile || '').replace(/\D/g, '').slice(-10);
      const phoneFp = rawPhone
        ? crypto.createHash('sha256').update(rawPhone).digest('hex').slice(0, 12)
        : 'none';
      return `pub-qr:${ip}:${tokenBucket}:${phoneFp}`;
    },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many registration attempts. Please wait a few minutes and try again.'
        },
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    },
    ...rateLimitOptions
  });
}

/**
 * Public digital menu rate limiter.
 * Keys by (IP, validTokenOrInvalidBucket) so malformed tokens cannot cause unbounded memory growth.
 */
function createPublicDigitalMenuRateLimiter(options = {}) {
  const { multiInstance: _multiInstance, ...rateLimitOptions } = options;
  const windowMs = rateLimitOptions.windowMs || 5 * 60 * 1000;
  const max = rateLimitOptions.max || (process.env.NODE_ENV === 'test' ? 10000 : 120);
  const store = resolveOptionalStore(options);

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(store ? { store } : {}),
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    keyGenerator: (req) => {
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      const rawToken = String(req.params?.publicToken || req.params?.token || '');
      const tokenBucket = /^[A-Za-z0-9_-]{16,80}$/.test(rawToken) ? rawToken.slice(0, 32) : 'invalid';
      return `pub-menu:${ip}:${tokenBucket}`;
    },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many menu requests. Please wait a moment and try again.'
        },
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    },
    ...rateLimitOptions
  });
}

module.exports = {
  createLoginRateLimiter,
  loginRateLimiter: defaultLoginRateLimiter,
  createPinRateLimiter,
  pinRateLimiter: defaultPinRateLimiter,
  createApiRateLimiter,
  apiRateLimiter: defaultApiRateLimiter,
  createMediaUploadRateLimiter,
  mediaUploadRateLimiter: defaultMediaUploadRateLimiter,
  createCustomerLookupRateLimiter,
  customerLookupRateLimiter: defaultCustomerLookupRateLimiter,
  createPublicRegistrationRateLimiter,
  createPublicDigitalMenuRateLimiter
};
