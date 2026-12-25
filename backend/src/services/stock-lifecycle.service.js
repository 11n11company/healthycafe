/**
 * HealthyCafe Cloud POS — Phase 4 Unified Stock Reservation, Consumption, Alerts & Batch Production Engine
 * Single source of truth for order-line reservations, cancellation/wastage release,
 * atomic checkout consumption, COGS snapshots, automatic low-stock alerts, and batch production.
 */

const { pool } = require('../config/database');
const {
  InventoryError,
  toDecimalString,
  recordAuditEventTx,
  getDefaultStockLocation,
  recordStockMovementTx
} = require('./inventory.service');
const { resolveRecipeRequirements } = require('./recipe.service');
const { publishStaffDomainEvent } = require('./realtime-events.service');

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
}

async function getEffectiveStockPolicy(client, companyId, locationId = null) {
  const compRes = await client.query(
    `SELECT COALESCE(inventory_tracking_enabled, FALSE) AS inventory_tracking_enabled,
            COALESCE(stock_shortage_policy, 'WARNING_ONLY') AS stock_shortage_policy
     FROM companies WHERE id = $1`,
    [companyId]
  );
  const comp = compRes?.rows?.[0] || { inventory_tracking_enabled: false, stock_shortage_policy: 'WARNING_ONLY' };
  const companyTrackingActivated = Boolean(comp.inventory_tracking_enabled);

  if (!companyTrackingActivated) {
    return {
      locationId: locationId || null,
      companyTrackingActivated: false,
      trackingEnabled: false,
      policy: 'DISABLED'
    };
  }

  const loc = locationId
    ? (await client.query(
        `SELECT id, COALESCE(inventory_tracking_enabled, TRUE) AS inventory_tracking_enabled, stock_shortage_policy
         FROM stock_locations WHERE id = $1 AND company_id = $2`,
        [locationId, companyId]
      ))?.rows?.[0] || await getDefaultStockLocation(client, companyId)
    : await getDefaultStockLocation(client, companyId);

  const policy = loc?.stock_shortage_policy || comp.stock_shortage_policy || 'WARNING_ONLY';
  const trackingEnabled = loc?.inventory_tracking_enabled !== false && policy !== 'DISABLED';

  return {
    locationId: loc?.id || locationId || null,
    companyTrackingActivated,
    trackingEnabled,
    policy
  };
}

/**
 * Evaluates and persists deduplicated LOW_STOCK / OUT_OF_STOCK alerts, or resolves them when replenished.
 */
async function syncAlertForBalanceTx(client, companyId, locationId, inventoryItemId) {
  const res = await client.query(
    `SELECT ii.minimum_stock, ii.reorder_level,
            COALESCE(sb.quantity_on_hand, 0) AS on_hand,
            COALESCE(sb.reserved_quantity, 0) AS reserved
     FROM inventory_items ii
     LEFT JOIN stock_balances sb
       ON sb.inventory_item_id = ii.id AND sb.location_id = $2 AND sb.company_id = $1
     WHERE ii.id = $3 AND ii.company_id = $1 AND ii.is_active = TRUE`,
    [companyId, locationId, inventoryItemId]
  );
  if (res.rows.length === 0) return null;

  const row = res.rows[0];
  const onHand = Number(row.on_hand || 0);
  const reserved = Number(row.reserved || 0);
  const available = round4(onHand - reserved);
  const threshold = Math.max(Number(row.minimum_stock || 0), Number(row.reorder_level || 0));

  let alertType = null;
  let severity = null;
  if (onHand <= 0 || available <= 0) {
    alertType = 'OUT_OF_STOCK';
    severity = 'CRITICAL';
  } else if (threshold > 0 && available <= threshold) {
    alertType = 'LOW_STOCK';
    severity = 'WARNING';
  }

  if (alertType) {
    const up = await client.query(
      `INSERT INTO inventory_alerts (
         company_id, location_id, inventory_item_id, alert_type, severity,
         physical_quantity, reserved_quantity, available_quantity, threshold_quantity, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ACTIVE')
       ON CONFLICT (company_id, location_id, inventory_item_id) WHERE status = 'ACTIVE'
       DO UPDATE SET
         alert_type = EXCLUDED.alert_type,
         severity = EXCLUDED.severity,
         physical_quantity = EXCLUDED.physical_quantity,
         reserved_quantity = EXCLUDED.reserved_quantity,
         available_quantity = EXCLUDED.available_quantity,
         threshold_quantity = EXCLUDED.threshold_quantity,
         updated_at = clock_timestamp()
       RETURNING *`,
      [
        companyId, locationId, inventoryItemId, alertType, severity,
        toDecimalString(onHand, 4), toDecimalString(reserved, 4),
        toDecimalString(available, 4), toDecimalString(threshold, 4)
      ]
    );
    return up.rows[0];
  }

  await client.query(
    `UPDATE inventory_alerts
     SET status = 'RESOLVED',
         physical_quantity = $4,
         reserved_quantity = $5,
         available_quantity = $6,
         resolved_at = clock_timestamp(),
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND location_id = $2 AND inventory_item_id = $3 AND status = 'ACTIVE'`,
    [
      companyId, locationId, inventoryItemId,
      toDecimalString(onHand, 4), toDecimalString(reserved, 4), toDecimalString(available, 4)
    ]
  );
  return null;
}

