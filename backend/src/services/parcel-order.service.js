/**
 * Cafe Cloud POS - Parcel Order History, Reopening & Cancellation Service
 * Manages persistent parcel order lifecycle, incremental KOT synchronization,
 * controlled reopening with revision history, and full/partial cancellations.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { resolveDateRange } = require('./reports.service');
const { dispatchKotToKitchenPrinters, dispatchCancellationKot } = require('./kot.service');
const { DEFAULT_BUSINESS_NAME } = require('../config/branding');
const { reconcileInvoicePointsTx } = require('./loyalty-points.service');
const { reconcileStreakForInvoiceTx } = require('./loyalty-streak.service');
const { reconcileRewardForInvoiceLifecycleTx } = require('./loyalty-redemption.service');

class ParcelOrderError extends Error {
  constructor(message, code = 'PARCEL_ORDER_ERROR', statusCode = 400) {
    super(message);
    this.name = 'ParcelOrderError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const isUuid = (val) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);

/**
 * Syncs parcel_orders and parcel_order_items when a Parcel KOT is dispatched.
 * Runs inside caller's transaction.
 */
async function syncParcelOrderFromKot(client, {
  companyId,
  cashierId,
  cashierName,
  parcelOrderNumber,
  invoiceId = null,
  customerName = null,
  customerPhone = null,
  kotId,
  isAdditional = false,
  items = []
}) {
  if (!parcelOrderNumber) return null;

  const existingRes = await client.query(
    `SELECT * FROM parcel_orders
     WHERE company_id = $1 AND parcel_order_number = $2
     FOR UPDATE`,
    [companyId, parcelOrderNumber]
  );

  const productIds = items.map((i) => i.productId || i.product_id).filter(Boolean);
  const prodRes = productIds.length > 0
    ? await client.query(
        `SELECT p.id, p.name, p.base_price, p.is_kitchen_item, p.brand_id, b.name AS brand_name
         FROM products p
         JOIN brands b ON b.id = p.brand_id
         WHERE p.id = ANY($1::uuid[]) AND p.company_id = $2`,
        [productIds, companyId]
      )
    : { rows: [] };
  const prodMap = new Map(prodRes.rows.map((p) => [p.id, p]));

  let parcelOrderId;
  let prevStatus = null;
  let nextStatus = 'KOT_SENT';
  let nextRev = 1;

  if (existingRes.rows.length === 0) {
    parcelOrderId = crypto.randomUUID();
    await client.query(
      `INSERT INTO parcel_orders (
         id, company_id, parcel_order_number, cashier_id, cashier_name_snapshot,
         customer_name, customer_phone, invoice_id, status, kot_status, revision_number, total_amount
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'KOT_SENT', $9, 1, 0.00)`,
      [
        parcelOrderId,
        companyId,
        parcelOrderNumber,
        cashierId,
        cashierName || 'Cashier',
        customerName || null,
        customerPhone || null,
        invoiceId || null,
        isAdditional ? 'ADDITIONAL_KOT_SENT' : 'KOT_SENT'
      ]
    );
  } else {
    const existing = existingRes.rows[0];
    parcelOrderId = existing.id;
    prevStatus = existing.status;
    nextStatus = existing.status === 'COMPLETED' ? 'COMPLETED' : (existing.status === 'REOPENED' ? 'REOPENED' : 'KOT_SENT');
    nextRev = (existing.revision_number || 1) + (isAdditional ? 1 : 0);

    await client.query(
      `UPDATE parcel_orders
       SET status = $1,
           kot_status = $2,
           invoice_id = COALESCE(invoice_id, $3),
           customer_name = COALESCE($4, customer_name),
           customer_phone = COALESCE($5, customer_phone),
           revision_number = $6,
           updated_at = clock_timestamp()
       WHERE id = $7`,
      [
        nextStatus,
        isAdditional ? 'ADDITIONAL_KOT_SENT' : 'KOT_SENT',
        invoiceId || null,
        customerName || null,
        customerPhone || null,
        nextRev,
        parcelOrderId
      ]
    );
  }

  for (const raw of items) {
    const pid = raw.productId || raw.product_id;
    const prod = prodMap.get(pid);
    if (!prod) continue;
    const qty = Math.max(0, parseInt(raw.quantity, 10) || 0);
    if (qty <= 0) continue;

    const itemRes = await client.query(
      `SELECT id, quantity, sent_quantity
       FROM parcel_order_items
       WHERE parcel_order_id = $1 AND product_id = $2 AND kot_status != 'CANCELLED'
       LIMIT 1`,
      [parcelOrderId, pid]
    );

    const newSentQty = qty;
    const itemKotStatus = 'SENT';

    if (itemRes.rows.length === 0) {
      const poiId = crypto.randomUUID();
      await client.query(
        `INSERT INTO parcel_order_items (
           id, company_id, parcel_order_id, product_id, brand_id,
           product_name_snapshot, brand_name_snapshot, unit_price,
           quantity, sent_quantity, is_kitchen_item, notes, kot_status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          poiId,
          companyId,
          parcelOrderId,
          prod.id,
          prod.brand_id,
          prod.name,
          prod.brand_name,
          prod.base_price,
          qty,
          newSentQty,
          Boolean(prod.is_kitchen_item),
          raw.notes || null,
          itemKotStatus
        ]
      );
      const { syncOrderLineReservationTx } = require('./stock-lifecycle.service');
      await syncOrderLineReservationTx(client, {
        companyId, sourceType: 'PARCEL_ORDER_ITEM', sourceId: poiId,
        productId: prod.id, orderedQuantity: qty, orderType: 'PARCEL', userId: cashierId || null
      });
    } else {
      const exItem = itemRes.rows[0];
      const finalQty = Math.max(exItem.quantity, qty);
      const finalSent = prod.is_kitchen_item ? Math.max(exItem.sent_quantity, finalQty) : exItem.sent_quantity;
      await client.query(
        `UPDATE parcel_order_items
         SET quantity = $1,
             sent_quantity = $2,
             kot_status = CASE WHEN $3 THEN 'SENT' ELSE kot_status END,
             notes = COALESCE($4, notes),
             updated_at = clock_timestamp()
         WHERE id = $5`,
        [finalQty, finalSent, Boolean(prod.is_kitchen_item), raw.notes || null, exItem.id]
      );
      const { syncOrderLineReservationTx } = require('./stock-lifecycle.service');
      await syncOrderLineReservationTx(client, {
        companyId, sourceType: 'PARCEL_ORDER_ITEM', sourceId: exItem.id,
        productId: prod.id, orderedQuantity: finalQty, orderType: 'PARCEL', userId: cashierId || null,
        boundRecipeVersion: exItem.recipe_version || null
      });
    }
  }

  // Recompute total_amount from active items
  await client.query(
    `UPDATE parcel_orders
     SET total_amount = COALESCE((
       SELECT SUM(quantity * unit_price)
       FROM parcel_order_items
       WHERE parcel_order_id = $1 AND kot_status != 'CANCELLED' AND quantity > 0
     ), 0.00),
     updated_at = clock_timestamp()
     WHERE id = $1`,
    [parcelOrderId]
  );

  await client.query(
    `INSERT INTO parcel_order_revisions (
       id, company_id, parcel_order_id, revision_number, action,
       performed_by, performed_by_name, previous_status, new_status, kot_id, invoice_id, details
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      crypto.randomUUID(),
      companyId,
      parcelOrderId,
      nextRev,
      isAdditional ? 'ADDITIONAL_KOT_SENT' : 'KOT_SENT',
      cashierId,
      cashierName || 'Cashier',
      prevStatus,
      nextStatus,
      kotId || null,
      invoiceId || null,
      JSON.stringify({ itemCount: items.length })
    ]
  );

  return parcelOrderId;
}

/**
 * Syncs parcel_orders when a PARCEL invoice is created or settled.
 */
async function syncParcelOrderFromInvoice(client, {
  companyId,
  cashierId,
  cashierName,
  parcelOrderNumber,
  invoiceId,
  paymentStatus,
  customerName = null,
  customerPhone = null,
  grandTotal = 0,
  items = []
}) {
  if (!parcelOrderNumber) return null;

  const targetStatus = paymentStatus === 'PAID' ? 'COMPLETED' : (paymentStatus === 'VOIDED' ? 'CANCELLED' : 'CREATED');

  const existingRes = await client.query(
    `SELECT * FROM parcel_orders
     WHERE company_id = $1 AND parcel_order_number = $2
     FOR UPDATE`,
    [companyId, parcelOrderNumber]
  );

  let parcelOrderId;
  if (existingRes.rows.length === 0) {
    parcelOrderId = crypto.randomUUID();
    await client.query(
      `INSERT INTO parcel_orders (
         id, company_id, parcel_order_number, cashier_id, cashier_name_snapshot,
         customer_name, customer_phone, invoice_id, status, kot_status, revision_number, total_amount
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'NONE', 1, $10)`,
      [
        parcelOrderId,
        companyId,
        parcelOrderNumber,
        cashierId,
        cashierName || 'Cashier',
        customerName || null,
        customerPhone || null,
        invoiceId,
        targetStatus,
        Number(grandTotal || 0).toFixed(2)
      ]
    );

    for (const it of items) {
      const poiId = crypto.randomUUID();
      const poiProdId = it.productId || it.product_id;
      const poiQty = parseInt(it.quantity, 10) || 1;
      await client.query(
        `INSERT INTO parcel_order_items (
           id, company_id, parcel_order_id, product_id, brand_id,
           product_name_snapshot, brand_name_snapshot, unit_price,
           quantity, sent_quantity, is_kitchen_item, notes, kot_status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          poiId,
          companyId,
          parcelOrderId,
          poiProdId,
          it.brandId || it.brand_id,
          it.itemName || it.item_name_snapshot,
          it.brandName || it.brand_name_snapshot || DEFAULT_BUSINESS_NAME,
          Number(it.unitPrice || it.unit_price || 0).toFixed(2),
          poiQty,
          it.isKitchenItem || it.is_kitchen_item_snapshot ? poiQty : 0,
          Boolean(it.isKitchenItem || it.is_kitchen_item_snapshot),
          it.notes || null,
          (it.isKitchenItem || it.is_kitchen_item_snapshot) ? 'SENT' : 'PENDING'
        ]
      );
      if (targetStatus !== 'PAID') {
        const { syncOrderLineReservationTx } = require('./stock-lifecycle.service');
        await syncOrderLineReservationTx(client, {
          companyId, sourceType: 'PARCEL_ORDER_ITEM', sourceId: poiId,
          productId: poiProdId, orderedQuantity: poiQty, orderType: 'PARCEL', userId: cashierId
        });
      }
    }

    await client.query(
      `INSERT INTO parcel_order_revisions (
         id, company_id, parcel_order_id, revision_number, action,
         performed_by, performed_by_name, previous_status, new_status, invoice_id, details
       ) VALUES ($1, $2, $3, 1, $4, $5, $6, NULL, $7, $8, $9)`,
      [
        crypto.randomUUID(),
        companyId,
        parcelOrderId,
        targetStatus === 'COMPLETED' ? 'INVOICE_COMPLETED' : 'DRAFT_CREATED',
        cashierId,
        cashierName || 'Cashier',
        targetStatus,
        invoiceId,
        JSON.stringify({ grandTotal: Number(grandTotal || 0).toFixed(2) })
      ]
    );
  } else {
    const ex = existingRes.rows[0];
    parcelOrderId = ex.id;
    const nextStatus = paymentStatus === 'PAID'
      ? 'COMPLETED'
      : (paymentStatus === 'VOIDED' ? 'CANCELLED' : ex.status);

    await client.query(
      `UPDATE parcel_orders
       SET invoice_id = COALESCE(invoice_id, $1),
           status = $2,
           customer_name = COALESCE($3, customer_name),
           customer_phone = COALESCE($4, customer_phone),
           total_amount = CASE WHEN $5::numeric > 0 THEN $5::numeric ELSE total_amount END,
           updated_at = clock_timestamp()
       WHERE id = $6`,
      [
        invoiceId,
        nextStatus,
        customerName || null,
        customerPhone || null,
        Number(grandTotal || 0).toFixed(2),
        parcelOrderId
      ]
    );

    if (ex.status !== nextStatus) {
      await client.query(
        `INSERT INTO parcel_order_revisions (
           id, company_id, parcel_order_id, revision_number, action,
           performed_by, performed_by_name, previous_status, new_status, invoice_id, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          crypto.randomUUID(),
          companyId,
          parcelOrderId,
          (ex.revision_number || 1),
          nextStatus === 'COMPLETED' ? 'PAYMENT_COMPLETED' : 'INVOICE_UPDATED',
          cashierId,
          cashierName || 'Cashier',
          ex.status,
          nextStatus,
          invoiceId,
          JSON.stringify({ grandTotal: Number(grandTotal || 0).toFixed(2) })
        ]
      );
    }
  }

  return parcelOrderId;
}

/**
 * Fallback/legacy reader for parcel orders stored in invoices & kots
 * (used when migration 038 is not yet applied or for pre-038 parcel records).
 */
async function listLegacyParcelOrders(companyId, { tab = 'active', search = '', range, excludeRefs = new Set() }, dbPool = pool) {
  const params = [companyId, range.start, range.end];
  let invSearch = '';
  if (search && String(search).trim()) {
    params.push(`%${String(search).trim()}%`);
    const idx = params.length;
    invSearch = `AND (
      COALESCE(i.parcel_order_number, '') ILIKE $${idx}
      OR COALESCE(i.invoice_number, '') ILIKE $${idx}
      OR COALESCE(i.customer_name, '') ILIKE $${idx}
    )`;
  }

  const invStatusClause = tab === 'completed'
    ? `i.payment_status IN ('PAID', 'VOIDED')`
    : tab === 'all'
    ? `TRUE`
    : `i.payment_status = 'PENDING'`;

  const invRes = await dbPool.query(
    `SELECT
       i.id,
       COALESCE(NULLIF(TRIM(i.parcel_order_number), ''), i.invoice_number) AS parcel_order_number,
       i.cashier_id,
       COALESCE(i.cashier_name_snapshot, u.full_name, 'Cashier') AS cashier_name_snapshot,
       i.customer_name,
       NULL::varchar AS customer_phone,
       i.id AS invoice_id,
       i.invoice_number,
       i.payment_status AS invoice_payment_status,
       i.grand_total AS invoice_grand_total,
       i.grand_total AS total_amount,
       i.created_at,
       i.created_at AS updated_at,
       CASE
         WHEN i.payment_status = 'VOIDED' THEN 'CANCELLED'
         WHEN i.payment_status = 'PAID' THEN 'COMPLETED'
         ELSE 'CREATED'
       END AS status
     FROM invoices i
     LEFT JOIN users u ON u.id = i.cashier_id
     WHERE i.company_id = $1
       AND COALESCE(i.order_type, 'PARCEL') = 'PARCEL'
       AND COALESCE(i.is_deleted, FALSE) = FALSE
       AND i.created_at >= $2
       AND i.created_at < $3
       AND ${invStatusClause}
       ${invSearch}
     ORDER BY i.created_at DESC
     LIMIT 150`,
    params
  );

  const filteredInvs = (invRes.rows || []).filter((r) => !excludeRefs.has(r.parcel_order_number));
  const invIds = filteredInvs.map((r) => r.id);
  const parcelRefs = filteredInvs.map((r) => r.parcel_order_number).filter(Boolean);

  const [itemsRes, kotsRes] = await Promise.all([
    invIds.length > 0
      ? dbPool.query(
          `SELECT
             ii.id,
             ii.invoice_id,
             ii.product_id,
             ii.item_name_snapshot AS product_name_snapshot,
             ii.brand_name_snapshot,
             ii.unit_price,
             ii.quantity,
             ii.quantity AS sent_quantity,
             COALESCE(ii.is_kitchen_item_snapshot, TRUE) AS is_kitchen_item,
             'SENT'::varchar AS kot_status
           FROM invoice_items ii
           WHERE ii.invoice_id = ANY($1::uuid[])
           ORDER BY ii.id ASC`,
          [invIds]
        )
      : Promise.resolve({ rows: [] }),
    parcelRefs.length > 0
      ? dbPool.query(
          `SELECT id, kot_number, parcel_order_number, batch_number, status, is_additional, is_reprint, created_at
           FROM kots
           WHERE company_id = $1 AND parcel_order_number = ANY($2::varchar[])
           ORDER BY batch_number ASC, created_at ASC`,
          [companyId, parcelRefs]
        )
      : Promise.resolve({ rows: [] })
  ]);

  const itemsByInv = new Map();
  for (const it of itemsRes.rows || []) {
    if (!itemsByInv.has(it.invoice_id)) itemsByInv.set(it.invoice_id, []);
    itemsByInv.get(it.invoice_id).push(it);
  }
  const kotsByRef = new Map();
  for (const k of kotsRes.rows || []) {
    if (!kotsByRef.has(k.parcel_order_number)) kotsByRef.set(k.parcel_order_number, []);
    kotsByRef.get(k.parcel_order_number).push(k);
  }

  const invOrders = filteredInvs.map((o) => {
    const kots = kotsByRef.get(o.parcel_order_number) || [];
    const kotStatus = o.status === 'CANCELLED' ? 'CANCELLED' : (kots.length > 0 ? 'KOT_SENT' : 'NONE');
    const resolvedStatus = o.status === 'CREATED' && kots.length > 0 ? 'KOT_SENT' : o.status;
    return {
      ...o,
      status: resolvedStatus,
      kot_status: kotStatus,
      revision_number: 1,
      is_legacy_record: true,
      items: itemsByInv.get(o.id) || [],
      kots
    };
  });

  // Also include KOT-only parcel orders (Send Parcel KOT clicked before Save Order / Payment)
  const seenRefs = new Set([
    ...excludeRefs,
    ...invOrders.map((o) => o.parcel_order_number)
  ]);

  const kotParams = [companyId, range.start, range.end];
  let kotSearch = '';
  if (search && String(search).trim()) {
    kotParams.push(`%${String(search).trim()}%`);
    kotSearch = `AND k.parcel_order_number ILIKE $${kotParams.length}`;
  }
  const kotStatusFilter = tab === 'completed'
    ? `k.status = 'CANCELLED'`
    : tab === 'all'
    ? `TRUE`
    : `COALESCE(k.status, 'ACTIVE') != 'CANCELLED'`;

  const standaloneKotsRes = await dbPool.query(
    `SELECT
       k.id,
       k.parcel_order_number,
       k.cashier_id,
       COALESCE(u.full_name, u.username, 'Cashier') AS cashier_name_snapshot,
       k.kot_number,
       k.batch_number,
       k.is_additional,
       k.is_reprint,
       COALESCE(k.status, 'ACTIVE') AS kot_row_status,
       k.created_at
     FROM kots k
     LEFT JOIN users u ON u.id = k.cashier_id
     WHERE k.company_id = $1
       AND k.order_type = 'PARCEL'
       AND k.invoice_id IS NULL
       AND k.parcel_order_number IS NOT NULL
       AND k.created_at >= $2
       AND k.created_at < $3
       AND ${kotStatusFilter}
       ${kotSearch}
     ORDER BY k.created_at DESC
     LIMIT 150`,
    kotParams
  );

  const groupedKots = new Map();
  for (const k of standaloneKotsRes.rows || []) {
    if (seenRefs.has(k.parcel_order_number)) continue;
    if (!groupedKots.has(k.parcel_order_number)) {
      groupedKots.set(k.parcel_order_number, []);
    }
    groupedKots.get(k.parcel_order_number).push(k);
  }

  const standaloneKotIds = [];
  for (const list of groupedKots.values()) {
    list.forEach((k) => standaloneKotIds.push(k.id));
  }

  let kotItemsByKot = new Map();
  if (standaloneKotIds.length > 0) {
    const kiRes = await dbPool.query(
      `SELECT
         ki.id,
         ki.kot_id,
         p.id AS product_id,
         ki.item_name_snapshot AS product_name_snapshot,
         ki.brand_name_snapshot,
         COALESCE(p.base_price, 0.00) AS unit_price,
         ki.quantity,
         ki.quantity AS sent_quantity,
         TRUE AS is_kitchen_item,
         'SENT'::varchar AS kot_status
       FROM kot_items ki
       LEFT JOIN products p ON p.company_id = $1 AND p.name = ki.item_name_snapshot
       WHERE ki.kot_id = ANY($2::uuid[])
       ORDER BY ki.id ASC`,
      [companyId, standaloneKotIds]
    );
    for (const row of kiRes.rows || []) {
      if (!kotItemsByKot.has(row.kot_id)) kotItemsByKot.set(row.kot_id, []);
      kotItemsByKot.get(row.kot_id).push(row);
    }
  }

  const kotOrders = [];
  for (const [ref, kotsList] of groupedKots.entries()) {
    const latest = kotsList[0];
    const isCancelled = kotsList.every((k) => k.kot_row_status === 'CANCELLED');
    const items = [];
    let total = 0;
    for (const k of kotsList) {
      for (const it of kotItemsByKot.get(k.id) || []) {
        items.push(it);
        total += Number(it.unit_price || 0) * Number(it.quantity || 0);
      }
    }
    kotOrders.push({
      id: latest.id,
      parcel_order_number: ref,
      cashier_id: latest.cashier_id,
      cashier_name_snapshot: latest.cashier_name_snapshot,
      customer_name: 'Walk-in',
      customer_phone: null,
      invoice_id: null,
      invoice_number: null,
      invoice_payment_status: null,
      invoice_grand_total: null,
      total_amount: total.toFixed(2),
      created_at: latest.created_at,
      updated_at: latest.created_at,
      status: isCancelled ? 'CANCELLED' : 'KOT_SENT',
      kot_status: isCancelled ? 'CANCELLED' : 'KOT_SENT',
      revision_number: 1,
      is_legacy_record: true,
      items,
      kots: kotsList
    });
  }

  return [...invOrders, ...kotOrders].sort(
    (a, b) => new Date(b.created_at) - new Date(a.created_at)
  );
}

/**
 * Lists parcel orders (active or completed/cancelled) with search and date filtering.
 */
async function listParcelOrders(companyId, options = {}, dbPool = pool) {
  const {
    tab = 'active', // 'active' | 'completed' | 'all'
    search = '',
    preset = 'today',
    datePreset,
    startDate,
    endDate,
    page = 1,
    limit = 50,
    offset = undefined,
    includeLegacy = false
  } = options;

  const rawLimit = String(limit).trim();
  const rawPage = String(page).trim();
  if (!/^\d+$/.test(rawLimit) || !/^\d+$/.test(rawPage)) {
    throw new ParcelOrderError('Invalid pagination parameters.', 'INVALID_PAGINATION', 400);
  }
  const parsedPage = parseInt(rawPage, 10);
  const parsedLimit = parseInt(rawLimit, 10);
  if (parsedPage < 1 || parsedLimit < 1) {
    throw new ParcelOrderError('Pagination page and limit must be >= 1.', 'INVALID_PAGINATION', 400);
  }
  const safeLimit = Math.min(parsedLimit, 100);
  let safeOffset;
  if (offset !== undefined && offset !== null && String(offset).trim() !== '') {
    const rawOffset = String(offset).trim();
    if (!/^\d+$/.test(rawOffset)) {
      throw new ParcelOrderError('Invalid offset parameter.', 'INVALID_PAGINATION', 400);
    }
    safeOffset = parseInt(rawOffset, 10);
  } else {
    safeOffset = (parsedPage - 1) * safeLimit;
  }

  const range = resolveDateRange(datePreset || preset || 'today', startDate, endDate);

  const statusClause = tab === 'completed'
    ? `po.status IN ('COMPLETED', 'CANCELLED')`
    : tab === 'all'
    ? `TRUE`
    : `po.status IN ('CREATED', 'KOT_SENT', 'PREPARING', 'READY', 'REOPENED')`;

  const params = [companyId, range.start, range.end];
  let searchClause = '';
  if (search && String(search).trim()) {
    params.push(`%${String(search).trim()}%`);
    const idx = params.length;
    searchClause = `AND (
      po.parcel_order_number ILIKE $${idx}
      OR COALESCE(po.customer_name, '') ILIKE $${idx}
      OR COALESCE(po.customer_phone, '') ILIKE $${idx}
      OR COALESCE(inv.invoice_number, '') ILIKE $${idx}
    )`;
  }

  const limitParamIdx = params.length + 1;
  const offsetParamIdx = params.length + 2;
  const pagedParams = [...params, safeLimit, safeOffset];

  let ordersRes;
  try {
    ordersRes = await dbPool.query(
      `SELECT
         po.id,
         po.company_id,
         po.parcel_order_number,
         po.cashier_id,
         po.cashier_name_snapshot,
         po.customer_name,
         po.customer_phone,
         po.invoice_id,
         po.status,
         po.kot_status,
         po.revision_number,
         po.total_amount,
         po.notes,
         po.reopened_at,
         po.reopened_by,
         po.cancelled_at,
         po.cancelled_by,
         po.cancellation_reason,
         po.created_at,
         po.updated_at,
         inv.invoice_number,
         inv.payment_status AS invoice_payment_status,
         inv.grand_total AS invoice_grand_total,
         COUNT(*) OVER()::int AS total_count
       FROM parcel_orders po
       LEFT JOIN invoices inv ON inv.id = po.invoice_id
       WHERE po.company_id = $1
         AND po.created_at >= $2
         AND po.created_at < $3
         AND ${statusClause}
         ${searchClause}
       ORDER BY po.created_at DESC, po.id DESC
       LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx}`,
      pagedParams
    );
  } catch (err) {
    if (err.code === '42P01') {
      const legacyOrders = await listLegacyParcelOrders(companyId, { tab, search, range }, dbPool);
      const totalCount = legacyOrders.length;
      return {
        period: range,
        orders: legacyOrders.slice(safeOffset, safeOffset + safeLimit),
        pagination: {
          page: parsedPage,
          limit: safeLimit,
          offset: safeOffset,
          totalCount,
          totalPages: Math.max(1, Math.ceil(totalCount / safeLimit))
        }
      };
    }
    throw err;
  }

  let totalCount = ordersRes.rows[0]?.total_count !== undefined
    ? Number(ordersRes.rows[0].total_count)
    : ordersRes.rows.length;

  // Phase 5: Avoid running 4 legacy fallback queries on every call once migration 038 is active,
  // unless explicitly requested or unsynced legacy parcel records exist in the requested window.
  let legacyOrders = [];
  const shouldCheckLegacy = includeLegacy === true || includeLegacy === 'true' || (ordersRes.rows.length === 0 && parsedPage === 1);
  if (shouldCheckLegacy) {
    const syncedRefs = new Set((ordersRes.rows || []).map((r) => r.parcel_order_number));
    legacyOrders = await listLegacyParcelOrders(companyId, { tab, search, range, excludeRefs: syncedRefs }, dbPool);
    totalCount += legacyOrders.length;
  }

  if (ordersRes.rows.length === 0) {
    return {
      period: range,
      orders: legacyOrders.slice(safeOffset, safeOffset + safeLimit),
      pagination: {
        page: parsedPage,
        limit: safeLimit,
        offset: safeOffset,
        totalCount,
        totalPages: Math.max(1, Math.ceil(totalCount / safeLimit))
      }
    };
  }

  const orderIds = ordersRes.rows.map((r) => r.id);
  const parcelNums = ordersRes.rows.map((r) => r.parcel_order_number);

  const [itemsRes, kotsRes] = await Promise.all([
    dbPool.query(
      `SELECT id, parcel_order_id, product_id, brand_id, product_name_snapshot, brand_name_snapshot,
              unit_price, quantity, sent_quantity, cancelled_quantity, is_kitchen_item, notes, kot_status, created_at
       FROM parcel_order_items
       WHERE parcel_order_id = ANY($1::uuid[])
       ORDER BY created_at ASC`,
      [orderIds]
    ),
    dbPool.query(
      `SELECT id, kot_number, parcel_order_number, batch_number, status, is_additional, is_reprint, created_at
       FROM kots
       WHERE company_id = $1 AND parcel_order_number = ANY($2::varchar[])
       ORDER BY batch_number ASC, created_at ASC`,
      [companyId, parcelNums]
    )
  ]);

  const itemsByOrder = new Map();
  for (const it of itemsRes.rows) {
    if (!itemsByOrder.has(it.parcel_order_id)) itemsByOrder.set(it.parcel_order_id, []);
    itemsByOrder.get(it.parcel_order_id).push(it);
  }

  const kotsByRef = new Map();
  for (const k of kotsRes.rows) {
    if (!kotsByRef.has(k.parcel_order_number)) kotsByRef.set(k.parcel_order_number, []);
    kotsByRef.get(k.parcel_order_number).push(k);
  }

  const primaryOrders = ordersRes.rows.map(({ total_count, ...o }) => ({
    ...o,
    items: itemsByOrder.get(o.id) || [],
    kots: kotsByRef.get(o.parcel_order_number) || []
  }));

  const combined = legacyOrders.length > 0
    ? [...primaryOrders, ...legacyOrders].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, safeLimit)
    : primaryOrders;

  return {
    period: range,
    orders: combined,
    pagination: {
      page: parsedPage,
      limit: safeLimit,
      offset: safeOffset,
      totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / safeLimit))
    }
  };
}

