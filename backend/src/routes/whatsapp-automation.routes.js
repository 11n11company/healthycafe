/**
 * HealthyCafe Cloud POS — WhatsApp Automation Admin Routes (Feature 14)
 * Mounted under /api/v1/whatsapp-automation with JWT auth & granular RBAC.
 */

const express = require('express');
const {
  getSettings,
  updateSettings,
  updateQuickMessageTemplates,
  listTemplates,
  upsertTemplate,
  syncAndVerifyTemplate,
  previewTemplate,
  listRules,
  updateRule,
  listOutboxMessages,
  retryOutboxMessage,
  cancelOutboxMessage
} = require('../services/whatsapp-automation.service');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');

function auditCtx(req) {
  return {
    ipAddress: req.ip || null,
    userAgent: req.get('user-agent') || null
  };
}

function createWhatsappAutomationRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  // GET /api/v1/whatsapp-automation/settings
  router.get(
    '/settings',
    authenticate,
    requirePermission('whatsapp:read'),
    async (req, res, next) => {
      try {
        const data = await getSettings(req.tenant.companyId, dbPool);
        return res.status(200).json({
          success: true,
          data,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PUT /api/v1/whatsapp-automation/settings
  router.put(
    '/settings',
    authenticate,
    requirePermission('whatsapp:configure'),
    async (req, res, next) => {
      try {
        const data = await updateSettings(
          req.tenant.companyId,
          req.user.id,
          req.body || {},
          dbPool,
          auditCtx(req)
        );
        return res.status(200).json({
          success: true,
          data,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PUT /api/v1/whatsapp-automation/quick-templates
  router.put(
    '/quick-templates',
    authenticate,
    requirePermission('whatsapp:manage_templates'),
    async (req, res, next) => {
      try {
        const data = await updateQuickMessageTemplates(
          req.tenant.companyId,
          req.user.id,
          req.body || {},
          dbPool,
          auditCtx(req)
        );
        return res.status(200).json({
          success: true,
          data,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/whatsapp-automation/templates
  router.get(
    '/templates',
    authenticate,
    requirePermission('whatsapp:read'),
    async (req, res, next) => {
      try {
        const items = await listTemplates(req.tenant.companyId, dbPool);
        return res.status(200).json({
          success: true,
          data: { items },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/whatsapp-automation/templates
  router.post(
    '/templates',
    authenticate,
    requirePermission('whatsapp:manage_templates'),
    async (req, res, next) => {
      try {
        const template = await upsertTemplate(
          req.tenant.companyId,
          req.user.id,
          req.body || {},
          dbPool,
          auditCtx(req)
        );
        return res.status(200).json({
          success: true,
          data: { template },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/whatsapp-automation/templates/:templateId/verify
  router.post(
    '/templates/:templateId/verify',
    authenticate,
    requirePermission('whatsapp:manage_templates'),
    async (req, res, next) => {
      try {
        const result = await syncAndVerifyTemplate(
          req.tenant.companyId,
          req.user.id,
          req.params.templateId,
          dbPool,
          auditCtx(req)
        );
        return res.status(200).json({
          success: true,
          data: result,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/whatsapp-automation/templates/:templateId/preview
  router.post(
    '/templates/:templateId/preview',
    authenticate,
    requirePermission('whatsapp:read'),
    async (req, res, next) => {
      try {
        const preview = await previewTemplate(req.tenant.companyId, req.params.templateId, dbPool);
        return res.status(200).json({
          success: true,
          data: { preview },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/whatsapp-automation/rules
  router.get(
    '/rules',
    authenticate,
    requirePermission('whatsapp:read'),
    async (req, res, next) => {
      try {
        const items = await listRules(req.tenant.companyId, dbPool);
        return res.status(200).json({
          success: true,
          data: { items },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PUT /api/v1/whatsapp-automation/rules/:eventType
  router.put(
    '/rules/:eventType',
    authenticate,
    requirePermission('whatsapp:manage_rules'),
    async (req, res, next) => {
      try {
        const rule = await updateRule(
          req.tenant.companyId,
          req.user.id,
          req.params.eventType,
          req.body || {},
          dbPool,
          auditCtx(req)
        );
        return res.status(200).json({
          success: true,
          data: { rule },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/whatsapp-automation/outbox
  router.get(
    '/outbox',
    authenticate,
    requirePermission('whatsapp:monitor'),
    async (req, res, next) => {
      try {
        const data = await listOutboxMessages(req.tenant.companyId, req.query || {}, dbPool);
        return res.status(200).json({
          success: true,
          data,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/whatsapp-automation/outbox/:messageId/retry
  router.post(
    '/outbox/:messageId/retry',
    authenticate,
    requirePermission('whatsapp:retry'),
    async (req, res, next) => {
      try {
        const result = await retryOutboxMessage(
          req.tenant.companyId,
          req.user.id,
          req.params.messageId,
          dbPool,
          auditCtx(req),
          { confirmRetry: Boolean(req.body?.confirm_retry ?? req.body?.confirmRetry) }
        );
        return res.status(200).json({
          success: true,
          data: result,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/whatsapp-automation/outbox/:messageId/cancel
  router.post(
    '/outbox/:messageId/cancel',
    authenticate,
    requirePermission('whatsapp:cancel'),
    async (req, res, next) => {
      try {
        const result = await cancelOutboxMessage(
          req.tenant.companyId,
          req.user.id,
          req.params.messageId,
          dbPool,
          auditCtx(req)
        );
        return res.status(200).json({
          success: true,
          data: result,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

module.exports = { createWhatsappAutomationRouter };
