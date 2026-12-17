/**
 * HealthyCafe Cloud POS — Authenticated Digital Menu Admin Routes (Feature 11)
 * Mounted at /api/v1/digital-menu.
 */

const express = require('express');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');
const {
  DigitalMenuError,
  getDigitalMenuSettings,
  updateDigitalMenuSettings,
  getAdminMenuCatalog,
  saveMenuCatalogVisibility,
  listDigitalMenuQrCodes,
  createDigitalMenuQrCode,
  setDigitalMenuQrStatus,
  rotateDigitalMenuQrToken,
  generateDigitalMenuQrAssets,
  getAdminDigitalMenuPreview
} = require('../services/digital-menu.service');

function handleMenuError(err, res, next) {
  if (err instanceof DigitalMenuError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: { code: err.code || 'DIGITAL_MENU_ERROR', message: err.message }
    });
  }
  return next(err);
}

function createDigitalMenuRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  router.use(authenticate);

  router.get('/settings', requirePermission('digital_menu:read'), async (req, res, next) => {
    try {
      const data = await getDigitalMenuSettings(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.patch('/settings', requirePermission('digital_menu:configure'), async (req, res, next) => {
    try {
      const data = await updateDigitalMenuSettings(
        req.tenant.companyId,
        req.user.id,
        req.body || {},
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.get('/catalog', requirePermission('digital_menu:read'), async (req, res, next) => {
    try {
      const data = await getAdminMenuCatalog(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.put('/catalog', requirePermission('digital_menu:configure'), async (req, res, next) => {
    try {
      const data = await saveMenuCatalogVisibility(
        req.tenant.companyId,
        req.user.id,
        req.body || {},
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.get('/preview', requirePermission('digital_menu:read'), async (req, res, next) => {
    try {
      const data = await getAdminDigitalMenuPreview(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.get('/qr-codes', requirePermission('digital_menu:read'), async (req, res, next) => {
    try {
      const items = await listDigitalMenuQrCodes(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data: { items } });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.post('/qr-codes', requirePermission('digital_menu:manage_qr'), async (req, res, next) => {
    try {
      const data = await createDigitalMenuQrCode(
        req.tenant.companyId,
        req.user.id,
        req.body || {},
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.patch('/qr-codes/:id/status', requirePermission('digital_menu:manage_qr'), async (req, res, next) => {
    try {
      const data = await setDigitalMenuQrStatus(
        req.tenant.companyId,
        req.user.id,
        req.params.id,
        req.body?.isActive ?? req.body?.is_active,
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.post('/qr-codes/:id/rotate', requirePermission('digital_menu:manage_qr'), async (req, res, next) => {
    try {
      const data = await rotateDigitalMenuQrToken(
        req.tenant.companyId,
        req.user.id,
        req.params.id,
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  router.get('/qr-codes/:id/download', requirePermission('digital_menu:read'), async (req, res, next) => {
    try {
      const data = await generateDigitalMenuQrAssets(req.tenant.companyId, req.params.id, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleMenuError(err, res, next);
    }
  });

  return router;
}

module.exports = {
  createDigitalMenuRouter
};