/**
 * Fetches full detail of a single parcel order including items, KOT history, revisions, and cancellations.
 */
async function getParcelOrderDetail(companyId, parcelOrderId, dbPool = pool) {
  if (!isUuid(parcelOrderId)) {
    throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
  }

  let res;
  try {
    res = await dbPool.query(
      `SELECT po.*, inv.invoice_number, inv.payment_status AS invoice_payment_status, inv.grand_total AS invoice_grand_total
       FROM parcel_orders po
       LEFT JOIN invoices inv ON inv.id = po.invoice_id
       WHERE po.id = $1 AND po.company_id = $2`,
      [parcelOrderId, companyId]
    );
  } catch (err) {
    if (err.code !== '42P01') throw err;
    res = { rows: [] };
  }

  if (res.rows.length === 0) {
    const invRes = await dbPool.query(
      `SELECT
         i.id,
         COALESCE(NULLIF(TRIM(i.parcel_order_number), ''), i.invoice_number) AS parcel_order_number,
         i.cashier_id,
         COALESCE(i.cashier_name_snapshot, 'Cashier') AS cashier_name_snapshot,
         i.customer_name,
         i.id AS invoice_id,
         i.invoice_number,
         i.payment_status AS invoice_payment_status,
         i.grand_total AS invoice_grand_total,
         i.grand_total AS total_amount,
         i.created_at,
         CASE
           WHEN i.payment_status = 'VOIDED' THEN 'CANCELLED'
           WHEN i.payment_status = 'PAID' THEN 'COMPLETED'
           ELSE 'CREATED'
         END AS status
       FROM invoices i
       WHERE i.id = $1 AND i.company_id = $2 AND COALESCE(i.order_type, 'PARCEL') = 'PARCEL' AND COALESCE(i.is_deleted, FALSE) = FALSE`,
      [parcelOrderId, companyId]
    );
    if (invRes.rows.length === 0) {
      const kotRes = await dbPool.query(
        `SELECT k.*, COALESCE(u.full_name, u.username, 'Cashier') AS cashier_name_snapshot
         FROM kots k
         LEFT JOIN users u ON u.id = k.cashier_id
         WHERE k.id = $1 AND k.company_id = $2 AND k.order_type = 'PARCEL'`,
        [parcelOrderId, companyId]
      );
      if (kotRes.rows.length === 0) {
        throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
      }
      const kotRow = kotRes.rows[0];
      const [allKotsRes, kiRes] = await Promise.all([
        dbPool.query(
          `SELECT k.*, '[]'::json AS items FROM kots k
           WHERE k.company_id = $1 AND k.parcel_order_number = $2
           ORDER BY k.batch_number ASC, k.created_at ASC`,
          [companyId, kotRow.parcel_order_number]
        ),
        dbPool.query(
          `SELECT ki.id, p.id AS product_id, ki.item_name_snapshot AS product_name_snapshot,
                  ki.brand_name_snapshot, COALESCE(p.base_price, 0.00) AS unit_price,
                  ki.quantity, ki.quantity AS sent_quantity, TRUE AS is_kitchen_item, 'SENT'::varchar AS kot_status
           FROM kot_items ki
           LEFT JOIN products p ON p.company_id = $1 AND p.name = ki.item_name_snapshot
           WHERE ki.kot_id = $2`,
          [companyId, kotRow.id]
        )
      ]);
      const total = (kiRes.rows || []).reduce((s, r) => s + Number(r.unit_price || 0) * Number(r.quantity || 0), 0);
      return {
        id: kotRow.id,
        parcel_order_number: kotRow.parcel_order_number,
        cashier_id: kotRow.cashier_id,
        cashier_name_snapshot: kotRow.cashier_name_snapshot,
        customer_name: 'Walk-in',
        invoice_id: kotRow.invoice_id || null,
        total_amount: total.toFixed(2),
        created_at: kotRow.created_at,
        status: kotRow.status === 'CANCELLED' ? 'CANCELLED' : 'KOT_SENT',
        kot_status: kotRow.status === 'CANCELLED' ? 'CANCELLED' : 'KOT_SENT',
        revision_number: 1,
        is_legacy_record: true,
        items: kiRes.rows,
        kots: allKotsRes.rows,
        revisions: [],
        cancellations: []
      };
    }
    const legacy = invRes.rows[0];
    const [itemsRes, kotsRes] = await Promise.all([
      dbPool.query(
        `SELECT id, product_id, item_name_snapshot AS product_name_snapshot, brand_name_snapshot, unit_price,
                quantity, quantity AS sent_quantity, COALESCE(is_kitchen_item_snapshot, TRUE) AS is_kitchen_item, 'SENT'::varchar AS kot_status
         FROM invoice_items WHERE invoice_id = $1 ORDER BY id ASC`,
        [legacy.id]
      ),
      dbPool.query(
        `SELECT k.*, '[]'::json AS items FROM kots k
         WHERE k.company_id = $1 AND k.parcel_order_number = $2
         ORDER BY k.batch_number ASC, k.created_at ASC`,
        [companyId, legacy.parcel_order_number]
      )
    ]);
    return {
      ...legacy,
      kot_status: kotsRes.rows.length > 0 ? 'KOT_SENT' : 'NONE',
      revision_number: 1,
      is_legacy_record: true,
      items: itemsRes.rows,
      kots: kotsRes.rows,
      revisions: [],
      cancellations: []
    };
  }

  const order = res.rows[0];

  const [itemsRes, kotsRes, revRes, cancelRes] = await Promise.all([
    dbPool.query(`SELECT * FROM parcel_order_items WHERE parcel_order_id = $1 ORDER BY created_at ASC`, [parcelOrderId]),
    dbPool.query(
      `SELECT k.*, COALESCE(json_agg(json_build_object(
         'id', ki.id, 'itemName', ki.item_name_snapshot, 'brandName', ki.brand_name_snapshot,
         'quantity', ki.quantity, 'notes', ki.preparation_notes, 'isCancelled', ki.is_cancelled
       )) FILTER (WHERE ki.id IS NOT NULL), '[]') AS items
       FROM kots k
       LEFT JOIN kot_items ki ON ki.kot_id = k.id
       WHERE k.company_id = $1 AND k.parcel_order_number = $2
       GROUP BY k.id
       ORDER BY k.batch_number ASC, k.created_at ASC`,
      [companyId, order.parcel_order_number]
    ),
    dbPool.query(
      `SELECT * FROM parcel_order_revisions WHERE parcel_order_id = $1 ORDER BY revision_number DESC, created_at DESC`,
      [parcelOrderId]
    ),
    dbPool.query(
      `SELECT * FROM order_cancellations WHERE parcel_order_id = $1 ORDER BY created_at DESC`,
      [parcelOrderId]
    )
  ]);

  return {
    ...order,
    items: itemsRes.rows,
    kots: kotsRes.rows,
    revisions: revRes.rows,
    cancellations: cancelRes.rows
  };
}

