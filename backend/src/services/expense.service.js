/**
 * HealthyCafe Cloud POS - Expenses & Expense Types Service
 * Tenant-scoped management of custom expense categories and business expense entries.
 */

const { pool } = require('../config/database');
const { recordAuditEventTx } = require('./audit.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const VALID_PAYMENT_MODES = new Set(['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'OTHER']);

const DEFAULT_EXPENSE_CATEGORIES = [
  { name: 'Raw Materials & Ingredients', description: 'Milk, coffee beans, produce, groceries, and kitchen supplies' },
  { name: 'Rent & Utilities', description: 'Shop rent, electricity, water, gas, and internet bills' },
  { name: 'Staff & Wages', description: 'Staff salaries, daily wages, overtime, and welfare' },
  { name: 'Packaging & Supplies', description: 'Takeaway boxes, cups, napkins, bags, and cleaning supplies' },
  { name: 'Maintenance & Repairs', description: 'Equipment servicing, plumbing, electrical, and POS hardware' },
  { name: 'Marketing & Promotions', description: 'Local ads, printing, influencer promos, and events' },
  { name: 'Miscellaneous', description: 'Other day-to-day operational expenses' }
];

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function assertUuid(id, label = 'ID') {
  if (!id || !UUID_REGEX.test(String(id))) {
    throw createHttpError(`Invalid ${label} format.`, 400);
  }
}

async function ensureDefaultCategories(companyId, userId, client) {
  const existing = await client.query(
    'SELECT 1 FROM expense_categories WHERE company_id = $1 LIMIT 1',
    [companyId]
  );
  if (existing.rowCount > 0) return;

  for (const cat of DEFAULT_EXPENSE_CATEGORIES) {
    await client.query(
      `INSERT INTO expense_categories (company_id, name, description, is_active, created_by)
       VALUES ($1, $2, $3, TRUE, $4)
       ON CONFLICT (company_id, LOWER(name)) DO NOTHING`,
      [companyId, cat.name, cat.description, userId || null]
    );
  }
}