/**
 * Synchronizes stock_reservations for an accepted order line (Waiter dine-in, QR approved, Parcel).
 * Preserves existing bound recipe_version so later recipe edits never alter accepted orders.
 */
async function syncOrderLineReservationTx(client, {
  companyId,
  locationId = null,
  sourceType,
  sourceId,
  tableSessionId = null,
  billingGroupId = null,
  productId,
  orderedQuantity,
  orderType = 'DINE_IN',
  variantName = null,
  modifierIds = [],
  userId = null,
  boundRecipeVersion = null
}) {
  const eff = await getEffectiveStockPolicy(client, companyId, locationId);
  if (!eff.trackingEnabled) {
    return { reserved: false, policy: eff.policy, warnings: [] };
  }

  const qty = Number(orderedQuantity || 0);
  if (qty <= 0) {
    return await releaseOrderLineReservationTx(client, {
      companyId,
      sourceType,
      sourceId,
      cancelledQty: 1,
      totalQtyBefore: 1,
      prepared: false,
      userId,
      reason: 'Order line quantity reduced to zero'
    });
  }

  const resolved = await resolveRecipeRequirements(client, {
    companyId,
    productId,
    quantity: qty,
    recipeVersion: boundRecipeVersion || null,
    locationId: eff.locationId,
    orderType,
    variantName,
    modifierIds
  });

  if (!resolved.hasRecipe && !resolved.isDirectMapping) {
    return { reserved: false, recipeId: null, recipeVersion: null, warnings: [] };
  }

  // Bind recipe_id / recipe_version on order line if not already bound
  if (resolved.recipeId && sourceType === 'TABLE_ORDER_ITEM') {
    await client.query(
      `UPDATE table_order_items
       SET recipe_id = COALESCE(recipe_id, $1),
           recipe_version = COALESCE(recipe_version, $2)
       WHERE id = $3 AND company_id = $4`,
      [resolved.recipeId, resolved.recipeVersion, sourceId, companyId]
    );
  } else if (resolved.recipeId && sourceType === 'PARCEL_ORDER_ITEM') {
    await client.query(
      `UPDATE parcel_order_items
       SET recipe_id = COALESCE(recipe_id, $1),
           recipe_version = COALESCE(recipe_version, $2)
       WHERE id = $3 AND company_id = $4`,
      [resolved.recipeId, resolved.recipeVersion, sourceId, companyId]
    );
  }

  // Sort deterministically by inventoryItemId to prevent deadlocks
  const reqs = [...resolved.requirements].sort((a, b) => a.inventoryItemId.localeCompare(b.inventoryItemId));
  const warnings = [];

  for (const r of reqs) {
    const existingRes = await client.query(
      `SELECT id, reserved_quantity, status
       FROM stock_reservations
       WHERE company_id = $1 AND source_type = $2 AND source_id = $3
         AND inventory_item_id = $4 AND component_role = $5
       FOR UPDATE`,
      [companyId, sourceType, sourceId, r.inventoryItemId, r.componentRole]
    );

    const prevReserved = existingRes.rows[0]?.status === 'ACTIVE'
      ? Number(existingRes.rows[0].reserved_quantity || 0)
      : 0;
    const nextReserved = round4(r.requiredBaseQuantity);
    const delta = round4(nextReserved - prevReserved);

    if (Math.abs(delta) < 0.0001 && existingRes.rows.length > 0) {
      continue;
    }

    // Lock stock_balances row
    const balRes = await client.query(
      `SELECT id, quantity_on_hand, reserved_quantity
       FROM stock_balances
       WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
       FOR UPDATE`,
      [companyId, r.inventoryItemId, eff.locationId]
    );

    let onHand = 0;
    let curReserved = 0;
    if (balRes.rows.length === 0) {
      await client.query(
        `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity, average_cost)
         VALUES ($1, $2, $3, 0.0000, 0.0000, $4)`,
        [companyId, r.inventoryItemId, eff.locationId, toDecimalString(r.unitCost || 0, 4)]
      );
    } else {
      onHand = Number(balRes.rows[0].quantity_on_hand || 0);
      curReserved = Number(balRes.rows[0].reserved_quantity || 0);
    }

    const available = round4(onHand - curReserved);
    if (delta > 0 && available < delta && !r.allowNegativeStock) {
      const msg = `Insufficient available stock for ${r.name} (SKU: ${r.sku}). Required additional: ${delta} ${r.baseUomCode}, Available: ${available} ${r.baseUomCode}.`;
      if (eff.policy === 'BLOCK_ORDER') {
        throw new InventoryError(msg, 'INSUFFICIENT_STOCK', 409);
      }
      warnings.push({
        inventoryItemId: r.inventoryItemId,
        sku: r.sku,
        name: r.name,
        required: delta,
        available,
        unit: r.baseUomCode,
        message: msg
      });
    }

    const newTotalReserved = Math.max(round4(curReserved + delta), 0);
    await client.query(
      `UPDATE stock_balances
       SET reserved_quantity = $1, updated_at = clock_timestamp()
       WHERE company_id = $2 AND inventory_item_id = $3 AND location_id = $4`,
      [toDecimalString(newTotalReserved, 4), companyId, r.inventoryItemId, eff.locationId]
    );

    await client.query(
      `INSERT INTO stock_reservations (
         company_id, location_id, inventory_item_id, source_type, source_id,
         table_session_id, billing_group_id, product_id, recipe_id, recipe_version,
         component_role, reserved_quantity, unit_cost_snapshot, cost_missing, status, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'ACTIVE', $15)
       ON CONFLICT (company_id, source_type, source_id, inventory_item_id, component_role)
       DO UPDATE SET reserved_quantity = EXCLUDED.reserved_quantity,
                     status = 'ACTIVE',
                     unit_cost_snapshot = EXCLUDED.unit_cost_snapshot,
                     cost_missing = EXCLUDED.cost_missing,
                     updated_at = clock_timestamp()`,
      [
        companyId, eff.locationId, r.inventoryItemId, sourceType, sourceId,
        tableSessionId, billingGroupId, productId, resolved.recipeId, resolved.recipeVersion,
        r.componentRole, toDecimalString(nextReserved, 4), toDecimalString(r.unitCost || 0, 4),
        Boolean(r.costMissing), userId
      ]
    );

    await syncAlertForBalanceTx(client, companyId, eff.locationId, r.inventoryItemId);
  }

  return {
    reserved: true,
    recipeId: resolved.recipeId,
    recipeVersion: resolved.recipeVersion,
    warnings
  };
}

