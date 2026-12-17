/**
 * HealthyCafe Cloud POS — Public Group Check-In Routes (Feature 10)
 * Mounted at /api/v1/public/group-checkins BEFORE global 100kb express.json().
 */

const express = require('express');
const {
  GroupCheckinError,
  getPublicGroupCheckinConfig,
  submitPublicGroupCheckinClaim
} = require('../services/group-checkin.service');
const { createPublicRegistrationRateLimiter } = require('../middleware/rate-limiter');

function createPublicGroupCheckinRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const publicLimiter = dependencies.rateLimiter || createPublicRegistrationRateLimiter();

  router.use(express.json({ limit: '16kb' }));

  router.get('/:token', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      const data = await getPublicGroupCheckinConfig(req.params.token, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      if (err instanceof GroupCheckinError || err.statusCode) {
        return res.status(err.statusCode || 400).json({
          success: false,
          error: { code: err.code || 'PUBLIC_GROUP_CHECKIN_ERROR', message: err.message },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      }
      return next(err);
    }
  });

  router.post('/:token/claims', publicLimiter, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      const data = await submitPublicGroupCheckinClaim(req.params.token, req.body || {}, dbPool);
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      if (err instanceof GroupCheckinError || err.statusCode) {
        return res.status(err.statusCode || 400).json({
          success: false,
          error: { code: err.code || 'PUBLIC_GROUP_CLAIM_ERROR', message: err.message },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      }
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createPublicGroupCheckinRouter
};
