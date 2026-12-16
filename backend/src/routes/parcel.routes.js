/**
 * Cafe Cloud POS - Parcel Orders Routes
 * Mounted under /api/v1/parcel-orders
 */

const express = require('express');
const {
  ParcelOrderError,
  listParcelOrders,
  getParcelOrderDetail,
  reopenParcelOrder,
  updateReopenedParcelOrder,
  cancelParcelOrder
} = require('../services/parcel-order.service');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requireRoleOrPermission, normalizeRole } = require('../middleware/authorize');

function createParcelRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  function handleError(err, req, res, next) {
    if (err instanceof ParcelOrderError || err.statusCode) {
      return res.status(err.statusCode || 400).json({
        success: false,
        error: { code: err.code || 'PARCEL_ORDER_ERROR', message: err.message },
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    }
    return next(err);
  }

  router.get(
    '/',
    authenticate,
    requireRoleOrPermission(['ADMIN', 'STORE_MANAGER', 'CASHIER'], 'orders:parcel_view'),
    async (req, res, next) => {
      try {
        const result = await listParcelOrders(req.tenant.companyId, req.query || {}, dbPool);
        return res.status(200).json({
          success: true,
          data: result.orders,
          period: result.period,
          pagination: result.pagination,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        return handleError(err, req, res, next);
      }
    }
  );

  router.get(
    '/:id',
    authenticate,
    requireRoleOrPermission(['ADMIN', 'STORE_MANAGER', 'CASHIER'], 'orders:parcel_view'),
    async (req, res, next) => {
      try {
        const order = await getParcelOrderDetail(req.tenant.companyId, req.params.id, dbPool);
        return res.status(200).json({
          success: true,
          data: order,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        return handleError(err, req, res, next);
      }
    }
  );

  router.post(
    '/:id/reopen',
    authenticate,
    requireRoleOrPermission(['ADMIN', 'STORE_MANAGER', 'CASHIER'], 'orders:parcel_reopen'),
    async (req, res, next) => {
      try {
        const result = await reopenParcelOrder(req.tenant.companyId, req.user.id, req.params.id, {
          reason: req.body?.reason,
          idempotencyKey: req.headers['x-idempotency-key']
        }, dbPool);
        return res.status(200).json({
          success: true,
          data: result,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        return handleError(err, req, res, next);
      }
    }
  );

  router.post(
    '/:id/update',
    authenticate,
    requireRoleOrPermission(['ADMIN', 'STORE_MANAGER', 'CASHIER'], 'orders:parcel_reopen'),
    async (req, res, next) => {
      try {
        const result = await updateReopenedParcelOrder(req.tenant.companyId, req.user.id, req.params.id, {
          ...(req.body || {}),
          idempotencyKey: req.headers['x-idempotency-key']
        }, dbPool);
        return res.status(200).json({
          success: true,
          data: result,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        return handleError(err, req, res, next);
      }
    }
  );

  router.post(
    '/:id/cancel',
    authenticate,
    requireRoleOrPermission(['ADMIN', 'STORE_MANAGER', 'CASHIER'], 'orders:cancel_parcel'),
    (req, res, next) => {
      const hasItems = Array.isArray(req.body?.items) && req.body.items.length > 0;
      if (hasItems) {
        return requireRoleOrPermission(['ADMIN', 'STORE_MANAGER', 'CASHIER'], 'orders:cancel_items')(req, res, next);
      }
      return next();
    },
    async (req, res, next) => {
      try {
        const rawRole = (req.user?.role && typeof req.user.role === 'object')
          ? (req.user.role.code || req.user.role.name)
          : req.user?.role;
        const userRole = normalizeRole(rawRole || 'CASHIER');

        const result = await cancelParcelOrder(req.tenant.companyId, req.user.id, userRole, req.params.id, {
          reason: req.body?.reason,
          items: req.body?.items || null,
          idempotencyKey: req.headers['x-idempotency-key']
        }, dbPool);
        return res.status(200).json({
          success: true,
          data: result,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        return handleError(err, req, res, next);
      }
    }
  );

  return router;
}

module.exports = { createParcelRouter };