/**
 * Releases or converts-to-wastage reservations when an order line is cancelled.
 */
async function releaseOrderLineReservationTx(client, {
  companyId,
  sourceType,
  sourceId,
  cancelledQty,
  totalQtyBefore,
  prepared = false,
  wasted = false,
  userId = null,
  reason = 'Order item cancelled'
}) {
  const resRows = await client.query(
    `SELECT * FROM stock_reservations
     WHERE company_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'ACTIVE'
     ORDER BY inventory_item_id ASC
     FOR UPDATE`,
    [companyId, sourceType, sourceId]
  );

  if (resRows.rows.length === 0) {
    return { released: 0, wasted: 0 };
  }

  const ratio = totalQtyBefore > 0 ? Math.min(Math.max(Number(cancelledQty) / Number(totalQtyBefore), 0), 1) : 1;
  const isFullCancel = ratio >= 0.9999;
  const recordWastage = Boolean(prepared || wasted);

  for (const r of resRows.rows) {
    const currentRes = Number(r.reserved_quantity || 0);
    const releaseQty = isFullCancel ? currentRes : round4(currentRes * ratio);
    if (releaseQty <= 0) continue;

    const balRes = await client.query(
      `SELECT reserved_quantity FROM stock_balances
       WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
       FOR UPDATE`,
      [companyId, r.inventory_item_id, r.location_id]
    );
    if (balRes.rows.length > 0) {
      const nextBalRes = Math.max(round4(Number(balRes.rows[0].reserved_quantity || 0) - releaseQty), 0);
      await client.query(
        `UPDATE stock_balances SET reserved_quantity = $1, updated_at = clock_timestamp()
         WHERE company_id = $2 AND inventory_item_id = $3 AND location_id = $4`,
        [toDecimalString(nextBalRes, 4), companyId, r.inventory_item_id, r.location_id]
      );
    }

    const remainingRes = Math.max(round4(currentRes - releaseQty), 0);
    const nextStatus = remainingRes <= 0 ? (recordWastage ? 'WASTED' : 'RELEASED') : 'ACTIVE';

    await client.query(
      `UPDATE stock_reservations
       SET reserved_quantity = $1,
           released_quantity = released_quantity + $2,
           status = $3,
           updated_at = clock_timestamp()
       WHERE id = $4`,
      [
        toDecimalString(remainingRes, 4),
        toDecimalString(releaseQty, 4),
        nextStatus,
        r.id
      ]
    );

    if (recordWastage) {
      const existingWaste = await client.query(
        `SELECT id FROM stock_movement_ledger
         WHERE company_id = $1 AND source_type = 'CANCEL_WASTAGE' AND source_id = $2 AND inventory_item_id = $3
         LIMIT 1`,
        [companyId, r.id, r.inventory_item_id]
      );
      if (existingWaste.rows.length === 0) {
        await recordStockMovementTx(client, {
          companyId,
          inventoryItemId: r.inventory_item_id,
          locationId: r.location_id,
          movementType: 'WASTAGE',
          quantity: toDecimalString(-releaseQty, 4),
          unitCost: r.unit_cost_snapshot || 0,
          sourceType: 'CANCEL_WASTAGE',
          sourceId: r.id,
          sourceReference: `CAN-${String(sourceId).slice(0, 8).toUpperCase()}`,
          recipeId: r.recipe_id,
          recipeVersion: r.recipe_version,
          userId,
          reason: `Prepared item cancelled: ${reason}`
        });
      }
    }

    await syncAlertForBalanceTx(client, companyId, r.location_id, r.inventory_item_id);
  }

  return { released: resRows.rows.length, recordWastage };
}

