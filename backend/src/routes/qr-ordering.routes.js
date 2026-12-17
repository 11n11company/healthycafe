/**
 * HealthyCafe Cloud POS — Authenticated QR Self-Ordering Routes (Feature 12)
 * Mounted at /api/v1/qr-ordering.
 */

const express = require('express');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');
const {
  QrOrderingError,
  getQrOrderingSettings,
  updateQrOrderingSettings,
  listIncomingQrOrders,
  acceptQrOrder,
  rejectQrOrder,
  updateQrOrderFulfillmentStatus,
  cancelQrOrder
} = require('../services/qr-ordering.service');

function handleOrderingError(err, res, next) {
  if (err instanceof QrOrderingError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'QR_ORDERING_ERROR',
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

function createQrOrderingRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  router.use(authenticate);

  router.get('/settings', requirePermission('qr_ordering:read'), async (req, res, next) => {
    try {
      const data = await getQrOrderingSettings(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleOrderingError(err, res, next);
    }
  });

  router.put('/settings', requirePermission('qr_ordering:configure'), async (req, res, next) => {
    try {
      const data = await updateQrOrderingSettings(
        req.tenant.companyId,
        req.user.id,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleOrderingError(err, res, next);
    }
  });

  router.get('/orders', requirePermission('qr_ordering:read'), async (req, res, next) => {
    try {
      const data = await listIncomingQrOrders(req.tenant.companyId, req.query || {}, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleOrderingError(err, res, next);
    }
  });

  router.post('/orders/:orderId/accept', requirePermission('qr_ordering:accept'), async (req, res, next) => {
    try {
      const data = await acceptQrOrder(
        req.tenant.companyId,
        req.user.id,
        req.params.orderId,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleOrderingError(err, res, next);
    }
  });

  router.post('/orders/:orderId/reject', requirePermission('qr_ordering:reject'), async (req, res, next) => {
    try {
      const order = await rejectQrOrder(
        req.tenant.companyId,
        req.user.id,
        req.params.orderId,
        req.body?.reason,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data: { order } });
    } catch (err) {
      return handleOrderingError(err, res, next);
    }
  });

  router.patch('/orders/:orderId/status', requirePermission('qr_ordering:fulfill'), async (req, res, next) => {
    try {
      const order = await updateQrOrderFulfillmentStatus(
        req.tenant.companyId,
        req.user.id,
        req.params.orderId,
        req.body?.status,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data: { order } });
    } catch (err) {
      return handleOrderingError(err, res, next);
    }
  });

  router.post('/orders/:orderId/cancel', requirePermission('qr_ordering:cancel'), async (req, res, next) => {
    try {
      const order = await cancelQrOrder(
        req.tenant.companyId,
        req.user.id,
        req.params.orderId,
        req.body?.reason,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data: { order } });
    } catch (err) {
      return handleOrderingError(err, res, next);
    }
  });

  return router;
}

module.exports = {
  createQrOrderingRouter
};
