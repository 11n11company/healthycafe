/**
 * HealthyCafe Cloud POS — Public Digital Menu Routes (Feature 11)
 * Mounted at /api/v1/public/digital-menu (read-only GET only).
 */

const express = require('express');
const crypto = require('crypto');
const {
  DigitalMenuError,
  getPublicDigitalMenuByToken,
  resolvePublicMenuCompanyId
} = require('../services/digital-menu.service');
const { subscribePublicMenuStream } = require('../services/realtime-events.service');
const { createPublicDigitalMenuRateLimiter } = require('../middleware/rate-limiter');

function createPublicDigitalMenuRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const publicLimiter = dependencies.rateLimiter || createPublicDigitalMenuRateLimiter();

  router.get('/:token/stream', publicLimiter, async (req, res, next) => {
    try {
      const companyId = await resolvePublicMenuCompanyId(req.params.token, dbPool);
      if (!companyId) {
        return res.status(404).json({
          success: false,
          error: { code: 'QR_INVALID', message: 'This digital menu QR code is invalid or no longer active.' }
        });
      }
      return subscribePublicMenuStream({ companyId, req, res });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/:token', publicLimiter, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      const data = await getPublicDigitalMenuByToken(req.params.token, dbPool);
      const etag = `"${crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex')}"`;
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }
      return res.status(200).json({
        success: true,
        data,
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    } catch (err) {
      if (err instanceof DigitalMenuError || err.statusCode) {
        return res.status(err.statusCode || 400).json({
          success: false,
          error: { code: err.code || 'PUBLIC_MENU_ERROR', message: err.message },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      }
      return next(err);
    }
  });

  // Explicitly reject unsupported mutation methods on public menu endpoints
  router.all('/:token', (req, res) => {
    return res.status(405).json({
      success: false,
      error: { code: 'METHOD_NOT_ALLOWED', message: 'Public digital menu is read-only.' }
    });
  });

  return router;
}

module.exports = {
  createPublicDigitalMenuRouter
};
