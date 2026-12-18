/**
 * HealthyCafe Cloud POS — Authenticated Staff/Cashier Real-Time SSE Routes (Phase 4)
 * Mounted at /api/v1/realtime.
 */

const express = require('express');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');
const { subscribeCompanyCashierStream } = require('../services/realtime-events.service');

function createRealtimeRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  router.use(authenticate);

  router.get('/cashier/stream', requirePermission('order:read'), (req, res) => {
    subscribeCompanyCashierStream({
      companyId: req.tenant.companyId,
      userId: req.user.id,
      req,
      res
    });
  });

  return router;
}

module.exports = {
  createRealtimeRouter
};
