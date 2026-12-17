/**
 * HealthyCafe Cloud POS — Public QR Self-Ordering Routes (Feature 12)
 * Mounted at /api/v1/public/qr-orders BEFORE global 100kb express.json().
 */

const express = require('express');
const {
  QrOrderingError,
  previewPublicQrOrder,
  submitPublicQrOrder,
  getPublicQrOrderTracking
} = require('../services/qr-ordering.service');
const { createPublicDigitalMenuRateLimiter } = require('../middleware/rate-limiter');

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
      const result = await submitPublicQrOrder(req.params.token, req.body || {}, dbPool);
      return res.status(result.duplicate ? 200 : 201).json({
        success: true,
        data: result,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      return handlePublicError(err, res, req, next);
    }
  });

  return router;
}

module.exports = {
  createPublicQrOrderingRouter
};
