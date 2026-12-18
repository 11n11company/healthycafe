/**
 * HealthyCafe Cloud POS — Public Customer Portal Entry & OTP Auth Routes (Feature 13)
 * Mounted at /api/v1/public/customer-portal BEFORE global 100kb express.json().
 */

const express = require('express');
const {
  CustomerPortalError,
  getPublicPortalEntryByToken,
  requestPortalOtpChallenge,
  verifyPortalOtpChallenge,
  completeVerifiedPortalRegistration
} = require('../services/customer-portal.service');
const { createPublicRegistrationRateLimiter } = require('../middleware/rate-limiter');

function getCustomerCookieOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  const crossOrigin = isProd && process.env.CROSS_ORIGIN_COOKIES === 'true';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: crossOrigin ? 'none' : 'lax',
    path: '/api/v1'
  };
}

function setCustomerSessionCookie(res, sessionToken) {
  res.cookie('hc_cust_session', sessionToken, {
    ...getCustomerCookieOptions(),
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

function handlePublicPortalError(err, res, req, next) {
  if (err instanceof CustomerPortalError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'CUSTOMER_PORTAL_ERROR',
        message: err.message,
        ...(err.details ? { details: err.details } : {})
      },
      meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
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

function createPublicCustomerPortalRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const publicLimiter = dependencies.rateLimiter || createPublicRegistrationRateLimiter();

  router.use(express.json({ limit: '16kb' }));
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  router.get('/:publicToken', publicLimiter, async (req, res, next) => {
    try {
      const data = await getPublicPortalEntryByToken(req.params.publicToken, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicPortalError(err, res, req, next);
    }
  });

  router.post('/:publicToken/auth/request', publicLimiter, async (req, res, next) => {
    try {
      const data = await requestPortalOtpChallenge(
        req.params.publicToken,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicPortalError(err, res, req, next);
    }
  });

  router.post('/:publicToken/auth/verify', publicLimiter, async (req, res, next) => {
    try {
      const result = await verifyPortalOtpChallenge(
        req.params.publicToken,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      if (result.status === 'AUTHENTICATED' && result.sessionToken) {
        setCustomerSessionCookie(res, result.sessionToken);
      }
      const { sessionToken: _omit, ...safePayload } = result;
      return res.status(200).json({
        success: true,
        data: safePayload,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicPortalError(err, res, req, next);
    }
  });

  router.post('/:publicToken/auth/register', publicLimiter, async (req, res, next) => {
    try {
      const result = await completeVerifiedPortalRegistration(
        req.params.publicToken,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      if (result.status === 'AUTHENTICATED' && result.sessionToken) {
        setCustomerSessionCookie(res, result.sessionToken);
      }
      const { sessionToken: _omit, ...safePayload } = result;
      return res.status(201).json({
        success: true,
        data: safePayload,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicPortalError(err, res, req, next);
    }
  });

  return router;
}

module.exports = {
  createPublicCustomerPortalRouter,
  getCustomerCookieOptions,
  setCustomerSessionCookie
};
