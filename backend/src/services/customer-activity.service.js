/**
 * HealthyCafe Cloud POS — Customer Visit & Purchase History Service (Feature 03)
 *
 * Derives customer purchase history, business-date activity, and decimal-safe
 * spending metrics directly from authoritative invoices, payments, refund_vouchers,
 * and gst_credit_notes without duplicate mutable counters.
 */

const { pool } = require('../config/database');
const { CustomerError, validateUuid } = require('./customer.service');
const { toPaise, fromPaise, computeAverageBillValue } = require('./report-calculations');

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_PURCHASE_STATUSES = new Set(['all', 'valid', 'PAID', 'REFUNDED', 'VOIDED', 'PENDING', 'DELETED']);

/**
 * Resolves and validates the configured store timezone (never relies on OS local TZ).
 * @returns {string}
 */
function getStoreTimezone() {
  const candidate = (process.env.STORE_TIMEZONE || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'Asia/Kolkata';
  }
}

/**
 * Validates optional YYYY-MM-DD startDate / endDate range filters.
 */
function validateDateFilters(startDate, endDate) {
  const checkDate = (val, label) => {
    if (val === undefined || val === null || val === '') return null;
    const s = String(val).trim();
    if (!DATE_REGEX.test(s)) {
      throw new CustomerError(`${label} must be in YYYY-MM-DD format.`, 'INVALID_DATE_RANGE', 400);
    }
    const [y, m, d] = s.split('-').map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (
      parsed.getUTCFullYear() !== y ||
      parsed.getUTCMonth() + 1 !== m ||
      parsed.getUTCDate() !== d
    ) {
      throw new CustomerError(`${label} is not a valid calendar date.`, 'INVALID_DATE_RANGE', 400);
    }
    return s;
  };

  const cleanStart = checkDate(startDate, 'startDate');
  const cleanEnd = checkDate(endDate, 'endDate');

  if (cleanStart && cleanEnd && cleanStart > cleanEnd) {
    throw new CustomerError('startDate cannot be after endDate.', 'INVALID_DATE_RANGE', 400);
  }

  return { startDate: cleanStart, endDate: cleanEnd };
}

/**
 * Verifies the customer exists inside the authenticated tenant scope.
 */
