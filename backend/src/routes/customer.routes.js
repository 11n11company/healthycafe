/**
 * HealthyCafe Cloud POS — Customer CRM Routes
 * Exposes tenant-scoped customer management and consent endpoints under /api/v1/customers.
 */

const express = require('express');
const {
  createCustomer,
  listCustomers,
  lookupCustomerByPhone,
  getCustomerById,
  updateCustomer,
  updateCustomerStatus,
  recordCustomerConsent,
  auditCustomerLoyaltyReconciliation
} = require('../services/customer.service');
const {
  getCustomerSummary,
  listCustomerPurchases,
  listCustomerActivity
} = require('../services/customer-activity.service');
const {
  getCustomerLoyaltyOverview,
  listCustomerLoyaltyTransactions,
  adjustCustomerPointsManually
} = require('../services/loyalty-points.service');
const { getCustomerStreakStatus } = require('../services/loyalty-streak.service');
const {
  listCustomerRewards,
  getCustomerRewardDetail
} = require('../services/loyalty-rewards.service');
const {
  listCheckoutEligibleRewards
} = require('../services/loyalty-redemption.service');
const {
  getCustomerWhatsAppConnectLink,
  getQuickWhatsAppMessageDraft,
  openQuickWhatsAppMessage
} = require('../services/whatsapp-automation.service');
const {
  getRegistrationSettings,
  updateRegistrationSettings,
  listRegistrationQrCodes,
  createRegistrationQrCode,
  updateRegistrationQrCode,
  setRegistrationQrStatus,
  rotateRegistrationQrToken,
  generateQrCodeAssets
} = require('../services/customer-registration-qr.service');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission, enforceTenantIsolation } = require('../middleware/authorize');
const { customerLookupRateLimiter } = require('../middleware/rate-limiter');

function createCustomerRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  // POST /api/v1/customers
  router.post(
    '/',
    authenticate,
    requirePermission('customer:create'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const customer = await createCustomer(companyId, userId, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });

        return res.status(201).json({
          success: true,
          data: customer,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/customers
  router.get(
    '/',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await listCustomers(companyId, req.query || {}, dbPool);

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

  // GET /api/v1/customers/reconciliation-audit (read-only historical reconciliation audit)
  router.get(
    '/reconciliation-audit',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const report = await auditCustomerLoyaltyReconciliation(req.tenant.companyId, dbPool);
        return res.status(200).json({
          success: true,
          data: report,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/customers/lookup?phone=...
  router.get(
    '/lookup',
    authenticate,
    requirePermission('customer:lookup'),
    customerLookupRateLimiter,
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const customer = await lookupCustomerByPhone(companyId, req.query?.phone, dbPool);

        return res.status(200).json({
          success: true,
          data: customer,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // ============================================================================
  // ADMINISTRATOR QR CUSTOMER REGISTRATION MANAGEMENT (Feature 09)
  // ============================================================================

  // GET /api/v1/customers/registration-qr/settings
  router.get(
    '/registration-qr/settings',
    authenticate,
    requirePermission('customer_registration:read'),
    async (req, res, next) => {
      try {
        const data = await getRegistrationSettings(req.tenant.companyId, dbPool);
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

  // PATCH /api/v1/customers/registration-qr/settings
  router.patch(
    '/registration-qr/settings',
    authenticate,
    requirePermission('customer_registration:manage'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const data = await updateRegistrationSettings(req.tenant.companyId, req.user.id, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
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

  // GET /api/v1/customers/registration-qr
  router.get(
    '/registration-qr',
    authenticate,
    requirePermission('customer_registration:read'),
    async (req, res, next) => {
      try {
        const data = await listRegistrationQrCodes(req.tenant.companyId, dbPool);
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

  // POST /api/v1/customers/registration-qr
  router.post(
    '/registration-qr',
    authenticate,
    requirePermission('customer_registration:manage'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const data = await createRegistrationQrCode(req.tenant.companyId, req.user.id, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
        return res.status(201).json({
          success: true,
          data,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PATCH /api/v1/customers/registration-qr/:qrId
  router.patch(
    '/registration-qr/:qrId',
    authenticate,
    requirePermission('customer_registration:manage'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const data = await updateRegistrationQrCode(req.tenant.companyId, req.user.id, req.params.qrId, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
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

  // PATCH /api/v1/customers/registration-qr/:qrId/status
  router.patch(
    '/registration-qr/:qrId/status',
    authenticate,
    requirePermission('customer_registration:manage'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const isActive = req.body?.isActive ?? req.body?.is_active;
        const data = await setRegistrationQrStatus(req.tenant.companyId, req.user.id, req.params.qrId, isActive, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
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

  // POST /api/v1/customers/registration-qr/:qrId/rotate
  router.post(
    '/registration-qr/:qrId/rotate',
    authenticate,
    requirePermission('customer_registration:manage'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const data = await rotateRegistrationQrToken(req.tenant.companyId, req.user.id, req.params.qrId, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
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

  // GET /api/v1/customers/registration-qr/:qrId/download
  router.get(
    '/registration-qr/:qrId/download',
    authenticate,
    requirePermission('customer_registration:read'),
    async (req, res, next) => {
      try {
        const data = await generateQrCodeAssets(req.tenant.companyId, req.params.qrId, dbPool);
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

  // POST /api/v1/customers/:id/whatsapp-connect-link
  router.post(
    '/:id/whatsapp-connect-link',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const data = await getCustomerWhatsAppConnectLink(
          req.tenant.companyId,
          req.user.id,
          req.params.id,
          req.body?.sourceContext || 'ADMIN_CRM',
          dbPool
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

  // GET /api/v1/customers/:id/summary
  router.get(
    '/:id/summary',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const summary = await getCustomerSummary(companyId, req.params.id, req.query || {}, dbPool);

        return res.status(200).json({
          success: true,
          data: summary,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/customers/:id/purchases
  router.get(
    '/:id/purchases',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await listCustomerPurchases(companyId, req.params.id, req.query || {}, dbPool);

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

  // GET /api/v1/customers/:id/activity
  router.get(
    '/:id/activity',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await listCustomerActivity(companyId, req.params.id, req.query || {}, dbPool);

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

  // GET /api/v1/customers/:id/loyalty
  router.get(
    '/:id/loyalty',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await getCustomerLoyaltyOverview(companyId, req.params.id, dbPool);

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

  // GET /api/v1/customers/:id/loyalty/streak
  router.get(
    '/:id/loyalty/streak',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await getCustomerStreakStatus(companyId, req.params.id, dbPool);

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

  // GET /api/v1/customers/:id/loyalty/rewards
  router.get(
    '/:id/loyalty/rewards',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await listCustomerRewards(companyId, req.params.id, req.query || {}, dbPool);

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

  // GET /api/v1/customers/:id/loyalty/rewards/:rewardId
  router.get(
    '/:id/loyalty/rewards/:rewardId',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await getCustomerRewardDetail(companyId, req.params.id, req.params.rewardId, dbPool);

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

  // GET /api/v1/customers/:id/loyalty/transactions
  router.get(
    '/:id/loyalty/transactions',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const result = await listCustomerLoyaltyTransactions(companyId, req.params.id, req.query || {}, dbPool);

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

  // POST /api/v1/customers/:id/loyalty/adjust
  router.post(
    '/:id/loyalty/adjust',
    authenticate,
    requirePermission('customer:read'),
    requirePermission('loyalty:adjust_points'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const result = await adjustCustomerPointsManually(
          companyId,
          userId,
          req.params.id,
          req.body || {},
          dbPool,
          {
            idempotencyKey: req.get('x-idempotency-key') || undefined,
            ipAddress: req.ip,
            userAgent: req.get('user-agent')
          }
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

  // GET /api/v1/customers/:id/loyalty/checkout-rewards (Cashier-safe minimal lookup)
  router.get(
    '/:id/loyalty/checkout-rewards',
    authenticate,
    requirePermission('loyalty:redeem_rewards'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const { getCustomerPortalLoyaltySnapshot } = require('../services/customer-portal.service');
        const [rewardsData, snapshot] = await Promise.all([
          listCheckoutEligibleRewards(companyId, req.params.id, dbPool),
          getCustomerPortalLoyaltySnapshot(companyId, req.params.id, dbPool).catch(() => null)
        ]);
        const data = {
          ...rewardsData,
          points_balance: snapshot?.points?.balance ?? 0,
          lifetime_points_earned: snapshot?.points?.lifetime_earned ?? 0,
          streak: snapshot?.streak || null
        };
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

  // GET /api/v1/customers/:id/whatsapp-quick-draft
  router.get(
    '/:id/whatsapp-quick-draft',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const data = await getQuickWhatsAppMessageDraft(req.tenant.companyId, req.params.id, dbPool);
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

  // POST /api/v1/customers/:id/whatsapp-quick-open
  router.post(
    '/:id/whatsapp-quick-open',
    authenticate,
    requirePermission('customer:read'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const data = await openQuickWhatsAppMessage(
          req.tenant.companyId,
          req.user.id,
          req.params.id,
          req.body || {},
          dbPool,
          {
            ipAddress: req.ip,
            userAgent: req.get('user-agent')
          }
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

  // GET /api/v1/customers/:id
  router.get(
    '/:id',
    authenticate,
    requirePermission('customer:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const customer = await getCustomerById(companyId, req.params.id, dbPool);

        return res.status(200).json({
          success: true,
          data: customer,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PATCH /api/v1/customers/:id
  router.patch(
    '/:id',
    authenticate,
    requirePermission('customer:update'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const customer = await updateCustomer(companyId, userId, req.params.id, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });

        return res.status(200).json({
          success: true,
          data: customer,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PATCH /api/v1/customers/:id/status
  router.patch(
    '/:id/status',
    authenticate,
    requirePermission('customer:manage_status'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const isActive = req.body?.isActive ?? req.body?.is_active;
        const customer = await updateCustomerStatus(companyId, userId, req.params.id, isActive, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });

        return res.status(200).json({
          success: true,
          data: customer,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/customers/:id/consents
  router.post(
    '/:id/consents',
    authenticate,
    requirePermission('customer:manage_consent'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const customer = await recordCustomerConsent(companyId, userId, req.params.id, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });

        return res.status(200).json({
          success: true,
          data: customer,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

module.exports = {
  createCustomerRouter
};