/**
 * Reopens an eligible parcel order while preserving original parcel reference, ID, and KOT history.
 * Enforces idempotency, row locking, and blocks cancelled/voided orders.
 */
async function reopenParcelOrder(companyId, userId, parcelOrderId, { reason = 'Customer requested order update', idempotencyKey = null } = {}, dbPool = pool) {
  if (!isUuid(parcelOrderId)) {
    throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    if (idempotencyKey) {
      const keyLockHash = crypto.createHash('sha256').update(`${companyId}:parcel_reopen:${idempotencyKey}`).digest().readInt32BE(0);
      await client.query('SELECT pg_advisory_xact_lock($1)', [keyLockHash]);
      const existingIdemp = await client.query(
        `SELECT response_body FROM idempotency_keys WHERE company_id = $1 AND key = $2`,
        [companyId, idempotencyKey]
      );
      if (existingIdemp.rows.length > 0) {
        await client.query('COMMIT');
        return existingIdemp.rows[0].response_body;
      }
    }

    let orderRes;
    try {
      await client.query('SAVEPOINT sp_parcel_reopen_lookup');
      orderRes = await client.query(
        `SELECT po.*, inv.payment_status AS invoice_payment_status
         FROM parcel_orders po
         LEFT JOIN invoices inv ON inv.id = po.invoice_id
         WHERE po.id = $1 AND po.company_id = $2
         FOR UPDATE OF po`,
        [parcelOrderId, companyId]
      );
      await client.query('RELEASE SAVEPOINT sp_parcel_reopen_lookup');
    } catch (lookupErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_parcel_reopen_lookup').catch(() => {});
      if (lookupErr.code !== '42P01') throw lookupErr;
      orderRes = { rows: [] };
    }

    if (orderRes.rows.length === 0) {
      // Legacy fallback: allow reopening pre-038 parcel invoices or KOT-only parcel orders
      const invRes = await client.query(
        `SELECT id, invoice_number, parcel_order_number, payment_status
         FROM invoices
         WHERE id = $1 AND company_id = $2 AND COALESCE(order_type, 'PARCEL') = 'PARCEL' AND COALESCE(is_deleted, FALSE) = FALSE`,
        [parcelOrderId, companyId]
      );
      if (invRes.rows.length > 0) {
        const inv = invRes.rows[0];
        if (inv.payment_status === 'VOIDED') {
          throw new ParcelOrderError('Cancelled or voided parcel orders cannot be reopened.', 'ORDER_CANCELLED_CANNOT_REOPEN', 409);
        }
        const parcelRef = inv.parcel_order_number || inv.invoice_number;
        await client.query('COMMIT');
        return {
          parcelOrderId: inv.id,
          parcelOrderNumber: parcelRef,
          status: 'REOPENED',
          revisionNumber: 2,
          invoicePaid: inv.payment_status === 'PAID',
          isLegacyRecord: true,
          message: `Parcel order ${parcelRef} reopened for updates.`
        };
      }

      const kotRes = await client.query(
        `SELECT id, parcel_order_number, status
         FROM kots
         WHERE id = $1 AND company_id = $2 AND order_type = 'PARCEL'`,
        [parcelOrderId, companyId]
      );
      if (kotRes.rows.length === 0) {
        throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
      }
      const kotRow = kotRes.rows[0];
      if (kotRow.status === 'CANCELLED') {
        throw new ParcelOrderError('Cancelled or voided parcel orders cannot be reopened.', 'ORDER_CANCELLED_CANNOT_REOPEN', 409);
      }
      await client.query('COMMIT');
      return {
        parcelOrderId: kotRow.id,
        parcelOrderNumber: kotRow.parcel_order_number,
        status: 'REOPENED',
        revisionNumber: 2,
        invoicePaid: false,
        isLegacyRecord: true,
        message: `Parcel order ${kotRow.parcel_order_number} reopened for updates.`
      };
    }

    const order = orderRes.rows[0];
    if (order.status === 'CANCELLED' || order.invoice_payment_status === 'VOIDED') {
      throw new ParcelOrderError('Cancelled or voided parcel orders cannot be reopened.', 'ORDER_CANCELLED_CANNOT_REOPEN', 409);
    }

    if (order.status === 'REOPENED') {
      throw new ParcelOrderError('This parcel order is already reopened.', 'ORDER_ALREADY_REOPENED', 409);
    }

    const userRes = await client.query(`SELECT full_name, username FROM users WHERE id = $1`, [userId]);
    const userName = userRes.rows[0]?.full_name || userRes.rows[0]?.username || 'Cashier';
    const nextRevision = (order.revision_number || 1) + 1;

    await client.query(
      `UPDATE parcel_orders
       SET status = 'REOPENED',
           revision_number = $1,
           reopened_at = clock_timestamp(),
           reopened_by = $2,
           updated_at = clock_timestamp()
       WHERE id = $3`,
      [nextRevision, userId, parcelOrderId]
    );

    await client.query(
      `INSERT INTO parcel_order_revisions (
         id, company_id, parcel_order_id, revision_number, action,
         performed_by, performed_by_name, previous_status, new_status, invoice_id, details
       ) VALUES ($1, $2, $3, $4, 'ORDER_REOPENED', $5, $6, $7, 'REOPENED', $8, $9)`,
      [
        crypto.randomUUID(),
        companyId,
        parcelOrderId,
        nextRevision,
        userId,
        userName,
        order.status,
        order.invoice_id,
        JSON.stringify({ reason: String(reason || '').trim(), invoicePaid: order.invoice_payment_status === 'PAID' })
      ]
    );

    await client.query(
      `INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id, old_values, new_values)
       VALUES ($1, $2, $3, 'PARCEL_ORDER_REOPENED', 'PARCEL_ORDER', $4, $5, $6)`,
      [
        crypto.randomUUID(),
        companyId,
        userId,
        parcelOrderId,
        JSON.stringify({ status: order.status, revisionNumber: order.revision_number }),
        JSON.stringify({ status: 'REOPENED', revisionNumber: nextRevision, reason, parcelOrderNumber: order.parcel_order_number })
      ]
    );

    const responsePayload = {
      parcelOrderId,
      parcelOrderNumber: order.parcel_order_number,
      status: 'REOPENED',
      revisionNumber: nextRevision,
      invoicePaid: order.invoice_payment_status === 'PAID',
      message: `Parcel order ${order.parcel_order_number} reopened for updates.`
    };

    if (idempotencyKey) {
      const hash = crypto.createHash('sha256').update(JSON.stringify({ parcelOrderId })).digest('hex');
      await client.query(
        `INSERT INTO idempotency_keys (
           id, company_id, user_id, key, request_path, request_params_hash,
           response_status_code, response_body, status, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 200, $7, 'COMPLETED', CURRENT_TIMESTAMP + INTERVAL '24 hours')
         ON CONFLICT (company_id, key) DO NOTHING`,
        [crypto.randomUUID(), companyId, userId, idempotencyKey, `/api/v1/parcel-orders/${parcelOrderId}/reopen`, hash, JSON.stringify(responsePayload)]
      );
    }

    await client.query('COMMIT');
    return responsePayload;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Updates a reopened (or active) parcel order with newly added items or quantity increases
 * and dispatches an incremental Additional KOT containing ONLY the newly added kitchen items.
 */
async function updateReopenedParcelOrder(companyId, userId, parcelOrderId, {
  items = [],
  customerName = null,
  customerPhone = null,
  notes = null,
  sendKot = true,
  idempotencyKey = null
} = {}, dbPool = pool) {
  if (!isUuid(parcelOrderId)) {
    throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new ParcelOrderError('At least one item is required to update the parcel order.', 'EMPTY_ITEMS', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    if (idempotencyKey) {
      const keyLockHash = crypto.createHash('sha256').update(`${companyId}:parcel_update:${idempotencyKey}`).digest().readInt32BE(0);
      await client.query('SELECT pg_advisory_xact_lock($1)', [keyLockHash]);
      const existingIdemp = await client.query(
        `SELECT response_body FROM idempotency_keys WHERE company_id = $1 AND key = $2`,
        [companyId, idempotencyKey]
      );
      if (existingIdemp.rows.length > 0) {
        await client.query('COMMIT');
        return existingIdemp.rows[0].response_body;
      }
    }

    let orderRes;
    try {
      await client.query('SAVEPOINT sp_parcel_update_lookup');
      orderRes = await client.query(
        `SELECT po.*, inv.payment_status AS invoice_payment_status, inv.grand_total AS invoice_grand_total
         FROM parcel_orders po
         LEFT JOIN invoices inv ON inv.id = po.invoice_id
         WHERE po.id = $1 AND po.company_id = $2
         FOR UPDATE OF po`,
        [parcelOrderId, companyId]
      );
      await client.query('RELEASE SAVEPOINT sp_parcel_update_lookup');
    } catch (lookupErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_parcel_update_lookup').catch(() => {});
      if (lookupErr.code !== '42P01') throw lookupErr;
      orderRes = { rows: [] };
    }

    if (orderRes.rows.length === 0) {
      // Legacy fallback: dispatch incremental KOT for pre-038 parcel invoices or KOT-only orders
      let parcelRef = null;
      let invoiceId = null;
      let invoicePaid = false;

      const invRes = await client.query(
        `SELECT id, invoice_number, parcel_order_number, payment_status
         FROM invoices
         WHERE id = $1 AND company_id = $2 AND COALESCE(order_type, 'PARCEL') = 'PARCEL' AND COALESCE(is_deleted, FALSE) = FALSE`,
        [parcelOrderId, companyId]
      );
      if (invRes.rows.length > 0) {
        const inv = invRes.rows[0];
        if (inv.payment_status === 'VOIDED') {
          throw new ParcelOrderError('Cancelled parcel orders cannot be modified.', 'ORDER_CANCELLED', 409);
        }
        parcelRef = inv.parcel_order_number || inv.invoice_number;
        invoiceId = inv.id;
        invoicePaid = inv.payment_status === 'PAID';
      } else {
        const kotRes = await client.query(
          `SELECT id, parcel_order_number, invoice_id, status
           FROM kots
           WHERE id = $1 AND company_id = $2 AND order_type = 'PARCEL'`,
          [parcelOrderId, companyId]
        );
        if (kotRes.rows.length === 0) {
          throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
        }
        const kotRow = kotRes.rows[0];
        if (kotRow.status === 'CANCELLED') {
          throw new ParcelOrderError('Cancelled parcel orders cannot be modified.', 'ORDER_CANCELLED', 409);
        }
        parcelRef = kotRow.parcel_order_number;
        invoiceId = kotRow.invoice_id || null;
      }

      const userRes = await client.query(`SELECT full_name, username FROM users WHERE id = $1`, [userId]);
      const cashierName = userRes.rows[0]?.full_name || userRes.rows[0]?.username || 'Cashier';

      const productIds = items.map((i) => i.productId || i.product_id).filter(Boolean);
      const prodRes = await client.query(
        `SELECT p.id, p.name, p.base_price, p.is_kitchen_item, p.brand_id, p.category_id, b.name AS brand_name
         FROM products p
         JOIN brands b ON b.id = p.brand_id
         WHERE p.id = ANY($1::uuid[]) AND p.company_id = $2 AND p.is_active = TRUE`,
        [productIds, companyId]
      );
      const prodMap = new Map(prodRes.rows.map((p) => [p.id, p]));

      const sentRes = await client.query(
        `SELECT ki.item_name_snapshot, COALESCE(SUM(ki.quantity), 0)::int AS sent_qty
         FROM kot_items ki
         JOIN kots k ON k.id = ki.kot_id
         WHERE k.company_id = $1 AND k.parcel_order_number = $2 AND COALESCE(k.status, 'ACTIVE') != 'CANCELLED'
         GROUP BY ki.item_name_snapshot`,
        [companyId, parcelRef]
      );
      const sentByName = new Map(sentRes.rows.map((r) => [r.item_name_snapshot, r.sent_qty]));

      const incrementalKotItems = [];
      let updatedTotalNum = 0;
      let supplementalChargeAmount = 0;

      for (const raw of items) {
        const pid = raw.productId || raw.product_id;
        const prod = prodMap.get(pid);
        if (!prod) continue;
        const requestedQty = parseInt(raw.quantity, 10) || 0;
        const alreadySent = sentByName.get(prod.name) || 0;
        updatedTotalNum += requestedQty * Number(prod.base_price);
        const delta = Math.max(0, requestedQty - alreadySent);
        if (delta > 0) {
          supplementalChargeAmount += delta * Number(prod.base_price);
          if (sendKot) {
            incrementalKotItems.push({
              productId: prod.id,
              brandId: prod.brand_id,
              brandName: prod.brand_name,
              categoryId: prod.category_id,
              itemName: prod.name,
              quantity: delta,
              notes: raw.notes || null
            });
          }
        }
      }

      let newKotId = null;
      let newKotNumber = null;
      let kotDispatchResult = null;
      if (sendKot && incrementalKotItems.length > 0) {
        const batchRes = await client.query(
          `SELECT COALESCE(MAX(batch_number), 0) + 1 AS next_batch
           FROM kots WHERE company_id = $1 AND parcel_order_number = $2`,
          [companyId, parcelRef]
        );
        const nextBatch = parseInt(batchRes.rows[0].next_batch, 10) || 2;
        const isAdditional = nextBatch > 1;
        const seqRes = await client.query(`SELECT fn_get_next_kot_sequence($1, 'PARCEL') AS seq`, [companyId]);
        newKotNumber = `KOT-PCL-${String(seqRes.rows[0].seq).padStart(5, '0')}`;
        newKotId = crypto.randomUUID();

        await client.query(
          `INSERT INTO kots (
             id, company_id, invoice_id, order_type, parcel_order_number,
             kot_number, cashier_id, is_reprint, reprint_count, batch_number, is_additional, status
           ) VALUES ($1, $2, $3, 'PARCEL', $4, $5, $6, FALSE, 0, $7, $8, 'ACTIVE')`,
          [newKotId, companyId, invoiceId, parcelRef, newKotNumber, userId, nextBatch, isAdditional]
        );

        for (const kItem of incrementalKotItems) {
          await client.query(
            `INSERT INTO kot_items (
               id, kot_id, invoice_item_id, brand_id, brand_name_snapshot,
               item_name_snapshot, quantity, preparation_notes
             ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7)`,
            [crypto.randomUUID(), newKotId, kItem.brandId, kItem.brandName, kItem.itemName, kItem.quantity, kItem.notes]
          );
        }

        kotDispatchResult = await dispatchKotToKitchenPrinters(client, {
          companyId,
          kotId: newKotId,
          kotNumber: newKotNumber,
          orderType: 'PARCEL',
          parcelOrderNumber: parcelRef,
          tableNumber: null,
          cashierName,
          batchNumber: nextBatch,
          items: incrementalKotItems,
          watermark: isAdditional ? `** ADDITIONAL ORDER (BATCH #${nextBatch}) **` : null
        });
      }

      await client.query('COMMIT');
      return {
        parcelOrderId,
        parcelOrderNumber: parcelRef,
        status: 'KOT_SENT',
        revisionNumber: 2,
        totalAmount: updatedTotalNum.toFixed(2),
        supplementalChargeAmount: supplementalChargeAmount.toFixed(2),
        invoicePaid,
        kotId: newKotId,
        kotNumber: newKotNumber,
        kotDispatchedCount: incrementalKotItems.length,
        printJobs: kotDispatchResult?.printJobs || [],
        message: newKotNumber
          ? `Additional KOT #${newKotNumber} sent for ${incrementalKotItems.length} item(s).`
          : 'Parcel order updated successfully.'
      };
    }

    const order = orderRes.rows[0];
    if (order.status === 'CANCELLED' || order.invoice_payment_status === 'VOIDED') {
      throw new ParcelOrderError('Cancelled parcel orders cannot be modified.', 'ORDER_CANCELLED', 409);
    }

    const userRes = await client.query(`SELECT full_name, username FROM users WHERE id = $1`, [userId]);
    const cashierName = userRes.rows[0]?.full_name || userRes.rows[0]?.username || 'Cashier';

    const existingItemsRes = await client.query(
      `SELECT * FROM parcel_order_items WHERE parcel_order_id = $1 FOR UPDATE`,
      [parcelOrderId]
    );
    const existingByProduct = new Map(
      existingItemsRes.rows
        .filter((i) => i.kot_status !== 'CANCELLED')
        .map((i) => [i.product_id, i])
    );

    const productIds = items.map((i) => i.productId || i.product_id).filter(Boolean);
    const prodRes = await client.query(
      `SELECT p.id, p.name, p.base_price, p.is_kitchen_item, p.brand_id, p.category_id, b.name AS brand_name
       FROM products p
       JOIN brands b ON b.id = p.brand_id
       WHERE p.id = ANY($1::uuid[]) AND p.company_id = $2 AND p.is_active = TRUE`,
      [productIds, companyId]
    );
    const prodMap = new Map(prodRes.rows.map((p) => [p.id, p]));

    const incrementalKotItems = [];
    let supplementalChargeAmount = 0;

    for (const raw of items) {
      const pid = raw.productId || raw.product_id;
      const prod = prodMap.get(pid);
      if (!prod) continue;

      const requestedQty = parseInt(raw.quantity, 10) || 0;
      const existingItem = existingByProduct.get(pid);

      if (existingItem) {
        if (requestedQty < existingItem.sent_quantity) {
          throw new ParcelOrderError(
            `Cannot reduce "${prod.name}" below already-sent KOT quantity (${existingItem.sent_quantity}). Use item cancellation instead.`,
            'USE_ITEM_CANCELLATION',
            400
          );
        }
        const delta = requestedQty - existingItem.quantity;
        const unsentKitchenDelta = Math.max(0, requestedQty - existingItem.sent_quantity);

        if (delta > 0) {
          supplementalChargeAmount += delta * Number(prod.base_price);
        }

        const nextSent = sendKot ? requestedQty : existingItem.sent_quantity;
        const nextKotStatus = nextSent >= requestedQty ? 'SENT' : 'PARTIALLY_SENT';

        await client.query(
          `UPDATE parcel_order_items
           SET quantity = $1,
               sent_quantity = $2,
               kot_status = $3,
               notes = COALESCE($4, notes),
               updated_at = clock_timestamp()
           WHERE id = $5`,
          [requestedQty, nextSent, nextKotStatus, raw.notes || null, existingItem.id]
        );
        const { syncOrderLineReservationTx } = require('./stock-lifecycle.service');
        await syncOrderLineReservationTx(client, {
          companyId, sourceType: 'PARCEL_ORDER_ITEM', sourceId: existingItem.id,
          productId: prod.id, orderedQuantity: requestedQty, orderType: 'PARCEL', userId,
          boundRecipeVersion: existingItem.recipe_version || null
        });

        if (sendKot && unsentKitchenDelta > 0) {
          incrementalKotItems.push({
            productId: prod.id,
            brandId: prod.brand_id,
            brandName: prod.brand_name,
            categoryId: prod.category_id,
            itemName: prod.name,
            quantity: unsentKitchenDelta,
            notes: raw.notes || existingItem.notes || null
          });
        }
      } else if (requestedQty > 0) {
        supplementalChargeAmount += requestedQty * Number(prod.base_price);
        const nextSent = sendKot ? requestedQty : 0;
        const itemKotStatus = sendKot ? 'SENT' : 'PENDING';

        const poiId = crypto.randomUUID();
        await client.query(
          `INSERT INTO parcel_order_items (
             id, company_id, parcel_order_id, product_id, brand_id,
             product_name_snapshot, brand_name_snapshot, unit_price,
             quantity, sent_quantity, is_kitchen_item, notes, kot_status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            poiId,
            companyId,
            parcelOrderId,
            prod.id,
            prod.brand_id,
            prod.name,
            prod.brand_name,
            prod.base_price,
            requestedQty,
            nextSent,
            true,
            raw.notes || null,
            itemKotStatus
          ]
        );
        const { syncOrderLineReservationTx } = require('./stock-lifecycle.service');
        await syncOrderLineReservationTx(client, {
          companyId, sourceType: 'PARCEL_ORDER_ITEM', sourceId: poiId,
          productId: prod.id, orderedQuantity: requestedQty, orderType: 'PARCEL', userId
        });

        if (sendKot) {
          incrementalKotItems.push({
            productId: prod.id,
            brandId: prod.brand_id,
            brandName: prod.brand_name,
            categoryId: prod.category_id,
            itemName: prod.name,
            quantity: requestedQty,
            notes: raw.notes || null
          });
        }
      }
    }

    // Dispatch incremental KOT if there are new kitchen items
    let newKotId = null;
    let newKotNumber = null;
    let kotDispatchResult = null;

    if (sendKot && incrementalKotItems.length > 0) {
      const batchRes = await client.query(
        `SELECT COALESCE(MAX(batch_number), 0) + 1 AS next_batch
         FROM kots WHERE company_id = $1 AND parcel_order_number = $2`,
        [companyId, order.parcel_order_number]
      );
      const nextBatch = parseInt(batchRes.rows[0].next_batch, 10) || 2;
      const isAdditional = nextBatch > 1;

      const seqRes = await client.query(`SELECT fn_get_next_kot_sequence($1, 'PARCEL') AS seq`, [companyId]);
      newKotNumber = `KOT-PCL-${String(seqRes.rows[0].seq).padStart(5, '0')}`;
      newKotId = crypto.randomUUID();

      await client.query(
        `INSERT INTO kots (
           id, company_id, invoice_id, order_type, parcel_order_number,
           kot_number, cashier_id, is_reprint, reprint_count, batch_number, is_additional, status
         ) VALUES ($1, $2, $3, 'PARCEL', $4, $5, $6, FALSE, 0, $7, $8, 'ACTIVE')`,
        [newKotId, companyId, order.invoice_id, order.parcel_order_number, newKotNumber, userId, nextBatch, isAdditional]
      );

      for (const kItem of incrementalKotItems) {
        await client.query(
          `INSERT INTO kot_items (
             id, kot_id, invoice_item_id, brand_id, brand_name_snapshot,
             item_name_snapshot, quantity, preparation_notes
           ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7)`,
          [crypto.randomUUID(), newKotId, kItem.brandId, kItem.brandName, kItem.itemName, kItem.quantity, kItem.notes]
        );
      }

      kotDispatchResult = await dispatchKotToKitchenPrinters(client, {
        companyId,
        kotId: newKotId,
        kotNumber: newKotNumber,
        orderType: 'PARCEL',
        parcelOrderNumber: order.parcel_order_number,
        tableNumber: null,
        cashierName,
        batchNumber: nextBatch,
        items: incrementalKotItems,
        watermark: isAdditional ? `** ADDITIONAL ORDER (BATCH #${nextBatch}) **` : null
      });
    }

    const totalRes = await client.query(
      `SELECT COALESCE(SUM(quantity * unit_price), 0.00)::numeric(12,2) AS total_amount
       FROM parcel_order_items
       WHERE parcel_order_id = $1 AND kot_status != 'CANCELLED' AND quantity > 0`,
      [parcelOrderId]
    );
    const updatedTotal = Number(totalRes.rows[0].total_amount || 0).toFixed(2);
    const nextRevision = (order.revision_number || 1) + 1;

    await client.query(
      `UPDATE parcel_orders
       SET customer_name = COALESCE($1, customer_name),
           customer_phone = COALESCE($2, customer_phone),
           notes = COALESCE($3, notes),
           total_amount = $4,
           kot_status = CASE WHEN $5::uuid IS NOT NULL THEN 'ADDITIONAL_KOT_SENT' ELSE kot_status END,
           revision_number = $6,
           updated_at = clock_timestamp()
       WHERE id = $7`,
      [customerName || null, customerPhone || null, notes || null, updatedTotal, newKotId, nextRevision, parcelOrderId]
    );

    await client.query(
      `INSERT INTO parcel_order_revisions (
         id, company_id, parcel_order_id, revision_number, action,
         performed_by, performed_by_name, previous_status, new_status, kot_id, invoice_id, details
       ) VALUES ($1, $2, $3, $4, 'ORDER_UPDATED', $5, $6, $7, $8, $9, $10, $11)`,
      [
        crypto.randomUUID(),
        companyId,
        parcelOrderId,
        nextRevision,
        userId,
        cashierName,
        order.status,
        order.status,
        newKotId,
        order.invoice_id,
        JSON.stringify({
          incrementalKotItemsCount: incrementalKotItems.length,
          supplementalChargeAmount: supplementalChargeAmount.toFixed(2),
          updatedTotal
        })
      ]
    );

    const responsePayload = {
      parcelOrderId,
      parcelOrderNumber: order.parcel_order_number,
      status: order.status,
      revisionNumber: nextRevision,
      totalAmount: updatedTotal,
      supplementalChargeAmount: supplementalChargeAmount.toFixed(2),
      invoicePaid: order.invoice_payment_status === 'PAID',
      kotId: newKotId,
      kotNumber: newKotNumber,
      kotDispatchedCount: incrementalKotItems.length,
      printJobs: kotDispatchResult?.printJobs || [],
      message: newKotNumber
        ? `Additional KOT #${newKotNumber} sent for ${incrementalKotItems.length} item(s).`
        : 'Parcel order updated successfully.'
    };

    if (idempotencyKey) {
      const hash = crypto.createHash('sha256').update(JSON.stringify({ parcelOrderId, items })).digest('hex');
      await client.query(
        `INSERT INTO idempotency_keys (
           id, company_id, user_id, key, request_path, request_params_hash,
           response_status_code, response_body, status, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 200, $7, 'COMPLETED', CURRENT_TIMESTAMP + INTERVAL '24 hours')
         ON CONFLICT (company_id, key) DO NOTHING`,
        [crypto.randomUUID(), companyId, userId, idempotencyKey, `/api/v1/parcel-orders/${parcelOrderId}/update`, hash, JSON.stringify(responsePayload)]
      );
    }

    await client.query('COMMIT');
    return responsePayload;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cancels an entire parcel order or selected parcel items, preserving history
 * and dispatching a KITCHEN_KOT cancellation ticket if any cancelled items were sent to kitchen.
 */
async function cancelParcelOrder(companyId, userId, userRole, parcelOrderId, { reason, items = null, idempotencyKey = null, prepared = false } = {}, dbPool = pool) {
  if (!isUuid(parcelOrderId)) {
    throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
  }
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new ParcelOrderError('Cancellation reason is required.', 'CANCELLATION_REASON_REQUIRED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    if (idempotencyKey) {
      const keyLockHash = crypto.createHash('sha256').update(`${companyId}:parcel_cancel:${idempotencyKey}`).digest().readInt32BE(0);
      await client.query('SELECT pg_advisory_xact_lock($1)', [keyLockHash]);
      const existingIdemp = await client.query(
        `SELECT response_body FROM idempotency_keys WHERE company_id = $1 AND key = $2`,
        [companyId, idempotencyKey]
      );
      if (existingIdemp.rows.length > 0) {
        await client.query('COMMIT');
        return existingIdemp.rows[0].response_body;
      }
    }

    let orderRes;
    try {
      await client.query('SAVEPOINT sp_parcel_cancel_lookup');
      orderRes = await client.query(
        `SELECT po.*, inv.payment_status AS invoice_payment_status
         FROM parcel_orders po
         LEFT JOIN invoices inv ON inv.id = po.invoice_id
         WHERE po.id = $1 AND po.company_id = $2
         FOR UPDATE OF po`,
        [parcelOrderId, companyId]
      );
      await client.query('RELEASE SAVEPOINT sp_parcel_cancel_lookup');
    } catch (lookupErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_parcel_cancel_lookup').catch(() => {});
      if (lookupErr.code !== '42P01') throw lookupErr;
      orderRes = { rows: [] };
    }

    if (orderRes.rows.length === 0) {
      // Legacy fallback: cancel parcel invoice stored directly in invoices (pre-038)
      const invRes = await client.query(
        `SELECT i.id, i.invoice_number, i.parcel_order_number, i.payment_status, i.grand_total
         FROM invoices i
         WHERE i.id = $1 AND i.company_id = $2 AND COALESCE(i.order_type, 'PARCEL') = 'PARCEL' AND COALESCE(i.is_deleted, FALSE) = FALSE
         FOR UPDATE OF i`,
        [parcelOrderId, companyId]
      );
      if (invRes.rows.length === 0) {
        // Legacy KOT-only parcel order cancellation (before invoice was created)
        const kotLookupRes = await client.query(
          `SELECT id, parcel_order_number, kot_number, status
           FROM kots
           WHERE id = $1 AND company_id = $2 AND order_type = 'PARCEL'
           FOR UPDATE`,
          [parcelOrderId, companyId]
        );
        if (kotLookupRes.rows.length === 0) {
          throw new ParcelOrderError('Parcel order not found.', 'PARCEL_ORDER_NOT_FOUND', 404);
        }
        const kotRow = kotLookupRes.rows[0];
        if (kotRow.status === 'CANCELLED') {
          throw new ParcelOrderError('Parcel order is already cancelled.', 'ORDER_ALREADY_CANCELLED', 409);
        }

        const userRes = await client.query(`SELECT full_name, username FROM users WHERE id = $1`, [userId]);
        const userName = userRes.rows[0]?.full_name || userRes.rows[0]?.username || 'Cashier';
        const userUsername = userRes.rows[0]?.username || 'cashier';

        const kiRes = await client.query(
          `SELECT ki.item_name_snapshot, ki.brand_name_snapshot, ki.quantity, p.category_id
           FROM kot_items ki
           LEFT JOIN products p ON p.company_id = $1 AND p.name = ki.item_name_snapshot
           WHERE ki.kot_id = $2`,
          [companyId, kotRow.id]
        );
        const cancelledSummary = kiRes.rows.map((r) => ({
          itemName: r.item_name_snapshot,
          brandName: r.brand_name_snapshot,
          quantity: r.quantity,
          categoryId: r.category_id
        }));

        await client.query(
          `UPDATE kots SET status = 'CANCELLED'
           WHERE company_id = $1 AND parcel_order_number = $2`,
          [companyId, kotRow.parcel_order_number]
        );

        let cancelDispatch = null;
        if (cancelledSummary.length > 0) {
          cancelDispatch = await dispatchCancellationKot(client, {
            companyId,
            userId,
            userName,
            userUsername,
            userRole: userRole || 'CASHIER',
            orderType: 'PARCEL',
            cancellationScope: 'FULL_ORDER',
            orderReference: kotRow.parcel_order_number,
            parcelOrderId: null,
            parcelOrderNumber: kotRow.parcel_order_number,
            invoiceId: null,
            originalKotId: kotRow.id,
            originalKotNumber: kotRow.kot_number,
            reason: cleanReason,
            cancelledItems: cancelledSummary
          });
        }

        await client.query(
          `INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id, old_values, new_values)
           VALUES ($1, $2, $3, 'PARCEL_ORDER_CANCELLED', 'KOT', $4, $5, $6)`,
          [
            crypto.randomUUID(),
            companyId,
            userId,
            kotRow.id,
            JSON.stringify({ status: kotRow.status, parcelOrderNumber: kotRow.parcel_order_number }),
            JSON.stringify({ status: 'CANCELLED', reason: cleanReason, cancelledItems: cancelledSummary, printJobId: cancelDispatch?.printJobId || null })
          ]
        );

        await client.query('COMMIT');
        return {
          parcelOrderId: kotRow.id,
          parcelOrderNumber: kotRow.parcel_order_number,
          status: 'CANCELLED',
          isFullCancel: true,
          updatedTotal: '0.00',
          cancellationId: cancelDispatch?.cancellationId || null,
          printJobId: cancelDispatch?.printJobId || null,
          printJobs: cancelDispatch?.printJobs || [],
          cancelledItems: cancelledSummary,
          message: `Parcel order ${kotRow.parcel_order_number} cancelled${cancelDispatch ? ' and cancellation KOT sent to kitchen.' : '.'}`
        };
      }
      const inv = invRes.rows[0];
      if (inv.payment_status === 'VOIDED') {
        throw new ParcelOrderError('Parcel order is already cancelled.', 'ORDER_ALREADY_CANCELLED', 409);
      }
      if (inv.payment_status === 'PAID' && !['ADMIN', 'STORE_MANAGER'].includes(String(userRole || '').toUpperCase())) {
        throw new ParcelOrderError('Paid parcel orders cannot be cancelled by a cashier. Issue a refund or contact a manager.', 'PAID_ORDER_CANCEL_FORBIDDEN', 403);
      }

      const userRes = await client.query(`SELECT full_name, username FROM users WHERE id = $1`, [userId]);
      const userName = userRes.rows[0]?.full_name || userRes.rows[0]?.username || 'Cashier';
      const userUsername = userRes.rows[0]?.username || 'cashier';

      const invItemsRes = await client.query(
        `SELECT ii.id, ii.item_name_snapshot, ii.brand_name_snapshot, ii.quantity, p.category_id
         FROM invoice_items ii
         LEFT JOIN products p ON p.id = ii.product_id
         WHERE ii.invoice_id = $1`,
        [inv.id]
      );
      const cancelledSummary = invItemsRes.rows.map((r) => ({
        itemName: r.item_name_snapshot,
        brandName: r.brand_name_snapshot,
        quantity: r.quantity,
        categoryId: r.category_id
      }));

      const parcelRef = inv.parcel_order_number || inv.invoice_number;
      const latestKotRes = await client.query(
        `SELECT id, kot_number FROM kots
         WHERE company_id = $1 AND parcel_order_number = $2
         ORDER BY batch_number DESC, created_at DESC LIMIT 1`,
        [companyId, parcelRef]
      );
      const origKot = latestKotRes.rows[0] || null;

      await client.query(
        `UPDATE invoices SET payment_status = 'VOIDED' WHERE id = $1`,
        [inv.id]
      );

      await reconcileInvoicePointsTx(client, {
        companyId,
        invoiceId: inv.id,
        transactionType: 'VOID_REVERSAL',
        userId,
        reason: cleanReason
      });
      await reconcileStreakForInvoiceTx(client, {
        companyId,
        invoiceId: inv.id,
        transactionType: 'VOID_REVERSAL',
        userId,
        reason: cleanReason
      });
      await reconcileRewardForInvoiceLifecycleTx(client, {
        companyId,
        invoiceId: inv.id,
        actionType: 'PARCEL_CANCEL',
        userId,
        reason: cleanReason
      });

      let cancelDispatch = null;
      if (cancelledSummary.length > 0) {
        cancelDispatch = await dispatchCancellationKot(client, {
          companyId,
          userId,
          userName,
          userUsername,
          userRole: userRole || 'CASHIER',
          orderType: 'PARCEL',
          cancellationScope: 'FULL_ORDER',
          orderReference: parcelRef,
          parcelOrderId: null,
          parcelOrderNumber: parcelRef,
          invoiceId: inv.id,
          originalKotId: origKot?.id || null,
          originalKotNumber: origKot?.kot_number || null,
          reason: cleanReason,
          cancelledItems: cancelledSummary
        });
      }

      await client.query(
        `INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id, old_values, new_values)
         VALUES ($1, $2, $3, 'PARCEL_ORDER_CANCELLED', 'INVOICE', $4, $5, $6)`,
        [
          crypto.randomUUID(),
          companyId,
          userId,
          inv.id,
          JSON.stringify({ status: inv.payment_status, totalAmount: inv.grand_total }),
          JSON.stringify({ status: 'VOIDED', reason: cleanReason, cancelledItems: cancelledSummary, printJobId: cancelDispatch?.printJobId || null })
        ]
      );

      await client.query('COMMIT');
      return {
        parcelOrderId: inv.id,
        parcelOrderNumber: parcelRef,
        status: 'CANCELLED',
        isFullCancel: true,
        updatedTotal: '0.00',
        cancellationId: cancelDispatch?.cancellationId || null,
        printJobId: cancelDispatch?.printJobId || null,
        printJobs: cancelDispatch?.printJobs || [],
        cancelledItems: cancelledSummary,
        message: `Parcel order ${parcelRef} cancelled${cancelDispatch ? ' and cancellation KOT sent to kitchen.' : '.'}`
      };
    }

    const order = orderRes.rows[0];
    if (order.status === 'CANCELLED') {
      throw new ParcelOrderError('Parcel order is already cancelled.', 'ORDER_ALREADY_CANCELLED', 409);
    }
    if (order.invoice_payment_status === 'PAID' && !['ADMIN', 'STORE_MANAGER'].includes(String(userRole || '').toUpperCase())) {
      throw new ParcelOrderError('Paid parcel orders cannot be cancelled by a cashier. Issue a refund or contact a manager.', 'PAID_ORDER_CANCEL_FORBIDDEN', 403);
    }

    const userRes = await client.query(`SELECT full_name, username FROM users WHERE id = $1`, [userId]);
    const userName = userRes.rows[0]?.full_name || userRes.rows[0]?.username || 'Cashier';
    const userUsername = userRes.rows[0]?.username || 'cashier';

    const orderItemsRes = await client.query(
      `SELECT poi.*, p.category_id
       FROM parcel_order_items poi
       LEFT JOIN products p ON p.id = poi.product_id
       WHERE poi.parcel_order_id = $1 AND poi.kot_status != 'CANCELLED' AND poi.quantity > 0
       FOR UPDATE OF poi`,
      [parcelOrderId]
    );

    const isPartial = Array.isArray(items) && items.length > 0;
    const cancelTargets = new Map();
    if (isPartial) {
      for (const reqIt of items) {
        const itemId = reqIt.itemId || reqIt.id;
        const qty = parseInt(reqIt.quantity, 10) || 0;
        if (itemId && qty > 0) cancelTargets.set(itemId, qty);
      }
      if (cancelTargets.size === 0) {
        throw new ParcelOrderError('Select at least one item quantity to cancel.', 'INVALID_CANCEL_ITEMS', 400);
      }
    }

    const kitchenCancelledItems = [];
    const allCancelledSummary = [];
    let remainingActiveCount = 0;

    for (const row of orderItemsRes.rows) {
      const cancelQty = isPartial ? Math.min(row.quantity, cancelTargets.get(row.id) || 0) : row.quantity;
      if (cancelQty <= 0) {
        remainingActiveCount++;
        continue;
      }

      const newQty = row.quantity - cancelQty;
      const prevSent = row.sent_quantity || 0;
      const sentCancelled = Math.max(0, Math.min(cancelQty, prevSent - Math.max(0, newQty)));
      const newSent = Math.max(0, prevSent - sentCancelled);
      const newCancelledTotal = (row.cancelled_quantity || 0) + cancelQty;
      const nextKotStatus = newQty === 0 ? 'CANCELLED' : row.kot_status;

      if (newQty > 0) remainingActiveCount++;

      await client.query(
        `UPDATE parcel_order_items
         SET quantity = $1,
             sent_quantity = $2,
             cancelled_quantity = $3,
             kot_status = $4,
             updated_at = clock_timestamp()
         WHERE id = $5`,
        [newQty, newSent, newCancelledTotal, nextKotStatus, row.id]
      );

      const { releaseOrderLineReservationTx } = require('./stock-lifecycle.service');
      await releaseOrderLineReservationTx(client, {
        companyId,
        sourceType: 'PARCEL_ORDER_ITEM',
        sourceId: row.id,
        cancelledQty: cancelQty,
        totalQtyBefore: row.quantity,
        prepared: Boolean(prepared),
        userId,
        reason: cleanReason || 'Parcel item cancelled'
      });

      allCancelledSummary.push({
        itemName: row.product_name_snapshot,
        brandName: row.brand_name_snapshot,
        quantity: cancelQty,
        categoryId: row.category_id
      });

      if (sentCancelled > 0 || prevSent > 0) {
        kitchenCancelledItems.push({
          itemName: row.product_name_snapshot,
          brandName: row.brand_name_snapshot,
          quantity: sentCancelled > 0 ? sentCancelled : cancelQty,
          categoryId: row.category_id
        });
      }
    }

    const isFullCancel = !isPartial || remainingActiveCount === 0;
    const latestKotRes = await client.query(
      `SELECT id, kot_number FROM kots
       WHERE company_id = $1 AND parcel_order_number = $2 AND is_reprint = FALSE
       ORDER BY batch_number DESC, created_at DESC LIMIT 1`,
      [companyId, order.parcel_order_number]
    );
    const origKot = latestKotRes.rows[0] || null;

    const kotItemsToCancel = kitchenCancelledItems.length > 0 ? kitchenCancelledItems : allCancelledSummary;
    let cancelDispatch = null;
    if (kotItemsToCancel.length > 0) {
      cancelDispatch = await dispatchCancellationKot(client, {
        companyId,
        userId,
        userName,
        userUsername,
        userRole,
        orderType: 'PARCEL',
        cancellationScope: isFullCancel ? 'FULL_ORDER' : 'PARTIAL_ITEMS',
        orderReference: order.parcel_order_number,
        parcelOrderId,
        parcelOrderNumber: order.parcel_order_number,
        invoiceId: order.invoice_id,
        originalKotId: origKot?.id || null,
        originalKotNumber: origKot?.kot_number || null,
        reason: cleanReason,
        cancelledItems: kotItemsToCancel
      });
    }

    const totalRes = await client.query(
      `SELECT COALESCE(SUM(quantity * unit_price), 0.00)::numeric(12,2) AS total_amount
       FROM parcel_order_items
       WHERE parcel_order_id = $1 AND kot_status != 'CANCELLED' AND quantity > 0`,
      [parcelOrderId]
    );
    const updatedTotal = Number(totalRes.rows[0].total_amount || 0).toFixed(2);
    const nextRevision = (order.revision_number || 1) + 1;
    const nextStatus = isFullCancel ? 'CANCELLED' : order.status;

    await client.query(
      `UPDATE parcel_orders
       SET status = $1,
           kot_status = CASE WHEN $2 THEN 'CANCELLED' ELSE kot_status END,
           total_amount = $3,
           revision_number = $4,
           cancelled_at = CASE WHEN $2 THEN clock_timestamp() ELSE cancelled_at END,
           cancelled_by = CASE WHEN $2 THEN $5 ELSE cancelled_by END,
           cancellation_reason = CASE WHEN $2 THEN $6 ELSE cancellation_reason END,
           updated_at = clock_timestamp()
       WHERE id = $7`,
      [nextStatus, isFullCancel, updatedTotal, nextRevision, userId, cleanReason, parcelOrderId]
    );

    if (isFullCancel && order.invoice_id && order.invoice_payment_status === 'PENDING') {
      await client.query(
        `UPDATE invoices
         SET payment_status = 'VOIDED', void_reason = $1, voided_by_user_id = $2, voided_at = clock_timestamp()
         WHERE id = $3`,
        [cleanReason, userId, order.invoice_id]
      );
    }

    await client.query(
      `INSERT INTO parcel_order_revisions (
         id, company_id, parcel_order_id, revision_number, action,
         performed_by, performed_by_name, previous_status, new_status, kot_id, invoice_id, details
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        crypto.randomUUID(),
        companyId,
        parcelOrderId,
        nextRevision,
        isFullCancel ? 'ORDER_CANCELLED' : 'ITEMS_CANCELLED',
        userId,
        userName,
        order.status,
        nextStatus,
        origKot?.id || null,
        order.invoice_id,
        JSON.stringify({ reason: cleanReason, cancelledItems: allCancelledSummary, printJobId: cancelDispatch?.printJobId || null })
      ]
    );

    await client.query(
      `INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id, old_values, new_values)
       VALUES ($1, $2, $3, $4, 'PARCEL_ORDER', $5, $6, $7)`,
      [
        crypto.randomUUID(),
        companyId,
        userId,
        isFullCancel ? 'PARCEL_ORDER_CANCELLED' : 'PARCEL_ITEMS_CANCELLED',
        parcelOrderId,
        JSON.stringify({ status: order.status, totalAmount: order.total_amount }),
        JSON.stringify({ status: nextStatus, reason: cleanReason, cancelledItems: allCancelledSummary, printJobId: cancelDispatch?.printJobId || null })
      ]
    );

    const responsePayload = {
      parcelOrderId,
      parcelOrderNumber: order.parcel_order_number,
      status: nextStatus,
      isFullCancel,
      updatedTotal,
      cancellationId: cancelDispatch?.cancellationId || null,
      printJobId: cancelDispatch?.printJobId || null,
      printJobs: cancelDispatch?.printJobs || [],
      cancelledItems: allCancelledSummary,
      message: isFullCancel
        ? `Parcel order ${order.parcel_order_number} cancelled${cancelDispatch ? ' and cancellation KOT sent to kitchen.' : '.'}`
        : `Selected items cancelled${cancelDispatch ? ' and cancellation KOT sent to kitchen.' : '.'}`
    };

    if (idempotencyKey) {
      const hash = crypto.createHash('sha256').update(JSON.stringify({ parcelOrderId, reason: cleanReason, items })).digest('hex');
      await client.query(
        `INSERT INTO idempotency_keys (
           id, company_id, user_id, key, request_path, request_params_hash,
           response_status_code, response_body, status, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 200, $7, 'COMPLETED', CURRENT_TIMESTAMP + INTERVAL '24 hours')
         ON CONFLICT (company_id, key) DO NOTHING`,
        [crypto.randomUUID(), companyId, userId, idempotencyKey, `/api/v1/parcel-orders/${parcelOrderId}/cancel`, hash, JSON.stringify(responsePayload)]
      );
    }

    await client.query('COMMIT');
    return responsePayload;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  ParcelOrderError,
  syncParcelOrderFromKot,
  syncParcelOrderFromInvoice,
  listParcelOrders,
  getParcelOrderDetail,
  reopenParcelOrder,
  updateReopenedParcelOrder,
  cancelParcelOrder
};
