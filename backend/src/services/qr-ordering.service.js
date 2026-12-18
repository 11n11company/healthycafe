const crypto = require('crypto');
const { pool } = require('../config/database');
const { calculateLineTax } = require('./gst-calculation.service');
const { stringToPaise, paiseToString } = require('../utils/tax-decimal');
const {
  openTableSession,
  addOrUpdateTableItems,
  sendKotForTableSession
} = require('./table.service');
const { dispatchCancellationKot } = require('./kot.service');
const {
  publishCashierEvent,
  publishCustomerOrderEvent,
  subscribeCustomerOrderStream
} = require('./realtime-events.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,128}$/;

function hashOrderingCookie(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || ''), 'utf8').digest('hex');
}

function generateOrderingCookieToken() {
  return crypto.randomBytes(24).toString('base64url');
}

class QrOrderingError extends Error {
  constructor(message, code = 'QR_ORDERING_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'QrOrderingError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const DEFAULT_SETTINGS = Object.freeze({
  qr_ordering_enabled: false,
  fulfillment_mode: 'CASHIER_ONLY',
  require_staff_approval: true,
  notification_sound_enabled: true,
  customer_tracking_enabled: true,
  special_instructions_enabled: true,
  max_qty_per_item: 10,
  max_distinct_items_per_order: 20,
  max_total_units_per_order: 40,
  max_pending_orders_per_table: 5,
  pending_expiry_minutes: 15
});

function validateUuid(value, label = 'ID') {
  if (!value || !UUID_REGEX.test(String(value).trim())) {
    throw new QrOrderingError(`Invalid ${label} format.`, 'INVALID_UUID', 400);
  }
  return String(value).trim();
}

function mapSettingsRow(row, companyId) {
  if (!row) {
    return {
      company_id: companyId,
      ...DEFAULT_SETTINGS,
      updated_by: null,
      updated_at: null
    };
  }
  return {
    company_id: row.company_id,
    qr_ordering_enabled: Boolean(row.qr_ordering_enabled),
    fulfillment_mode: row.fulfillment_mode === 'CASHIER_KOT' ? 'CASHIER_KOT' : 'CASHIER_ONLY',
    require_staff_approval: true,
    notification_sound_enabled: Boolean(row.notification_sound_enabled),
    customer_tracking_enabled: Boolean(row.customer_tracking_enabled),
    special_instructions_enabled: Boolean(row.special_instructions_enabled),
    max_qty_per_item: Number(row.max_qty_per_item),
    max_distinct_items_per_order: Number(row.max_distinct_items_per_order),
    max_total_units_per_order: Number(row.max_total_units_per_order),
    max_pending_orders_per_table: Number(row.max_pending_orders_per_table),
    pending_expiry_minutes: Number(row.pending_expiry_minutes),
    updated_by: row.updated_by || null,
    updated_at: row.updated_at || null
  };
}

function parseIntBounded(val, label, min, max, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new QrOrderingError(`${label} must be an integer between ${min} and ${max}.`, 'INVALID_SETTING', 400);
  }
  return num;
}

async function recordAuditEventTx(client, {
  companyId,
  userId = null,
  action,
  entityType,
  entityId,
  oldValues = null,
  newValues = null,
  ipAddress = null,
  userAgent = null
}) {
  await client.query(
    `INSERT INTO audit_logs (
       id, company_id, user_id, action, entity_type, entity_id,
       old_values, new_values, ip_address, user_agent
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      crypto.randomUUID(),
      companyId,
      userId,
      action,
      entityType,
      entityId,
      oldValues ? JSON.stringify(oldValues) : null,
      newValues ? JSON.stringify(newValues) : null,
      ipAddress,
      userAgent
    ]
  );
}

async function recordOrderEventTx(client, {
  companyId,
  orderId,
  previousStatus = null,
  newStatus,
  actorType,
  actorUserId = null,
  reason = null
}) {
  await client.query(
    `INSERT INTO qr_customer_order_events (
       id, company_id, order_id, previous_status, new_status, actor_type, actor_user_id, reason
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      crypto.randomUUID(),
      companyId,
      orderId,
      previousStatus,
      newStatus,
      actorType,
      actorUserId,
      reason ? String(reason).trim().slice(0, 300) : null
    ]
  );
}

async function getQrOrderingSettings(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT * FROM qr_ordering_settings WHERE company_id = $1`,
    [companyId]
  );
  return mapSettingsRow(res.rows[0] || null, companyId);
}

async function updateQrOrderingSettings(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  if (payload.require_staff_approval === false) {
    throw new QrOrderingError(
      'Staff approval is mandatory for all QR customer orders and cannot be disabled.',
      'STAFF_APPROVAL_REQUIRED',
      400
    );
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query(
      `SELECT * FROM qr_ordering_settings WHERE company_id = $1 FOR UPDATE`,
      [companyId]
    );
    const current = mapSettingsRow(existingRes.rows[0] || null, companyId);

    const fulfillmentMode = payload.fulfillment_mode !== undefined
      ? String(payload.fulfillment_mode).trim().toUpperCase()
      : current.fulfillment_mode;
    if (!['CASHIER_ONLY', 'CASHIER_KOT'].includes(fulfillmentMode)) {
      throw new QrOrderingError('fulfillment_mode must be CASHIER_ONLY or CASHIER_KOT.', 'INVALID_SETTING', 400);
    }

    const next = {
      qr_ordering_enabled: payload.qr_ordering_enabled !== undefined ? Boolean(payload.qr_ordering_enabled) : current.qr_ordering_enabled,
      fulfillment_mode: fulfillmentMode,
      require_staff_approval: true,
      notification_sound_enabled: payload.notification_sound_enabled !== undefined ? Boolean(payload.notification_sound_enabled) : current.notification_sound_enabled,
      customer_tracking_enabled: payload.customer_tracking_enabled !== undefined ? Boolean(payload.customer_tracking_enabled) : current.customer_tracking_enabled,
      special_instructions_enabled: payload.special_instructions_enabled !== undefined ? Boolean(payload.special_instructions_enabled) : current.special_instructions_enabled,
      max_qty_per_item: parseIntBounded(payload.max_qty_per_item, 'max_qty_per_item', 1, 50, current.max_qty_per_item),
      max_distinct_items_per_order: parseIntBounded(payload.max_distinct_items_per_order, 'max_distinct_items_per_order', 1, 50, current.max_distinct_items_per_order),
      max_total_units_per_order: parseIntBounded(payload.max_total_units_per_order, 'max_total_units_per_order', 1, 200, current.max_total_units_per_order),
      max_pending_orders_per_table: parseIntBounded(payload.max_pending_orders_per_table, 'max_pending_orders_per_table', 1, 20, current.max_pending_orders_per_table),
      pending_expiry_minutes: parseIntBounded(payload.pending_expiry_minutes, 'pending_expiry_minutes', 1, 120, current.pending_expiry_minutes)
    };

    const upsertRes = await client.query(
      `INSERT INTO qr_ordering_settings (
         company_id, qr_ordering_enabled, fulfillment_mode, require_staff_approval,
         notification_sound_enabled, customer_tracking_enabled, special_instructions_enabled,
         max_qty_per_item, max_distinct_items_per_order, max_total_units_per_order,
         max_pending_orders_per_table, pending_expiry_minutes, updated_by, updated_at
       ) VALUES ($1, $2, $3, TRUE, $4, $5, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP)
       ON CONFLICT (company_id) DO UPDATE SET
         qr_ordering_enabled = EXCLUDED.qr_ordering_enabled,
         fulfillment_mode = EXCLUDED.fulfillment_mode,
         require_staff_approval = TRUE,
         notification_sound_enabled = EXCLUDED.notification_sound_enabled,
         customer_tracking_enabled = EXCLUDED.customer_tracking_enabled,
         special_instructions_enabled = EXCLUDED.special_instructions_enabled,
         max_qty_per_item = EXCLUDED.max_qty_per_item,
         max_distinct_items_per_order = EXCLUDED.max_distinct_items_per_order,
         max_total_units_per_order = EXCLUDED.max_total_units_per_order,
         max_pending_orders_per_table = EXCLUDED.max_pending_orders_per_table,
         pending_expiry_minutes = EXCLUDED.pending_expiry_minutes,
         updated_by = EXCLUDED.updated_by,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        companyId,
        next.qr_ordering_enabled,
        next.fulfillment_mode,
        next.notification_sound_enabled,
        next.customer_tracking_enabled,
        next.special_instructions_enabled,
        next.max_qty_per_item,
        next.max_distinct_items_per_order,
        next.max_total_units_per_order,
        next.max_pending_orders_per_table,
        next.pending_expiry_minutes,
        userId
      ]
    );

    const mapped = mapSettingsRow(upsertRes.rows[0], companyId);
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'QR_ORDERING_SETTINGS_UPDATED',
      entityType: 'QR_ORDERING_SETTINGS',
      entityId: companyId,
      oldValues: current,
      newValues: mapped,
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return mapped;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function resolveTableOrderingQrTx(client, rawToken) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new QrOrderingError('This digital menu QR code is invalid.', 'QR_INVALID', 404);
  }

  const res = await client.query(
    `SELECT q.id AS qr_id, q.company_id, q.qr_type, q.table_id, q.is_active AS qr_active, q.expires_at,
            c.trade_name, c.legal_name, c.is_active AS company_active,
            rt.table_number, rt.name AS table_name, rt.is_active AS table_active,
            COALESCE(dms.digital_menu_enabled, FALSE) AS digital_menu_enabled,
            COALESCE(dms.menu_revision, 1) AS menu_revision,
            qos.qr_ordering_enabled, qos.fulfillment_mode, qos.require_staff_approval,
            qos.notification_sound_enabled, qos.customer_tracking_enabled, qos.special_instructions_enabled,
            qos.max_qty_per_item, qos.max_distinct_items_per_order, qos.max_total_units_per_order,
            qos.max_pending_orders_per_table, qos.pending_expiry_minutes
     FROM digital_menu_qr_codes q
     JOIN companies c ON c.id = q.company_id
     LEFT JOIN restaurant_tables rt ON rt.id = q.table_id AND rt.company_id = q.company_id
     LEFT JOIN digital_menu_settings dms ON dms.company_id = q.company_id
     LEFT JOIN qr_ordering_settings qos ON qos.company_id = q.company_id
     WHERE q.public_token = $1`,
    [token]
  );

  if (res.rows.length === 0) {
    throw new QrOrderingError('This digital menu QR code is invalid or no longer active.', 'QR_INVALID', 404);
  }

  const row = res.rows[0];
  if (!row.company_active) {
    throw new QrOrderingError('Digital menu is currently unavailable.', 'COMPANY_INACTIVE', 403);
  }
  if (!row.qr_active || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) {
    throw new QrOrderingError('This table menu QR code has expired or been deactivated.', 'QR_INACTIVE', 410);
  }
  if (row.qr_type !== 'TABLE_MENU' || !row.table_id) {
    throw new QrOrderingError(
      'Self-ordering is only available when scanning a table QR code.',
      'TABLE_QR_REQUIRED',
      403
    );
  }
  if (!row.table_active) {
    throw new QrOrderingError('This table is currently inactive.', 'TABLE_INACTIVE', 400);
  }
  if (!row.digital_menu_enabled) {
    throw new QrOrderingError('Digital menu is currently disabled.', 'DIGITAL_MENU_DISABLED', 403);
  }

  const settings = mapSettingsRow(row.qr_ordering_enabled === null ? null : row, row.company_id);
  if (!settings.qr_ordering_enabled) {
    throw new QrOrderingError('QR self-ordering is currently disabled.', 'QR_ORDERING_DISABLED', 403);
  }

  return {
    qrId: row.qr_id,
    companyId: row.company_id,
    companyName: row.trade_name || row.legal_name || 'HealthyCafe',
    tableId: row.table_id,
    tableNumber: row.table_number,
    tableName: row.table_name || `Table ${row.table_number}`,
    menuRevision: Number(row.menu_revision || 1),
    settings
  };
}

