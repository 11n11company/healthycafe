/**
 * HealthyCafe Cloud POS — Authenticated Staff Real-Time SSE Routes
 * Mounted at /api/v1/realtime.
 */

const express = require('express');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');
const {
  subscribeCompanyStaffStream,
  getRealtimeSubscriberCounts
} = require('../services/realtime-events.service');
const { getPoolMetrics } = require('../config/database');
const { getPerformanceSnapshot } = require('../utils/perf-metrics');

function createRealtimeRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  router.use(authenticate);

  const handleStaffStream = (req, res) => {
    subscribeCompanyStaffStream({
      companyId: req.tenant.companyId,
      userId: req.user.id,
      roleCode: req.user.role?.code || req.user.roleCode || null,
      permissions: req.user.permissions || [],
      req,
      res
    });
  };

  // Unified global staff stream (Cashier, Waiter, Kitchen, Admin, Store Manager)
  router.get('/stream', handleStaffStream);

  // Backward-compatible cashier stream alias
  router.get('/cashier/stream', requirePermission('order:read'), handleStaffStream);

  // Lightweight connection & performance telemetry for Admin monitoring
  router.get('/metrics', requirePermission('report:view'), (req, res) => {
    res.json({
      success: true,
      data: {
        ...getRealtimeSubscriberCounts(),
        performance: getPerformanceSnapshot({
          poolMetrics: getPoolMetrics(dbPool),
          realtimeMetrics: getRealtimeSubscriberCounts()
        })
      },
      meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
    });
  });

  return router;
}

module.exports = {
  createRealtimeRouter
};