/**
 * Unified atomic stock consumption & COGS snapshot engine called at invoice checkout.
 */
async function consumeOrderForInvoiceTx(client, { companyId, invoiceId, userId, locationId = null, tableSessionId = null }) {
  // 1. Idempotency check on immutable invoiceId
  const existingMov = await client.query(
    `SELECT id FROM stock_movement_ledger
     WHERE company_id = $1 AND source_type = 'INVOICE' AND source_id = $2
     LIMIT 1`,
    [companyId, invoiceId]
  );
  if (existingMov.rows.length > 0) {
    return { consumed: false, reason: 'ALREADY_CONSUMED' };
  }

  const eff = await getEffectiveStockPolicy(client, companyId, locationId);
  if (!eff.trackingEnabled) {
    return { consumed: false, reason: 'TRACKING_DISABLED' };
  }

  const invRes = await client.query(
    `SELECT id, invoice_number, order_type, table_session_id, payment_status,
            subtotal_gross, total_discount_amount, total_taxable_amount, grand_total
     FROM invoices
     WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) {
    throw new InventoryError('Invoice not found.', 'NOT_FOUND', 404);
  }
  const invoice = invRes.rows[0];

  const itemsRes = await client.query(
    `SELECT id, product_id, quantity, unit_price, line_total, taxable_value,
            item_name_snapshot, recipe_id, recipe_version
     FROM invoice_items
     WHERE invoice_id = $1 AND company_id = $2
     ORDER BY id ASC`,
    [invoiceId, companyId]
  );

  // Load active reservations & order-item recipe bindings for DINE_IN or PARCEL order
  const effectiveSessionId = tableSessionId || invoice.table_session_id || null;
  let sessionReservations = [];
  let sessionOrderItems = [];

  if (effectiveSessionId) {
    const srRes = await client.query(
      `SELECT * FROM stock_reservations
       WHERE company_id = $1 AND table_session_id = $2 AND status = 'ACTIVE'
       ORDER BY inventory_item_id ASC
       FOR UPDATE`,
      [companyId, effectiveSessionId]
    );
    sessionReservations = srRes.rows;

    const toiRes = await client.query(
      `SELECT id, product_id, quantity, recipe_id, recipe_version, variant_name, modifier_ids
       FROM table_order_items
       WHERE company_id = $1 AND session_id = $2 AND kot_status != 'CANCELLED' AND quantity > 0`,
      [companyId, effectiveSessionId]
    );
    sessionOrderItems = toiRes.rows;
  } else if (String(invoice.order_type || '').toUpperCase() === 'PARCEL') {
    const poRes = await client.query(
      `SELECT poi.id, poi.product_id, poi.quantity, poi.recipe_id, poi.recipe_version, poi.variant_name, poi.modifier_ids
       FROM parcel_orders po
       JOIN parcel_order_items poi ON poi.parcel_order_id = po.id
       WHERE po.company_id = $1 AND po.invoice_id = $2 AND poi.quantity > 0`,
      [companyId, invoiceId]
    );
    sessionOrderItems = poRes.rows;
    if (sessionOrderItems.length > 0) {
      const poiIds = sessionOrderItems.map((x) => x.id);
      const prRes = await client.query(
        `SELECT * FROM stock_reservations
         WHERE company_id = $1 AND source_type = 'PARCEL_ORDER_ITEM' AND source_id = ANY($2::uuid[]) AND status = 'ACTIVE'
         ORDER BY inventory_item_id ASC
         FOR UPDATE`,
        [companyId, poiIds]
      );
      sessionReservations = prRes.rows;
    }
  }

  const boundVersionByProduct = new Map();
  for (const toi of sessionOrderItems) {
    if (toi.recipe_version && !boundVersionByProduct.has(toi.product_id)) {
      boundVersionByProduct.set(toi.product_id, {
        recipeId: toi.recipe_id,
        recipeVersion: toi.recipe_version,
        variantName: toi.variant_name,
        modifierIds: Array.isArray(toi.modifier_ids) ? toi.modifier_ids : []
      });
    }
  }

  const reservedDeductionsByItem = new Map();
  for (const sr of sessionReservations) {
    const qty = Number(sr.reserved_quantity || 0);
    if (qty > 0) {
      const balRes = await client.query(
        `SELECT reserved_quantity FROM stock_balances
         WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
         FOR UPDATE`,
        [companyId, sr.inventory_item_id, sr.location_id]
      );
      if (balRes.rows.length > 0) {
        const nextBalRes = Math.max(round4(Number(balRes.rows[0].reserved_quantity || 0) - qty), 0);
        await client.query(
          `UPDATE stock_balances SET reserved_quantity = $1, updated_at = clock_timestamp()
           WHERE company_id = $2 AND inventory_item_id = $3 AND location_id = $4`,
          [toDecimalString(nextBalRes, 4), companyId, sr.inventory_item_id, sr.location_id]
        );
      }

      await client.query(
        `UPDATE stock_reservations
         SET status = 'CONSUMED', consumed_quantity = reserved_quantity, reserved_quantity = 0, updated_at = clock_timestamp()
         WHERE id = $1`,
        [sr.id]
      );

      const prev = reservedDeductionsByItem.get(sr.inventory_item_id) || {
        inventoryItemId: sr.inventory_item_id,
        locationId: sr.location_id,
        quantity: 0,
        recipeId: sr.recipe_id,
        recipeVersion: sr.recipe_version,
        costMissing: Boolean(sr.cost_missing),
        reason: `Sale settlement (${invoice.invoice_number})`
      };
      prev.quantity = round4(prev.quantity + qty);
      reservedDeductionsByItem.set(sr.inventory_item_id, prev);
    }
  }

  const invDiscount = Number(invoice.total_discount_amount || 0);
  const invSubtotal = Number(invoice.subtotal_gross || 0);
  const unreservedDeductionsByItem = new Map();

  for (const invItem of itemsRes.rows) {
    const soldQty = Number(invItem.quantity || 0);
    if (soldQty <= 0) continue;

    const bound = boundVersionByProduct.get(invItem.product_id);
    const useVersion = invItem.recipe_version || bound?.recipeVersion || null;

    const resolved = await resolveRecipeRequirements(client, {
      companyId,
      productId: invItem.product_id,
      quantity: soldQty,
      recipeVersion: useVersion,
      locationId: eff.locationId,
      orderType: invoice.order_type || 'COUNTER',
      variantName: bound?.variantName || null,
      modifierIds: bound?.modifierIds || []
    });

    if (resolved.recipeId && !invItem.recipe_id && !['PAID', 'VOIDED', 'REFUNDED'].includes(invoice.payment_status)) {
      await client.query(
        'UPDATE invoice_items SET recipe_id = $1, recipe_version = $2 WHERE id = $3',
        [resolved.recipeId, resolved.recipeVersion, invItem.id]
      );
    }

    const grossAmt = Number(invItem.line_total || 0);
    const discountAlloc = invSubtotal > 0 ? round4((grossAmt / invSubtotal) * invDiscount) : 0;
    const netSales = round4(Number(invItem.taxable_value || grossAmt) - discountAlloc);

    await client.query(
      `INSERT INTO invoice_item_cogs_snapshots (
         company_id, invoice_id, invoice_item_id, product_id, location_id,
         recipe_id, recipe_version, quantity_sold,
         gross_amount, discount_allocated, net_sales_excl_gst,
         ingredient_cost, packaging_cost, total_cogs, cost_incomplete
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (company_id, invoice_item_id) DO NOTHING`,
      [
        companyId, invoiceId, invItem.id, invItem.product_id, eff.locationId,
        resolved.recipeId, resolved.recipeVersion, toDecimalString(soldQty, 4),
        toDecimalString(grossAmt, 4), toDecimalString(discountAlloc, 4), toDecimalString(netSales, 4),
        toDecimalString(resolved.foodCost, 4), toDecimalString(resolved.packagingCost, 4),
        toDecimalString(resolved.totalEstimatedCost, 4), Boolean(resolved.costIncomplete)
      ]
    );

    if (resolved.requirements.length > 0) {
      for (const req of resolved.requirements) {
        const prev = unreservedDeductionsByItem.get(req.inventoryItemId) || {
          inventoryItemId: req.inventoryItemId,
          locationId: eff.locationId,
          sku: req.sku,
          name: req.name,
          allowNegativeStock: Boolean(req.allowNegativeStock),
          quantity: 0,
          recipeId: resolved.recipeId,
          recipeVersion: resolved.recipeVersion,
          costMissing: req.costMissing,
          reason: `Sale of ${invItem.item_name_snapshot} (Qty: ${soldQty})`
        };
        prev.quantity = round4(prev.quantity + req.requiredBaseQuantity);
        unreservedDeductionsByItem.set(req.inventoryItemId, prev);
      }
    }
  }

  // Reconcile pre-reserved quantities with total invoice-item requirements
  // (e.g. FREE_PRODUCT loyalty reward items added at checkout that were not in table/parcel reservations)
  const mergedDeductions = new Map();
  for (const [itemId, resDed] of reservedDeductionsByItem.entries()) {
    mergedDeductions.set(itemId, { ...resDed, unreservedDelta: 0 });
  }
  for (const [itemId, totDed] of unreservedDeductionsByItem.entries()) {
    const existing = mergedDeductions.get(itemId);
    if (!existing) {
      mergedDeductions.set(itemId, { ...totDed, unreservedDelta: totDed.quantity });
    } else if (totDed.quantity > existing.quantity + 0.0001) {
      const extra = round4(totDed.quantity - existing.quantity);
      existing.quantity = totDed.quantity;
      existing.unreservedDelta = extra;
      existing.allowNegativeStock = totDed.allowNegativeStock;
      existing.sku = totDed.sku;
      existing.name = totDed.name;
    }
  }

  const finalDeductions = Array.from(mergedDeductions.values());
  finalDeductions.sort((a, b) => a.inventoryItemId.localeCompare(b.inventoryItemId));

  // Preflight stock check for any unreserved quantity (counter sales or reward items added at checkout)
  for (const ded of finalDeductions) {
    const checkQty = ded.unreservedDelta || 0;
    if (!ded.allowNegativeStock && checkQty > 0) {
      const balRes = await client.query(
        `SELECT COALESCE(quantity_on_hand, 0) AS on_hand
         FROM stock_balances
         WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
         FOR UPDATE`,
        [companyId, ded.inventoryItemId, ded.locationId]
      );
      const onHand = balRes.rows.length > 0 ? Number(balRes.rows[0].on_hand) : 0;
      if (onHand < ded.quantity) {
        throw new InventoryError(
          `INSUFFICIENT_STOCK: Item "${ded.name}" (SKU: ${ded.sku}) has insufficient stock. Available: ${onHand.toFixed(2)}, Required: ${ded.quantity.toFixed(2)}.`,
          'INSUFFICIENT_STOCK',
          400
        );
      }
    }
  }

  const movements = [];
  for (const ded of finalDeductions) {
    if (ded.quantity <= 0) continue;
    const mov = await recordStockMovementTx(client, {
      companyId,
      inventoryItemId: ded.inventoryItemId,
      locationId: ded.locationId,
      movementType: 'SALE',
      quantity: toDecimalString(-ded.quantity, 4),
      unitCost: 0,
      sourceType: 'INVOICE',
      sourceId: invoiceId,
      sourceReference: invoice.invoice_number,
      recipeId: ded.recipeId,
      recipeVersion: ded.recipeVersion,
      userId,
      reason: ded.reason,
      costMissing: Boolean(ded.costMissing)
    });
    movements.push(mov);
    await syncAlertForBalanceTx(client, companyId, ded.locationId, ded.inventoryItemId);
  }

  return { consumed: true, movementCount: movements.length };
}

/**
 * Records a Batch Production run: consumes raw ingredients (BATCH_PRODUCTION_OUT),
 * records optional production wastage (WASTAGE), and increases prepared intermediate stock (BATCH_PRODUCTION_IN).
 */
async function recordBatchProduction(companyId, userId, payload) {
  const { recipeId, locationId, batchesCount = 1, actualUsableOutput, wastageQuantity = 0, notes } = payload || {};
  if (!recipeId || !actualUsableOutput || Number(actualUsableOutput) <= 0) {
    throw new InventoryError('recipeId and positive actualUsableOutput are required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const rRes = await client.query(
      `SELECT r.*, p.name AS product_name
       FROM product_recipes r
       JOIN products p ON r.product_id = p.id
       WHERE r.id = $1 AND r.company_id = $2`,
      [recipeId, companyId]
    );
    if (rRes.rows.length === 0) {
      throw new InventoryError('Batch recipe not found.', 'NOT_FOUND', 404);
    }
    const recipe = rRes.rows[0];
    if (!recipe.is_batch_recipe || !recipe.prepared_inventory_item_id) {
      throw new InventoryError('Recipe must be a batch recipe linked to a prepared intermediate inventory item.', 'INVALID_BATCH_RECIPE', 400);
    }

    const loc = locationId ? { id: locationId } : await getDefaultStockLocation(client, companyId);
    const batchNumber = `BCH-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    const compRes = await client.query(
      `SELECT rc.*, i.current_cost, i.name,
              COALESCE(sb.average_cost, i.current_cost) AS val_cost
       FROM recipe_components rc
       JOIN inventory_items i ON rc.inventory_item_id = i.id
       LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id AND sb.location_id = $2
       WHERE rc.recipe_id = $1 AND rc.component_role = 'INGREDIENT'
       ORDER BY rc.inventory_item_id ASC`,
      [recipe.id, loc.id]
    );

    const mult = Number(batchesCount || 1);
    let totalRawCost = 0;

    for (const c of compRes.rows) {
      const factor = Number(c.conversion_factor_snapshot || 1);
      const consumeBaseQty = round4(Number(c.quantity) * factor * mult);
      if (consumeBaseQty <= 0) continue;
      const unitCost = Number(c.val_cost || c.current_cost || 0);
      totalRawCost = round4(totalRawCost + consumeBaseQty * unitCost);

      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: c.inventory_item_id,
        locationId: loc.id,
        movementType: 'BATCH_PRODUCTION_OUT',
        quantity: toDecimalString(-consumeBaseQty, 4),
        unitCost: toDecimalString(unitCost, 4),
        sourceType: 'BATCH_PRODUCTION',
        sourceId: recipe.id,
        sourceReference: batchNumber,
        recipeId: recipe.id,
        recipeVersion: recipe.version,
        userId,
        reason: `Batch production raw input (${recipe.product_name})`
      });
      await syncAlertForBalanceTx(client, companyId, loc.id, c.inventory_item_id);
    }

    const usable = Number(actualUsableOutput);
    const unitCostProduced = usable > 0 ? round4(totalRawCost / usable) : 0;
    const plannedServings = round4(Number(recipe.servings_per_batch || recipe.yield_quantity || 1) * mult);

    const bpRes = await client.query(
      `INSERT INTO batch_productions (
         company_id, location_id, recipe_id, recipe_version, prepared_inventory_item_id,
         batch_number, planned_servings, actual_usable_output, wastage_quantity,
         total_raw_cost, unit_cost_produced, notes, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        companyId, loc.id, recipe.id, recipe.version, recipe.prepared_inventory_item_id,
        batchNumber, toDecimalString(plannedServings, 4), toDecimalString(usable, 4),
        toDecimalString(wastageQuantity || 0, 4), toDecimalString(totalRawCost, 4),
        toDecimalString(unitCostProduced, 4), notes || null, userId
      ]
    );
    const batch = bpRes.rows[0];

    await recordStockMovementTx(client, {
      companyId,
      inventoryItemId: recipe.prepared_inventory_item_id,
      locationId: loc.id,
      movementType: 'BATCH_PRODUCTION_IN',
      quantity: toDecimalString(usable, 4),
      unitCost: toDecimalString(unitCostProduced, 4),
      sourceType: 'BATCH_PRODUCTION',
      sourceId: batch.id,
      sourceReference: batchNumber,
      recipeId: recipe.id,
      recipeVersion: recipe.version,
      userId,
      reason: `Batch production output (${recipe.product_name})`
    });
    await syncAlertForBalanceTx(client, companyId, loc.id, recipe.prepared_inventory_item_id);

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'BATCH_PRODUCTION_RECORDED',
      entityType: 'BATCH_PRODUCTION',
      entityId: batch.id,
      newValues: { batchNumber, recipeId: recipe.id, usable, totalRawCost, unitCostProduced }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { batchId: batch.id, batchNumber });
    return batch;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateStockShortagePolicy(companyId, userId, { policy, locationId = null }) {
  const norm = String(policy || '').toUpperCase();
  if (!['DISABLED', 'WARNING_ONLY', 'BLOCK_ORDER'].includes(norm)) {
    throw new InventoryError('Invalid shortage policy. Allowed: DISABLED, WARNING_ONLY, BLOCK_ORDER.', 'VALIDATION_ERROR', 400);
  }
  if (locationId) {
    await pool.query(
      'UPDATE stock_locations SET stock_shortage_policy = $1, updated_at = clock_timestamp() WHERE id = $2 AND company_id = $3',
      [norm, locationId, companyId]
    );
  } else {
    await pool.query(
      'UPDATE companies SET stock_shortage_policy = $1, updated_at = clock_timestamp() WHERE id = $2',
      [norm, companyId]
    );
  }
  publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { shortagePolicy: norm, locationId });
  return { policy: norm, locationId };
}

async function listInventoryAlerts(companyId, { status = 'ACTIVE', locationId = null } = {}) {
  const conditions = ['ia.company_id = $1'];
  const params = [companyId];
  let idx = 2;
  if (status) {
    conditions.push(`ia.status = $${idx++}`);
    params.push(String(status).toUpperCase());
  }
  if (locationId) {
    conditions.push(`ia.location_id = $${idx++}`);
    params.push(locationId);
  }
  const res = await pool.query(
    `SELECT ia.*, ii.name AS ingredient_name, ii.sku, u.code AS uom_code, sl.name AS location_name
     FROM inventory_alerts ia
     JOIN inventory_items ii ON ia.inventory_item_id = ii.id
     JOIN units_of_measurement u ON ii.uom_id = u.id
     JOIN stock_locations sl ON ia.location_id = sl.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY CASE WHEN ia.severity = 'CRITICAL' THEN 0 ELSE 1 END, ia.updated_at DESC`,
    params
  );
  return res.rows;
}

async function listActiveReservations(companyId, { locationId = null } = {}) {
  const conditions = ['sr.company_id = $1', `sr.status = 'ACTIVE'`];
  const params = [companyId];
  if (locationId) {
    conditions.push('sr.location_id = $2');
    params.push(locationId);
  }
  const res = await pool.query(
    `SELECT sr.*, ii.name AS ingredient_name, ii.sku, u.code AS uom_code,
            p.name AS product_name, sl.name AS location_name,
            ts.group_label_snapshot AS table_label
     FROM stock_reservations sr
     JOIN inventory_items ii ON sr.inventory_item_id = ii.id
     JOIN units_of_measurement u ON ii.uom_id = u.id
     JOIN stock_locations sl ON sr.location_id = sl.id
     LEFT JOIN products p ON sr.product_id = p.id
     LEFT JOIN table_sessions ts ON sr.table_session_id = ts.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY sr.created_at DESC
     LIMIT 100`,
    params
  );
  return res.rows;
}

async function listBatchProductions(companyId) {
  const res = await pool.query(
    `SELECT bp.*, p.name AS product_name, ii.name AS prepared_item_name,
            sl.name AS location_name, u.full_name AS created_by_name
     FROM batch_productions bp
     JOIN product_recipes r ON bp.recipe_id = r.id
     JOIN products p ON r.product_id = p.id
     JOIN stock_locations sl ON bp.location_id = sl.id
     JOIN users u ON bp.created_by = u.id
     LEFT JOIN inventory_items ii ON bp.prepared_inventory_item_id = ii.id
     WHERE bp.company_id = $1
     ORDER BY bp.created_at DESC
     LIMIT 60`,
    [companyId]
  );
  return res.rows;
}

module.exports = {
  getEffectiveStockPolicy,
  syncAlertForBalanceTx,
  syncOrderLineReservationTx,
  releaseOrderLineReservationTx,
  consumeOrderForInvoiceTx,
  recordBatchProduction,
  updateStockShortagePolicy,
  listInventoryAlerts,
  listActiveReservations,
  listBatchProductions
};
