/**
 * HealthyCafe Cloud POS — Authenticated Staff Customer Portal Admin & Identification Routes (Feature 13)
 * Mounted at /api/v1/admin/customer-portal.
 */

const express = require('express');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');
const {
  CustomerPortalError,
  getPortalSettings,
  updatePortalSettings,
  listPortalQrCodes,
  createPortalQrCode,
  setPortalQrStatus,
  rotatePortalQrToken,
  generatePortalQrAssets,
  revokeCustomerPortalSessions,
  resolveIdentificationTokenForStaff
} = require('../services/customer-portal.service');

function handleAdminError(err, res, next) {
  if (err instanceof CustomerPortalError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'CUSTOMER_PORTAL_ADMIN_ERROR',
        message: err.message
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

function createCustomerPortalAdminRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  router.use(authenticate);

  router.get('/settings', requirePermission('customer_portal:read'), async (req, res, next) => {
    try {
      const data = await getPortalSettings(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.put('/settings', requirePermission('customer_portal:configure'), async (req, res, next) => {
    try {
      const data = await updatePortalSettings(
        req.tenant.companyId,
        req.user.id,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.get('/qr-codes', requirePermission('customer_portal:read'), async (req, res, next) => {
    try {
      const items = await listPortalQrCodes(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data: { items } });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.post('/qr-codes', requirePermission('customer_portal:manage_qr'), async (req, res, next) => {
    try {
      const data = await createPortalQrCode(
        req.tenant.companyId,
        req.user.id,
        req.body || {},
        dbPool,
        getAuditContext(req)
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.patch('/qr-codes/:qrId/status', requirePermission('customer_portal:manage_qr'), async (req, res, next) => {
    try {
      const data = await setPortalQrStatus(
        req.tenant.companyId,
        req.user.id,
        req.params.qrId,
        req.body?.isActive,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.post('/qr-codes/:qrId/rotate', requirePermission('customer_portal:manage_qr'), async (req, res, next) => {
    try {
      const data = await rotatePortalQrToken(
        req.tenant.companyId,
        req.user.id,
        req.params.qrId,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.get('/qr-codes/:qrId/download', requirePermission('customer_portal:read'), async (req, res, next) => {
    try {
      const originBase = req.get('origin') || `${req.protocol}://${req.get('host')}`;
      const data = await generatePortalQrAssets(req.tenant.companyId, req.params.qrId, originBase, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.post('/customers/:customerId/revoke-sessions', requirePermission('customer_portal:revoke_sessions'), async (req, res, next) => {
    try {
      const data = await revokeCustomerPortalSessions(
        req.tenant.companyId,
        req.user.id,
        req.params.customerId,
        req.body?.reason,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  router.post('/identify', requirePermission('customer_portal:identify_customer'), async (req, res, next) => {
    try {
      let rawToken = String(req.body?.token ?? req.body?.qrPayload ?? '').trim();
      if (rawToken.startsWith('HCID:')) {
        rawToken = rawToken.slice(5).trim();
      }
      const customer = await resolveIdentificationTokenForStaff(
        req.tenant.companyId,
        req.user.id,
        rawToken,
        dbPool,
        getAuditContext(req)
      );
      return res.status(200).json({ success: true, data: { customer } });
    } catch (err) {
      return handleAdminError(err, res, next);
    }
  });

  return router;
}

module.exports = {
  createCustomerPortalAdminRouter
};
