/**
 * HealthyCafe Cloud POS - Expenses & Expense Types Routes
 * Exposes CRUD endpoints for custom expense categories and expense entries under /api/v1/expenses.
 */

const express = require('express');
const {
  listExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  updateExpenseCategoryStatus,
  listExpenses,
  createExpense,
  updateExpense,
  deleteExpense
} = require('../services/expense.service');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { requirePermission } = require('../middleware/authorize');

function createExpenseRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  // GET /api/v1/expenses/categories
  router.get(
    '/categories',
    authenticate,
    requirePermission('expense:read'),
    async (req, res, next) => {
      try {
        const includeInactive = req.query.includeInactive === 'true' || req.query.include_inactive === 'true';
        const categories = await listExpenseCategories(
          req.tenant.companyId,
          { includeInactive, userId: req.user?.id },
          dbPool
        );
        return res.status(200).json({
          success: true,
          data: categories,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null, count: categories.length }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/expenses/categories
  router.post(
    '/categories',
    authenticate,
    requirePermission('expense:manage'),
    async (req, res, next) => {
      try {
        const category = await createExpenseCategory(
          req.tenant.companyId,
          req.body,
          { userId: req.user?.id },
          dbPool
        );
        return res.status(201).json({
          success: true,
          data: category,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PUT /api/v1/expenses/categories/:id
  router.put(
    '/categories/:id',
    authenticate,
    requirePermission('expense:manage'),
    async (req, res, next) => {
      try {
        const category = await updateExpenseCategory(
          req.tenant.companyId,
          req.params.id,
          req.body,
          { userId: req.user?.id },
          dbPool
        );
        return res.status(200).json({
          success: true,
          data: category,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PATCH /api/v1/expenses/categories/:id/status
  router.patch(
    '/categories/:id/status',
    authenticate,
    requirePermission('expense:manage'),
    async (req, res, next) => {
      try {
        const isActive = req.body?.is_active !== undefined ? req.body.is_active : req.body?.isActive;
        const category = await updateExpenseCategoryStatus(
          req.tenant.companyId,
          req.params.id,
          isActive,
          { userId: req.user?.id },
          dbPool
        );
        return res.status(200).json({
          success: true,
          data: category,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // GET /api/v1/expenses
  router.get(
    '/',
    authenticate,
    requirePermission('expense:read'),
    async (req, res, next) => {
      try {
        const result = await listExpenses(
          req.tenant.companyId,
          {
            startDate: req.query.startDate || req.query.start_date,
            endDate: req.query.endDate || req.query.end_date,
            categoryId: req.query.categoryId || req.query.category_id,
            brandId: req.query.brandId || req.query.brand_id,
            paymentMode: req.query.paymentMode || req.query.payment_mode,
            search: req.query.search
          },
          dbPool
        );
        return res.status(200).json({
          success: true,
          data: result,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null, count: result.items.length }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // POST /api/v1/expenses
  router.post(
    '/',
    authenticate,
    requirePermission('expense:manage'),
    async (req, res, next) => {
      try {
        const expense = await createExpense(
          req.tenant.companyId,
          req.body,
          { userId: req.user?.id },
          dbPool
        );
        return res.status(201).json({
          success: true,
          data: expense,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // PUT /api/v1/expenses/:id
  router.put(
    '/:id',
    authenticate,
    requirePermission('expense:manage'),
    async (req, res, next) => {
      try {
        const expense = await updateExpense(
          req.tenant.companyId,
          req.params.id,
          req.body,
          { userId: req.user?.id },
          dbPool
        );
        return res.status(200).json({
          success: true,
          data: expense,
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // DELETE /api/v1/expenses/:id
  router.delete(
    '/:id',
    authenticate,
    requirePermission('expense:manage'),
    async (req, res, next) => {
      try {
        const result = await deleteExpense(
          req.tenant.companyId,
          req.params.id,
          { userId: req.user?.id },
          dbPool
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

module.exports = { createExpenseRouter };
