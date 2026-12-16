/**
 * HealthyCafe Cloud POS — Admin Loyalty Program Configuration Routes (Feature 04)
 * Exposes tenant-scoped loyalty configuration endpoints under /api/v1/loyalty.
 */

const express = require('express');
const {
  getLoyaltySettings,
  updateLoyaltySettings,
  listLoyaltyPrograms,
  getLoyaltyProgramById,
  createLoyaltyProgram,
  updateLoyaltyProgramDraft,
  publishLoyaltyProgram,
  listLoyaltyProgramVersions
} = require('../services/loyalty.service');
const { processPendingLoyaltyRecoveries, listLoyaltyRecoveries } = require('../services/loyalty-streak.service');
const {
  listAdminLoyaltyRewards,
  retryRewardIssuance,
  retryQueueEntry
} = require('../services/loyalty-rewards.service');
const { resolveRedemptionReconciliation } = require('../services/loyalty-redemption.service');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission, enforceTenantIsolation } = require('../middleware/authorize');

function createLoyaltyRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  // GET /api/v1/loyalty/settings
  router.get(
    '/settings',
    authenticate,
    requirePermission('loyalty:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const data = await getLoyaltySettings(companyId, dbPool);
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

  // PATCH /api/v1/loyalty/settings
  router.patch(
    '/settings',
    authenticate,
    requirePermission('loyalty:publish'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const data = await updateLoyaltySettings(companyId, userId, req.body || {}, dbPool, {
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

  // GET /api/v1/loyalty/programs
  router.get(
    '/programs',
    authenticate,
    requirePermission('loyalty:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const items = await listLoyaltyPrograms(companyId, dbPool);
        return res.status(200).json({
          success: true,
          data: items,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/loyalty/programs
  router.post(
    '/programs',
    authenticate,
    requirePermission('loyalty:configure'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const created = await createLoyaltyProgram(companyId, userId, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
        return res.status(201).json({
          success: true,
          data: created,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/loyalty/programs/:id
  router.get(
    '/programs/:id',
    authenticate,
    requirePermission('loyalty:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const program = await getLoyaltyProgramById(companyId, req.params.id, dbPool);
        return res.status(200).json({
          success: true,
          data: program,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PATCH /api/v1/loyalty/programs/:id
  router.patch(
    '/programs/:id',
    authenticate,
    requirePermission('loyalty:configure'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const updated = await updateLoyaltyProgramDraft(companyId, userId, req.params.id, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
        return res.status(200).json({
          success: true,
          data: updated,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/loyalty/programs/:id/publish
  router.post(
    '/programs/:id/publish',
    authenticate,
    requirePermission('loyalty:publish'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const published = await publishLoyaltyProgram(companyId, userId, req.params.id, req.body || {}, dbPool, {
          ipAddress: req.ip,
          userAgent: req.get('user-agent')
        });
        return res.status(200).json({
          success: true,
          data: published,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/loyalty/programs/:id/versions
  router.get(
    '/programs/:id/versions',
    authenticate,
    requirePermission('loyalty:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const versions = await listLoyaltyProgramVersions(companyId, req.params.id, dbPool);
        return res.status(200).json({
          success: true,
          data: versions,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/loyalty/rewards
  router.get(
    '/rewards',
    authenticate,
    requirePermission('loyalty:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const data = await listAdminLoyaltyRewards(companyId, req.query || {}, dbPool);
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

  // POST /api/v1/loyalty/rewards/redemptions/:redemptionId/resolve
  router.post(
    '/rewards/redemptions/:redemptionId/resolve',
    authenticate,
    requirePermission('loyalty:manage_rewards'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const data = await resolveRedemptionReconciliation(
          companyId,
          req.params.redemptionId,
          userId,
          req.body || {},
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

  // POST /api/v1/loyalty/rewards/queue/:queueId/retry
  router.post(
    '/rewards/queue/:queueId/retry',
    authenticate,
    requirePermission('loyalty:manage_rewards'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const data = await retryQueueEntry(companyId, req.params.queueId, userId, dbPool);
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

  // POST /api/v1/loyalty/rewards/:rewardId/retry
  router.post(
    '/rewards/:rewardId/retry',
    authenticate,
    requirePermission('loyalty:manage_rewards'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const userId = req.user.id;
        const data = await retryRewardIssuance(companyId, req.params.rewardId, userId, dbPool);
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

  // GET /api/v1/loyalty/recoveries
  router.get(
    '/recoveries',
    authenticate,
    requirePermission('loyalty:read'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const items = await listLoyaltyRecoveries(companyId, req.query || {}, dbPool);
        return res.status(200).json({
          success: true,
          data: items,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/loyalty/recoveries/process
  router.post(
    '/recoveries/process',
    authenticate,
    requirePermission('loyalty:publish'),
    enforceTenantIsolation('companyId'),
    async (req, res, next) => {
      try {
        const companyId = req.tenant.companyId;
        const processed = await processPendingLoyaltyRecoveries(companyId, dbPool);
        return res.status(200).json({
          success: true,
          data: { processedCount: processed.length, items: processed },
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
  createLoyaltyRouter
};
