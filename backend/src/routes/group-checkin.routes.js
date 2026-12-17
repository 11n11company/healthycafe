/**
 * HealthyCafe Cloud POS — Authenticated Group Check-In Routes (Feature 10)
 * Mounted at /api/v1/group-checkins.
 */

const express = require('express');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');
const {
  GroupCheckinError,
  getGroupCheckinSettings,
  updateGroupCheckinSettings,
  createOrGetGroupCheckinSession,
  rotateGroupCheckinSessionToken,
  closeGroupCheckinSession,
  generateGroupCheckinQrAssets,
  getInvoiceGroupCheckinDetails,
  approveGroupCheckinClaim,
  rejectGroupCheckinClaim,
  addManualGroupParticipant,
  listAdminGroupCheckinSessions,
  retryGroupCheckinParticipantLoyalty
} = require('../services/group-checkin.service');

function handleGroupError(err, res, next) {
  if (err instanceof GroupCheckinError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: { code: err.code || 'GROUP_CHECKIN_ERROR', message: err.message }
    });
  }
  return next(err);
}

function createGroupCheckinRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  router.use(authenticate);

  router.get('/settings', requirePermission('group_checkin:read'), async (req, res, next) => {
    try {
      const data = await getGroupCheckinSettings(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.patch('/settings', requirePermission('group_checkin:configure'), async (req, res, next) => {
    try {
      const data = await updateGroupCheckinSettings(
        req.tenant.companyId,
        req.user.id,
        req.body || {},
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.get('/admin/sessions', requirePermission('group_checkin:read'), async (req, res, next) => {
    try {
      const data = await listAdminGroupCheckinSessions(req.tenant.companyId, req.query || {}, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.post('/participants/:participantId/retry-loyalty', requirePermission('group_checkin:configure'), async (req, res, next) => {
    try {
      const data = await retryGroupCheckinParticipantLoyalty(
        req.tenant.companyId,
        req.user.id,
        req.params.participantId,
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.get('/invoices/:invoiceId', requirePermission('group_checkin:read'), async (req, res, next) => {
    try {
      const data = await getInvoiceGroupCheckinDetails(req.tenant.companyId, req.params.invoiceId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.post('/invoices/:invoiceId/session', requirePermission('group_checkin:manage'), async (req, res, next) => {
    try {
      const data = await createOrGetGroupCheckinSession(
        req.tenant.companyId,
        req.user.id,
        req.params.invoiceId,
        req.body || {},
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.post('/invoices/:invoiceId/participants', requirePermission('group_checkin:manage'), async (req, res, next) => {
    try {
      const data = await addManualGroupParticipant(
        req.tenant.companyId,
        req.user.id,
        req.params.invoiceId,
        req.body || {},
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(201).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.post('/sessions/:sessionId/rotate', requirePermission('group_checkin:manage'), async (req, res, next) => {
    try {
      const data = await rotateGroupCheckinSessionToken(
        req.tenant.companyId,
        req.user.id,
        req.params.sessionId,
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.post('/sessions/:sessionId/close', requirePermission('group_checkin:manage'), async (req, res, next) => {
    try {
      const data = await closeGroupCheckinSession(
        req.tenant.companyId,
        req.user.id,
        req.params.sessionId,
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.get('/sessions/:sessionId/qr', requirePermission('group_checkin:read'), async (req, res, next) => {
    try {
      const data = await generateGroupCheckinQrAssets(req.tenant.companyId, req.params.sessionId, dbPool);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.post('/claims/:claimId/approve', requirePermission('group_checkin:approve'), async (req, res, next) => {
    try {
      const data = await approveGroupCheckinClaim(
        req.tenant.companyId,
        req.user.id,
        req.params.claimId,
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  router.post('/claims/:claimId/reject', requirePermission('group_checkin:approve'), async (req, res, next) => {
    try {
      const data = await rejectGroupCheckinClaim(
        req.tenant.companyId,
        req.user.id,
        req.params.claimId,
        req.body?.reason,
        dbPool,
        { ipAddress: req.ip, userAgent: req.get('user-agent') }
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleGroupError(err, res, next);
    }
  });

  return router;
}

module.exports = {
  createGroupCheckinRouter
};