/**
 * Validates cart items against authoritative catalog, visibility, manual_sold_out,
 * shared-ingredient inventory across the entire cart, and computes authoritative GST totals.
 */
async function validateAndPriceCartTx(client, companyId, rawItems, settings, { enforcePublicVisibility = true } = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new QrOrderingError('Please add at least one item to your order.', 'EMPTY_CART', 400);
  }

  const normalizedLines = [];
  let totalUnits = 0;
  const distinctProductIds = new Set();

  for (const raw of rawItems) {
    const productId = validateUuid(raw?.productId || raw?.product_id, 'productId');
    const qty = Number(raw?.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > settings.max_qty_per_item) {
      throw new QrOrderingError(
        `Item quantity must be an integer between 1 and ${settings.max_qty_per_item}.`,
        'INVALID_ITEM_QUANTITY',
        400
      );
    }

    const rawInstr = raw?.preparationInstructions ?? raw?.preparation_instructions ?? raw?.notes ?? null;
    const cleanInstr = rawInstr !== null && rawInstr !== undefined ? String(rawInstr).trim() : '';
    if (cleanInstr.length > 0 && !settings.special_instructions_enabled) {
      throw new QrOrderingError('Special instructions are disabled for QR orders.', 'SPECIAL_INSTRUCTIONS_DISABLED', 400);
    }
    if (cleanInstr.length > 200) {
      throw new QrOrderingError('Item preparation instructions cannot exceed 200 characters.', 'INVALID_INSTRUCTIONS', 400);
    }

    totalUnits += qty;
    distinctProductIds.add(productId);
    normalizedLines.push({
      productId,
      quantity: qty,
      preparationInstructions: cleanInstr || null
    });
  }

  if (distinctProductIds.size > settings.max_distinct_items_per_order) {
    throw new QrOrderingError(
      `Orders cannot contain more than ${settings.max_distinct_items_per_order} distinct items.`,
      'MAX_DISTINCT_ITEMS_EXCEEDED',
      400
    );
  }
  if (totalUnits > settings.max_total_units_per_order) {
    throw new QrOrderingError(
      `Orders cannot exceed ${settings.max_total_units_per_order} total units.`,
      'MAX_TOTAL_UNITS_EXCEEDED',
      400
    );
  }

  const productIds = Array.from(distinctProductIds);
  const prodRes = await client.query(
    `SELECT p.id, p.name, p.base_price, p.is_tax_inclusive, p.is_active,
            b.is_active AS brand_active,
            c.is_active AS category_active,
            COALESCE(dmcs.is_visible, FALSE) AS category_visible,
            COALESCE(dmps.is_visible, FALSE) AS product_visible,
            COALESCE(dmps.manual_sold_out, FALSE) AS manual_sold_out,
            COALESCE(tr.rate_percentage, 0) AS rate_percentage,
            COALESCE(tr.cess_rate, 0) AS cess_rate
     FROM products p
     JOIN brands b ON b.id = p.brand_id AND b.company_id = p.company_id
     JOIN categories c ON c.id = p.category_id AND c.company_id = p.company_id
     LEFT JOIN digital_menu_category_settings dmcs ON dmcs.category_id = c.id AND dmcs.company_id = c.company_id
     LEFT JOIN digital_menu_product_settings dmps ON dmps.product_id = p.id AND dmps.company_id = p.company_id
     LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id AND tr.company_id = p.company_id
     WHERE p.company_id = $1 AND p.id = ANY($2::uuid[])`,
    [companyId, productIds]
  );

  const productMap = new Map(prodRes.rows.map((r) => [r.id, r]));
  const qtyByProduct = new Map();
  for (const line of normalizedLines) {
    qtyByProduct.set(line.productId, (qtyByProduct.get(line.productId) || 0) + line.quantity);
    const p = productMap.get(line.productId);
    if (!p || !p.is_active || !p.brand_active || !p.category_active) {
      throw new QrOrderingError('One or more selected products are no longer available.', 'PRODUCT_UNAVAILABLE', 409);
    }
    if (enforcePublicVisibility && (!p.category_visible || !p.product_visible)) {
      throw new QrOrderingError(`${p.name} is not available on the digital menu.`, 'PRODUCT_HIDDEN', 409);
    }
    if (p.manual_sold_out) {
      throw new QrOrderingError(`${p.name} is currently marked as sold out.`, 'PRODUCT_SOLD_OUT', 409);
    }
  }

  // Shared-ingredient inventory aggregation across the entire cart at default active stock location
  const [mapRes, recipeRes] = await Promise.all([
    client.query(
      `SELECT pim.product_id, pim.inventory_item_id, pim.quantity_multiplier
       FROM product_inventory_mappings pim
       WHERE pim.company_id = $1 AND pim.is_active = TRUE AND pim.product_id = ANY($2::uuid[])`,
      [companyId, productIds]
    ),
    client.query(
      `SELECT pr.product_id, rc.inventory_item_id,
              (rc.quantity / GREATEST(1, pr.yield_quantity)) AS per_serving_qty
       FROM product_recipes pr
       JOIN recipe_components rc ON rc.recipe_id = pr.id AND rc.company_id = pr.company_id
       WHERE pr.company_id = $1 AND pr.is_active = TRUE AND pr.product_id = ANY($2::uuid[])`,
      [companyId, productIds]
    )
  ]);

  const requiredByInventory = new Map();
  const addReq = (invId, amount) => {
    requiredByInventory.set(invId, (requiredByInventory.get(invId) || 0) + amount);
  };

  for (const row of mapRes.rows) {
    const productQty = qtyByProduct.get(row.product_id) || 0;
    addReq(row.inventory_item_id, Number(row.quantity_multiplier) * productQty);
  }
  for (const row of recipeRes.rows) {
    const productQty = qtyByProduct.get(row.product_id) || 0;
    addReq(row.inventory_item_id, Number(row.per_serving_qty) * productQty);
  }

  if (requiredByInventory.size > 0) {
    const invIds = Array.from(requiredByInventory.keys());
    const stockRes = await client.query(
      `SELECT ii.id AS inventory_item_id, ii.name,
              COALESCE((
                SELECT SUM(COALESCE(sb.quantity_on_hand, 0) - COALESCE(sb.reserved_quantity, 0))
                FROM stock_balances sb
                JOIN stock_locations sl ON sl.id = sb.location_id AND sl.company_id = sb.company_id
                WHERE sb.company_id = $1
                  AND sb.inventory_item_id = ii.id
                  AND sl.is_active = TRUE
                  AND sl.is_default = TRUE
              ), 0) AS net_available
       FROM inventory_items ii
       WHERE ii.company_id = $1 AND ii.id = ANY($2::uuid[])`,
      [companyId, invIds]
    );
    const stockMap = new Map(stockRes.rows.map((r) => [r.inventory_item_id, r]));
    for (const [invId, needed] of requiredByInventory.entries()) {
      const inv = stockMap.get(invId);
      const avail = inv ? Number(inv.net_available) : 0;
      if (avail + 1e-9 < needed) {
        throw new QrOrderingError(
          `Insufficient stock for ${inv?.name || 'an ingredient'} to fulfill the requested quantities.`,
          'INSUFFICIENT_STOCK',
          409
        );
      }
    }
  }

  // Authoritative GST pricing using calculateLineTax (intra-state default for cafe table dine-in)
  let subtotalPaise = 0n;
  let taxPaise = 0n;
  let totalPaise = 0n;
  const pricedItems = [];

  for (const line of normalizedLines) {
    const p = productMap.get(line.productId);
    const unitPricePaise = stringToPaise(String(p.base_price ?? '0.00'));
    const taxRatePct = Number(p.rate_percentage || 0);
    const cessRatePct = Number(p.cess_rate || 0);
    const taxResult = calculateLineTax({
      unitPricePaise,
      quantity: BigInt(line.quantity),
      isTaxInclusive: Boolean(p.is_tax_inclusive),
      taxRateHundredths: BigInt(Math.round(taxRatePct * 100)),
      cessRateHundredths: BigInt(Math.round(cessRatePct * 100)),
      isInterstate: false
    });

    const lineSubtotalP = taxResult.taxableValuePaise;
    const lineTaxP = taxResult.cgstAmountPaise + taxResult.sgstAmountPaise + taxResult.igstAmountPaise + taxResult.cessAmountPaise;
    const lineTotalP = taxResult.lineTotalPaise;

    subtotalPaise += lineSubtotalP;
    taxPaise += lineTaxP;
    totalPaise += lineTotalP;

    pricedItems.push({
      productId: p.id,
      productName: p.name,
      quantity: line.quantity,
      unitPrice: paiseToString(unitPricePaise),
      isTaxInclusive: Boolean(p.is_tax_inclusive),
      taxRatePercent: taxRatePct.toFixed(2),
      lineSubtotal: paiseToString(lineSubtotalP),
      lineTax: paiseToString(lineTaxP),
      lineTotal: paiseToString(lineTotalP),
      preparationInstructions: line.preparationInstructions
    });
  }

  const subtotal = paiseToString(subtotalPaise);
  const tax = paiseToString(taxPaise);
  const total = paiseToString(totalPaise);

  const canonicalQuote = pricedItems.map((i) => ({
    productId: i.productId,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
    isTaxInclusive: i.isTaxInclusive,
    taxRatePercent: i.taxRatePercent,
    lineTotal: i.lineTotal,
    preparationInstructions: i.preparationInstructions || ''
  }));
  const quoteFingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify({ items: canonicalQuote, total }))
    .digest('hex');

  return {
    items: pricedItems,
    estimatedSubtotal: subtotal,
    estimatedTax: tax,
    estimatedTotal: total,
    quoteFingerprint
  };
}