async function ensureTenantCustomerExists(companyId, customerId, dbPool = pool) {
  validateUuid(customerId);
  const res = await dbPool.query(
    `SELECT id FROM customers WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [customerId, companyId]
  );
  if (res.rows.length === 0) {
    throw new CustomerError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
  }
}

/**
 * Reusable CTE classifying customer invoices, settlement timestamps, payment coverage,
 * and non-double-counted economic adjustments (refund vouchers + unlinked/excess credit notes).
 * Parameter slots: $1 = companyId, $2 = customerId, $3 = storeTimezone.
 */
const CUSTOMER_LEDGER_CTE = `
  WITH invoice_adjustments AS (
    SELECT
      i.id,
      i.invoice_number,
      i.created_at,
      i.settled_at,
      COALESCE(i.settled_at, i.created_at) AS effective_timestamp,
      (COALESCE(i.settled_at, i.created_at) AT TIME ZONE $3)::date AS business_date,
      i.order_type,
      i.table_number_snapshot,
      i.parcel_order_number,
      i.payment_status,
      COALESCE(i.is_active, TRUE) AS is_active,
      COALESCE(i.is_deleted, FALSE) AS is_deleted,
      i.grand_total::numeric(14,2) AS original_total,
      EXISTS (
        SELECT 1
        FROM payments px
        WHERE px.invoice_id = i.id
          AND px.company_id = $1
      ) AS has_payment_rows,
      COALESCE((
        SELECT SUM(p.amount)::numeric(14,2)
        FROM payments p
        WHERE p.invoice_id = i.id
          AND p.company_id = $1
          AND p.status = 'SUCCESS'
      ), 0.00) AS successful_payment_total,
      COALESCE((
        SELECT SUM(rv.amount)::numeric(14,2)
        FROM refund_vouchers rv
        WHERE rv.invoice_id = i.id
          AND rv.company_id = $1
          AND rv.status = 'COMPLETED'
      ), 0.00) AS rv_total,
      COALESCE((
        SELECT SUM(cn_excess.excess_amt)::numeric(14,2)
        FROM (
          SELECT GREATEST(
            0.00::numeric(14,2),
            SUM(cn.grand_total)::numeric(14,2) - COALESCE(MAX(linked_rv.amount), 0.00)::numeric(14,2)
          ) AS excess_amt
          FROM gst_credit_notes cn
          LEFT JOIN refund_vouchers linked_rv
            ON linked_rv.id = cn.refund_voucher_id
           AND linked_rv.company_id = $1
           AND linked_rv.status = 'COMPLETED'
          WHERE cn.invoice_id = i.id
            AND cn.company_id = $1
            AND cn.status = 'ISSUED'
          GROUP BY COALESCE(cn.refund_voucher_id, cn.id)
        ) cn_excess
      ), 0.00) AS extra_cn_total,
      EXISTS (
        SELECT 1
        FROM gst_credit_notes cn2
        WHERE cn2.invoice_id = i.id
          AND cn2.company_id = $1
          AND cn2.status = 'ISSUED'
      ) AS has_credit_note
    FROM invoices i
    WHERE i.company_id = $1
      AND i.customer_id = $2
  ),
  computed_ledger AS (
    SELECT
      *,
      LEAST(original_total, rv_total + extra_cn_total)::numeric(14,2) AS effective_adjustment,
      (NOT has_payment_rows OR successful_payment_total >= original_total) AS is_fully_paid_by_records,
      CASE
        WHEN is_deleted OR NOT is_active OR payment_status IN ('VOIDED', 'PENDING') THEN 0.00::numeric(14,2)
        WHEN has_payment_rows AND successful_payment_total < original_total THEN 0.00::numeric(14,2)
        ELSE GREATEST(0.00::numeric(14,2), original_total - LEAST(original_total, rv_total + extra_cn_total))
      END AS net_amount,
      CASE
        WHEN NOT is_deleted
         AND is_active
         AND payment_status IN ('PAID', 'REFUNDED')
         AND (NOT has_payment_rows OR successful_payment_total >= original_total)
        THEN TRUE
        ELSE FALSE
      END AS is_completed_or_refunded,
      CASE
        WHEN NOT is_deleted
         AND is_active
         AND payment_status = 'PAID'
         AND (NOT has_payment_rows OR successful_payment_total >= original_total)
         AND (original_total - LEAST(original_total, rv_total + extra_cn_total)) > 0
        THEN TRUE
        ELSE FALSE
      END AS is_valid_purchase
    FROM invoice_adjustments
  )
`;

/**
 * Returns authoritative summary metrics for a customer within the tenant.
 */
async function getCustomerSummary(companyId, customerId, query = {}, dbPool = pool) {
  await ensureTenantCustomerExists(companyId, customerId, dbPool);
  const storeTimezone = getStoreTimezone();
  const { startDate, endDate } = validateDateFilters(query.startDate, query.endDate);

  const params = [companyId, customerId, storeTimezone];
  const dateClauses = [];
  if (startDate) {
    params.push(startDate);
    dateClauses.push(`business_date >= $${params.length}::date`);
  }
  if (endDate) {
    params.push(endDate);
    dateClauses.push(`business_date <= $${params.length}::date`);
  }
  const whereDate = dateClauses.length > 0 ? `WHERE ${dateClauses.join(' AND ')}` : '';

  const sql = `
    ${CUSTOMER_LEDGER_CTE}
    SELECT
      COUNT(*) FILTER (WHERE is_valid_purchase)::int AS total_valid_purchases,
      COUNT(DISTINCT business_date) FILTER (WHERE is_valid_purchase)::int AS distinct_purchase_days,
      COALESCE(SUM(original_total) FILTER (WHERE is_valid_purchase), 0.00)::numeric(14,2) AS gross_purchase_amount,
      COALESCE(SUM(effective_adjustment) FILTER (WHERE is_valid_purchase), 0.00)::numeric(14,2) AS total_refund_adjustments,
      COALESCE(SUM(original_total) FILTER (WHERE is_completed_or_refunded), 0.00)::numeric(14,2) AS historical_gross_amount,
      COALESCE(SUM(effective_adjustment) FILTER (WHERE is_completed_or_refunded), 0.00)::numeric(14,2) AS lifetime_refund_adjustments,
      COALESCE(SUM(net_amount) FILTER (WHERE is_valid_purchase), 0.00)::numeric(14,2) AS net_lifetime_spending,
      TO_CHAR(MIN(business_date) FILTER (WHERE is_valid_purchase), 'YYYY-MM-DD') AS first_purchase_date,
      TO_CHAR(MAX(business_date) FILTER (WHERE is_valid_purchase), 'YYYY-MM-DD') AS last_purchase_date,
      MIN(effective_timestamp) FILTER (WHERE is_valid_purchase) AS first_purchase_at,
      MAX(effective_timestamp) FILTER (WHERE is_valid_purchase) AS last_purchase_at,
      CASE
        WHEN MAX(business_date) FILTER (WHERE is_valid_purchase) IS NULL THEN NULL
        ELSE GREATEST(0, ((NOW() AT TIME ZONE $3)::date - MAX(business_date) FILTER (WHERE is_valid_purchase)))::int
      END AS days_since_last_purchase,
      COUNT(*) FILTER (WHERE is_deleted)::int AS deleted_count,
      COUNT(*) FILTER (WHERE NOT is_deleted AND (NOT is_active OR payment_status = 'VOIDED'))::int AS voided_count,
      COUNT(*) FILTER (WHERE NOT is_deleted AND is_active AND (payment_status = 'PENDING' OR (payment_status = 'PAID' AND NOT is_fully_paid_by_records)))::int AS pending_count,
      COUNT(*) FILTER (WHERE is_completed_or_refunded AND NOT is_valid_purchase)::int AS refunded_count
    FROM computed_ledger
    ${whereDate}
  `;

  const res = await dbPool.query(sql, params);
  const row = res.rows[0];

  // Query approved group check-in participations separately (never inflates owned purchase spending/AOV)
  const grpParams = [companyId, customerId, storeTimezone];
  const grpClauses = [];
  if (startDate) {
    grpParams.push(startDate);
    grpClauses.push(`(COALESCE(i.settled_at, i.created_at) AT TIME ZONE $3)::date >= $${grpParams.length}::date`);
  }
  if (endDate) {
    grpParams.push(endDate);
    grpClauses.push(`(COALESCE(i.settled_at, i.created_at) AT TIME ZONE $3)::date <= $${grpParams.length}::date`);
  }
  const grpWhereDate = grpClauses.length > 0 ? `AND ${grpClauses.join(' AND ')}` : '';
  let groupStats = { approved_count: 0, distinct_days: 0, last_participation_at: null };
  try {
    const grpRes = await dbPool.query(
      `SELECT
         COUNT(*)::int AS approved_count,
         COUNT(DISTINCT COALESCE(p.settlement_business_date, (COALESCE(i.settled_at, i.created_at) AT TIME ZONE $3)::date))::int AS distinct_days,
         MAX(p.approved_at) AS last_participation_at
       FROM invoice_customer_participants p
       JOIN invoices i ON i.id = p.invoice_id AND i.company_id = p.company_id
       WHERE p.company_id = $1
         AND p.customer_id = $2
         AND p.participant_role = 'GROUP_PARTICIPANT'
         AND p.approval_status = 'APPROVED'
         AND p.eligibility_status != 'INEFFECTIVE'
         AND COALESCE(i.is_deleted, FALSE) = FALSE
         AND COALESCE(i.is_active, TRUE) = TRUE
         AND i.payment_status = 'PAID'
         ${grpWhereDate}`,
      grpParams
    );
    if (grpRes.rows[0]) groupStats = grpRes.rows[0];
  } catch {
    // Graceful if Migration 049 not present in isolated unit context
  }

  const validPurchases = Number(row.total_valid_purchases || 0);
  const netPaise = toPaise(row.net_lifetime_spending || '0.00');
  const grossPaise = toPaise(row.gross_purchase_amount || '0.00');
  const validAdjPaise = toPaise(row.total_refund_adjustments || '0.00');
  const historicalGrossPaise = toPaise(row.historical_gross_amount || '0.00');
  const lifetimeRefundPaise = toPaise(row.lifetime_refund_adjustments || '0.00');

  return {
    customer_id: customerId,
    timezone: storeTimezone,
    total_valid_purchases: validPurchases,
    distinct_purchase_days: Number(row.distinct_purchase_days || 0),
    gross_purchase_amount: fromPaise(grossPaise),
    total_refund_adjustments: fromPaise(validAdjPaise),
    valid_purchase_adjustments: fromPaise(validAdjPaise),
    historical_gross_amount: fromPaise(historicalGrossPaise),
    lifetime_refund_adjustments: fromPaise(lifetimeRefundPaise),
    net_lifetime_spending: fromPaise(netPaise),
    average_net_order_value: computeAverageBillValue(netPaise, validPurchases),
    first_purchase_date: row.first_purchase_date || null,
    last_purchase_date: row.last_purchase_date || null,
    first_purchase_at: row.first_purchase_at || null,
    last_purchase_at: row.last_purchase_at || null,
    days_since_last_purchase: row.days_since_last_purchase !== null && row.days_since_last_purchase !== undefined
      ? Number(row.days_since_last_purchase)
      : null,
    excluded_counts: {
      refunded: Number(row.refunded_count || 0),
      voided: Number(row.voided_count || 0),
      deleted: Number(row.deleted_count || 0),
      pending: Number(row.pending_count || 0)
    },
    activity_foundation: {
      purchase_derived_only: false,
      verified_checkins_supported: false,
      group_participation_supported: true
    },
    approved_group_participations: Number(groupStats.approved_count || 0),
    distinct_group_participation_days: Number(groupStats.distinct_days || 0),
    most_recent_group_participation_at: groupStats.last_participation_at || null
  };
}

/**
 * Returns paginated customer purchase history ordered stably by settlement timestamp DESC, id DESC.
 * Computes exact pagination totals independent of whether the requested page contains rows.
 */
async function listCustomerPurchases(companyId, customerId, query = {}, dbPool = pool) {
  await ensureTenantCustomerExists(companyId, customerId, dbPool);
  const storeTimezone = getStoreTimezone();
  const { startDate, endDate } = validateDateFilters(query.startDate, query.endDate);

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 10));
  const offset = (page - 1) * limit;

  const rawStatus = query.status ? String(query.status).trim() : 'all';
  if (!ALLOWED_PURCHASE_STATUSES.has(rawStatus)) {
    throw new CustomerError('Invalid status filter for purchase history.', 'INVALID_STATUS_FILTER', 400);
  }

  const params = [companyId, customerId, storeTimezone];
  const clauses = [];
  if (startDate) {
    params.push(startDate);
    clauses.push(`cl.business_date >= $${params.length}::date`);
  }
  if (endDate) {
    params.push(endDate);
    clauses.push(`cl.business_date <= $${params.length}::date`);
  }
  if (rawStatus === 'valid') {
    clauses.push('cl.is_valid_purchase = TRUE');
  } else if (rawStatus === 'DELETED') {
    clauses.push('cl.is_deleted = TRUE');
  } else if (rawStatus !== 'all') {
    params.push(rawStatus);
    clauses.push(`(cl.is_deleted = FALSE AND cl.payment_status = $${params.length})`);
  }

  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;

  const sql = `
    ${CUSTOMER_LEDGER_CTE},
    filtered_purchases AS (
      SELECT
        cl.id AS invoice_id,
        cl.invoice_number,
        cl.effective_timestamp AS purchase_timestamp,
        cl.created_at,
        cl.settled_at,
        TO_CHAR(cl.business_date, 'YYYY-MM-DD') AS business_date,
        cl.order_type,
        cl.table_number_snapshot,
        cl.parcel_order_number,
        CASE
          WHEN cl.is_deleted THEN 'DELETED'
          ELSE cl.payment_status
        END AS invoice_status,
        cl.payment_status,
        cl.is_deleted,
        cl.is_valid_purchase,
        cl.original_total,
        cl.effective_adjustment AS refund_adjustment,
        cl.net_amount,
        cl.has_credit_note,
        COALESCE((
          SELECT ARRAY_AGG(DISTINCT p.payment_method ORDER BY p.payment_method)
          FROM payments p
          WHERE p.invoice_id = cl.id
            AND p.company_id = $1
            AND p.status = 'SUCCESS'
        ), ARRAY[]::text[]) AS payment_methods
      FROM computed_ledger cl
      ${whereClause}
    )
    SELECT
      (SELECT COUNT(*)::int FROM filtered_purchases) AS total_count,
      COALESCE((
        SELECT json_agg(row_to_json(paged))
        FROM (
          SELECT *
          FROM filtered_purchases
          ORDER BY purchase_timestamp DESC, invoice_id DESC
          LIMIT $${limitIdx} OFFSET $${offsetIdx}
        ) paged
      ), '[]'::json) AS rows
  `;

  const res = await dbPool.query(sql, [...params, limit, offset]);
  const total = Number(res.rows[0]?.total_count || 0);
  const rawRows = Array.isArray(res.rows[0]?.rows) ? res.rows[0].rows : [];

  const items = rawRows.map((r) => ({
    invoice_id: r.invoice_id,
    invoice_number: r.invoice_number,
    purchase_timestamp: r.purchase_timestamp,
    created_at: r.created_at,
    settled_at: r.settled_at,
    business_date: r.business_date,
    order_type: r.order_type,
    table_number_snapshot: r.table_number_snapshot || null,
    parcel_order_number: r.parcel_order_number || null,
    invoice_status: r.invoice_status,
    payment_status: r.payment_status,
    is_deleted: Boolean(r.is_deleted),
    is_valid_purchase: Boolean(r.is_valid_purchase),
    original_total: fromPaise(toPaise(r.original_total)),
    refund_adjustment: fromPaise(toPaise(r.refund_adjustment)),
    net_amount: fromPaise(toPaise(r.net_amount)),
    has_credit_note: Boolean(r.has_credit_note),
    payment_methods: Array.isArray(r.payment_methods) ? r.payment_methods : []
  }));

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    },
    timezone: storeTimezone
  };
}

/**
 * Returns purchase-derived daily activity grouped by store business date.
 * Computes exact pagination totals independent of whether the requested page contains rows.
 */
async function listCustomerActivity(companyId, customerId, query = {}, dbPool = pool) {
  await ensureTenantCustomerExists(companyId, customerId, dbPool);
  const storeTimezone = getStoreTimezone();
  const { startDate, endDate } = validateDateFilters(query.startDate, query.endDate);

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(60, Math.max(1, parseInt(query.limit, 10) || 14));
  const offset = (page - 1) * limit;

  const params = [companyId, customerId, storeTimezone];
  const clauses = [];
  if (startDate) {
    params.push(startDate);
    clauses.push(`business_date >= $${params.length}::date`);
  }
  if (endDate) {
    params.push(endDate);
    clauses.push(`business_date <= $${params.length}::date`);
  }
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;

  const sql = `
    ${CUSTOMER_LEDGER_CTE},
    purchase_activity AS (
      SELECT
        TO_CHAR(business_date, 'YYYY-MM-DD') AS activity_date,
        'PURCHASE_DAY'::text AS activity_type,
        COUNT(*) FILTER (WHERE is_valid_purchase)::int AS valid_purchase_count,
        COUNT(*) FILTER (WHERE NOT is_valid_purchase)::int AS excluded_invoice_count,
        COALESCE(SUM(original_total) FILTER (WHERE is_valid_purchase), 0.00)::numeric(14,2) AS gross_amount,
        COALESCE(SUM(effective_adjustment) FILTER (WHERE is_valid_purchase), 0.00)::numeric(14,2) AS refund_adjustment,
        COALESCE(SUM(effective_adjustment) FILTER (WHERE is_completed_or_refunded), 0.00)::numeric(14,2) AS total_refund_adjustment,
        COALESCE(SUM(net_amount) FILTER (WHERE is_valid_purchase), 0.00)::numeric(14,2) AS net_amount,
        MIN(effective_timestamp) FILTER (WHERE is_valid_purchase) AS first_purchase_at,
        MAX(effective_timestamp) FILTER (WHERE is_valid_purchase) AS last_purchase_at,
        0::int AS group_participation_count
      FROM computed_ledger
      ${whereClause}
      GROUP BY business_date
    ),
    group_days AS (
      SELECT
        COALESCE(p.settlement_business_date, (COALESCE(i.settled_at, i.created_at) AT TIME ZONE $3)::date) AS business_date,
        p.approved_at
      FROM invoice_customer_participants p
      JOIN invoices i ON i.id = p.invoice_id AND i.company_id = p.company_id
      WHERE p.company_id = $1
        AND p.customer_id = $2
        AND p.participant_role = 'GROUP_PARTICIPANT'
        AND p.approval_status = 'APPROVED'
        AND p.eligibility_status != 'INEFFECTIVE'
        AND COALESCE(i.is_deleted, FALSE) = FALSE
        AND COALESCE(i.is_active, TRUE) = TRUE
        AND i.payment_status = 'PAID'
    ),
    group_activity AS (
      SELECT
        TO_CHAR(business_date, 'YYYY-MM-DD') AS activity_date,
        'GROUP_PARTICIPATION'::text AS activity_type,
        0::int AS valid_purchase_count,
        0::int AS excluded_invoice_count,
        0.00::numeric(14,2) AS gross_amount,
        0.00::numeric(14,2) AS refund_adjustment,
        0.00::numeric(14,2) AS total_refund_adjustment,
        0.00::numeric(14,2) AS net_amount,
        MIN(approved_at) AS first_purchase_at,
        MAX(approved_at) AS last_purchase_at,
        COUNT(*)::int AS group_participation_count
      FROM group_days
      ${whereClause}
      GROUP BY business_date
    ),
    combined_activity AS (
      SELECT * FROM purchase_activity
      UNION ALL
      SELECT * FROM group_activity
    )
    SELECT
      (SELECT COUNT(*)::int FROM combined_activity) AS total_count,
      COALESCE((
        SELECT json_agg(row_to_json(paged))
        FROM (
          SELECT *
          FROM combined_activity
          ORDER BY activity_date DESC, activity_type ASC
          LIMIT $${limitIdx} OFFSET $${offsetIdx}
        ) paged
      ), '[]'::json) AS rows
  `;

  const res = await dbPool.query(sql, [...params, limit, offset]);
  const total = Number(res.rows[0]?.total_count || 0);
  const rawRows = Array.isArray(res.rows[0]?.rows) ? res.rows[0].rows : [];

  const items = rawRows.map((r) => {
    const validCount = Number(r.valid_purchase_count || 0);
    const isGroup = r.activity_type === 'GROUP_PARTICIPATION';
    return {
      activity_date: r.activity_date,
      activity_type: r.activity_type || 'PURCHASE_DAY',
      qualifies_as_purchase_day: !isGroup && validCount > 0,
      valid_purchase_count: validCount,
      excluded_invoice_count: Number(r.excluded_invoice_count || 0),
      group_participation_count: Number(r.group_participation_count || 0),
      gross_amount: fromPaise(toPaise(r.gross_amount)),
      refund_adjustment: fromPaise(toPaise(r.refund_adjustment)),
      total_refund_adjustment: fromPaise(toPaise(r.total_refund_adjustment)),
      net_amount: fromPaise(toPaise(r.net_amount)),
      first_purchase_at: r.first_purchase_at || null,
      last_purchase_at: r.last_purchase_at || null
    };
  });

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    },
    timezone: storeTimezone
  };
}

module.exports = {
  getStoreTimezone,
  validateDateFilters,
  getCustomerSummary,
  listCustomerPurchases,
  listCustomerActivity
};
