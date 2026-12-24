/**
 * HealthyCafe Cloud POS — Phase 5 Expense Management & Cash Drawer Integration Service
 * Manages dynamic expense categories/subcategories, daily & monthly expenses,
 * independent approval & payment lifecycles, partial/delayed payments, recurring schedules,
 * secure private receipt attachments, approval/correction history, and immutable
 * cashier shift cash-drawer movements.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pool } = require('../config/database');
const { recordAuditEventTx } = require('./inventory.service');
const { publishStaffDomainEvent } = require('./realtime-events.service');
const { savePrivateAttachment, readPrivateAttachment } = require('./storage.service');

class ExpenseError extends Error {
  constructor(message, code = 'EXPENSE_ERROR', statusCode = 400) {
    super(message);
    this.name = 'ExpenseError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function toMoney(n) {
  return round2(n || 0).toFixed(2);
}

const VALID_EXPENSE_CLASSES = ['OPERATING', 'UTILITY', 'PAYROLL', 'RENT', 'MAINTENANCE', 'MARKETING', 'CAPITAL', 'OTHER'];
const VALID_PAYMENT_METHODS = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT', 'OTHER'];
const VALID_PAYMENT_SOURCES = ['POS_CASH_DRAWER', 'OWNER_CASH', 'BUSINESS_BANK', 'PETTY_CASH', 'OTHER'];

const ATTACHMENTS_ROOT = path.resolve(__dirname, '../../uploads/expense-attachments');

async function recordExpenseHistoryTx(client, {
  companyId,
  expenseId,
  action,
  previousStatus = null,
  newStatus = null,
  actorId = null,
  reason = null,
  changes = null
}) {
  await client.query(
    `INSERT INTO expense_history (
       company_id, expense_id, action, previous_status, new_status, actor_id, reason, changes_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      companyId,
      expenseId,
      action,
      previousStatus,
      newStatus,
      actorId,
      reason,
      changes ? JSON.stringify(changes) : null
    ]
  );
}

// ============================================================================
// 1. DYNAMIC EXPENSE CATEGORIES & SUBCATEGORIES
// ============================================================================

async function listExpenseCategories(companyId, filters = {}) {
  const { activeOnly, cashierAllowed, locationId, search } = filters || {};
  const conditions = ['ec.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (activeOnly === true || activeOnly === 'true') {
    conditions.push('ec.is_active = TRUE');
  }
  if (cashierAllowed === true || cashierAllowed === 'true') {
    conditions.push('ec.cashier_allowed = TRUE');
  }
  if (locationId) {
    conditions.push(`(ec.location_id IS NULL OR ec.location_id = $${idx++})`);
    params.push(locationId);
  }
  if (search) {
    conditions.push(`(ec.name ILIKE $${idx} OR ec.code ILIKE $${idx})`);
    params.push(`%${search}%`);
    idx++;
  }

  const res = await pool.query(
    `SELECT ec.*, p.name AS parent_name, sl.name AS location_name
     FROM expense_categories ec
     LEFT JOIN expense_categories p ON ec.parent_id = p.id
     LEFT JOIN stock_locations sl ON ec.location_id = sl.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ec.parent_id NULLS FIRST, ec.name ASC`,
    params
  );
  return res.rows;
}

async function createExpenseCategory(companyId, userId, payload) {
  const {
    name,
    code,
    description = null,
    parentId = null,
    locationId = null,
    expenseClass = 'OPERATING',
    cashierAllowed = true,
    requiresApproval = false,
    autoApproveLimit = null,
    requiresReceipt = false,
    allowedPaymentMethods = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT']
  } = payload || {};

  if (!name || !String(name).trim() || !code || !String(code).trim()) {
    throw new ExpenseError('Category name and code are required.', 'VALIDATION_ERROR', 400);
  }
  const normalizedClass = String(expenseClass || 'OPERATING').toUpperCase();
  if (!VALID_EXPENSE_CLASSES.includes(normalizedClass)) {
    throw new ExpenseError(`Invalid expenseClass: ${expenseClass}`, 'INVALID_EXPENSE_CLASS', 400);
  }

  if (parentId) {
    const pRes = await pool.query(
      'SELECT id FROM expense_categories WHERE id = $1 AND company_id = $2',
      [parentId, companyId]
    );
    if (pRes.rows.length === 0) {
      throw new ExpenseError('Parent category not found.', 'INVALID_PARENT_CATEGORY', 404);
    }
  }

  try {
    const res = await pool.query(
      `INSERT INTO expense_categories (
         company_id, location_id, parent_id, name, code, description, expense_class,
         cashier_allowed, requires_approval, auto_approve_limit, requires_receipt, allowed_payment_methods, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)
       RETURNING *`,
      [
        companyId,
        locationId || null,
        parentId || null,
        String(name).trim(),
        String(code).trim().toUpperCase(),
        description || null,
        normalizedClass,
        Boolean(cashierAllowed),
        Boolean(requiresApproval),
        autoApproveLimit !== null && autoApproveLimit !== '' ? toMoney(autoApproveLimit) : null,
        Boolean(requiresReceipt),
        JSON.stringify(allowedPaymentMethods),
        userId
      ]
    );
    publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_CATEGORY_UPDATED', { categoryId: res.rows[0].id });
    return res.rows[0];
  } catch (err) {
    if (err.code === '23505') {
      throw new ExpenseError(`Expense category with code "${code}" already exists.`, 'DUPLICATE_CATEGORY', 409);
    }
    throw err;
  }
}

async function updateExpenseCategory(companyId, categoryId, payload) {
  const curRes = await pool.query(
    'SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2',
    [categoryId, companyId]
  );
  if (curRes.rows.length === 0) {
    throw new ExpenseError('Expense category not found.', 'NOT_FOUND', 404);
  }
  const c = curRes.rows[0];

  const name = payload.name !== undefined ? String(payload.name).trim() : c.name;
  const description = payload.description !== undefined ? payload.description : c.description;
  const parentId = payload.parentId !== undefined ? (payload.parentId || null) : c.parent_id;
  const expenseClass = payload.expenseClass !== undefined ? String(payload.expenseClass).toUpperCase() : c.expense_class;
  if (!VALID_EXPENSE_CLASSES.includes(expenseClass)) {
    throw new ExpenseError(`Invalid expenseClass: ${expenseClass}`, 'INVALID_EXPENSE_CLASS', 400);
  }
  const cashierAllowed = payload.cashierAllowed !== undefined ? Boolean(payload.cashierAllowed) : c.cashier_allowed;
  const requiresApproval = payload.requiresApproval !== undefined ? Boolean(payload.requiresApproval) : c.requires_approval;
  const autoApproveLimit = payload.autoApproveLimit !== undefined
    ? (payload.autoApproveLimit !== null && payload.autoApproveLimit !== '' ? toMoney(payload.autoApproveLimit) : null)
    : c.auto_approve_limit;
  const requiresReceipt = payload.requiresReceipt !== undefined ? Boolean(payload.requiresReceipt) : c.requires_receipt;
  const allowedPaymentMethods = payload.allowedPaymentMethods !== undefined
    ? JSON.stringify(payload.allowedPaymentMethods)
    : JSON.stringify(c.allowed_payment_methods || []);
  const isActive = payload.isActive !== undefined ? Boolean(payload.isActive) : c.is_active;

  const res = await pool.query(
    `UPDATE expense_categories
     SET name = $1, description = $2, parent_id = $3, expense_class = $4, cashier_allowed = $5,
         requires_approval = $6, auto_approve_limit = $7, requires_receipt = $8,
         allowed_payment_methods = $9::jsonb, is_active = $10, updated_at = clock_timestamp()
     WHERE id = $11 AND company_id = $12
     RETURNING *`,
    [
      name,
      description,
      parentId,
      expenseClass,
      cashierAllowed,
      requiresApproval,
      autoApproveLimit,
      requiresReceipt,
      allowedPaymentMethods,
      isActive,
      categoryId,
      companyId
    ]
  );
  publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_CATEGORY_UPDATED', { categoryId });
  return res.rows[0];
}

async function seedStarterExpenseCategories(companyId, userId) {
  const starters = [
    ['Salaries & Wages', 'SALARIES', 'PAYROLL', 'Staff salaries, wages, and overtime', false, true, false],
    ['Rent', 'RENT', 'RENT', 'Premises rent and lease charges', false, true, true],
    ['Electricity', 'ELECTRICITY', 'UTILITY', 'Electricity utility bills', false, true, true],
    ['Water', 'WATER', 'UTILITY', 'Water utility bills', false, false, false],
    ['Cooking Gas & LPG', 'GAS_FUEL', 'UTILITY', 'LPG cylinders, piped gas, and generator fuel', true, false, false],
    ['Internet & Telephone', 'INTERNET_PHONE', 'UTILITY', 'Broadband, Wi-Fi, and phone recharges', true, false, false],
    ['Cleaning & Hygiene', 'CLEANING', 'OPERATING', 'Sanitation, detergents, and cleaning supplies', true, false, false],
    ['Maintenance & Repairs', 'MAINTENANCE', 'MAINTENANCE', 'Equipment servicing and minor repairs', true, true, false],
    ['Marketing & Advertising', 'MARKETING', 'MARKETING', 'Promotions, flyers, and online ads', false, true, false],
    ['Transportation', 'TRANSPORT', 'OPERATING', 'Local delivery, fuel, and logistics', true, false, false],
    ['Software & Subscriptions', 'SOFTWARE', 'OPERATING', 'POS, SaaS, and digital subscriptions', false, true, false],
    ['Miscellaneous Expenses', 'OTHER_OP', 'OTHER', 'Miscellaneous daily restaurant expenses', true, false, false]
  ];

  for (const [name, code, expenseClass, description, cashierAllowed, requiresApproval, requiresReceipt] of starters) {
    await pool.query(
      `INSERT INTO expense_categories (
         company_id, name, code, expense_class, description, cashier_allowed, requires_approval, requires_receipt, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (company_id, UPPER(code)) DO NOTHING`,
      [companyId, name, code, expenseClass, description, cashierAllowed, requiresApproval, requiresReceipt, userId]
    );
  }
  publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_CATEGORY_UPDATED', { seeded: true });
  return listExpenseCategories(companyId);
}

// ============================================================================
// 2. PAYMENT & CASH DRAWER HELPER (TX-SAFE)
// ============================================================================

async function recordExpensePaymentTx(client, {
  companyId,
  userId,
  expense,
  amount,
  paymentDate = null,
  paymentMethod = 'CASH',
  paymentSource = 'POS_CASH_DRAWER',
  shiftId = null,
  referenceNumber = null,
  notes = null,
  idempotencyKey = null
}) {
  const payAmt = round2(amount);
  if (payAmt <= 0) {
    throw new ExpenseError('Payment amount must be greater than zero.', 'INVALID_AMOUNT', 400);
  }

  const normMethod = String(paymentMethod || 'CASH').toUpperCase();
  const normSource = String(paymentSource || 'POS_CASH_DRAWER').toUpperCase();
  if (!VALID_PAYMENT_METHODS.includes(normMethod)) {
    throw new ExpenseError(`Invalid payment method: ${paymentMethod}`, 'INVALID_PAYMENT_METHOD', 400);
  }
  if (!VALID_PAYMENT_SOURCES.includes(normSource)) {
    throw new ExpenseError(`Invalid payment source: ${paymentSource}`, 'INVALID_PAYMENT_SOURCE', 400);
  }

  if (idempotencyKey) {
    const existing = await client.query(
      'SELECT * FROM expense_payments WHERE company_id = $1 AND idempotency_key = $2',
      [companyId, idempotencyKey]
    );
    if (existing.rows.length > 0) {
      return { payment: existing.rows[0], idempotentReplay: true };
    }
  }

  if (['REJECTED', 'CANCELLED'].includes(expense.approval_status)) {
    throw new ExpenseError('Cannot record payment against a rejected or cancelled expense.', 'INVALID_EXPENSE_STATUS', 400);
  }

  const remaining = round2(Number(expense.amount) - Number(expense.paid_amount || 0));
  if (payAmt > remaining + 0.001) {
    throw new ExpenseError(
      `Payment amount (₹${payAmt.toFixed(2)}) exceeds remaining payable balance (₹${remaining.toFixed(2)}).`,
      'OVERPAYMENT_NOT_ALLOWED',
      400
    );
  }

  let resolvedShiftId = null;
  if (normSource === 'POS_CASH_DRAWER') {
    let shiftRow = null;
    if (shiftId) {
      const sRes = await client.query(
        'SELECT * FROM cashier_shifts WHERE id = $1 AND company_id = $2 FOR UPDATE',
        [shiftId, companyId]
      );
      shiftRow = sRes.rows[0] || null;
    } else {
      const sRes = await client.query(
        `SELECT * FROM cashier_shifts
         WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN'
         ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`,
        [companyId, userId]
      );
      shiftRow = sRes.rows[0] || null;
    }

    if (!shiftRow || shiftRow.status !== 'OPEN') {
      throw new ExpenseError(
        'An active OPEN cashier shift is required for POS cash drawer expense payments. Closed shifts cannot be modified.',
        'SHIFT_CLOSED_OR_MISSING',
        409
      );
    }
    resolvedShiftId = shiftRow.id;
  }

  const payRes = await client.query(
    `INSERT INTO expense_payments (
       company_id, expense_id, payment_date, amount, payment_method, payment_source,
       shift_id, reference_number, notes, idempotency_key, status, recorded_by
     ) VALUES ($1, $2, COALESCE($3::date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date), $4, $5, $6, $7, $8, $9, $10, 'POSTED', $11)
     RETURNING *`,
    [
      companyId,
      expense.id,
      paymentDate || null,
      toMoney(payAmt),
      normMethod,
      normSource,
      resolvedShiftId,
      referenceNumber || null,
      notes || null,
      idempotencyKey || null,
      userId
    ]
  );
  const payment = payRes.rows[0];

  if (normSource === 'POS_CASH_DRAWER' && resolvedShiftId) {
    await client.query(
      `INSERT INTO cash_drawer_movements (
         company_id, shift_id, movement_type, amount, source_type, source_id, reference_number, notes, recorded_by
       ) VALUES ($1, $2, 'EXPENSE_OUTFLOW', $3, 'EXPENSE_PAYMENT', $4, $5, $6, $7)`,
      [
        companyId,
        resolvedShiftId,
        toMoney(payAmt),
        payment.id,
        expense.expense_number,
        `Drawer expense: ${expense.description}`,
        userId
      ]
    );
  }

  const newPaid = round2(Number(expense.paid_amount || 0) + payAmt);
  const nextPayStatus = newPaid >= Number(expense.amount) - 0.001 ? 'PAID' : 'PARTIALLY_PAID';

  await client.query(
    `UPDATE expenses
     SET paid_amount = $1, payment_status = $2, updated_at = clock_timestamp()
     WHERE id = $3`,
    [toMoney(newPaid), nextPayStatus, expense.id]
  );

  await recordExpenseHistoryTx(client, {
    companyId,
    expenseId: expense.id,
    action: 'PAYMENT_POSTED',
    previousStatus: expense.payment_status,
    newStatus: nextPayStatus,
    actorId: userId,
    notes,
    changes: {
      paymentId: payment.id,
      amount: toMoney(payAmt),
      paymentMethod: normMethod,
      paymentSource: normSource,
      shiftId: resolvedShiftId
    }
  });

  await recordAuditEventTx(client, {
    companyId,
    userId,
    action: 'EXPENSE_PAYMENT_RECORDED',
    entityType: 'EXPENSE_PAYMENT',
    entityId: payment.id,
    newValues: {
      expenseId: expense.id,
      amount: toMoney(payAmt),
      paymentMethod: normMethod,
      paymentSource: normSource,
      shiftId: resolvedShiftId
    }
  });

  return { payment, idempotentReplay: false, nextPayStatus, resolvedShiftId };
}

// ============================================================================
// 3. EXPENSE LIFECYCLE (CREATE, APPROVE/REJECT, CORRECT, PAYMENTS, REVERSE)
// ============================================================================

async function createExpense(companyId, userId, roleCode, payload, idempotencyKey = null) {
  const {
    categoryId,
    subcategoryId = null,
    locationId = null,
    description,
    amount,
    incurredDate = null,
    vendorPayee = null,
    referenceNumber = null,
    notes = null,
    attachmentKey = null,
    attachmentName = null,
    saveAsDraft = false,
    submitForApproval = false,
    paymentAmount = null,
    paymentDate = null,
    paymentMethod = 'CASH',
    paymentSource = 'POS_CASH_DRAWER',
    shiftId = null
  } = payload || {};

  if (!categoryId || !description || !String(description).trim() || !amount || Number(amount) <= 0) {
    throw new ExpenseError('categoryId, description, and positive amount are required.', 'VALIDATION_ERROR', 400);
  }

  const normRole = String(roleCode || '').toUpperCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (idempotencyKey) {
      const dupPay = await client.query(
        'SELECT expense_id FROM expense_payments WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1',
        [companyId, idempotencyKey]
      );
      if (dupPay.rows.length > 0) {
        const existingExp = await client.query(
          'SELECT * FROM expenses WHERE id = $1 AND company_id = $2',
          [dupPay.rows[0].expense_id, companyId]
        );
        if (existingExp.rows.length > 0) {
          await client.query('ROLLBACK');
          return existingExp.rows[0];
        }
      }
    }

    const catRes = await client.query(
      'SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2',
      [categoryId, companyId]
    );
    if (catRes.rows.length === 0) {
      throw new ExpenseError('Expense category not found.', 'INVALID_CATEGORY', 404);
    }
    const cat = catRes.rows[0];
    if (!cat.is_active) {
      throw new ExpenseError('Selected expense category is inactive.', 'CATEGORY_INACTIVE', 400);
    }
    if (normRole === 'CASHIER' && !cat.cashier_allowed) {
      throw new ExpenseError('Cashiers are not authorized to record expenses in this category.', 'FORBIDDEN_CATEGORY', 403);
    }

    let subCat = null;
    if (subcategoryId) {
      const subRes = await client.query(
        'SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2',
        [subcategoryId, companyId]
      );
      if (subRes.rows.length === 0) {
        throw new ExpenseError('Expense subcategory not found.', 'INVALID_SUBCATEGORY', 404);
      }
      if (!subRes.rows[0].is_active) {
        throw new ExpenseError('Selected expense subcategory is inactive.', 'CATEGORY_INACTIVE', 400);
      }
      if (normRole === 'CASHIER' && !subRes.rows[0].cashier_allowed) {
        throw new ExpenseError('Cashiers are not authorized to record expenses in this subcategory.', 'FORBIDDEN_CATEGORY', 403);
      }
      subCat = subRes.rows[0];
    }

    const receiptRequired = Boolean(cat.requires_receipt || subCat?.requires_receipt);
    if (!saveAsDraft && receiptRequired && !attachmentKey) {
      throw new ExpenseError(
        'A receipt attachment is required for this expense category.',
        'RECEIPT_REQUIRED',
        400
      );
    }

    let approvalStatus = 'APPROVED';
    if (saveAsDraft) {
      approvalStatus = 'DRAFT';
    } else if (normRole === 'CASHIER') {
      const overLimit = cat.auto_approve_limit !== null && Number(amount) > Number(cat.auto_approve_limit);
      approvalStatus = (cat.requires_approval || overLimit || submitForApproval) ? 'PENDING_APPROVAL' : 'APPROVED';
    } else if (submitForApproval) {
      approvalStatus = 'PENDING_APPROVAL';
    }

    const expenseNumber = `EXP-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    const normPaymentMode = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'OTHER'].includes(String(paymentMethod || 'CASH').toUpperCase())
      ? String(paymentMethod || 'CASH').toUpperCase()
      : 'OTHER';

    const insRes = await client.query(
      `INSERT INTO expenses (
         company_id, location_id, expense_number,
         category_id, category_name_snapshot, subcategory_id, subcategory_name_snapshot, expense_class_snapshot,
         title, description, amount, paid_amount, expense_date, incurred_date, payment_mode, vendor_name, vendor_payee, reference_number, notes,
         attachment_key, attachment_name,
         approval_status, payment_status, created_by, recorded_by, approved_by, approved_at
       ) VALUES (
         $1, $2, $3,
         $4, $5, $6, $7, $8,
         LEFT($9, 160), $9, $10, 0.00,
         COALESCE($11::date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date),
         COALESCE($11::date, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date),
         $21, $12, $12, $13, $14,
         $15, $16,
         $17, 'UNPAID', $18, $18,
         $19, $20
       ) RETURNING *`,
      [
        companyId,
        locationId || null,
        expenseNumber,
        cat.id,
        cat.name,
        subCat ? subCat.id : null,
        subCat ? subCat.name : null,
        cat.expense_class,
        String(description).trim(),
        toMoney(amount),
        incurredDate || null,
        vendorPayee || null,
        referenceNumber || null,
        notes || null,
        attachmentKey ? path.basename(String(attachmentKey)) : null,
        attachmentName ? path.basename(String(attachmentName)) : null,
        approvalStatus,
        userId,
        approvalStatus === 'APPROVED' ? userId : null,
        approvalStatus === 'APPROVED' ? new Date() : null,
        normPaymentMode
      ]
    );
    const expense = insRes.rows[0];

    await recordExpenseHistoryTx(client, {
      companyId,
      expenseId: expense.id,
      action: 'CREATED',
      previousStatus: null,
      newStatus: approvalStatus,
      actorId: userId,
      changes: { expenseNumber, amount: expense.amount, category: cat.name }
    });

    let initialPayment = null;
    if (!saveAsDraft && paymentAmount && Number(paymentAmount) > 0) {
      const payRes = await recordExpensePaymentTx(client, {
        companyId,
        userId,
        expense,
        amount: paymentAmount,
        paymentDate: paymentDate || incurredDate || null,
        paymentMethod,
        paymentSource,
        shiftId,
        referenceNumber,
        notes,
        idempotencyKey
      });
      initialPayment = payRes.payment;
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'EXPENSE_CREATED',
      entityType: 'EXPENSE',
      entityId: expense.id,
      newValues: { expenseNumber, amount: expense.amount, approvalStatus, category: cat.name }
    });

    await client.query('COMMIT');

    const finalRes = await pool.query('SELECT * FROM expenses WHERE id = $1', [expense.id]);
    const created = { ...finalRes.rows[0], initialPayment };

    publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_CREATED', {
      expenseId: created.id,
      locationId: created.location_id,
      approvalStatus: created.approval_status,
      paymentStatus: created.payment_status,
      amount: created.amount,
      recordedBy: userId
    });
    if (initialPayment && initialPayment.payment_source === 'POS_CASH_DRAWER') {
      publishStaffDomainEvent(companyId, 'expense', 'CASH_DRAWER_UPDATED', {
        shiftId: initialPayment.shift_id,
        expenseId: created.id
      });
    }
    return created;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getExpenseDetail(companyId, expenseId, { recordedByFilter = null } = {}) {
  const eRes = await pool.query(
    `SELECT e.*, sl.name AS location_name, u.full_name AS recorded_by_name, au.full_name AS approved_by_name
     FROM expenses e
     LEFT JOIN stock_locations sl ON e.location_id = sl.id
     LEFT JOIN users u ON e.recorded_by = u.id
     LEFT JOIN users au ON e.approved_by = au.id
     WHERE e.id = $1 AND e.company_id = $2`,
    [expenseId, companyId]
  );
  if (eRes.rows.length === 0) {
    throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
  }
  const expense = eRes.rows[0];
  if (recordedByFilter && expense.recorded_by !== recordedByFilter) {
    throw new ExpenseError('Access denied to this expense record.', 'FORBIDDEN', 403);
  }

  const [payRes, histRes] = await Promise.all([
    pool.query(
      `SELECT ep.*, u.full_name AS recorded_by_name, ru.full_name AS reversed_by_name
       FROM expense_payments ep
       LEFT JOIN users u ON ep.recorded_by = u.id
       LEFT JOIN users ru ON ep.reversed_by = ru.id
       WHERE ep.company_id = $1 AND ep.expense_id = $2
       ORDER BY ep.created_at DESC`,
      [companyId, expenseId]
    ),
    pool.query(
      `SELECT eh.*, u.full_name AS actor_name
       FROM expense_history eh
       LEFT JOIN users u ON eh.actor_id = u.id
       WHERE eh.company_id = $1 AND eh.expense_id = $2
       ORDER BY eh.created_at DESC`,
      [companyId, expenseId]
    )
  ]);

  return {
    ...expense,
    payments: payRes.rows,
    history: histRes.rows
  };
}

async function reviewExpense(companyId, userId, expenseId, { decision, reason = null }) {
  if (!['APPROVED', 'REJECTED', 'CANCELLED'].includes(decision)) {
    throw new ExpenseError('Decision must be APPROVED, REJECTED, or CANCELLED.', 'VALIDATION_ERROR', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eRes = await client.query(
      'SELECT * FROM expenses WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [expenseId, companyId]
    );
    if (eRes.rows.length === 0) {
      throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
    }
    const exp = eRes.rows[0];

    if (decision === 'REJECTED' || decision === 'CANCELLED') {
      if (!reason || !String(reason).trim()) {
        throw new ExpenseError('A reason is required when rejecting or cancelling an expense.', 'REASON_REQUIRED', 400);
      }
    }

    const upRes = await client.query(
      `UPDATE expenses
       SET approval_status = $1::varchar,
           approved_by = CASE WHEN $1::text = 'APPROVED' THEN $2::uuid ELSE approved_by END,
           approved_at = CASE WHEN $1::text = 'APPROVED' THEN clock_timestamp() ELSE approved_at END,
           rejection_reason = CASE WHEN $1::text IN ('REJECTED', 'CANCELLED') THEN $3::text ELSE rejection_reason END,
           updated_at = clock_timestamp()
       WHERE id = $4::uuid
       RETURNING *`,
      [decision, userId, reason ? String(reason).trim() : null, expenseId]
    );

    await recordExpenseHistoryTx(client, {
      companyId,
      expenseId,
      action: decision,
      previousStatus: exp.approval_status,
      newStatus: decision,
      actorId: userId,
      reason: reason ? String(reason).trim() : null,
      changes: { paidAmountPreserved: exp.paid_amount }
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: `EXPENSE_${decision}`,
      entityType: 'EXPENSE',
      entityId: expenseId,
      newValues: { decision, reason: reason || null, paidAmountPreserved: exp.paid_amount }
    });

    await client.query('COMMIT');

    const eventType = decision === 'APPROVED' ? 'EXPENSE_APPROVED' : 'EXPENSE_REJECTED';
    publishStaffDomainEvent(companyId, 'expense', eventType, {
      expenseId,
      locationId: upRes.rows[0].location_id,
      approvalStatus: decision
    });
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function correctExpense(companyId, userId, roleCode, expenseId, payload) {
  const normRole = String(roleCode || '').toUpperCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eRes = await client.query(
      'SELECT * FROM expenses WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [expenseId, companyId]
    );
    if (eRes.rows.length === 0) {
      throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
    }
    const exp = eRes.rows[0];

    if (normRole === 'CASHIER' && exp.approval_status !== 'DRAFT') {
      throw new ExpenseError('Cashiers can only edit DRAFT expenses.', 'FORBIDDEN', 403);
    }
    if (exp.approval_status === 'APPROVED' && (!payload.correctionReason || !String(payload.correctionReason).trim())) {
      throw new ExpenseError('Correction reason is required to modify an approved expense.', 'REASON_REQUIRED', 400);
    }

    const newAmount = payload.amount !== undefined ? round2(payload.amount) : Number(exp.amount);
    if (newAmount <= 0) {
      throw new ExpenseError('Amount must be greater than zero.', 'VALIDATION_ERROR', 400);
    }
    if (newAmount < Number(exp.paid_amount || 0)) {
      throw new ExpenseError('Corrected amount cannot be less than already posted payments.', 'VALIDATION_ERROR', 400);
    }

    const nextPayStatus = Number(exp.paid_amount || 0) >= newAmount - 0.001
      ? 'PAID'
      : (Number(exp.paid_amount || 0) > 0 ? 'PARTIALLY_PAID' : 'UNPAID');

    const nextApprovalStatus = payload.submitFromDraft && exp.approval_status === 'DRAFT'
      ? (normRole === 'CASHIER' ? 'PENDING_APPROVAL' : 'APPROVED')
      : exp.approval_status;

    const upRes = await client.query(
      `UPDATE expenses
       SET description = COALESCE($1, description),
           amount = $2,
           payment_status = $3,
           approval_status = $4,
           vendor_payee = COALESCE($5, vendor_payee),
           notes = COALESCE($6, notes),
           correction_reason = COALESCE($7, correction_reason),
           updated_at = clock_timestamp()
       WHERE id = $8
       RETURNING *`,
      [
        payload.description || null,
        toMoney(newAmount),
        nextPayStatus,
        nextApprovalStatus,
        payload.vendorPayee || null,
        payload.notes || null,
        payload.correctionReason || null,
        expenseId
      ]
    );

    await recordExpenseHistoryTx(client, {
      companyId,
      expenseId,
      action: 'CORRECTED',
      previousStatus: exp.approval_status,
      newStatus: nextApprovalStatus,
      actorId: userId,
      reason: payload.correctionReason || null,
      changes: {
        oldAmount: exp.amount,
        newAmount: toMoney(newAmount),
        oldDescription: exp.description,
        newDescription: upRes.rows[0].description
      }
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'EXPENSE_CORRECTED',
      entityType: 'EXPENSE',
      entityId: expenseId,
      oldValues: { amount: exp.amount, description: exp.description },
      newValues: { amount: toMoney(newAmount), description: upRes.rows[0].description, reason: payload.correctionReason }
    });

    await client.query('COMMIT');

    publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_CORRECTED', {
      expenseId,
      locationId: upRes.rows[0].location_id
    });
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function recordExpensePayment(companyId, userId, expenseId, payload, idempotencyKey = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eRes = await client.query(
      'SELECT * FROM expenses WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [expenseId, companyId]
    );
    if (eRes.rows.length === 0) {
      throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
    }
    const res = await recordExpensePaymentTx(client, {
      companyId,
      userId,
      expense: eRes.rows[0],
      amount: payload.amount,
      paymentDate: payload.paymentDate || null,
      paymentMethod: payload.paymentMethod || 'CASH',
      paymentSource: payload.paymentSource || 'POS_CASH_DRAWER',
      shiftId: payload.shiftId || null,
      referenceNumber: payload.referenceNumber || null,
      notes: payload.notes || null,
      idempotencyKey: idempotencyKey || payload.idempotencyKey || null
    });
    await client.query('COMMIT');

    if (!res.idempotentReplay) {
      publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_PAYMENT_RECORDED', {
        expenseId,
        paymentId: res.payment.id,
        paymentStatus: res.nextPayStatus
      });
      if (res.resolvedShiftId) {
        publishStaffDomainEvent(companyId, 'expense', 'CASH_DRAWER_UPDATED', {
          shiftId: res.resolvedShiftId,
          expenseId
        });
      }
    }
    return res;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function reverseExpensePayment(companyId, userId, paymentId, { reason }) {
  if (!reason || !String(reason).trim()) {
    throw new ExpenseError('Reversal reason is required.', 'REASON_REQUIRED', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query(
      'SELECT * FROM expense_payments WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [paymentId, companyId]
    );
    if (pRes.rows.length === 0) {
      throw new ExpenseError('Expense payment not found.', 'NOT_FOUND', 404);
    }
    const pay = pRes.rows[0];
    if (pay.status === 'REVERSED') {
      throw new ExpenseError('This payment has already been reversed.', 'ALREADY_REVERSED', 409);
    }

    const eRes = await client.query('SELECT * FROM expenses WHERE id = $1 FOR UPDATE', [pay.expense_id]);
    const exp = eRes.rows[0];

    await client.query(
      `UPDATE expense_payments
       SET status = 'REVERSED', reversed_by = $1, reversed_at = clock_timestamp(), reversal_reason = $2
       WHERE id = $3`,
      [userId, reason.trim(), paymentId]
    );

    if (pay.payment_source === 'POS_CASH_DRAWER' && pay.shift_id) {
      await client.query(
        `INSERT INTO cash_drawer_movements (
           company_id, shift_id, movement_type, amount, source_type, source_id, reference_number, notes, recorded_by
         ) VALUES ($1, $2, 'EXPENSE_REVERSAL_INFLOW', $3, 'EXPENSE_REVERSAL', $4, $5, $6, $7)`,
        [companyId, pay.shift_id, pay.amount, paymentId, exp.expense_number, `Reversal: ${reason}`, userId]
      );
    }

    const newPaid = Math.max(round2(Number(exp.paid_amount) - Number(pay.amount)), 0);
    const nextPayStatus = newPaid >= Number(exp.amount) - 0.001
      ? 'PAID'
      : (newPaid > 0 ? 'PARTIALLY_PAID' : 'UNPAID');

    await client.query(
      'UPDATE expenses SET paid_amount = $1, payment_status = $2, updated_at = clock_timestamp() WHERE id = $3',
      [toMoney(newPaid), nextPayStatus, exp.id]
    );

    await recordExpenseHistoryTx(client, {
      companyId,
      expenseId: exp.id,
      action: 'PAYMENT_REVERSED',
      previousStatus: exp.payment_status,
      newStatus: nextPayStatus,
      actorId: userId,
      reason: reason.trim(),
      changes: { paymentId, amount: pay.amount }
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'EXPENSE_PAYMENT_REVERSED',
      entityType: 'EXPENSE_PAYMENT',
      entityId: paymentId,
      newValues: { expenseId: exp.id, amount: pay.amount, reason }
    });

    await client.query('COMMIT');

    publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_PAYMENT_REVERSED', {
      expenseId: exp.id,
      paymentId,
      paymentStatus: nextPayStatus
    });
    if (pay.payment_source === 'POS_CASH_DRAWER' && pay.shift_id) {
      publishStaffDomainEvent(companyId, 'expense', 'CASH_DRAWER_UPDATED', {
        shiftId: pay.shift_id,
        expenseId: exp.id
      });
    }
    return { reversed: true, paymentId, newPaidAmount: toMoney(newPaid), paymentStatus: nextPayStatus };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 4. RECURRING SCHEDULES
// ============================================================================

async function listRecurringSchedules(companyId) {
  const res = await pool.query(
    `SELECT rs.*, ec.name AS category_name, sl.name AS location_name
     FROM recurring_expense_schedules rs
     JOIN expense_categories ec ON rs.category_id = ec.id
     LEFT JOIN stock_locations sl ON rs.location_id = sl.id
     WHERE rs.company_id = $1
     ORDER BY rs.next_due_date ASC`,
    [companyId]
  );
  return res.rows;
}

async function createRecurringSchedule(companyId, userId, payload) {
  const {
    categoryId,
    subcategoryId,
    locationId,
    title,
    description,
    vendorPayee,
    expectedAmount,
    frequency = 'MONTHLY',
    nextDueDate,
    reminderDaysBefore = 3
  } = payload || {};
  if (!categoryId || !title || !expectedAmount || !nextDueDate) {
    throw new ExpenseError('categoryId, title, expectedAmount, and nextDueDate are required.', 'VALIDATION_ERROR', 400);
  }
  const res = await pool.query(
    `INSERT INTO recurring_expense_schedules (
       company_id, location_id, category_id, subcategory_id, title, description, vendor_payee,
       expected_amount, frequency, next_due_date, reminder_days_before, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11, $12)
     RETURNING *`,
    [
      companyId,
      locationId || null,
      categoryId,
      subcategoryId || null,
      title.trim(),
      description || title.trim(),
      vendorPayee || null,
      toMoney(expectedAmount),
      frequency,
      nextDueDate,
      Number(reminderDaysBefore || 3),
      userId
    ]
  );
  return res.rows[0];
}

async function updateRecurringSchedule(companyId, scheduleId, payload) {
  const cur = await pool.query(
    'SELECT * FROM recurring_expense_schedules WHERE id = $1 AND company_id = $2',
    [scheduleId, companyId]
  );
  if (cur.rows.length === 0) {
    throw new ExpenseError('Recurring schedule not found.', 'NOT_FOUND', 404);
  }
  const s = cur.rows[0];
  const res = await pool.query(
    `UPDATE recurring_expense_schedules
     SET title = $1,
         expected_amount = $2,
         frequency = $3,
         next_due_date = $4::date,
         is_active = $5,
         updated_at = clock_timestamp()
     WHERE id = $6 AND company_id = $7
     RETURNING *`,
    [
      payload.title !== undefined ? String(payload.title).trim() : s.title,
      payload.expectedAmount !== undefined ? toMoney(payload.expectedAmount) : s.expected_amount,
      payload.frequency !== undefined ? payload.frequency : s.frequency,
      payload.nextDueDate !== undefined ? payload.nextDueDate : s.next_due_date,
      payload.isActive !== undefined ? Boolean(payload.isActive) : s.is_active,
      scheduleId,
      companyId
    ]
  );
  return res.rows[0];
}

function advanceDateByFrequency(dateVal, frequency) {
  const isoDate = dateVal instanceof Date
    ? `${dateVal.getFullYear()}-${String(dateVal.getMonth() + 1).padStart(2, '0')}-${String(dateVal.getDate()).padStart(2, '0')}`
    : String(dateVal).slice(0, 10);
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (frequency === 'DAILY') d.setUTCDate(d.getUTCDate() + 1);
  else if (frequency === 'WEEKLY') d.setUTCDate(d.getUTCDate() + 7);
  else if (frequency === 'MONTHLY') d.setUTCMonth(d.getUTCMonth() + 1);
  else if (frequency === 'QUARTERLY') d.setUTCMonth(d.getUTCMonth() + 3);
  else if (frequency === 'YEARLY') d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

async function generateDueRecurringDrafts(companyId, userId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dueRes = await client.query(
      `SELECT rs.*, ec.name AS category_name, ec.expense_class
       FROM recurring_expense_schedules rs
       JOIN expense_categories ec ON rs.category_id = ec.id
       WHERE rs.company_id = $1 AND rs.is_active = TRUE AND rs.next_due_date <= CURRENT_DATE
       FOR UPDATE OF rs`,
      [companyId]
    );

    const created = [];
    for (const rs of dueRes.rows) {
      const periodKey = rs.next_due_date instanceof Date
        ? `${rs.next_due_date.getFullYear()}-${String(rs.next_due_date.getMonth() + 1).padStart(2, '0')}-${String(rs.next_due_date.getDate()).padStart(2, '0')}`
        : String(rs.next_due_date).slice(0, 10);
      const expenseNumber = `REC-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

      const ins = await client.query(
        `INSERT INTO expenses (
           company_id, location_id, expense_number,
           category_id, category_name_snapshot, expense_class_snapshot,
           title, description, amount, paid_amount, expense_date, incurred_date, payment_mode, vendor_name, vendor_payee,
           approval_status, payment_status, recurring_schedule_id, recurrence_period_key, created_by, recorded_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6, LEFT($7, 160), $7, $8, 0.00, $9::date, $9::date, 'OTHER', $10, $10,
           'PENDING_APPROVAL', 'UNPAID', $11, $12, $13, $13
         )
         ON CONFLICT (company_id, recurring_schedule_id, recurrence_period_key)
         WHERE recurring_schedule_id IS NOT NULL AND recurrence_period_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          companyId,
          rs.location_id,
          expenseNumber,
          rs.category_id,
          rs.category_name,
          rs.expense_class,
          rs.description || rs.title,
          rs.expected_amount,
          rs.next_due_date,
          rs.vendor_payee,
          rs.id,
          periodKey,
          userId
        ]
      );

      if (ins.rows.length > 0) {
        await recordExpenseHistoryTx(client, {
          companyId,
          expenseId: ins.rows[0].id,
          action: 'CREATED',
          previousStatus: null,
          newStatus: 'PENDING_APPROVAL',
          actorId: userId,
          changes: { recurringScheduleId: rs.id, periodKey }
        });
        created.push(ins.rows[0]);
      }

      const nextDue = advanceDateByFrequency(periodKey, rs.frequency);
      await client.query(
        `UPDATE recurring_expense_schedules
         SET next_due_date = $1::date, last_generated_period = $2, updated_at = clock_timestamp()
         WHERE id = $3`,
        [nextDue, periodKey, rs.id]
      );
    }

    await client.query('COMMIT');

    if (created.length > 0) {
      publishStaffDomainEvent(companyId, 'expense', 'EXPENSE_CREATED', {
        count: created.length,
        source: 'recurring'
      });
    }
    return created;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 5. SECURE PRIVATE EXPENSE ATTACHMENTS
// ============================================================================

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const ALLOWED_ATTACHMENT_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.pdf', '.txt', '.bin']);

function validateAttachment(fileBuffer, originalName) {
  if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
    throw new ExpenseError('Attachment file cannot be empty.', 'FILE_REQUIRED', 400);
  }
  if (fileBuffer.length > MAX_ATTACHMENT_BYTES) {
    throw new ExpenseError('Attachment exceeds 5 MB limit.', 'FILE_TOO_LARGE', 400);
  }
  const ext = (path.extname(originalName || '') || '.bin').toLowerCase().slice(0, 10);
  if (!ALLOWED_ATTACHMENT_EXTS.has(ext)) {
    throw new ExpenseError('Unsupported attachment file type.', 'UNSUPPORTED_FILE_TYPE', 415);
  }
  return ext;
}

async function uploadTempExpenseAttachment(companyId, fileBuffer, originalName) {
  const ext = validateAttachment(fileBuffer, originalName);
  const safeKey = `draft-${crypto.randomUUID()}${ext}`;
  await savePrivateAttachment({
    buffer: fileBuffer,
    companyId,
    fileName: safeKey,
    localRoot: ATTACHMENTS_ROOT
  });
  return {
    attachmentKey: safeKey,
    attachmentName: path.basename(originalName || 'receipt')
  };
}

async function saveExpenseAttachment(companyId, userId, expenseId, fileBuffer, originalName) {
  const ext = validateAttachment(fileBuffer, originalName);
  const eRes = await pool.query('SELECT id FROM expenses WHERE id = $1 AND company_id = $2', [expenseId, companyId]);
  if (eRes.rows.length === 0) {
    throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
  }
  const safeKey = `${expenseId}-${crypto.randomUUID()}${ext}`;
  await savePrivateAttachment({
    buffer: fileBuffer,
    companyId,
    fileName: safeKey,
    localRoot: ATTACHMENTS_ROOT
  });

  const res = await pool.query(
    `UPDATE expenses
     SET attachment_key = $1, attachment_name = $2, updated_at = clock_timestamp()
     WHERE id = $3 AND company_id = $4
     RETURNING id, attachment_key, attachment_name`,
    [safeKey, path.basename(originalName || 'receipt'), expenseId, companyId]
  );
  return res.rows[0];
}

async function getExpenseAttachmentContent(companyId, expenseId) {
  const res = await pool.query(
    'SELECT attachment_key, attachment_name FROM expenses WHERE id = $1 AND company_id = $2',
    [expenseId, companyId]
  );
  if (res.rows.length === 0 || !res.rows[0].attachment_key) {
    throw new ExpenseError('Attachment not found.', 'NOT_FOUND', 404);
  }
  const safeKey = path.basename(res.rows[0].attachment_key);
  const obj = await readPrivateAttachment({
    companyId,
    fileName: safeKey,
    localRoot: ATTACHMENTS_ROOT
  });
  if (!obj) {
    throw new ExpenseError('Attachment file missing on storage.', 'NOT_FOUND', 404);
  }
  return {
    buffer: obj.buffer,
    contentType: obj.contentType || 'application/octet-stream',
    fileName: res.rows[0].attachment_name || safeKey
  };
}

async function getExpenseAttachmentPath(companyId, expenseId) {
  const res = await pool.query(
    'SELECT attachment_key, attachment_name FROM expenses WHERE id = $1 AND company_id = $2',
    [expenseId, companyId]
  );
  if (res.rows.length === 0 || !res.rows[0].attachment_key) {
    throw new ExpenseError('Attachment not found.', 'NOT_FOUND', 404);
  }
  const safeKey = path.basename(res.rows[0].attachment_key);
  const fullPath = path.join(ATTACHMENTS_ROOT, companyId, safeKey);
  if (!fs.existsSync(fullPath)) {
    throw new ExpenseError('Attachment file missing on storage.', 'NOT_FOUND', 404);
  }
  return { fullPath, fileName: res.rows[0].attachment_name || safeKey };
}

// ============================================================================
// 6. EXPENSE DASHBOARD, REPORTS & CASH DRAWER MOVEMENTS
// ============================================================================

async function getExpenseDashboardAndReport(companyId, filters = {}) {
  const {
    preset = 'month',
    dateFrom,
    dateTo,
    categoryId,
    locationId,
    paymentMethod,
    recordedBy,
    approvalStatus,
    paymentStatus,
    search
  } = filters || {};

  const conditions = ['e.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (dateFrom) {
    conditions.push(`e.incurred_date >= $${idx++}::date`);
    params.push(dateFrom);
  } else if (preset === 'today') {
    conditions.push('e.incurred_date = CURRENT_DATE');
  } else if (preset === 'yesterday') {
    conditions.push("e.incurred_date = CURRENT_DATE - INTERVAL '1 day'");
  } else if (preset === 'week') {
    conditions.push("e.incurred_date >= DATE_TRUNC('week', CURRENT_DATE)");
  } else if (preset === 'month') {
    conditions.push("e.incurred_date >= DATE_TRUNC('month', CURRENT_DATE)");
  } else if (preset === 'year') {
    conditions.push("e.incurred_date >= DATE_TRUNC('year', CURRENT_DATE)");
  }

  if (dateTo) {
    conditions.push(`e.incurred_date <= $${idx++}::date`);
    params.push(dateTo);
  }
  if (categoryId) {
    conditions.push(`e.category_id = $${idx++}`);
    params.push(categoryId);
  }
  if (locationId) {
    conditions.push(`e.location_id = $${idx++}`);
    params.push(locationId);
  }
  if (recordedBy) {
    conditions.push(`e.recorded_by = $${idx++}`);
    params.push(recordedBy);
  }
  if (approvalStatus) {
    conditions.push(`e.approval_status = $${idx++}`);
    params.push(approvalStatus);
  }
  if (paymentStatus) {
    conditions.push(`e.payment_status = $${idx++}`);
    params.push(paymentStatus);
  }
  if (paymentMethod) {
    conditions.push(`EXISTS (SELECT 1 FROM expense_payments ep WHERE ep.expense_id = e.id AND ep.status = 'POSTED' AND ep.payment_method = $${idx++})`);
    params.push(paymentMethod);
  }
  if (search) {
    conditions.push(`(e.description ILIKE $${idx} OR e.expense_number ILIKE $${idx} OR COALESCE(e.vendor_payee, '') ILIKE $${idx})`);
    params.push(`%${search}%`);
    idx++;
  }

  const [listRes, summaryRes, byCatRes, byMethodRes, byOutletRes, byEmpRes, supplierOutflowRes, recurringDueRes] = await Promise.all([
    pool.query(
      `SELECT e.*, sl.name AS location_name, u.full_name AS recorded_by_name, au.full_name AS approved_by_name
       FROM expenses e
       LEFT JOIN stock_locations sl ON e.location_id = sl.id
       LEFT JOIN users u ON e.recorded_by = u.id
       LEFT JOIN users au ON e.approved_by = au.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY e.incurred_date DESC, e.created_at DESC
       LIMIT 200`,
      params
    ),
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' AND incurred_date = CURRENT_DATE THEN amount ELSE 0 END), 0) AS today_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' AND incurred_date >= DATE_TRUNC('week', CURRENT_DATE) THEN amount ELSE 0 END), 0) AS week_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' AND incurred_date >= DATE_TRUNC('month', CURRENT_DATE) THEN amount ELSE 0 END), 0) AS month_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' THEN paid_amount ELSE 0 END), 0) AS total_paid_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' THEN GREATEST(amount - paid_amount, 0) ELSE 0 END), 0) AS outstanding_liability,
         COUNT(*) FILTER (WHERE approval_status = 'PENDING_APPROVAL')::int AS pending_approval_count
       FROM expenses
       WHERE company_id = $1`,
      [companyId]
    ),
    pool.query(
      `SELECT e.category_id, e.category_name_snapshot AS category_name, SUM(e.amount) AS total_amount, COUNT(*)::int AS count
       FROM expenses e
       WHERE ${conditions.join(' AND ')} AND e.approval_status = 'APPROVED'
       GROUP BY e.category_id, e.category_name_snapshot
       ORDER BY total_amount DESC`,
      params
    ),
    pool.query(
      `SELECT ep.payment_method, ep.payment_source, SUM(ep.amount) AS total_paid, COUNT(*)::int AS count
       FROM expense_payments ep
       JOIN expenses e ON ep.expense_id = e.id
       WHERE ${conditions.join(' AND ')} AND ep.status = 'POSTED'
       GROUP BY ep.payment_method, ep.payment_source
       ORDER BY total_paid DESC`,
      params
    ),
    pool.query(
      `SELECT COALESCE(sl.name, 'Company-Wide (Shared)') AS outlet_name, SUM(e.amount) AS total_amount, COUNT(*)::int AS count
       FROM expenses e
       LEFT JOIN stock_locations sl ON e.location_id = sl.id
       WHERE ${conditions.join(' AND ')} AND e.approval_status = 'APPROVED'
       GROUP BY sl.name
       ORDER BY total_amount DESC`,
      params
    ),
    pool.query(
      `SELECT u.id AS employee_id, COALESCE(u.full_name, 'Staff') AS employee_name, SUM(e.amount) AS total_amount, COUNT(*)::int AS count
       FROM expenses e
       LEFT JOIN users u ON e.recorded_by = u.id
       WHERE ${conditions.join(' AND ')} AND e.approval_status = 'APPROVED'
       GROUP BY u.id, u.full_name
       ORDER BY total_amount DESC`,
      params
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS supplier_payments_total
       FROM supplier_payments
       WHERE company_id = $1 AND payment_date >= DATE_TRUNC('month', CURRENT_DATE)`,
      [companyId]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS due_count
       FROM recurring_expense_schedules
       WHERE company_id = $1 AND is_active = TRUE AND next_due_date <= CURRENT_DATE + COALESCE(reminder_days_before, 3)`,
      [companyId]
    )
  ]);

  const sum = summaryRes.rows[0] || {};
  return {
    summary: {
      todayApprovedTotal: toMoney(sum.today_approved),
      weekApprovedTotal: toMoney(sum.week_approved),
      monthApprovedTotal: toMoney(sum.month_approved),
      totalPaidApproved: toMoney(sum.total_paid_approved),
      outstandingLiability: toMoney(sum.outstanding_liability),
      pendingApprovalCount: sum.pending_approval_count || 0,
      supplierPaymentsMonthTotal: toMoney(supplierOutflowRes.rows[0]?.supplier_payments_total || 0),
      recurringDueCount: recurringDueRes.rows[0]?.due_count || 0
    },
    byCategory: byCatRes.rows,
    byPaymentMethod: byMethodRes.rows,
    byOutlet: byOutletRes.rows,
    byEmployee: byEmpRes.rows,
    expenses: listRes.rows
  };
}

module.exports = {
  ExpenseError,
  listExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  seedStarterExpenseCategories,
  createExpense,
  getExpenseDetail,
  reviewExpense,
  correctExpense,
  recordExpensePayment,
  reverseExpensePayment,
  listRecurringSchedules,
  createRecurringSchedule,
  updateRecurringSchedule,
  generateDueRecurringDrafts,
  uploadTempExpenseAttachment,
  saveExpenseAttachment,
  getExpenseAttachmentContent,
  getExpenseAttachmentPath,
  getExpenseDashboardAndReport
};
