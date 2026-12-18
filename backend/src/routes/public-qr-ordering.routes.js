/**
 * HealthyCafe Cloud POS — Public QR Self-Ordering Routes (Feature 12)
 * Mounted at /api/v1/public/qr-orders BEFORE global 100kb express.json().
 */

const express = require('express');
const {
  QrOrderingError,
  previewPublicQrOrder,
  submitPublicQrOrder,
  getPublicQrOrderTracking,
  getPublicCustomerOrderingSession,
  savePublicQrDraftCart,
  subscribePublicQrOrderStream
} = require('../services/qr-ordering.service');
const { parseCookieHeader } = require('./customer-portal.routes');
const { createPublicDigitalMenuRateLimiter } = require('../middleware/rate-limiter');

const QR_ORDER_SESSION_COOKIE = 'hc_qr_order_session';

function getOrderingCookieOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  const crossOrigin = isProd && process.env.CROSS_ORIGIN_COOKIES === 'true';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: crossOrigin ? 'none' : 'lax',
    path: '/api/v1/public'
  };
}

function setOrderingSessionCookie(res, token) {
  res.cookie(QR_ORDER_SESSION_COOKIE, token, {
    ...getOrderingCookieOptions(),
    maxAge: 12 * 60 * 60 * 1000
  });
}

function clearOrderingSessionCookie(res) {
  res.clearCookie(QR_ORDER_SESSION_COOKIE, getOrderingCookieOptions());
}

function readOrderingCookie(req) {
  const cookies = parseCookieHeader(req.headers.cookie || '');
  return cookies[QR_ORDER_SESSION_COOKIE] || '';
}

function handlePublicError(err, res, req, next) {
  if (err instanceof QrOrderingError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'PUBLIC_QR_ORDER_ERROR',
        message: err.message,
        ...(err.details ? { details: err.details } : {})
      },
      meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
    });
  }
  return next(err);
}

function createPublicQrOrderingRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const publicLimiter = dependencies.rateLimiter || createPublicDigitalMenuRateLimiter();

  router.use(express.json({ limit: '16kb' }));
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  router.get('/track/:trackingToken', publicLimiter, async (req, res, next) => {
    try {
      const order = await getPublicQrOrderTracking(req.params.trackingToken, dbPool);
      return res.status(200).json({
        success: true,
        data: { order },
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicError(err, res, req, next);
    }
  });

  router.get('/:token/session', publicLimiter, async (req, res, next) => {
    try {
      const cookieToken = readOrderingCookie(req);
      const result = await getPublicCustomerOrderingSession(req.params.token, cookieToken, dbPool);
      const { clearSessionCookie, clear_cookie: clearCookieFlag, ...data } = result;
      if (clearSessionCookie || clearCookieFlag) {
        clearOrderingSessionCookie(res);
      }
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicError(err, res, req, next);
    }
  });

  router.put('/:token/cart', publicLimiter, async (req, res, next) => {
    try {
      const cookieToken = readOrderingCookie(req);
      const result = await savePublicQrDraftCart(
        req.params.token,
        cookieToken,
        req.body?.items || [],
        dbPool
      );
      const { newCookieToken, ...data } = result;
      if (newCookieToken) {
        setOrderingSessionCookie(res, newCookieToken);
      }
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicError(err, res, req, next);
    }
  });

  router.get('/:token/events', async (req, res, next) => {
    try {
      const cookieToken = readOrderingCookie(req);
      const trackingToken = typeof req.query.trackingToken === 'string' ? req.query.trackingToken.trim() : '';
      await subscribePublicQrOrderStream(req.params.token, {
        cookieToken,
        trackingToken,
        req,
        res,
        dbPool
      });
    } catch (err) {
      return handlePublicError(err, res, req, next);
    }
  });

  router.post('/:token/preview', publicLimiter, async (req, res, next) => {
    try {
      const data = await previewPublicQrOrder(req.params.token, req.body || {}, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicError(err, res, req, next);
    }
  });

  router.post('/:token/orders', publicLimiter, async (req, res, next) => {
    try {
      const cookieToken = readOrderingCookie(req);
      const result = await submitPublicQrOrder(req.params.token, req.body || {}, dbPool, {
        orderingCookieToken: cookieToken
      });
      const { newSessionCookieToken, ...data } = result;
      if (newSessionCookieToken) {
        setOrderingSessionCookie(res, newSessionCookieToken);
      }
      return res.status(result.duplicate ? 200 : 201).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      if (err && err.code === 'SESSION_CLOSED_REFRESH') {
        clearOrderingSessionCookie(res);
      }
      return handlePublicError(err, res, req, next);
    }
  });

  return router;
}

module.exports = {
  createPublicQrOrderingRouter
};
