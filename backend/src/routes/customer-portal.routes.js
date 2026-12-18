/**
 * HealthyCafe Cloud POS — Authenticated Customer Portal Routes (Feature 13)
 * Mounted at /api/v1/customer-portal.
 * Completely separate from staff JWT authentication.
 */

const express = require('express');
const {
  CustomerPortalError,
  authenticateCustomerSession,
  logoutCustomerSession,
  getCustomerPortalDashboard,
  getCustomerPortalRewards,
  getCustomerPortalPointsHistory,
  getCustomerPortalActivityHistory,
  updateCustomerPortalProfile,
  issueCustomerIdentificationToken
} = require('../services/customer-portal.service');
const { subscribeCustomerPortalStream } = require('../services/realtime-events.service');

function getCustomerCookieClearOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  const crossOrigin = isProd && process.env.CROSS_ORIGIN_COOKIES === 'true';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: crossOrigin ? 'none' : 'lax',
    path: '/api/v1'
  };
}

function parseCookieHeader(cookieHeader = '') {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function handlePortalError(err, res, next) {
  if (err instanceof CustomerPortalError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'CUSTOMER_PORTAL_ERROR',
        message: err.message,
        ...(err.details ? { details: err.details } : {})
      }
    });
  }
  return next(err);
}

function getAuditContext(req) {
  return {
    ipAddress: req.ip || null,
    userAgent: req.get('user-agent') || null
  };
}

function createCustomerPortalRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  router.use(async (req, res, next) => {
    try {
      const cookies = parseCookieHeader(req.headers.cookie || '');
      const rawSessionToken = cookies.hc_cust_session || '';
      const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
      const csrfToken = req.get('x-customer-csrf') || '';
      const authCtx = await authenticateCustomerSession(rawSessionToken, csrfToken, isMutation, dbPool, {
        allowPortalDisabled: req.path === '/me/logout'
      });
      authCtx.rawToken = rawSessionToken;
      req.customerAuth = authCtx;
      return next();
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  router.get('/me/stream', (req, res) => {
    subscribeCustomerPortalStream({
      companyId: req.customerAuth.companyId,
      customerId: req.customerAuth.customerId,
      req,
      res
    });
  });

  router.get('/me/session', async (req, res) => {
    return res.status(200).json({
      success: true,
      data: {
        authenticated: true,
        csrfToken: req.customerAuth.csrfToken,
        customer: {
          display_name: req.customerAuth.customerName,
          phone_masked: req.customerAuth.phoneMasked
        }
      }
    });
  });

  router.get('/me/dashboard', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      const data = await getCustomerPortalDashboard(req.customerAuth, dbPool, {
        qrSessionToken: req.cookies?.hc_qr_session || ''
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  router.get('/me/rewards', async (req, res, next) => {
    try {
      const data = await getCustomerPortalRewards(req.customerAuth, req.query || {}, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  router.get('/me/points', async (req, res, next) => {
    try {
      const data = await getCustomerPortalPointsHistory(req.customerAuth, req.query || {}, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  router.get('/me/activity', async (req, res, next) => {
    try {
      const data = await getCustomerPortalActivityHistory(req.customerAuth, req.query || {}, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  router.patch('/me/profile', async (req, res, next) => {
    try {
      const data = await updateCustomerPortalProfile(
        req.customerAuth,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  router.post('/me/identification-token', async (req, res, next) => {
    try {
      const data = await issueCustomerIdentificationToken(
        req.customerAuth,
        dbPool,
        getAuditContext(req)
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  router.post('/me/logout', async (req, res, next) => {
    try {
      const data = await logoutCustomerSession(
        req.customerAuth.sessionId,
        req.customerAuth.companyId,
        req.customerAuth.customerId,
        dbPool,
        getAuditContext(req)
      );
      res.clearCookie('hc_cust_session', getCustomerCookieClearOptions());
      res.clearCookie('hc_cust_session', { ...getCustomerCookieClearOptions(), path: '/api/v1/customer-portal' });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handlePortalError(err, res, next);
    }
  });

  return router;
}

module.exports = {
  createCustomerPortalRouter,
  parseCookieHeader
};
