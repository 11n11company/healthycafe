/**
 * HealthyCafe Cloud POS — Phase 5 Expense Management Routes
 */

const express = require('express');
const expenseService = require('../services/expense.service');
const { authenticate } = require('../middleware/authenticate');
const { authorizeRoles } = require('../middleware/authorize');

/**
 * Minimal zero-dependency multipart/form-data + raw binary file parser (5 MB max).
 */
function parseMultipartOrRawFile(req) {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const ct = String(req.headers['content-type'] || '');
  const boundaryMatch = ct.match(/boundary=([^;\s]+)/i);
  if (!boundaryMatch) {
    const rawName = String(req.headers['x-file-name'] || 'receipt.bin');
    return { buffer: buf, originalname: rawName };
  }
  const boundary = `--${boundaryMatch[1].replace(/^"|"$/g, '')}`;
  const rawStr = buf.toString('latin1');
  const parts = rawStr.split(boundary);
  for (const part of parts) {
    if (!part.includes('Content-Disposition:') || !part.includes('filename=')) continue;
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headerText = part.slice(0, headerEnd);
    const fnMatch = headerText.match(/filename="([^"]+)"/i);
    const originalname = fnMatch ? fnMatch[1] : 'receipt.bin';
    let bodyLatin1 = part.slice(headerEnd + 4);
    if (bodyLatin1.endsWith('\r\n')) bodyLatin1 = bodyLatin1.slice(0, -2);
    return { buffer: Buffer.from(bodyLatin1, 'latin1'), originalname };
  }
  return null;
}

function resolveRoleCode(user) {
  const raw = typeof user?.role === 'object' ? (user.role.code || user.role.name) : (user?.roleCode || user?.role);
  return String(raw || '').toUpperCase();
}

function createExpenseRouter() {
  const router = express.Router();

  const handleErr = (res, err, next, requestId) => {
    const timestamp = new Date().toISOString();
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        success: false,
        error: { code: err.code, message: err.message },
        meta: { timestamp, requestId }
      });
    }
    return next(err);
  };

  // Categories (Admin configures; Cashier reads active cashier-allowed categories)
  router.get('/categories', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = resolveRoleCode(req.user);
      const filters = { ...req.query };
      if (roleCode === 'CASHIER') {
        filters.activeOnly = true;
        filters.cashierAllowed = true;
      }
      const data = await expenseService.listExpenseCategories(req.tenant.companyId, filters);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/categories', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.createExpenseCategory(req.tenant.companyId, req.user.id, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.patch('/categories/:id', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.updateExpenseCategory(req.tenant.companyId, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/categories/seed-starter', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.seedStarterExpenseCategories(req.tenant.companyId, req.user.id);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Dashboard & Reports (Cashier restricted to own recorded expenses)
  router.get('/dashboard', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = resolveRoleCode(req.user);
      const filters = { ...req.query };
      if (roleCode === 'CASHIER') {
        filters.recordedBy = req.user.id;
      }
      const data = await expenseService.getExpenseDashboardAndReport(req.tenant.companyId, filters);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Recurring Schedules (Admin only)
  router.get('/recurring', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.listRecurringSchedules(req.tenant.companyId);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/recurring', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.createRecurringSchedule(req.tenant.companyId, req.user.id, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.patch('/recurring/:id', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.updateRecurringSchedule(req.tenant.companyId, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/recurring/generate-due', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.generateDueRecurringDrafts(req.tenant.companyId, req.user.id);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Pre-upload draft receipt attachment (returns attachmentKey & attachmentName)
  router.post(
    '/attachments/upload',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'),
    express.raw({ type: '*/*', limit: '5mb' }),
    async (req, res, next) => {
      try {
        const parsedFile = parseMultipartOrRawFile(req);
        if (!parsedFile) {
          return res.status(400).json({ success: false, error: { code: 'FILE_REQUIRED', message: 'Attachment file is required.' } });
        }
        const data = await expenseService.uploadTempExpenseAttachment(
          req.tenant.companyId,
          parsedFile.buffer,
          parsedFile.originalname
        );
        return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
      } catch (err) {
        return handleErr(res, err, next, req.id || null);
      }
    }
  );

  // Expenses CRUD, Detail, Approval & Payments
  router.post('/', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = resolveRoleCode(req.user);
      const idempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey || null;
      const data = await expenseService.createExpense(req.tenant.companyId, req.user.id, roleCode, req.body, idempotencyKey);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.get('/:id', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = resolveRoleCode(req.user);
      const data = await expenseService.getExpenseDetail(req.tenant.companyId, req.params.id, {
        recordedByFilter: roleCode === 'CASHIER' ? req.user.id : null
      });
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/:id/review', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.reviewExpense(req.tenant.companyId, req.user.id, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.patch('/:id', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = resolveRoleCode(req.user);
      const data = await expenseService.correctExpense(req.tenant.companyId, req.user.id, roleCode, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/:id/payments', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const idempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey || null;
      const data = await expenseService.recordExpensePayment(req.tenant.companyId, req.user.id, req.params.id, req.body, idempotencyKey);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/payments/:paymentId/reverse', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.reverseExpensePayment(req.tenant.companyId, req.user.id, req.params.paymentId, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Private Receipt Attachments (Authorization & Tenant-Scoped)
  router.post(
    '/:id/attachment',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'),
    express.raw({ type: '*/*', limit: '5mb' }),
    async (req, res, next) => {
      try {
        const parsedFile = parseMultipartOrRawFile(req);
        if (!parsedFile) {
          return res.status(400).json({ success: false, error: { code: 'FILE_REQUIRED', message: 'Attachment file is required.' } });
        }
        const data = await expenseService.saveExpenseAttachment(
          req.tenant.companyId,
          req.user.id,
          req.params.id,
          parsedFile.buffer,
          parsedFile.originalname
        );
        return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
      } catch (err) {
        return handleErr(res, err, next, req.id || null);
      }
    }
  );

  router.get('/:id/attachment', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = resolveRoleCode(req.user);
      if (roleCode === 'CASHIER') {
        await expenseService.getExpenseDetail(req.tenant.companyId, req.params.id, { recordedByFilter: req.user.id });
      }
      const { buffer, contentType, fileName } = await expenseService.getExpenseAttachmentContent(req.tenant.companyId, req.params.id);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/"/g, '')}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(buffer);
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  return router;
}

module.exports = { createExpenseRouter };