function buildRequestFingerprint(tableId, customerInstructions, items) {
  const canonical = {
    tableId,
    customerInstructions: customerInstructions || '',
    items: items.map((i) => ({
      productId: String(i.productId || i.product_id || '').trim(),
      quantity: Number(i.quantity),
      preparationInstructions: String(i.preparationInstructions ?? i.preparation_instructions ?? i.notes ?? '').trim()
    }))
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function expireStalePendingOrdersTx(client, companyId, tableId = null) {
  const params = [companyId];
  let tableClause = '';
  if (tableId) {
    params.push(tableId);
    tableClause = 'AND table_id = $2';
  }
  const expiredRes = await client.query(
    `UPDATE qr_customer_orders
     SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP
     WHERE company_id = $1
       ${tableClause}
       AND status = 'PENDING'
       AND expires_at <= CURRENT_TIMESTAMP
     RETURNING id`,
    params
  );

  for (const row of expiredRes.rows) {
    await recordOrderEventTx(client, {
      companyId,
      orderId: row.id,
      previousStatus: 'PENDING',
      newStatus: 'EXPIRED',
      actorType: 'SYSTEM',
      reason: 'Pending QR order expired before staff review'
    });
  }
  return expiredRes.rows.length;
}

async function fetchOrderWithItemsTx(client, companyId, orderId) {
  const orderRes = await client.query(
    `SELECT o.*, rt.table_number, rt.name AS table_name
     FROM qr_customer_orders o
     JOIN restaurant_tables rt ON rt.id = o.table_id AND rt.company_id = o.company_id
     WHERE o.id = $1 AND o.company_id = $2`,
    [orderId, companyId]
  );
  if (orderRes.rows.length === 0) return null;
  const order = orderRes.rows[0];

  const [itemsRes, eventsRes] = await Promise.all([
    client.query(
      `SELECT id, product_id, product_name_snapshot, quantity, unit_price_snapshot,
              is_tax_inclusive_snapshot, tax_rate_percent_snapshot, line_total_snapshot,
              preparation_instructions, table_order_item_id
       FROM qr_customer_order_items
       WHERE company_id = $1 AND order_id = $2
       ORDER BY created_at ASC`,
      [companyId, orderId]
    ),
    client.query(
      `SELECT id, previous_status, new_status, actor_type, reason, created_at
       FROM qr_customer_order_events
       WHERE company_id = $1 AND order_id = $2
       ORDER BY created_at ASC`,
      [companyId, orderId]
    )
  ]);

  return {
    id: order.id,
    company_id: order.company_id,
    table_id: order.table_id,
    table_number: order.table_number,
    table_name: order.table_name || `Table ${order.table_number}`,
    qr_code_id: order.qr_code_id,
    public_order_ref: order.public_order_ref,
    tracking_token: order.tracking_token,
    status: order.status,
    fulfillment_mode_snapshot: order.fulfillment_mode_snapshot,
    menu_revision_snapshot: Number(order.menu_revision_snapshot),
    customer_ordering_session_id: order.customer_ordering_session_id || null,
    estimated_subtotal: order.estimated_subtotal,
    estimated_tax: order.estimated_tax,
    estimated_total: order.estimated_total,
    customer_instructions: order.customer_instructions,
    submitted_at: order.submitted_at,
    expires_at: order.expires_at,
    accepted_at: order.accepted_at,
    rejected_at: order.rejected_at,
    preparing_at: order.preparing_at,
    served_at: order.served_at,
    cancelled_at: order.cancelled_at,
    billed_at: order.billed_at,
    rejection_reason: order.rejection_reason,
    table_session_id: order.table_session_id,
    invoice_id: order.invoice_id,
    items: itemsRes.rows.map((i) => ({
      id: i.id,
      product_id: i.product_id,
      product_name: i.product_name_snapshot,
      quantity: Number(i.quantity),
      unit_price: i.unit_price_snapshot,
      is_tax_inclusive: Boolean(i.is_tax_inclusive_snapshot),
      tax_rate_percent: i.tax_rate_percent_snapshot,
      line_total: i.line_total_snapshot,
      preparation_instructions: i.preparation_instructions,
      table_order_item_id: i.table_order_item_id
    })),
    events: eventsRes.rows
  };
}

function toPublicOrderSummary(order) {
  return {
    public_order_ref: order.public_order_ref,
    tracking_token: order.tracking_token,
    status: order.status,
    table_number: order.table_number,
    table_name: order.table_name,
    estimated_subtotal: order.estimated_subtotal,
    estimated_tax: order.estimated_tax,
    estimated_total: order.estimated_total,
    customer_instructions: order.customer_instructions,
    submitted_at: order.submitted_at,
    expires_at: order.expires_at,
    accepted_at: order.accepted_at,
    rejected_at: order.rejected_at,
    preparing_at: order.preparing_at,
    served_at: order.served_at,
    cancelled_at: order.cancelled_at,
    billed_at: order.billed_at,
    rejection_reason: order.rejection_reason,
    items: order.items.map((i) => ({
      product_name: i.product_name,
      quantity: i.quantity,
      unit_price: i.unit_price,
      line_total: i.line_total,
      preparation_instructions: i.preparation_instructions
    }))
  };
}

async function previewPublicQrOrder(rawToken, payload = {}, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    const ctx = await resolveTableOrderingQrTx(client, rawToken);
    const cleanInstr = payload.customerInstructions ?? payload.customer_instructions ?? '';
    const trimmedInstr = String(cleanInstr || '').trim();
    if (trimmedInstr.length > 0 && !ctx.settings.special_instructions_enabled) {
      throw new QrOrderingError('Special instructions are disabled for QR orders.', 'SPECIAL_INSTRUCTIONS_DISABLED', 400);
    }
    if (trimmedInstr.length > 300) {
      throw new QrOrderingError('Order instructions cannot exceed 300 characters.', 'INVALID_INSTRUCTIONS', 400);
    }

    const priced = await validateAndPriceCartTx(client, ctx.companyId, payload.items, ctx.settings);
    return {
      table_number: ctx.tableNumber,
      table_name: ctx.tableName,
      menu_revision: ctx.menuRevision,
      estimated_subtotal: priced.estimatedSubtotal,
      estimated_tax: priced.estimatedTax,
      estimated_total: priced.estimatedTotal,
      quote_fingerprint: priced.quoteFingerprint,
      items: priced.items
    };
  } finally {
    client.release();
  }
}

async function getPublicCustomerOrderingSession(rawToken, rawCookieToken = '', dbPool = pool) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token) || !rawCookieToken || !TOKEN_REGEX.test(String(rawCookieToken).trim())) {
    return { active: false, orders: [], draft_cart: [], summary: null };
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    let ctx;
    try {
      ctx = await resolveTableOrderingQrTx(client, token);
    } catch {
      await client.query('ROLLBACK').catch(() => {});
      return { active: false, orders: [], draft_cart: [], summary: null };
    }

    const cookieHash = hashOrderingCookie(String(rawCookieToken).trim());
    const sessRes = await client.query(
      `SELECT os.*, ts.closed_at AS table_closed_at, ts.status AS table_session_status
       FROM qr_table_ordering_sessions os
       LEFT JOIN table_sessions ts ON ts.id = os.table_session_id AND ts.company_id = os.company_id
       WHERE os.cookie_token_hash = $1
         AND os.company_id = $2
         AND os.table_id = $3
       LIMIT 1
       FOR UPDATE OF os`,
      [cookieHash, ctx.companyId, ctx.tableId]
    );
    if (sessRes.rows.length === 0) {
      await client.query('COMMIT');
      return { active: false, orders: [], draft_cart: [], summary: null };
    }

    const os = sessRes.rows[0];
    const isClosed = os.status === 'CLOSED' || Boolean(os.table_closed_at) || ['COMPLETED', 'CANCELLED'].includes(os.table_session_status);
    if (isClosed) {
      if (os.status !== 'CLOSED') {
        await client.query(
          `UPDATE qr_table_ordering_sessions
           SET status = 'CLOSED', closed_at = COALESCE(closed_at, CURRENT_TIMESTAMP),
               closed_reason = COALESCE(closed_reason, 'Dining session ended'),
               draft_cart_json = '[]'::jsonb, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [os.id]
        );
      }
      await client.query('COMMIT');
      return {
        active: false,
        session_closed: true,
        clear_cookie: true,
        orders: [],
        draft_cart: [],
        summary: null
      };
    }

    await expireStalePendingOrdersTx(client, ctx.companyId, ctx.tableId);
    await client.query(
      `UPDATE qr_table_ordering_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [os.id]
    );

    const ordRes = await client.query(
      `SELECT id
       FROM qr_customer_orders
       WHERE company_id = $1 AND customer_ordering_session_id = $2
       ORDER BY submitted_at ASC`,
      [ctx.companyId, os.id]
    );
    const orderIds = ordRes.rows.map((r) => r.id);
    const orders = [];
    if (orderIds.length > 0) {
      const fullOrdersRes = await client.query(
        `SELECT o.*, rt.table_number, rt.name AS table_name
         FROM qr_customer_orders o
         JOIN restaurant_tables rt ON rt.id = o.table_id AND rt.company_id = o.company_id
         WHERE o.company_id = $1 AND o.id = ANY($2::uuid[])
         ORDER BY o.submitted_at ASC`,
        [ctx.companyId, orderIds]
      );
      const batchItemsRes = await client.query(
        `SELECT id, order_id, product_id, product_name_snapshot, quantity, unit_price_snapshot,
                is_tax_inclusive_snapshot, tax_rate_percent_snapshot, line_total_snapshot,
                preparation_instructions, table_order_item_id
         FROM qr_customer_order_items
         WHERE company_id = $1 AND order_id = ANY($2::uuid[])
         ORDER BY created_at ASC`,
        [ctx.companyId, orderIds]
      );
      const batchEventsRes = await client.query(
        `SELECT id, order_id, previous_status, new_status, actor_type, reason, created_at
         FROM qr_customer_order_events
         WHERE company_id = $1 AND order_id = ANY($2::uuid[])
         ORDER BY created_at ASC`,
        [ctx.companyId, orderIds]
      );
      const itemsByOrder = new Map();
      for (const i of batchItemsRes.rows) {
        if (!itemsByOrder.has(i.order_id)) itemsByOrder.set(i.order_id, []);
        itemsByOrder.get(i.order_id).push({
          id: i.id,
          product_id: i.product_id,
          product_name: i.product_name_snapshot,
          quantity: Number(i.quantity),
          unit_price: i.unit_price_snapshot,
          is_tax_inclusive: Boolean(i.is_tax_inclusive_snapshot),
          tax_rate_percent: i.tax_rate_percent_snapshot,
          line_total: i.line_total_snapshot,
          preparation_instructions: i.preparation_instructions,
          table_order_item_id: i.table_order_item_id
        });
      }
      const eventsByOrder = new Map();
      for (const ev of batchEventsRes.rows) {
        if (!eventsByOrder.has(ev.order_id)) eventsByOrder.set(ev.order_id, []);
        eventsByOrder.get(ev.order_id).push({
          id: ev.id,
          previous_status: ev.previous_status,
          new_status: ev.new_status,
          actor_type: ev.actor_type,
          reason: ev.reason,
          created_at: ev.created_at
        });
      }
      for (const o of fullOrdersRes.rows) {
        orders.push(toPublicOrderSummary({
          ...o,
          table_name: o.table_name || `Table ${o.table_number}`,
          menu_revision_snapshot: Number(o.menu_revision_snapshot),
          customer_ordering_session_id: o.customer_ordering_session_id || null,
          items: itemsByOrder.get(o.id) || [],
          events: eventsByOrder.get(o.id) || []
        }));
      }
    }

    await client.query('COMMIT');

    const billableOrders = orders.filter((o) => !['REJECTED', 'EXPIRED', 'CANCELLED'].includes(o.status));
    const totalAmount = billableOrders.reduce((s, o) => s + Number(o.estimated_total || 0), 0);
    const totalItems = billableOrders.reduce(
      (s, o) => s + (o.items || []).reduce((isum, it) => isum + Number(it.quantity || 0), 0),
      0
    );

    return {
      active: true,
      session_id: os.id,
      table_number: ctx.tableNumber,
      table_name: ctx.tableName,
      draft_cart: Array.isArray(os.draft_cart_json) ? os.draft_cart_json : [],
      orders,
      summary: {
        order_count: orders.length,
        active_order_count: billableOrders.length,
        total_items: totalItems,
        total_amount: totalAmount.toFixed(2)
      }
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function savePublicQrDraftCart(rawToken, rawCookieToken = '', rawItems = [], dbPool = pool) {
  const cleanCart = Array.isArray(rawItems)
    ? rawItems
        .slice(0, 50)
        .filter((i) => i && typeof i.productId === 'string' && Number.isInteger(Number(i.quantity)) && Number(i.quantity) > 0)
        .map((i) => ({
          productId: String(i.productId).trim(),
          name: String(i.name || '').slice(0, 120),
          display_price: i.display_price,
          quantity: Math.min(50, Number(i.quantity)),
          preparationInstructions: String(i.preparationInstructions || '').slice(0, 200)
        }))
    : [];

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ctx = await resolveTableOrderingQrTx(client, rawToken);
    const trimmedCookie = typeof rawCookieToken === 'string' ? rawCookieToken.trim() : '';

    let newCookieToken = null;
    if (TOKEN_REGEX.test(trimmedCookie)) {
      const cookieHash = hashOrderingCookie(trimmedCookie);
      const sessRes = await client.query(
        `SELECT os.*, ts.closed_at AS table_closed_at
         FROM qr_table_ordering_sessions os
         LEFT JOIN table_sessions ts ON ts.id = os.table_session_id AND ts.company_id = os.company_id
         WHERE os.cookie_token_hash = $1 AND os.company_id = $2 AND os.table_id = $3
         LIMIT 1 FOR UPDATE OF os`,
        [cookieHash, ctx.companyId, ctx.tableId]
      );
      if (sessRes.rows.length > 0) {
        const os = sessRes.rows[0];
        if (os.status === 'CLOSED' || os.table_closed_at) {
          throw new QrOrderingError('Your table bill has been settled. Reload the menu to start a new order.', 'SESSION_CLOSED_REFRESH', 409);
        }
        await client.query(
          `UPDATE qr_table_ordering_sessions
           SET draft_cart_json = $1::jsonb, last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [JSON.stringify(cleanCart), os.id]
        );
        await client.query('COMMIT');
        return { saved: true, draft_cart: cleanCart, newCookieToken: null };
      }
    }

    if (cleanCart.length === 0) {
      await client.query('COMMIT');
      return { saved: true, draft_cart: [], newCookieToken: null };
    }

    newCookieToken = generateOrderingCookieToken();
    await client.query(
      `INSERT INTO qr_table_ordering_sessions (
         id, company_id, table_id, qr_code_id, cookie_token_hash, status, draft_cart_json
       ) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6::jsonb)`,
      [crypto.randomUUID(), ctx.companyId, ctx.tableId, ctx.qrId, hashOrderingCookie(newCookieToken), JSON.stringify(cleanCart)]
    );
    await client.query('COMMIT');
    return { saved: true, draft_cart: cleanCart, newCookieToken };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function subscribePublicQrOrderStream(rawToken, { cookieToken = '', trackingToken = '', req, res, dbPool = pool }) {
  const client = await dbPool.connect();
  let orderingSessionId = null;
  let sessionClosed = false;
  try {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (TOKEN_REGEX.test(token) && cookieToken && TOKEN_REGEX.test(String(cookieToken).trim())) {
      const ctx = await resolveTableOrderingQrTx(client, token).catch(() => null);
      if (ctx) {
        const osRes = await client.query(
          `SELECT os.id, os.status, ts.closed_at AS table_closed_at
           FROM qr_table_ordering_sessions os
           LEFT JOIN table_sessions ts ON ts.id = os.table_session_id AND ts.company_id = os.company_id
           WHERE os.cookie_token_hash = $1 AND os.company_id = $2 AND os.table_id = $3
           LIMIT 1`,
          [hashOrderingCookie(String(cookieToken).trim()), ctx.companyId, ctx.tableId]
        );
        if (osRes.rows.length > 0) {
          if (osRes.rows[0].status === 'CLOSED' || osRes.rows[0].table_closed_at) {
            sessionClosed = true;
          } else {
            orderingSessionId = osRes.rows[0].id;
          }
        }
      }
    }
  } finally {
    client.release();
  }

  if (sessionClosed) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, private');
    res.write(`id: 1\nevent: customer_order_update\ndata: ${JSON.stringify({ type: 'TABLE_SESSION_CLOSED', sessionClosed: true, version: 1 })}\n\n`);
    res.end();
    return;
  }

  const validTrack = trackingToken && TOKEN_REGEX.test(String(trackingToken).trim()) ? String(trackingToken).trim() : null;
  if (!orderingSessionId && !validTrack) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, private');
    res.write(`id: 0\nevent: connected\ndata: ${JSON.stringify({ version: 0, passive: true })}\n\n`);
    // Wait quietly on passive stream until client closes or reconnects after ordering
    const hb = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(hb);
      try { res.write(`: ping\n\n`); } catch { clearInterval(hb); }
    }, 25000);
    if (typeof hb.unref === 'function') hb.unref();
    req.on('close', () => clearInterval(hb));
    return;
  }

  subscribeCustomerOrderStream({ orderingSessionId, trackingToken: validTrack, req, res });
}

async function submitPublicQrOrder(rawToken, payload = {}, dbPool = pool, options = {}) {
  const idempotencyKey = typeof (payload.idempotencyKey ?? payload.idempotency_key) === 'string'
    ? String(payload.idempotencyKey ?? payload.idempotency_key).trim()
    : '';
  if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 120) {
    throw new QrOrderingError('A valid idempotencyKey (8-120 chars) is required.', 'IDEMPOTENCY_KEY_REQUIRED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ctx = await resolveTableOrderingQrTx(client, rawToken);

    const rawOrderInstr = payload.customerInstructions ?? payload.customer_instructions ?? '';
    const cleanOrderInstr = String(rawOrderInstr || '').trim();
    if (cleanOrderInstr.length > 0 && !ctx.settings.special_instructions_enabled) {
      throw new QrOrderingError('Special instructions are disabled for QR orders.', 'SPECIAL_INSTRUCTIONS_DISABLED', 400);
    }
    if (cleanOrderInstr.length > 300) {
      throw new QrOrderingError('Order instructions cannot exceed 300 characters.', 'INVALID_INSTRUCTIONS', 400);
    }

    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const reqFingerprint = buildRequestFingerprint(ctx.tableId, cleanOrderInstr, rawItems);

    // Lock per (company, idempotencyKey) and per (company, tableId) in deterministic order
    const idemLockHash = crypto.createHash('sha256').update(`${ctx.companyId}:qr_idem:${idempotencyKey}`).digest().readInt32BE(0);
    const tableLockHash = crypto.createHash('sha256').update(`${ctx.companyId}:qr_table:${ctx.tableId}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [idemLockHash]);
    await client.query('SELECT pg_advisory_xact_lock($1)', [tableLockHash]);

    const existingIdemRes = await client.query(
      `SELECT id, request_fingerprint
       FROM qr_customer_orders
       WHERE company_id = $1 AND idempotency_key = $2`,
      [ctx.companyId, idempotencyKey]
    );
    if (existingIdemRes.rows.length > 0) {
      const existing = existingIdemRes.rows[0];
      if (existing.request_fingerprint !== reqFingerprint) {
        throw new QrOrderingError(
          'Idempotency key was already used with a different order payload.',
          'IDEMPOTENCY_CONFLICT',
          409
        );
      }
      const order = await fetchOrderWithItemsTx(client, ctx.companyId, existing.id);
      await client.query('COMMIT');
      return { duplicate: true, order: toPublicOrderSummary(order) };
    }

    // Expire stale pending orders on this table before checking pending limit
    await expireStalePendingOrdersTx(client, ctx.companyId, ctx.tableId);

    const pendingCountRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM qr_customer_orders
       WHERE company_id = $1 AND table_id = $2 AND status = 'PENDING' AND expires_at > CURRENT_TIMESTAMP`,
      [ctx.companyId, ctx.tableId]
    );
    if (pendingCountRes.rows[0].cnt >= ctx.settings.max_pending_orders_per_table) {
      throw new QrOrderingError(
        `This table already has ${ctx.settings.max_pending_orders_per_table} pending orders awaiting staff review.`,
        'TABLE_PENDING_LIMIT_REACHED',
        429
      );
    }

    const priced = await validateAndPriceCartTx(client, ctx.companyId, rawItems, ctx.settings);

    const expectedQuoteFp = payload.quoteFingerprint ?? payload.quote_fingerprint ?? null;
    if (expectedQuoteFp && String(expectedQuoteFp).trim() !== priced.quoteFingerprint) {
      throw new QrOrderingError(
        'Menu prices or item availability changed since your cart was previewed. Please review and confirm your updated cart.',
        'PRICE_OR_AVAILABILITY_CHANGED',
        409,
        {
          estimated_subtotal: priced.estimatedSubtotal,
          estimated_tax: priced.estimatedTax,
          estimated_total: priced.estimatedTotal,
          quote_fingerprint: priced.quoteFingerprint,
          items: priced.items
        }
      );
    }

    const cookieInput = options?.cookieToken ?? options?.orderingCookieToken;
    const rawCookieToken = typeof cookieInput === 'string' ? cookieInput.trim() : '';
    let orderingSessionId = null;
    let linkedTableSessionId = null;
    let newCookieToken = null;

    if (TOKEN_REGEX.test(rawCookieToken)) {
      const osRes = await client.query(
        `SELECT os.*, ts.closed_at AS table_closed_at, ts.status AS table_session_status
         FROM qr_table_ordering_sessions os
         LEFT JOIN table_sessions ts ON ts.id = os.table_session_id AND ts.company_id = os.company_id
         WHERE os.cookie_token_hash = $1 AND os.company_id = $2 AND os.table_id = $3
         LIMIT 1
         FOR UPDATE OF os`,
        [hashOrderingCookie(rawCookieToken), ctx.companyId, ctx.tableId]
      );
      if (osRes.rows.length > 0) {
        const os = osRes.rows[0];
        if (os.status === 'CLOSED' || os.table_closed_at || ['COMPLETED', 'CANCELLED'].includes(os.table_session_status)) {
          await client.query(
            `UPDATE qr_table_ordering_sessions
             SET status = 'CLOSED', closed_at = COALESCE(closed_at, CURRENT_TIMESTAMP), draft_cart_json = '[]'::jsonb, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [os.id]
          );
          throw new QrOrderingError(
            'Your table bill has been settled. Please reload the menu to start a new order.',
            'SESSION_CLOSED_REFRESH',
            409
          );
        }
        orderingSessionId = os.id;
        linkedTableSessionId = os.table_session_id || null;
        if (linkedTableSessionId) {
          // Serialize with concurrent checkoutTableSession on the same dining session
          const tsLockRes = await client.query(
            `SELECT status, closed_at FROM table_sessions WHERE id = $1 AND company_id = $2 FOR SHARE`,
            [linkedTableSessionId, ctx.companyId]
          );
          if (tsLockRes.rows.length === 0 || tsLockRes.rows[0].closed_at) {
            throw new QrOrderingError(
              'Your table bill has been settled. Please reload the menu to start a new order.',
              'SESSION_CLOSED_REFRESH',
              409
            );
          }
        }
        await client.query(
          `UPDATE qr_table_ordering_sessions
           SET draft_cart_json = '[]'::jsonb, last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [os.id]
        );
      }
    }

    if (!orderingSessionId) {
      orderingSessionId = crypto.randomUUID();
      newCookieToken = generateOrderingCookieToken();
      await client.query(
        `INSERT INTO qr_table_ordering_sessions (
           id, company_id, table_id, qr_code_id, cookie_token_hash, status, draft_cart_json
         ) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', '[]'::jsonb)`,
        [orderingSessionId, ctx.companyId, ctx.tableId, ctx.qrId, hashOrderingCookie(newCookieToken)]
      );
    }

    const orderId = crypto.randomUUID();
    const trackingToken = crypto.randomBytes(24).toString('base64url');
    const publicOrderRef = `QRO-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    await client.query(
      `INSERT INTO qr_customer_orders (
         id, company_id, table_id, qr_code_id, customer_ordering_session_id,
         public_order_ref, tracking_token,
         idempotency_key, request_fingerprint, status, fulfillment_mode_snapshot,
         menu_revision_snapshot, estimated_subtotal, estimated_tax, estimated_total,
         customer_instructions, submitted_at, expires_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7,
         $8, $9, 'PENDING', $10,
         $11, $12, $13, $14,
         $15, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + ($16 * INTERVAL '1 minute')
       )`,
      [
        orderId,
        ctx.companyId,
        ctx.tableId,
        ctx.qrId,
        orderingSessionId,
        publicOrderRef,
        trackingToken,
        idempotencyKey,
        reqFingerprint,
        ctx.settings.fulfillment_mode,
        ctx.menuRevision,
        priced.estimatedSubtotal,
        priced.estimatedTax,
        priced.estimatedTotal,
        cleanOrderInstr || null,
        ctx.settings.pending_expiry_minutes
      ]
    );

    for (const item of priced.items) {
      await client.query(
        `INSERT INTO qr_customer_order_items (
           id, company_id, order_id, product_id, product_name_snapshot,
           quantity, unit_price_snapshot, is_tax_inclusive_snapshot, tax_rate_percent_snapshot,
           line_total_snapshot, preparation_instructions
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          crypto.randomUUID(),
          ctx.companyId,
          orderId,
          item.productId,
          item.productName,
          item.quantity,
          item.unitPrice,
          item.isTaxInclusive,
          item.taxRatePercent,
          item.lineTotal,
          item.preparationInstructions
        ]
      );
    }

    await recordOrderEventTx(client, {
      companyId: ctx.companyId,
      orderId,
      previousStatus: null,
      newStatus: 'PENDING',
      actorType: 'CUSTOMER',
      reason: 'Customer submitted QR table order'
    });

    const created = await fetchOrderWithItemsTx(client, ctx.companyId, orderId);
    await client.query('COMMIT');

    publishCashierEvent(ctx.companyId, {
      type: 'QR_ORDER_CREATED',
      tableId: ctx.tableId,
      tableSessionId: linkedTableSessionId,
      orderId: created.id,
      status: 'PENDING'
    });
    publishCustomerOrderEvent({
      orderingSessionId,
      trackingToken: created.tracking_token,
      type: 'ORDER_SUBMITTED',
      tableId: ctx.tableId,
      tableSessionId: linkedTableSessionId,
      orderId: created.id,
      status: 'PENDING'
    });

    return {
      duplicate: false,
      order: toPublicOrderSummary(created),
      ...(newCookieToken ? { newSessionCookieToken: newCookieToken } : {})
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function getPublicQrOrderTracking(trackingToken, dbPool = pool) {
  const token = typeof trackingToken === 'string' ? trackingToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new QrOrderingError('Order tracking link is invalid.', 'TRACKING_NOT_FOUND', 404);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const lookupRes = await client.query(
      `SELECT o.id, o.company_id, o.status, o.expires_at,
              ts.closed_at AS table_closed_at, ts.status AS table_session_status,
              COALESCE(qos.customer_tracking_enabled, TRUE) AS customer_tracking_enabled
       FROM qr_customer_orders o
       LEFT JOIN table_sessions ts ON ts.id = o.table_session_id AND ts.company_id = o.company_id
       LEFT JOIN qr_ordering_settings qos ON qos.company_id = o.company_id
       WHERE o.tracking_token = $1`,
      [token]
    );
    if (lookupRes.rows.length === 0) {
      throw new QrOrderingError('Order not found.', 'TRACKING_NOT_FOUND', 404);
    }
    const row = lookupRes.rows[0];
    if (!row.customer_tracking_enabled) {
      throw new QrOrderingError('Customer order tracking is disabled.', 'TRACKING_DISABLED', 403);
    }

    if (row.status === 'PENDING' && new Date(row.expires_at).getTime() <= Date.now()) {
      await expireStalePendingOrdersTx(client, row.company_id);
    }

    const order = await fetchOrderWithItemsTx(client, row.company_id, row.id);
    const sessionClosed =
      Boolean(row.table_closed_at) ||
      ['COMPLETED', 'CANCELLED'].includes(row.table_session_status) ||
      ['BILLED', 'CANCELLED'].includes(order?.status);
    await client.query('COMMIT');
    return {
      ...toPublicOrderSummary(order),
      session_closed: sessionClosed
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listIncomingQrOrders(companyId, query = {}, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await expireStalePendingOrdersTx(client, companyId);

    const statusFilter = query.status ? String(query.status).trim().toUpperCase() : null;
    const params = [companyId];
    let statusClause = '';
    if (statusFilter && statusFilter !== 'ALL') {
      if (statusFilter === 'ACTIVE') {
        statusClause = `AND o.status IN ('PENDING', 'ACCEPTED', 'PREPARING', 'SERVED')`;
      } else {
        params.push(statusFilter);
        statusClause = `AND o.status = $${params.length}`;
      }
    } else {
      statusClause = `AND o.status IN ('PENDING', 'ACCEPTED', 'PREPARING', 'SERVED', 'REJECTED', 'EXPIRED', 'CANCELLED')`;
    }

    const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 50));
    params.push(limit);

    const ordersRes = await client.query(
      `SELECT o.*, rt.table_number, rt.name AS table_name
       FROM qr_customer_orders o
       JOIN restaurant_tables rt ON rt.id = o.table_id AND rt.company_id = o.company_id
       WHERE o.company_id = $1 ${statusClause}
       ORDER BY
         CASE o.status
           WHEN 'PENDING' THEN 0
           WHEN 'ACCEPTED' THEN 1
           WHEN 'PREPARING' THEN 2
           WHEN 'SERVED' THEN 3
           ELSE 4
         END ASC,
         o.submitted_at DESC
       LIMIT $${params.length}`,
      params
    );

    const orderIds = ordersRes.rows.map((r) => r.id);
    const itemsByOrder = new Map();
    if (orderIds.length > 0) {
      const itemsRes = await client.query(
        `SELECT * FROM qr_customer_order_items
         WHERE company_id = $1 AND order_id = ANY($2::uuid[])
         ORDER BY created_at ASC`,
        [companyId, orderIds]
      );
      for (const item of itemsRes.rows) {
        if (!itemsByOrder.has(item.order_id)) itemsByOrder.set(item.order_id, []);
        itemsByOrder.get(item.order_id).push({
          id: item.id,
          product_id: item.product_id,
          product_name: item.product_name_snapshot,
          quantity: Number(item.quantity),
          unit_price: item.unit_price_snapshot,
          is_tax_inclusive: Boolean(item.is_tax_inclusive_snapshot),
          tax_rate_percent: item.tax_rate_percent_snapshot,
          line_total: item.line_total_snapshot,
          preparation_instructions: item.preparation_instructions,
          table_order_item_id: item.table_order_item_id
        });
      }
    }

    const pendingCountRes = await client.query(
      `SELECT COUNT(*)::int AS pending_count
       FROM qr_customer_orders
       WHERE company_id = $1 AND status = 'PENDING'`,
      [companyId]
    );

    await client.query('COMMIT');
    return {
      pending_count: pendingCountRes.rows[0].pending_count,
      orders: ordersRes.rows.map((o) => ({
        id: o.id,
        table_id: o.table_id,
        table_number: o.table_number,
        table_name: o.table_name || `Table ${o.table_number}`,
        public_order_ref: o.public_order_ref,
        status: o.status,
        fulfillment_mode_snapshot: o.fulfillment_mode_snapshot,
        estimated_subtotal: o.estimated_subtotal,
        estimated_tax: o.estimated_tax,
        estimated_total: o.estimated_total,
        customer_instructions: o.customer_instructions,
        submitted_at: o.submitted_at,
        expires_at: o.expires_at,
        accepted_at: o.accepted_at,
        rejected_at: o.rejected_at,
        preparing_at: o.preparing_at,
        served_at: o.served_at,
        cancelled_at: o.cancelled_at,
        billed_at: o.billed_at,
        rejection_reason: o.rejection_reason,
        table_session_id: o.table_session_id,
        invoice_id: o.invoice_id,
        items: itemsByOrder.get(o.id) || []
      }))
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function acceptQrOrder(companyId, userId, orderId, dbPool = pool, auditContext = {}) {
  const validOrderId = validateUuid(orderId, 'orderId');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    // Deterministic lock order: qr_customer_orders -> restaurant_tables -> table_sessions
    const orderRes = await client.query(
      `SELECT * FROM qr_customer_orders
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [validOrderId, companyId]
    );
    if (orderRes.rows.length === 0) {
      throw new QrOrderingError('QR order not found.', 'ORDER_NOT_FOUND', 404);
    }
    const order = orderRes.rows[0];

    if (order.status !== 'PENDING') {
      throw new QrOrderingError(
        `Cannot accept QR order in status ${order.status}.`,
        'INVALID_ORDER_STATUS',
        409
      );
    }

    if (new Date(order.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE qr_customer_orders SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [validOrderId]
      );
      await recordOrderEventTx(client, {
        companyId,
        orderId: validOrderId,
        previousStatus: 'PENDING',
        newStatus: 'EXPIRED',
        actorType: 'SYSTEM',
        reason: 'Expired prior to staff acceptance'
      });
      await client.query('COMMIT');
      throw new QrOrderingError('This QR order has expired and can no longer be accepted.', 'ORDER_EXPIRED', 409);
    }

    // Lock table row
    const tableRes = await client.query(
      `SELECT id, table_number, name, is_active
       FROM restaurant_tables
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [order.table_id, companyId]
    );
    if (tableRes.rows.length === 0 || !tableRes.rows[0].is_active) {
      throw new QrOrderingError('The target table is inactive.', 'TABLE_INACTIVE', 400);
    }

    // Fetch order items and re-validate stock & active products before accepting into table billing
    const orderItemsRes = await client.query(
      `SELECT * FROM qr_customer_order_items
       WHERE company_id = $1 AND order_id = $2
       ORDER BY created_at ASC`,
      [companyId, validOrderId]
    );
    const settings = await getQrOrderingSettings(companyId, client);
    await validateAndPriceCartTx(
      client,
      companyId,
      orderItemsRes.rows.map((r) => ({
        productId: r.product_id,
        quantity: Number(r.quantity),
        preparationInstructions: r.preparation_instructions
      })),
      { ...settings, special_instructions_enabled: true, max_qty_per_item: 50, max_distinct_items_per_order: 50, max_total_units_per_order: 200 },
      { enforcePublicVisibility: false }
    );

    // Find active open table session or open a new one atomically on the same transaction client
    const activeSessionRes = await client.query(
      `SELECT id, status
       FROM table_sessions
       WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL
       FOR UPDATE`,
      [order.table_id, companyId]
    );

    let sessionId;
    if (activeSessionRes.rows.length > 0) {
      sessionId = activeSessionRes.rows[0].id;
      if (activeSessionRes.rows[0].status === 'BILL_REQUESTED') {
        throw new QrOrderingError(
          'Table bill is already requested. Reopen the table order before accepting new QR items.',
          'BILL_REQUESTED',
          409
        );
      }
    } else {
      const opened = await openTableSession(companyId, order.table_id, userId, {}, client);
      sessionId = opened.sessionId || opened.id;
    }

    // Add items into table_order_items using existing table.service.js logic
    const tableItemInputs = orderItemsRes.rows.map((item) => ({
      productId: item.product_id,
      quantity: Number(item.quantity),
      notes: item.preparation_instructions || (order.customer_instructions ? `QR: ${order.customer_instructions}` : null)
    }));
    const addResult = await addOrUpdateTableItems(companyId, sessionId, userId, tableItemInputs, client);

    // Link each qr_customer_order_item to its table_order_item_id
    for (let idx = 0; idx < orderItemsRes.rows.length; idx += 1) {
      const qrItem = orderItemsRes.rows[idx];
      const expectedNotes = tableItemInputs[idx].notes || '';
      const matchedToi = addResult.items.find(
        (toi) => (toi.productId || toi.product_id) === qrItem.product_id && String(toi.notes || '') === expectedNotes
      ) || addResult.items.find((toi) => (toi.productId || toi.product_id) === qrItem.product_id);

      if (matchedToi) {
        await client.query(
          `UPDATE qr_customer_order_items
           SET table_order_item_id = $1
           WHERE id = $2 AND company_id = $3`,
          [matchedToi.id, qrItem.id, companyId]
        );
      }
    }

    // Determine fulfillment mode from live settings (or order snapshot if needed; live settings governs operational mode)
    const effectiveMode = settings.fulfillment_mode;
    let kotResult = null;
    if (effectiveMode === 'CASHIER_KOT') {
      kotResult = await sendKotForTableSession(companyId, sessionId, userId, null, client);
    }

    if (order.customer_ordering_session_id) {
      await client.query(
        `UPDATE qr_table_ordering_sessions
         SET table_session_id = COALESCE(table_session_id, $1),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND company_id = $3`,
        [sessionId, order.customer_ordering_session_id, companyId]
      );
    }

    await client.query(
      `UPDATE qr_customer_orders
       SET status = 'ACCEPTED',
           accepted_at = CURRENT_TIMESTAMP,
           handled_by = $1,
           table_session_id = $2,
           fulfillment_mode_snapshot = $3,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND company_id = $5`,
      [userId, sessionId, effectiveMode, validOrderId, companyId]
    );

    await recordOrderEventTx(client, {
      companyId,
      orderId: validOrderId,
      previousStatus: 'PENDING',
      newStatus: 'ACCEPTED',
      actorType: 'STAFF',
      actorUserId: userId,
      reason: effectiveMode === 'CASHIER_KOT' ? 'Accepted and dispatched KOT' : 'Accepted into cashier table order'
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'QR_ORDER_ACCEPTED',
      entityType: 'QR_CUSTOMER_ORDER',
      entityId: validOrderId,
      oldValues: { status: 'PENDING' },
      newValues: {
        status: 'ACCEPTED',
        table_session_id: sessionId,
        fulfillment_mode: effectiveMode,
        kot_id: kotResult?.kotId || null
      },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    const updatedOrder = await fetchOrderWithItemsTx(client, companyId, validOrderId);
    await client.query('COMMIT');

    publishCashierEvent(companyId, {
      type: 'QR_ORDER_ACCEPTED',
      tableId: order.table_id,
      tableSessionId: sessionId,
      orderId: updatedOrder.id,
      status: 'ACCEPTED'
    });
    publishCustomerOrderEvent({
      orderingSessionId: updatedOrder.customer_ordering_session_id,
      trackingToken: updatedOrder.tracking_token,
      type: 'ORDER_ACCEPTED',
      tableId: order.table_id,
      tableSessionId: sessionId,
      orderId: updatedOrder.id,
      status: 'ACCEPTED'
    });

    return {
      order: updatedOrder,
      table_session_id: sessionId,
      kot: kotResult
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function rejectQrOrder(companyId, userId, orderId, reason = '', dbPool = pool, auditContext = {}) {
  const validOrderId = validateUuid(orderId, 'orderId');
  const cleanReason = String(reason || '').trim().slice(0, 300) || 'Rejected by staff';
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const orderRes = await client.query(
      `SELECT * FROM qr_customer_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validOrderId, companyId]
    );
    if (orderRes.rows.length === 0) {
      throw new QrOrderingError('QR order not found.', 'ORDER_NOT_FOUND', 404);
    }
    const order = orderRes.rows[0];
    if (order.status !== 'PENDING') {
      throw new QrOrderingError(`Cannot reject QR order in status ${order.status}.`, 'INVALID_ORDER_STATUS', 409);
    }

    await client.query(
      `UPDATE qr_customer_orders
       SET status = 'REJECTED',
           rejected_at = CURRENT_TIMESTAMP,
           handled_by = $1,
           rejection_reason = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND company_id = $4`,
      [userId, cleanReason, validOrderId, companyId]
    );

    await recordOrderEventTx(client, {
      companyId,
      orderId: validOrderId,
      previousStatus: 'PENDING',
      newStatus: 'REJECTED',
      actorType: 'STAFF',
      actorUserId: userId,
      reason: cleanReason
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'QR_ORDER_REJECTED',
      entityType: 'QR_CUSTOMER_ORDER',
      entityId: validOrderId,
      oldValues: { status: 'PENDING' },
      newValues: { status: 'REJECTED', rejection_reason: cleanReason },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    const updatedOrder = await fetchOrderWithItemsTx(client, companyId, validOrderId);
    await client.query('COMMIT');

    publishCashierEvent(companyId, {
      type: 'QR_ORDER_REJECTED',
      tableId: updatedOrder.table_id,
      orderId: updatedOrder.id,
      status: 'REJECTED'
    });
    publishCustomerOrderEvent({
      orderingSessionId: updatedOrder.customer_ordering_session_id,
      trackingToken: updatedOrder.tracking_token,
      type: 'ORDER_REJECTED',
      tableId: updatedOrder.table_id,
      orderId: updatedOrder.id,
      status: 'REJECTED'
    });

    return updatedOrder;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateQrOrderFulfillmentStatus(companyId, userId, orderId, nextStatus, dbPool = pool, auditContext = {}) {
  const validOrderId = validateUuid(orderId, 'orderId');
  const target = String(nextStatus || '').trim().toUpperCase();
  if (!['PREPARING', 'SERVED'].includes(target)) {
    throw new QrOrderingError('Fulfillment status must be PREPARING or SERVED.', 'INVALID_STATUS', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const orderRes = await client.query(
      `SELECT * FROM qr_customer_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validOrderId, companyId]
    );
    if (orderRes.rows.length === 0) {
      throw new QrOrderingError('QR order not found.', 'ORDER_NOT_FOUND', 404);
    }
    const order = orderRes.rows[0];
    const allowedFrom = target === 'PREPARING' ? ['ACCEPTED'] : ['ACCEPTED', 'PREPARING'];
    if (!allowedFrom.includes(order.status)) {
      throw new QrOrderingError(
        `Cannot transition QR order from ${order.status} to ${target}.`,
        'INVALID_ORDER_STATUS',
        409
      );
    }

    const tsCol = target === 'PREPARING' ? 'preparing_at' : 'served_at';
    await client.query(
      `UPDATE qr_customer_orders
       SET status = $1,
           ${tsCol} = CURRENT_TIMESTAMP,
           handled_by = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND company_id = $4`,
      [target, userId, validOrderId, companyId]
    );

    await recordOrderEventTx(client, {
      companyId,
      orderId: validOrderId,
      previousStatus: order.status,
      newStatus: target,
      actorType: 'STAFF',
      actorUserId: userId,
      reason: `Marked ${target} by staff`
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: `QR_ORDER_${target}`,
      entityType: 'QR_CUSTOMER_ORDER',
      entityId: validOrderId,
      oldValues: { status: order.status },
      newValues: { status: target },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    const updatedOrder = await fetchOrderWithItemsTx(client, companyId, validOrderId);
    await client.query('COMMIT');

    publishCashierEvent(companyId, {
      type: `QR_ORDER_${target}`,
      tableId: updatedOrder.table_id,
      tableSessionId: updatedOrder.table_session_id,
      orderId: updatedOrder.id,
      status: target
    });
    publishCustomerOrderEvent({
      orderingSessionId: updatedOrder.customer_ordering_session_id,
      trackingToken: updatedOrder.tracking_token,
      type: `ORDER_${target}`,
      tableId: updatedOrder.table_id,
      tableSessionId: updatedOrder.table_session_id,
      orderId: updatedOrder.id,
      status: target
    });

    return updatedOrder;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function cancelQrOrder(companyId, userId, orderId, reason = '', dbPool = pool, auditContext = {}) {
  const validOrderId = validateUuid(orderId, 'orderId');
  const cleanReason = String(reason || '').trim().slice(0, 300) || 'Cancelled by staff';
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const orderRes = await client.query(
      `SELECT * FROM qr_customer_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validOrderId, companyId]
    );
    if (orderRes.rows.length === 0) {
      throw new QrOrderingError('QR order not found.', 'ORDER_NOT_FOUND', 404);
    }
    const order = orderRes.rows[0];
    if (!['PENDING', 'ACCEPTED', 'PREPARING', 'SERVED'].includes(order.status)) {
      throw new QrOrderingError(`Cannot cancel QR order in status ${order.status}.`, 'INVALID_ORDER_STATUS', 409);
    }

    if (order.table_session_id) {
      const sessRes = await client.query(
        `SELECT id, status, closed_at, invoice_id
         FROM table_sessions
         WHERE id = $1 AND company_id = $2
         FOR UPDATE`,
        [order.table_session_id, companyId]
      );
      const sess = sessRes.rows[0];
      if (sess && (sess.closed_at || sess.invoice_id)) {
        throw new QrOrderingError(
          'Cannot cancel a QR order after its table bill has been settled. Use invoice refund or cancellation.',
          'SESSION_ALREADY_CLOSED',
          409
        );
      }

      const qrItemsRes = await client.query(
        `SELECT id, product_id, quantity, table_order_item_id
         FROM qr_customer_order_items
         WHERE company_id = $1 AND order_id = $2 AND table_order_item_id IS NOT NULL
         ORDER BY created_at ASC`,
        [companyId, validOrderId]
      );

      for (const qrItem of qrItemsRes.rows) {
        const toiRes = await client.query(
          `SELECT toi.id, toi.kot_id, toi.product_id, toi.product_name_snapshot, toi.brand_name_snapshot,
                  toi.quantity, toi.sent_quantity, toi.is_kitchen_item, toi.kot_status, p.category_id
           FROM table_order_items toi
           JOIN products p ON p.id = toi.product_id AND p.company_id = toi.company_id
           WHERE toi.id = $1 AND toi.session_id = $2 AND toi.company_id = $3
           FOR UPDATE OF toi`,
          [qrItem.table_order_item_id, order.table_session_id, companyId]
        );
        if (toiRes.rows.length > 0 && toiRes.rows[0].kot_status !== 'CANCELLED') {
          const toi = toiRes.rows[0];
          const currentQty = Number(toi.quantity);
          const nextQty = Math.max(0, currentQty - Number(qrItem.quantity));
          if (nextQty > 0) {
            await addOrUpdateTableItems(
              companyId,
              order.table_session_id,
              userId,
              [{
                itemId: toi.id,
                productId: toi.product_id,
                quantity: nextQty,
                replaceQuantity: true
              }],
              client
            );
          } else {
            await client.query(
              `UPDATE table_order_items
               SET kot_status = 'CANCELLED',
                   sent_quantity = 0,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = $1 AND company_id = $2`,
              [toi.id, companyId]
            );
            if (Number(toi.sent_quantity || 0) > 0 && toi.is_kitchen_item) {
              const usrRes = await client.query(
                `SELECT u.full_name, u.username, r.code AS role_code
                 FROM users u JOIN roles r ON r.id = u.role_id
                 WHERE u.id = $1`,
                [userId]
              );
              const usr = usrRes.rows[0] || {};
              const tblRes = await client.query(
                `SELECT table_number, name FROM restaurant_tables WHERE id = $1`,
                [order.table_id]
              );
              const tbl = tblRes.rows[0] || {};
              const tableRef = tbl.table_number ? `Table ${tbl.table_number}` : (tbl.name || order.public_order_ref);
              await dispatchCancellationKot(client, {
                companyId,
                userId,
                userName: usr.full_name || 'Staff',
                userUsername: usr.username || 'staff',
                userRole: usr.role_code || 'CASHIER',
                orderType: 'DINE_IN',
                cancellationScope: 'PARTIAL_ITEMS',
                orderReference: tableRef,
                tableSessionId: order.table_session_id,
                tableNumber: tbl.table_number || tbl.name || 'Table',
                originalKotId: toi.kot_id || null,
                reason: cleanReason,
                cancelledItems: [{
                  itemName: toi.product_name_snapshot,
                  brandName: toi.brand_name_snapshot,
                  quantity: Number(toi.sent_quantity),
                  categoryId: toi.category_id
                }]
              });
            }
          }
        }
      }
    }

    await client.query(
      `UPDATE qr_customer_orders
       SET status = 'CANCELLED',
           cancelled_at = CURRENT_TIMESTAMP,
           handled_by = $1,
           rejection_reason = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND company_id = $4`,
      [userId, cleanReason, validOrderId, companyId]
    );

    await recordOrderEventTx(client, {
      companyId,
      orderId: validOrderId,
      previousStatus: order.status,
      newStatus: 'CANCELLED',
      actorType: 'STAFF',
      actorUserId: userId,
      reason: cleanReason
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'QR_ORDER_CANCELLED',
      entityType: 'QR_CUSTOMER_ORDER',
      entityId: validOrderId,
      oldValues: { status: order.status },
      newValues: { status: 'CANCELLED', reason: cleanReason },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    const updatedOrder = await fetchOrderWithItemsTx(client, companyId, validOrderId);
    await client.query('COMMIT');

    publishCashierEvent(companyId, {
      type: 'QR_ORDER_CANCELLED',
      tableId: updatedOrder.table_id,
      tableSessionId: updatedOrder.table_session_id,
      orderId: updatedOrder.id,
      status: 'CANCELLED'
    });
    publishCustomerOrderEvent({
      orderingSessionId: updatedOrder.customer_ordering_session_id,
      trackingToken: updatedOrder.tracking_token,
      type: 'ORDER_CANCELLED',
      tableId: updatedOrder.table_id,
      tableSessionId: updatedOrder.table_session_id,
      orderId: updatedOrder.id,
      status: 'CANCELLED'
    });

    return updatedOrder;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Called inside checkoutTableSession transaction when a table session is billed.
 */
async function markQrOrdersBilledForSessionTx(client, { companyId, sessionId, invoiceId, tableId = null, userId = null }) {
  const invRes = await client.query(
    `SELECT payment_status FROM invoices WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0 || invRes.rows[0].payment_status !== 'PAID') {
    return { billedCount: 0, closedOrderingSessionIds: [], trackingTokens: [] };
  }

  const billedRes = await client.query(
    `UPDATE qr_customer_orders
     SET status = 'BILLED',
         invoice_id = $1,
         billed_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE company_id = $2
       AND table_session_id = $3
       AND status IN ('ACCEPTED', 'PREPARING', 'SERVED')
     RETURNING id, status, customer_ordering_session_id, tracking_token`,
    [invoiceId, companyId, sessionId]
  );

  for (const row of billedRes.rows) {
    await recordOrderEventTx(client, {
      companyId,
      orderId: row.id,
      previousStatus: 'SERVED',
      newStatus: 'BILLED',
      actorType: 'SYSTEM',
      actorUserId: userId,
      reason: 'Table session settled and billed'
    });
  }

  const directSessionIds = [...new Set(
    billedRes.rows.map((r) => r.customer_ordering_session_id).filter(Boolean)
  )];

  const closedSessionRes = await client.query(
    `UPDATE qr_table_ordering_sessions
     SET status = 'CLOSED',
         closed_reason = 'BILLED',
         closed_at = CURRENT_TIMESTAMP,
         draft_cart_json = '[]'::jsonb,
         updated_at = CURRENT_TIMESTAMP
     WHERE company_id = $1
       AND status = 'ACTIVE'
       AND (table_session_id = $2 OR id = ANY($3::uuid[]))
     RETURNING id`,
    [companyId, sessionId, directSessionIds]
  );

  // Also expire any unaccepted PENDING QR orders on that table so a new party doesn't inherit stale requests
  let expiredTokens = [];
  if (tableId) {
    const expiredRes = await invalidatePendingQrOrdersForTableTx(client, {
      companyId,
      tableId,
      userId,
      reason: 'Table occupancy ended before order was accepted'
    });
    if (Array.isArray(expiredRes?.trackingTokens)) {
      expiredTokens = expiredRes.trackingTokens;
    }
  }

  const trackingTokens = [...new Set([
    ...billedRes.rows.map((r) => r.tracking_token).filter(Boolean),
    ...expiredTokens
  ])];

  return {
    billedCount: billedRes.rows.length,
    closedOrderingSessionIds: closedSessionRes.rows.map((r) => r.id),
    trackingTokens
  };
}

async function invalidatePendingQrOrdersForTableTx(client, { companyId, tableId, userId = null, reason = 'Table session closed' }) {
  const res = await client.query(
    `UPDATE qr_customer_orders
     SET status = 'EXPIRED',
         updated_at = CURRENT_TIMESTAMP
     WHERE company_id = $1
       AND table_id = $2
       AND status = 'PENDING'
     RETURNING id, tracking_token, customer_ordering_session_id`,
    [companyId, tableId]
  );

  for (const row of res.rows) {
    await recordOrderEventTx(client, {
      companyId,
      orderId: row.id,
      previousStatus: 'PENDING',
      newStatus: 'EXPIRED',
      actorType: 'SYSTEM',
      actorUserId: userId,
      reason
    });
  }

  return {
    expiredCount: res.rows.length,
    trackingTokens: res.rows.map((r) => r.tracking_token).filter(Boolean),
    orderingSessionIds: [...new Set(res.rows.map((r) => r.customer_ordering_session_id).filter(Boolean))]
  };
}

module.exports = {
  QrOrderingError,
  getQrOrderingSettings,
  updateQrOrderingSettings,
  resolveTableOrderingQrTx,
  validateAndPriceCartTx,
  previewPublicQrOrder,
  submitPublicQrOrder,
  getPublicQrOrderTracking,
  getPublicCustomerOrderingSession,
  savePublicQrDraftCart,
  subscribePublicQrOrderStream,
  listIncomingQrOrders,
  acceptQrOrder,
  rejectQrOrder,
  updateQrOrderFulfillmentStatus,
  cancelQrOrder,
  markQrOrdersBilledForSessionTx,
  invalidatePendingQrOrdersForTableTx
};
