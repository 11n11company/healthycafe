/**
 * HealthyCafe Cloud POS — Public Group Check-In Routes (Feature 10)
 * Mounted at /api/v1/public/group-checkins BEFORE global 100kb express.json().
 */

const express = require('express');
const {
  GroupCheckinError,
  getPublicGroupCheckinConfig,
  submitPublicGroupCheckinClaim,
  getBillQrAuthenticatedSessionSummary,
  submitAuthenticatedBillQrClaim,
  requestBillQrMobileOtp,
  verifyBillQrMobileOtp,
  completeBillQrVerifiedRegistrationAndClaim
} = require('../services/group-checkin.service');
const { parseCookieHeader } = require('./customer-portal.routes');
const { setCustomerSessionCookie } = require('./public-customer-portal.routes');
const { createPublicRegistrationRateLimiter } = require('../middleware/rate-limiter');

function getAuditContext(req) {
  return {
    ipAddress: req.ip || null,
    userAgent: req.get('user-agent') || null
  };
}

function handlePublicGroupError(err, res, req, next) {
  if (err instanceof GroupCheckinError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'PUBLIC_GROUP_CHECKIN_ERROR',
        message: err.message,
        ...(err.details ? { details: err.details } : {})
      },
      meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
    });
  }
  return next(err);
}

function createPublicGroupCheckinRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const publicLimiter = dependencies.rateLimiter || createPublicRegistrationRateLimiter();

  router.use(express.json({ limit: '16kb' }));
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  router.get('/:token', publicLimiter, async (req, res, next) => {
    try {
      const data = await getPublicGroupCheckinConfig(req.params.token, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicGroupError(err, res, req, next);
    }
  });

  router.get('/:token/session-summary', publicLimiter, async (req, res, next) => {
    try {
      const cookies = parseCookieHeader(req.headers.cookie || '');
      const data = await getBillQrAuthenticatedSessionSummary(
        req.params.token,
        cookies.hc_cust_session || '',
        dbPool
      );
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicGroupError(err, res, req, next);
    }
  });

  router.post('/:token/authenticated-claim', publicLimiter, async (req, res, next) => {
    try {
      const cookies = parseCookieHeader(req.headers.cookie || '');
      const csrfToken = req.get('x-customer-csrf') || '';
      const data = await submitAuthenticatedBillQrClaim(
        req.params.token,
        cookies.hc_cust_session || '',
        csrfToken,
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
      return handlePublicGroupError(err, res, req, next);
    }
  });

  router.post('/:token/mobile-otp/request', publicLimiter, async (req, res, next) => {
    try {
      const data = await requestBillQrMobileOtp(
        req.params.token,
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
      return handlePublicGroupError(err, res, req, next);
    }
  });

  router.post('/:token/mobile-otp/verify', publicLimiter, async (req, res, next) => {
    try {
      const result = await verifyBillQrMobileOtp(
        req.params.token,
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
      return handlePublicGroupError(err, res, req, next);
    }
  });

  router.post('/:token/mobile-otp/complete-and-claim', publicLimiter, async (req, res, next) => {
    try {
      const result = await completeBillQrVerifiedRegistrationAndClaim(
        req.params.token,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      if (result.sessionToken) {
        setCustomerSessionCookie(res, result.sessionToken);
      }
      const { sessionToken: _omit, ...safePayload } = result;
      return res.status(201).json({
        success: true,
        data: safePayload,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicGroupError(err, res, req, next);
    }
  });

  router.post('/:token/claims', publicLimiter, async (req, res, next) => {
    try {
      const data = await submitPublicGroupCheckinClaim(req.params.token, req.body || {}, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicGroupError(err, res, req, next);
    }
  });

  return router;
}

module.exports = {
  createPublicGroupCheckinRouter
};