function mapCategoryRow(row) {
  return {
    id: row.id,
    company_id: row.company_id,
    name: row.name,
    description: row.description || '',
    is_active: Boolean(row.is_active),
    expense_count: Number(row.expense_count || 0),
    total_amount: Number(row.total_amount || 0).toFixed(2),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function mapExpenseRow(row) {
  return {
    id: row.id,
    company_id: row.company_id,
    brand_id: row.brand_id || null,
    brand_name: row.brand_name || null,
    category_id: row.category_id,
    category_name: row.category_name || '',
    title: row.title,
    amount: Number(row.amount).toFixed(2),
    expense_date: row.expense_date instanceof Date
      ? row.expense_date.toISOString().slice(0, 10)
      : String(row.expense_date).slice(0, 10),
    payment_mode: row.payment_mode,
    vendor_name: row.vendor_name || '',
    reference_number: row.reference_number || '',
    notes: row.notes || '',
    created_by: row.created_by || null,
    created_by_name: row.created_by_name || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function listExpenseCategories(companyId, { includeInactive = false, userId = null } = {}, dbPool = pool) {
  await ensureDefaultCategories(companyId, userId, dbPool);

  const whereClause = includeInactive
    ? 'ec.company_id = $1'
    : 'ec.company_id = $1 AND ec.is_active = TRUE';

  const res = await dbPool.query(
    `SELECT
       ec.*,
       COUNT(e.id)::int AS expense_count,
       COALESCE(SUM(e.amount), 0)::numeric(12,2) AS total_amount
     FROM expense_categories ec
     LEFT JOIN expenses e ON e.category_id = ec.id AND e.company_id = ec.company_id
     WHERE ${whereClause}
     GROUP BY ec.id
     ORDER BY ec.is_active DESC, LOWER(ec.name) ASC`,
    [companyId]
  );

  return res.rows.map(mapCategoryRow);
}

async function createExpenseCategory(companyId, payload = {}, actor = {}, dbPool = pool) {
  const name = String(payload.name || '').trim();
  const description = payload.description !== undefined ? String(payload.description || '').trim() : '';

  if (!name) throw createHttpError('Expense type name is required.', 400);
  if (name.length > 100) throw createHttpError('Expense type name must be 100 characters or fewer.', 400);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const dup = await client.query(
      'SELECT id FROM expense_categories WHERE company_id = $1 AND LOWER(name) = LOWER($2)',
      [companyId, name]
    );
    if (dup.rowCount > 0) {
      throw createHttpError(`Expense type "${name}" already exists.`, 409);
    }

    const res = await client.query(
      `INSERT INTO expense_categories (company_id, name, description, is_active, created_by)
       VALUES ($1, $2, $3, TRUE, $4)
       RETURNING *`,
      [companyId, name, description || null, actor.userId || null]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actor.userId || null,
      action: 'EXPENSE_CATEGORY_CREATED',
      entityType: 'expense_category',
      entityId: res.rows[0].id,
      details: { name }
    });

    await client.query('COMMIT');
    return mapCategoryRow(res.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateExpenseCategory(companyId, categoryId, payload = {}, actor = {}, dbPool = pool) {
  assertUuid(categoryId, 'expense category ID');
  const name = String(payload.name || '').trim();
  const description = payload.description !== undefined ? String(payload.description || '').trim() : '';

  if (!name) throw createHttpError('Expense type name is required.', 400);
  if (name.length > 100) throw createHttpError('Expense type name must be 100 characters or fewer.', 400);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      'SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2',
      [categoryId, companyId]
    );
    if (existing.rowCount === 0) {
      throw createHttpError('Expense type not found.', 404);
    }

    const dup = await client.query(
      'SELECT id FROM expense_categories WHERE company_id = $1 AND LOWER(name) = LOWER($2) AND id <> $3',
      [companyId, name, categoryId]
    );
    if (dup.rowCount > 0) {
      throw createHttpError(`Expense type "${name}" already exists.`, 409);
    }

    const res = await client.query(
      `UPDATE expense_categories
       SET name = $1, description = $2, updated_at = NOW()
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [name, description || null, categoryId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actor.userId || null,
      action: 'EXPENSE_CATEGORY_UPDATED',
      entityType: 'expense_category',
      entityId: categoryId,
      details: { name }
    });

    await client.query('COMMIT');
    return mapCategoryRow(res.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateExpenseCategoryStatus(companyId, categoryId, isActive, actor = {}, dbPool = pool) {
  assertUuid(categoryId, 'expense category ID');
  const nextActive = Boolean(isActive);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const res = await client.query(
      `UPDATE expense_categories
       SET is_active = $1, updated_at = NOW()
       WHERE id = $2 AND company_id = $3
       RETURNING *`,
      [nextActive, categoryId, companyId]
    );
    if (res.rowCount === 0) {
      throw createHttpError('Expense type not found.', 404);
    }

    await recordAuditEventTx(client, {
      companyId,
      userId: actor.userId || null,
      action: nextActive ? 'EXPENSE_CATEGORY_ACTIVATED' : 'EXPENSE_CATEGORY_DEACTIVATED',
      entityType: 'expense_category',
      entityId: categoryId,
      details: { name: res.rows[0].name, is_active: nextActive }
    });

    await client.query('COMMIT');
    return mapCategoryRow(res.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function normalizeExpensePayload(payload = {}) {
  const categoryId = payload.category_id || payload.categoryId;
  assertUuid(categoryId, 'expense type');

  const title = String(payload.title || '').trim();
  if (!title) throw createHttpError('Expense title / description is required.', 400);
  if (title.length > 160) throw createHttpError('Expense title must be 160 characters or fewer.', 400);

  const rawAmount = Number(payload.amount);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
    throw createHttpError('Expense amount must be greater than 0.', 400);
  }
  const amount = Number(rawAmount.toFixed(2));

  const rawDate = payload.expense_date || payload.expenseDate || new Date().toISOString().slice(0, 10);
  const expenseDate = String(rawDate).trim().slice(0, 10);
  if (!DATE_REGEX.test(expenseDate)) {
    throw createHttpError('Expense date must be in YYYY-MM-DD format.', 400);
  }

  const paymentMode = String(payload.payment_mode || payload.paymentMode || 'CASH').trim().toUpperCase();
  if (!VALID_PAYMENT_MODES.has(paymentMode)) {
    throw createHttpError('Invalid payment mode.', 400);
  }

  const brandId = payload.brand_id || payload.brandId || null;
  if (brandId) assertUuid(brandId, 'brand ID');

  const vendorName = payload.vendor_name !== undefined
    ? String(payload.vendor_name || '').trim()
    : (payload.vendorName !== undefined ? String(payload.vendorName || '').trim() : '');
  const referenceNumber = payload.reference_number !== undefined
    ? String(payload.reference_number || '').trim()
    : (payload.referenceNumber !== undefined ? String(payload.referenceNumber || '').trim() : '');
  const notes = payload.notes !== undefined ? String(payload.notes || '').trim() : '';

  return {
    categoryId,
    brandId: brandId || null,
    title,
    amount,
    expenseDate,
    paymentMode,
    vendorName: vendorName ? vendorName.slice(0, 150) : null,
    referenceNumber: referenceNumber ? referenceNumber.slice(0, 100) : null,
    notes: notes || null
  };
}

async function listExpenses(companyId, filters = {}, dbPool = pool) {
  const params = [companyId];
  const conditions = ['e.company_id = $1'];

  if (filters.startDate && DATE_REGEX.test(String(filters.startDate))) {
    params.push(String(filters.startDate));
    conditions.push(`e.expense_date >= $${params.length}`);
  }
  if (filters.endDate && DATE_REGEX.test(String(filters.endDate))) {
    params.push(String(filters.endDate));
    conditions.push(`e.expense_date <= $${params.length}`);
  }
  if (filters.categoryId && UUID_REGEX.test(String(filters.categoryId))) {
    params.push(String(filters.categoryId));
    conditions.push(`e.category_id = $${params.length}`);
  }
  if (filters.brandId && UUID_REGEX.test(String(filters.brandId))) {
    params.push(String(filters.brandId));
    conditions.push(`e.brand_id = $${params.length}`);
  }
  if (filters.paymentMode && VALID_PAYMENT_MODES.has(String(filters.paymentMode).toUpperCase())) {
    params.push(String(filters.paymentMode).toUpperCase());
    conditions.push(`e.payment_mode = $${params.length}`);
  }
  if (filters.search && String(filters.search).trim()) {
    params.push(`%${String(filters.search).trim()}%`);
    const idx = params.length;
    conditions.push(`(e.title ILIKE $${idx} OR COALESCE(e.vendor_name, '') ILIKE $${idx} OR COALESCE(e.reference_number, '') ILIKE $${idx} OR ec.name ILIKE $${idx})`);
  }

  const whereSql = conditions.join(' AND ');

  const rowsRes = await dbPool.query(
    `SELECT
       e.*,
       ec.name AS category_name,
       b.name AS brand_name,
       u.full_name AS created_by_name
     FROM expenses e
     JOIN expense_categories ec ON ec.id = e.category_id
     LEFT JOIN brands b ON b.id = e.brand_id
     LEFT JOIN users u ON u.id = e.created_by
     WHERE ${whereSql}
     ORDER BY e.expense_date DESC, e.created_at DESC
     LIMIT 500`,
    params
  );

  const items = rowsRes.rows.map(mapExpenseRow);
  let totalAmount = 0;
  let cashAmount = 0;
  let digitalAmount = 0;
  const byCategory = new Map();

  for (const item of items) {
    const amt = Number(item.amount || 0);
    totalAmount += amt;
    if (item.payment_mode === 'CASH') cashAmount += amt;
    else digitalAmount += amt;
    byCategory.set(item.category_name, (byCategory.get(item.category_name) || 0) + amt);
  }

  let topCategory = null;
  let topCategoryAmount = 0;
  for (const [name, amt] of byCategory.entries()) {
    if (amt > topCategoryAmount) {
      topCategory = name;
      topCategoryAmount = amt;
    }
  }

  return {
    items,
    summary: {
      total_amount: totalAmount.toFixed(2),
      count: items.length,
      cash_amount: cashAmount.toFixed(2),
      digital_amount: digitalAmount.toFixed(2),
      top_category: topCategory,
      top_category_amount: topCategoryAmount.toFixed(2)
    }
  };
}

async function createExpense(companyId, payload = {}, actor = {}, dbPool = pool) {
  const data = normalizeExpensePayload(payload);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const catCheck = await client.query(
      'SELECT id, name, is_active FROM expense_categories WHERE id = $1 AND company_id = $2',
      [data.categoryId, companyId]
    );
    if (catCheck.rowCount === 0) {
      throw createHttpError('Selected expense type does not exist.', 404);
    }

    if (data.brandId) {
      const brandCheck = await client.query(
        'SELECT id FROM brands WHERE id = $1 AND company_id = $2',
        [data.brandId, companyId]
      );
      if (brandCheck.rowCount === 0) {
        throw createHttpError('Selected brand does not belong to your company.', 400);
      }
    }

    const insertRes = await client.query(
      `INSERT INTO expenses (
         company_id, brand_id, category_id, title, amount, expense_date,
         payment_mode, vendor_name, reference_number, notes, created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
       RETURNING id`,
      [
        companyId,
        data.brandId,
        data.categoryId,
        data.title,
        data.amount,
        data.expenseDate,
        data.paymentMode,
        data.vendorName,
        data.referenceNumber,
        data.notes,
        actor.userId || null
      ]
    );

    const createdId = insertRes.rows[0].id;
    await recordAuditEventTx(client, {
      companyId,
      userId: actor.userId || null,
      action: 'EXPENSE_CREATED',
      entityType: 'expense',
      entityId: createdId,
      details: {
        title: data.title,
        amount: data.amount,
        category: catCheck.rows[0].name,
        expense_date: data.expenseDate,
        payment_mode: data.paymentMode
      }
    });

    const fullRes = await client.query(
      `SELECT e.*, ec.name AS category_name, b.name AS brand_name, u.full_name AS created_by_name
       FROM expenses e
       JOIN expense_categories ec ON ec.id = e.category_id
       LEFT JOIN brands b ON b.id = e.brand_id
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.id = $1`,
      [createdId]
    );

    await client.query('COMMIT');
    return mapExpenseRow(fullRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateExpense(companyId, expenseId, payload = {}, actor = {}, dbPool = pool) {
  assertUuid(expenseId, 'expense ID');
  const data = normalizeExpensePayload(payload);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      'SELECT id FROM expenses WHERE id = $1 AND company_id = $2',
      [expenseId, companyId]
    );
    if (existing.rowCount === 0) {
      throw createHttpError('Expense entry not found.', 404);
    }

    const catCheck = await client.query(
      'SELECT id, name FROM expense_categories WHERE id = $1 AND company_id = $2',
      [data.categoryId, companyId]
    );
    if (catCheck.rowCount === 0) {
      throw createHttpError('Selected expense type does not exist.', 404);
    }

    if (data.brandId) {
      const brandCheck = await client.query(
        'SELECT id FROM brands WHERE id = $1 AND company_id = $2',
        [data.brandId, companyId]
      );
      if (brandCheck.rowCount === 0) {
        throw createHttpError('Selected brand does not belong to your company.', 400);
      }
    }

    await client.query(
      `UPDATE expenses
       SET brand_id = $1,
           category_id = $2,
           title = $3,
           amount = $4,
           expense_date = $5,
           payment_mode = $6,
           vendor_name = $7,
           reference_number = $8,
           notes = $9,
           updated_by = $10,
           updated_at = NOW()
       WHERE id = $11 AND company_id = $12`,
      [
        data.brandId,
        data.categoryId,
        data.title,
        data.amount,
        data.expenseDate,
        data.paymentMode,
        data.vendorName,
        data.referenceNumber,
        data.notes,
        actor.userId || null,
        expenseId,
        companyId
      ]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actor.userId || null,
      action: 'EXPENSE_UPDATED',
      entityType: 'expense',
      entityId: expenseId,
      details: {
        title: data.title,
        amount: data.amount,
        category: catCheck.rows[0].name,
        expense_date: data.expenseDate
      }
    });

    const fullRes = await client.query(
      `SELECT e.*, ec.name AS category_name, b.name AS brand_name, u.full_name AS created_by_name
       FROM expenses e
       JOIN expense_categories ec ON ec.id = e.category_id
       LEFT JOIN brands b ON b.id = e.brand_id
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.id = $1`,
      [expenseId]
    );

    await client.query('COMMIT');
    return mapExpenseRow(fullRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function deleteExpense(companyId, expenseId, actor = {}, dbPool = pool) {
  assertUuid(expenseId, 'expense ID');

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const delRes = await client.query(
      'DELETE FROM expenses WHERE id = $1 AND company_id = $2 RETURNING id, title, amount',
      [expenseId, companyId]
    );
    if (delRes.rowCount === 0) {
      throw createHttpError('Expense entry not found.', 404);
    }

    await recordAuditEventTx(client, {
      companyId,
      userId: actor.userId || null,
      action: 'EXPENSE_DELETED',
      entityType: 'expense',
      entityId: expenseId,
      details: {
        title: delRes.rows[0].title,
        amount: Number(delRes.rows[0].amount)
      }
    });

    await client.query('COMMIT');
    return { id: expenseId, deleted: true };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  listExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  updateExpenseCategoryStatus,
  listExpenses,
  createExpense,
  updateExpense,
  deleteExpense
};
