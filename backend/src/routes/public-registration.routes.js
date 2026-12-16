/**
 * HealthyCafe Cloud POS — Public Customer Self-Registration Routes (Feature 09)
 * Mounted at /api/v1/public/customer-registration.
 * No staff authentication required; protected by strict body limit, schema allowlist,
 * layered rate limiting, and non-enumerating neutral responses.
 */

const express = require('express');
const {
  CustomerQrError,
  getPublicRegistrationConfig,
  submitPublicCustomerRegistration
} = require('../services/customer-registration-qr.service');
const { createPublicRegistrationRateLimiter } = require('../middleware/rate-limiter');

function createPublicRegistrationRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const publicLimiter = dependencies.rateLimiter || createPublicRegistrationRateLimiter();

  // Tight 16kb JSON limit for public form submissions
  router.use(express.json({ limit: '16kb' }));

  // GET /api/v1/public/customer-registration/:token
  router.get('/:token', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      const data = await getPublicRegistrationConfig(req.params.token, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      if (err instanceof CustomerQrError || err.statusCode) {
        return res.status(err.statusCode || 400).json({
          success: false,
          error: { code: err.code || 'PUBLIC_QR_ERROR', message: err.message },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      }
      return next(err);
    }
  });

  // POST /api/v1/public/customer-registration/:token
  router.post('/:token', publicLimiter, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      const data = await submitPublicCustomerRegistration(req.params.token, req.body || {}, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      if (err instanceof CustomerQrError || err.statusCode) {
        return res.status(err.statusCode || 400).json({
          success: false,
          error: { code: err.code || 'PUBLIC_REGISTRATION_ERROR', message: err.message },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      }
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createPublicRegistrationRouter
};
