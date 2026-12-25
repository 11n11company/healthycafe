/**
 * HealthyCafe Cloud POS — Inventory Operations, Suppliers, Purchases,
 * Opening Stock, Physical Counts & Wastage Service (Phase 2)
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const {
  InventoryError,
  toDecimalString,
  recordAuditEventTx,
  getDefaultStockLocation,
  recordStockMovementTx,
  resolveConversionToBaseFactor
} = require('./inventory.service');
const { publishStaffDomainEvent, publishPublicMenuEvent } = require('./realtime-events.service');

// ============================================================================
// 1. CONVERSION-AWARE OPENING STOCK INITIALIZATION
// ============================================================================

async function initializeOpeningStock(companyId, userId, payload) {
  const { locationId, effectiveDate, items } = payload || {};
  if (!Array.isArray(items) || items.length === 0) {
    throw new InventoryError('At least one ingredient is required to initialize opening stock.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? (await client.query('SELECT id, name, code FROM stock_locations WHERE id = $1 AND company_id = $2 AND is_active = TRUE', [locationId, companyId])).rows[0]
      : await getDefaultStockLocation(client, companyId);

    if (!loc) {
      throw new InventoryError('Target stock location not found.', 'INVALID_LOCATION', 404);
    }

    const results = [];
    for (const line of items) {
      const { inventoryItemId, quantity, uomId, conversionId, totalCost, unitCost, remarks } = line;
      if (!inventoryItemId || quantity === undefined || Number(quantity) < 0) {
        throw new InventoryError('Each opening stock row requires inventoryItemId and non-negative quantity.', 'VALIDATION_ERROR', 400);
      }

      const dupRes = await client.query(
        `SELECT id FROM stock_movement_ledger
         WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3 AND movement_type = 'OPENING_STOCK'
         LIMIT 1`,
        [companyId, inventoryItemId, loc.id]
      );
      if (dupRes.rows.length > 0) {
        throw new InventoryError('Opening stock has already been initialized for this ingredient at this location.', 'DUPLICATE_OPENING_STOCK', 409);
      }

      const conv = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, uomId || null, conversionId || null);
      const inputQty = Number(quantity);
      const baseQty = inputQty * conv.factor;

      let baseUnitCost = 0;
      let costMissing = false;
      if (totalCost !== undefined && totalCost !== null && totalCost !== '') {
        baseUnitCost = baseQty > 0 ? Number(totalCost) / baseQty : 0;
      } else if (unitCost !== undefined && unitCost !== null && unitCost !== '') {
        baseUnitCost = conv.factor > 0 ? Number(unitCost) / conv.factor : 0;
      } else {
        costMissing = true;
      }

      const mov = await recordStockMovementTx(client, {
        companyId,
        inventoryItemId,
        locationId: loc.id,
        movementType: 'OPENING_STOCK',
        quantity: toDecimalString(baseQty, 4),
        unitCost: toDecimalString(baseUnitCost, 4),
        sourceType: 'OPENING_BALANCE',
        sourceId: inventoryItemId,
        sourceReference: `OPEN-${loc.code}`,
        userId,
        reason: 'Initial opening stock configuration',
        notes: remarks || null,
        inputQuantity: inputQty,
        inputUomId: uomId || conv.baseUomId,
        conversionFactorSnapshot: conv.factor,
        conversionLabelSnapshot: conv.label,
        effectiveDate: effectiveDate || null,
        costMissing
      });

      if (!costMissing && baseUnitCost > 0) {
        await client.query(
          `UPDATE inventory_items SET current_cost = $1, updated_at = clock_timestamp()
           WHERE id = $2 AND company_id = $3 AND current_cost = 0`,
          [toDecimalString(baseUnitCost, 4), inventoryItemId, companyId]
        );
      }

      results.push({ ...mov, cost_missing: costMissing, base_uom_code: conv.baseUomCode });
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'OPENING_STOCK_INITIALIZED',
      entityType: 'STOCK_LOCATION',
      entityId: loc.id,
      newValues: { itemCount: results.length, effectiveDate: effectiveDate || null }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { locationId: loc.id, action: 'OPENING_STOCK' });
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return { location: loc, entries: results };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 2. SUPPLIER MASTER, INGREDIENT LINKS & PAYMENTS
// ============================================================================

async function listSuppliers(companyId, filters = {}) {
  const conditions = ['s.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (filters.isActive !== undefined) {
    conditions.push(`s.is_active = $${idx++}`);
    params.push(filters.isActive === 'true' || filters.isActive === true);
  }
  if (filters.search) {
    conditions.push(`(s.name ILIKE $${idx} OR COALESCE(s.code, '') ILIKE $${idx} OR COALESCE(s.phone, '') ILIKE $${idx})`);
    params.push(`%${filters.search}%`);
    idx++;
  }

  const res = await pool.query(
    `SELECT s.*,
            COALESCE(p_agg.total_purchased, 0.0000) AS total_purchased,
            COALESCE(p_agg.purchase_count, 0)::int AS purchase_count,
            COALESCE(pay_agg.total_paid, 0.0000) AS total_paid,
            GREATEST(0, COALESCE(p_agg.total_purchased, 0.0000) - COALESCE(pay_agg.total_paid, 0.0000))::numeric(14,4) AS outstanding_balance
     FROM suppliers s
     LEFT JOIN (
       SELECT supplier_id,
              SUM(CASE WHEN status IN ('RECEIVED', 'PARTIAL') THEN total_amount ELSE 0 END) AS total_purchased,
              COUNT(*)::int AS purchase_count
       FROM stock_purchases
       WHERE company_id = $1 AND status <> 'CANCELLED'
       GROUP BY supplier_id
     ) p_agg ON p_agg.supplier_id = s.id
     LEFT JOIN (
       SELECT supplier_id, SUM(amount) AS total_paid
       FROM supplier_payments
       WHERE company_id = $1
       GROUP BY supplier_id
     ) pay_agg ON pay_agg.supplier_id = s.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY s.name ASC`,
    params
  );
  return res.rows;
}

async function getSupplierById(companyId, supplierId) {
  const supRes = await pool.query(
    `SELECT s.*,
            COALESCE((SELECT SUM(total_amount) FROM stock_purchases WHERE company_id = $1 AND supplier_id = s.id AND status IN ('RECEIVED', 'PARTIAL')), 0) AS total_purchased,
            COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE company_id = $1 AND supplier_id = s.id), 0) AS total_paid
     FROM suppliers s
     WHERE s.id = $2 AND s.company_id = $1`,
    [companyId, supplierId]
  );
  if (supRes.rows.length === 0) {
    throw new InventoryError('Supplier not found.', 'NOT_FOUND', 404);
  }
  const supplier = supRes.rows[0];
  supplier.outstanding_balance = toDecimalString(Math.max(0, Number(supplier.total_purchased) - Number(supplier.total_paid)), 4);

  const [ingRes, purchRes, payRes] = await Promise.all([
    pool.query(
      `SELECT si.id, si.inventory_item_id, ii.name AS ingredient_name, ii.sku, si.preferred_uom_id,
              u.code AS preferred_uom_code, si.last_unit_cost, si.is_preferred
       FROM supplier_ingredients si
       JOIN inventory_items ii ON si.inventory_item_id = ii.id
       LEFT JOIN units_of_measurement u ON si.preferred_uom_id = u.id
       WHERE si.company_id = $1 AND si.supplier_id = $2
       ORDER BY ii.name ASC`,
      [companyId, supplierId]
    ),
    pool.query(
      `SELECT id, purchase_number, invoice_reference, purchase_date, status, payment_status, total_amount, paid_amount, costing_incomplete
       FROM stock_purchases
       WHERE company_id = $1 AND supplier_id = $2
       ORDER BY purchase_date DESC, created_at DESC LIMIT 50`,
      [companyId, supplierId]
    ),
    pool.query(
      `SELECT id, purchase_id, payment_date, amount, payment_method, reference_number, notes, created_at
       FROM supplier_payments
       WHERE company_id = $1 AND supplier_id = $2
       ORDER BY payment_date DESC, created_at DESC LIMIT 50`,
      [companyId, supplierId]
    )
  ]);

  return {
    ...supplier,
    ingredients: ingRes.rows,
    purchases: purchRes.rows,
    payments: payRes.rows
  };
}

async function createSupplier(companyId, userId, payload) {
  const { name, code, contactPerson, phone, email, address, gstin, paymentTerms, notes } = payload || {};
  if (!name || !String(name).trim()) {
    throw new InventoryError('Supplier name is required.', 'VALIDATION_ERROR', 400);
  }
  try {
    const res = await pool.query(
      `INSERT INTO suppliers (company_id, name, code, contact_person, phone, email, address, gstin, payment_terms, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        companyId, String(name).trim(), code ? String(code).trim().toUpperCase() : null,
        contactPerson || null, phone || null, email || null, address || null,
        gstin || null, paymentTerms || null, notes || null, userId
      ]
    );
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { supplierId: res.rows[0].id });
    return res.rows[0];
  } catch (err) {
    if (err.code === '23505') {
      throw new InventoryError(`Supplier "${name}" already exists.`, 'DUPLICATE_SUPPLIER', 409);
    }
    throw err;
  }
}

async function updateSupplier(companyId, supplierId, payload) {
  const curRes = await pool.query('SELECT * FROM suppliers WHERE id = $1 AND company_id = $2', [supplierId, companyId]);
  if (curRes.rows.length === 0) throw new InventoryError('Supplier not found.', 'NOT_FOUND', 404);
  const c = curRes.rows[0];

  const res = await pool.query(
    `UPDATE suppliers
     SET name = $1, code = $2, contact_person = $3, phone = $4, email = $5,
         address = $6, gstin = $7, payment_terms = $8, notes = $9, is_active = $10,
         updated_at = clock_timestamp()
     WHERE id = $11 AND company_id = $12
     RETURNING *`,
    [
      payload.name !== undefined ? String(payload.name).trim() : c.name,
      payload.code !== undefined ? (payload.code ? String(payload.code).trim().toUpperCase() : null) : c.code,
      payload.contactPerson !== undefined ? payload.contactPerson : c.contact_person,
      payload.phone !== undefined ? payload.phone : c.phone,
      payload.email !== undefined ? payload.email : c.email,
      payload.address !== undefined ? payload.address : c.address,
      payload.gstin !== undefined ? payload.gstin : c.gstin,
      payload.paymentTerms !== undefined ? payload.paymentTerms : c.payment_terms,
      payload.notes !== undefined ? payload.notes : c.notes,
      payload.isActive !== undefined ? Boolean(payload.isActive) : c.is_active,
      supplierId, companyId
    ]
  );
  publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { supplierId });
  return res.rows[0];
}

async function linkSupplierIngredient(companyId, supplierId, payload) {
  const { inventoryItemId, preferredUomId, lastUnitCost, isPreferred } = payload || {};
  if (!inventoryItemId) throw new InventoryError('inventoryItemId is required.', 'VALIDATION_ERROR', 400);

  const res = await pool.query(
    `INSERT INTO supplier_ingredients (company_id, supplier_id, inventory_item_id, preferred_uom_id, last_unit_cost, is_preferred)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (company_id, supplier_id, inventory_item_id)
     DO UPDATE SET preferred_uom_id = COALESCE(EXCLUDED.preferred_uom_id, supplier_ingredients.preferred_uom_id),
                   last_unit_cost = COALESCE(EXCLUDED.last_unit_cost, supplier_ingredients.last_unit_cost),
                   is_preferred = EXCLUDED.is_preferred
     RETURNING *`,
    [companyId, supplierId, inventoryItemId, preferredUomId || null, lastUnitCost !== undefined ? toDecimalString(lastUnitCost, 4) : null, Boolean(isPreferred)]
  );
  return res.rows[0];
}

async function recordSupplierPayment(companyId, userId, supplierId, payload) {
  const {
    purchaseId,
    paymentDate,
    amount,
    paymentMethod = 'CASH',
    paymentSource = 'BUSINESS_BANK',
    shiftId = null,
    referenceNumber,
    notes
  } = payload || {};
  if (!amount || Number(amount) <= 0) {
    throw new InventoryError('Payment amount must be greater than zero.', 'VALIDATION_ERROR', 400);
  }

  const normSource = String(paymentSource || 'BUSINESS_BANK').toUpperCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const supRes = await client.query('SELECT id FROM suppliers WHERE id = $1 AND company_id = $2', [supplierId, companyId]);
    if (supRes.rows.length === 0) throw new InventoryError('Supplier not found.', 'NOT_FOUND', 404);

    let resolvedShiftId = null;
    if (normSource === 'POS_CASH_DRAWER') {
      const sRes = shiftId
        ? await client.query('SELECT * FROM cashier_shifts WHERE id = $1 AND company_id = $2 FOR UPDATE', [shiftId, companyId])
        : await client.query(
            `SELECT * FROM cashier_shifts WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`,
            [companyId, userId]
          );
      const shiftRow = sRes.rows[0] || null;
      if (!shiftRow || shiftRow.status !== 'OPEN') {
        throw new InventoryError(
          'An active OPEN cashier shift is required for cash drawer supplier payments.',
          'SHIFT_CLOSED_OR_MISSING',
          409
        );
      }
      resolvedShiftId = shiftRow.id;
    }

    if (purchaseId) {
      const pRes = await client.query(
        'SELECT id, total_amount, paid_amount FROM stock_purchases WHERE id = $1 AND company_id = $2 AND supplier_id = $3 FOR UPDATE',
        [purchaseId, companyId, supplierId]
      );
      if (pRes.rows.length === 0) throw new InventoryError('Purchase record not found for supplier.', 'NOT_FOUND', 404);
      const purch = pRes.rows[0];
      const newPaid = Number(purch.paid_amount) + Number(amount);
      const newStatus = newPaid >= Number(purch.total_amount) - 0.005 ? 'PAID' : 'PARTIAL';
      await client.query(
        `UPDATE stock_purchases SET paid_amount = $1, payment_status = $2, payment_method = $3, updated_at = clock_timestamp()
         WHERE id = $4 AND company_id = $5`,
        [toDecimalString(newPaid, 4), newStatus, paymentMethod, purchaseId, companyId]
      );
    }

    const payRes = await client.query(
      `INSERT INTO supplier_payments (company_id, supplier_id, purchase_id, payment_date, amount, payment_method, reference_number, notes, created_by)
       VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, $7, $8, $9)
       RETURNING *`,
      [companyId, supplierId, purchaseId || null, paymentDate || null, toDecimalString(amount, 4), paymentMethod, referenceNumber || null, notes || null, userId]
    );

    if (normSource === 'POS_CASH_DRAWER' && resolvedShiftId) {
      await client.query(
        `INSERT INTO cash_drawer_movements (
           company_id, shift_id, movement_type, amount, source_type, source_id, reference_number, notes, recorded_by
         ) VALUES ($1, $2, 'SUPPLIER_OUTFLOW', $3, 'SUPPLIER_PAYMENT', $4, $5, $6, $7)`,
        [
          companyId,
          resolvedShiftId,
          toDecimalString(amount, 2),
          payRes.rows[0].id,
          referenceNumber || null,
          notes || 'Drawer-funded supplier payment',
          userId
        ]
      );
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'SUPPLIER_PAYMENT_RECORDED',
      entityType: 'SUPPLIER_PAYMENT',
      entityId: payRes.rows[0].id,
      newValues: { supplierId, purchaseId, amount, paymentSource: normSource, shiftId: resolvedShiftId }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { supplierId });
    if (resolvedShiftId) {
      publishStaffDomainEvent(companyId, 'expense', 'CASH_DRAWER_UPDATED', { shiftId: resolvedShiftId });
    }
    return payRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 3. STOCK PURCHASES & PARTIAL GOODS RECEIPTS
// ============================================================================

async function listStockPurchases(companyId, filters = {}) {
  const conditions = ['sp.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (filters.locationId) {
    conditions.push(`sp.location_id = $${idx++}`);
    params.push(filters.locationId);
  }
  if (filters.supplierId) {
    conditions.push(`sp.supplier_id = $${idx++}`);
    params.push(filters.supplierId);
  }
  if (filters.status) {
    conditions.push(`sp.status = $${idx++}`);
    params.push(String(filters.status).toUpperCase());
  }

  const res = await pool.query(
    `SELECT sp.*, s.name AS supplier_name, sl.name AS location_name, u.full_name AS created_by_name,
            (SELECT COUNT(*)::int FROM stock_purchase_items spi WHERE spi.purchase_id = sp.id) AS item_count
     FROM stock_purchases sp
     LEFT JOIN suppliers s ON sp.supplier_id = s.id
     JOIN stock_locations sl ON sp.location_id = sl.id
     JOIN users u ON sp.created_by = u.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY sp.purchase_date DESC, sp.created_at DESC
     LIMIT 100`,
    params
  );
  return res.rows;
}

async function getStockPurchaseById(companyId, purchaseId) {
  const pRes = await pool.query(
    `SELECT sp.*, s.name AS supplier_name, sl.name AS location_name, u.full_name AS created_by_name
     FROM stock_purchases sp
     LEFT JOIN suppliers s ON sp.supplier_id = s.id
     JOIN stock_locations sl ON sp.location_id = sl.id
     JOIN users u ON sp.created_by = u.id
     WHERE sp.id = $1 AND sp.company_id = $2`,
    [purchaseId, companyId]
  );
  if (pRes.rows.length === 0) throw new InventoryError('Stock purchase not found.', 'NOT_FOUND', 404);

  const itemsRes = await pool.query(
    `SELECT spi.*, ii.name AS ingredient_name, ii.sku,
            iu.code AS input_uom_code, bu.code AS base_uom_code
     FROM stock_purchase_items spi
     JOIN inventory_items ii ON spi.inventory_item_id = ii.id
     LEFT JOIN units_of_measurement iu ON spi.input_uom_id = iu.id
     JOIN units_of_measurement bu ON ii.uom_id = bu.id
     WHERE spi.purchase_id = $1 AND spi.company_id = $2
     ORDER BY spi.created_at ASC`,
    [purchaseId, companyId]
  );
  return { ...pRes.rows[0], items: itemsRes.rows };
}

async function applyPurchaseReceiptLinesTx(client, { companyId, userId, purchase, receiveLines }) {
  for (const rl of receiveLines) {
    const { itemRow, receiveInputQty } = rl;
    if (receiveInputQty <= 0) continue;

    const factor = Number(itemRow.conversion_factor_snapshot || 1);
    const receiveBaseQty = receiveInputQty * factor;
    const baseUnitCost = Number(itemRow.base_unit_cost || 0);
    const sourceId = crypto.createHash('md5').update(`${purchase.id}:${itemRow.id}:${Date.now()}:${Math.random()}`).digest('hex');

    await recordStockMovementTx(client, {
      companyId,
      inventoryItemId: itemRow.inventory_item_id,
      locationId: purchase.location_id,
      movementType: 'PURCHASE_RECEIPT',
      quantity: toDecimalString(receiveBaseQty, 4),
      unitCost: toDecimalString(baseUnitCost, 4),
      sourceType: 'STOCK_PURCHASE_RECEIPT',
      sourceId: itemRow.received_input_quantity === 0 || Number(itemRow.received_input_quantity) === 0 ? `${purchase.id}-${itemRow.id}`.slice(0, 36) : sourceId,
      sourceReference: purchase.invoice_reference || purchase.purchase_number,
      userId,
      reason: 'Stock purchase receipt',
      notes: itemRow.notes || purchase.notes || null,
      inputQuantity: receiveInputQty,
      inputUomId: itemRow.input_uom_id,
      conversionFactorSnapshot: factor,
      effectiveDate: purchase.purchase_date,
      expiryDate: itemRow.expiry_date || null,
      batchNumber: itemRow.batch_number || null,
      costMissing: Boolean(itemRow.cost_missing)
    });

    await client.query(
      `UPDATE stock_purchase_items
       SET received_input_quantity = received_input_quantity + $1,
           received_base_quantity = received_base_quantity + $2
       WHERE id = $3 AND company_id = $4`,
      [toDecimalString(receiveInputQty, 4), toDecimalString(receiveBaseQty, 4), itemRow.id, companyId]
    );

    if (purchase.supplier_id && !itemRow.cost_missing && itemRow.unit_cost !== null) {
      await client.query(
        `INSERT INTO supplier_ingredients (company_id, supplier_id, inventory_item_id, preferred_uom_id, last_unit_cost)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (company_id, supplier_id, inventory_item_id)
         DO UPDATE SET last_unit_cost = EXCLUDED.last_unit_cost`,
        [companyId, purchase.supplier_id, itemRow.inventory_item_id, itemRow.input_uom_id, itemRow.unit_cost]
      );
    }
  }
}

async function createStockPurchase(companyId, userId, roleCode, payload) {
  const {
    supplierId, locationId, invoiceReference, purchaseDate,
    status = 'RECEIVED', discountAmount = 0, taxAmount = 0,
    supportingReceiptUrl = null, idempotencyKey = null,
    notes, items
  } = payload || {};

  if (!Array.isArray(items) || items.length === 0) {
    throw new InventoryError('At least one purchase item is required.', 'VALIDATION_ERROR', 400);
  }
  if (!['ORDERED', 'RECEIVED'].includes(String(status).toUpperCase())) {
    throw new InventoryError('Initial purchase status must be ORDERED or RECEIVED.', 'INVALID_STATUS', 400);
  }
  const normalizedStatus = String(status).toUpperCase();
  const isCashier = String(roleCode || '').toUpperCase() === 'CASHIER';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Idempotency key guard
    if (idempotencyKey) {
      const idemRes = await client.query(
        'SELECT id FROM stock_purchases WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1',
        [companyId, String(idempotencyKey)]
      );
      if (idemRes.rows.length > 0) {
        await client.query('COMMIT');
        return getStockPurchaseById(companyId, idemRes.rows[0].id);
      }
    }

    if (supplierId) {
      const supRes = await client.query(
        'SELECT id, is_active FROM suppliers WHERE id = $1 AND company_id = $2',
        [supplierId, companyId]
      );
      if (supRes.rows.length === 0 || !supRes.rows[0].is_active) {
        throw new InventoryError('Selected supplier does not exist or is inactive.', 'INVALID_SUPPLIER', 400);
      }
    } else if (isCashier) {
      throw new InventoryError('Cashiers must select an administrator-configured supplier.', 'SUPPLIER_REQUIRED', 400);
    }

    if (supplierId && invoiceReference && String(invoiceReference).trim()) {
      const dupInv = await client.query(
        `SELECT id FROM stock_purchases
         WHERE company_id = $1 AND supplier_id = $2 AND LOWER(invoice_reference) = LOWER($3) AND status <> 'CANCELLED'
         LIMIT 1`,
        [companyId, supplierId, String(invoiceReference).trim()]
      );
      if (dupInv.rows.length > 0) {
        throw new InventoryError(
          `Duplicate receipt blocked: supplier invoice reference "${invoiceReference}" already recorded.`,
          'DUPLICATE_PURCHASE_INVOICE',
          409
        );
      }
    }

    const loc = locationId
      ? (await client.query('SELECT id FROM stock_locations WHERE id = $1 AND company_id = $2 AND is_active = TRUE', [locationId, companyId])).rows[0]
      : await getDefaultStockLocation(client, companyId);
    if (!loc) throw new InventoryError('Stock location not found.', 'INVALID_LOCATION', 404);

    const purchaseNumber = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    let subtotal = 0;
    let costingIncomplete = false;
    const preparedLines = [];

    for (const line of items) {
      const { inventoryItemId, quantity, uomId, conversionId, unitCost, totalCost, expiryDate, batchNumber, notes: lineNotes } = line;
      if (!inventoryItemId || !quantity || Number(quantity) <= 0) {
        throw new InventoryError('Each line requires inventoryItemId and positive quantity.', 'VALIDATION_ERROR', 400);
      }

      const conv = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, uomId || null, conversionId || null);
      const inputQty = Number(quantity);
      const baseQty = inputQty * conv.factor;

      let lineTotal = 0;
      let lineUnitCost = null;
      let baseUnitCost = 0;
      let costMissing = false;

      if (totalCost !== undefined && totalCost !== null && totalCost !== '') {
        lineTotal = Number(totalCost);
        lineUnitCost = lineTotal / inputQty;
        baseUnitCost = lineTotal / baseQty;
      } else if (unitCost !== undefined && unitCost !== null && unitCost !== '') {
        lineUnitCost = Number(unitCost);
        lineTotal = lineUnitCost * inputQty;
        baseUnitCost = lineUnitCost / conv.factor;
      } else {
        costMissing = true;
        costingIncomplete = true;
      }

      subtotal += lineTotal;
      preparedLines.push({
        inventoryItemId,
        inputQty,
        inputUomId: uomId || conv.baseUomId,
        conversionId: conv.conversionId,
        conversionFactorSnapshot: conv.factor,
        baseQty,
        unitCost: lineUnitCost,
        baseUnitCost,
        lineTotal,
        costMissing,
        expiryDate: expiryDate || null,
        batchNumber: batchNumber || null,
        notes: lineNotes || null
      });
    }

    const totalAmount = Math.max(0, subtotal - Number(discountAmount || 0) + Number(taxAmount || 0));

    const insPurch = await client.query(
      `INSERT INTO stock_purchases (
         company_id, location_id, supplier_id, purchase_number, invoice_reference,
         purchase_date, received_date, status, payment_status, subtotal,
         discount_amount, tax_amount, total_amount, paid_amount, costing_incomplete,
         supporting_receipt_url, idempotency_key, notes, created_by, received_by
       ) VALUES (
         $1, $2, $3, $4, $5,
         COALESCE($6::date, CURRENT_DATE), $7, $8, 'UNPAID', $9,
         $10, $11, $12, 0.0000, $13,
         $14, $15, $16, $17, $18
       ) RETURNING *`,
      [
        companyId, loc.id, supplierId || null, purchaseNumber, invoiceReference ? String(invoiceReference).trim() : null,
        purchaseDate || null, normalizedStatus === 'RECEIVED' ? new Date() : null, normalizedStatus,
        toDecimalString(subtotal, 4), toDecimalString(discountAmount || 0, 4),
        toDecimalString(taxAmount || 0, 4), toDecimalString(totalAmount, 4),
        costingIncomplete, supportingReceiptUrl, idempotencyKey ? String(idempotencyKey) : null,
        notes || null, userId, normalizedStatus === 'RECEIVED' ? userId : null
      ]
    );
    const purchase = insPurch.rows[0];

    const insertedLineRows = [];
    for (const pl of preparedLines) {
      const lRes = await client.query(
        `INSERT INTO stock_purchase_items (
           company_id, purchase_id, inventory_item_id, input_quantity, received_input_quantity,
           input_uom_id, conversion_id, conversion_factor_snapshot, base_quantity, received_base_quantity,
           unit_cost, base_unit_cost, total_cost, cost_missing, expiry_date, batch_number, notes
         ) VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, 0, $9, $10, $11, $12, $13::date, $14, $15)
         RETURNING *`,
        [
          companyId, purchase.id, pl.inventoryItemId, toDecimalString(pl.inputQty, 4),
          pl.inputUomId, pl.conversionId, toDecimalString(pl.conversionFactorSnapshot, 6),
          toDecimalString(pl.baseQty, 4),
          pl.unitCost !== null ? toDecimalString(pl.unitCost, 4) : null,
          pl.costMissing ? null : toDecimalString(pl.baseUnitCost, 4),
          toDecimalString(pl.lineTotal, 4), pl.costMissing,
          pl.expiryDate, pl.batchNumber, pl.notes
        ]
      );
      insertedLineRows.push(lRes.rows[0]);
    }

    if (normalizedStatus === 'RECEIVED') {
      await applyPurchaseReceiptLinesTx(client, {
        companyId,
        userId,
        purchase,
        receiveLines: insertedLineRows.map((itemRow) => ({
          itemRow,
          receiveInputQty: Number(itemRow.input_quantity)
        }))
      });
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: normalizedStatus === 'RECEIVED' ? 'STOCK_PURCHASE_RECEIVED' : 'STOCK_PURCHASE_ORDERED',
      entityType: 'STOCK_PURCHASE',
      entityId: purchase.id,
      newValues: { purchaseNumber, status: normalizedStatus, totalAmount }
    });

    await client.query('COMMIT');
    if (normalizedStatus === 'RECEIVED') {
      publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { purchaseId: purchase.id });
      publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    }
    return getStockPurchaseById(companyId, purchase.id);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw new InventoryError('Duplicate stock purchase or supplier invoice reference.', 'DUPLICATE_PURCHASE_INVOICE', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function receivePurchaseOrder(companyId, userId, purchaseId, payload = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query(
      'SELECT * FROM stock_purchases WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [purchaseId, companyId]
    );
    if (pRes.rows.length === 0) throw new InventoryError('Stock purchase not found.', 'NOT_FOUND', 404);
    const purchase = pRes.rows[0];
    if (purchase.status === 'RECEIVED') {
      throw new InventoryError('This stock purchase has already been fully received.', 'ALREADY_RECEIVED', 409);
    }
    if (purchase.status === 'CANCELLED') {
      throw new InventoryError('Cancelled purchases cannot be received.', 'INVALID_STATUS', 400);
    }

    const lineRows = (await client.query(
      'SELECT * FROM stock_purchase_items WHERE purchase_id = $1 AND company_id = $2 FOR UPDATE',
      [purchaseId, companyId]
    )).rows;

    const requestedMap = new Map();
    if (Array.isArray(payload?.items) && payload.items.length > 0) {
      for (const reqLine of payload.items) {
        if (reqLine.purchaseItemId) {
          requestedMap.set(reqLine.purchaseItemId, Number(reqLine.receiveQuantity || 0));
        }
      }
    }

    const receiveLines = [];
    for (const itemRow of lineRows) {
      const remaining = Math.max(0, Number(itemRow.input_quantity) - Number(itemRow.received_input_quantity));
      if (remaining <= 0) continue;
      let qtyToReceive = remaining;
      if (requestedMap.size > 0) {
        if (!requestedMap.has(itemRow.id)) continue;
        qtyToReceive = Math.min(remaining, Math.max(0, requestedMap.get(itemRow.id)));
      }
      if (qtyToReceive > 0) {
        receiveLines.push({ itemRow, receiveInputQty: qtyToReceive });
      }
    }

    if (receiveLines.length === 0) {
      throw new InventoryError('No remaining receivable quantities specified.', 'VALIDATION_ERROR', 400);
    }

    await applyPurchaseReceiptLinesTx(client, { companyId, userId, purchase, receiveLines });

    // Determine whether all lines are now fully received
    const updatedLines = (await client.query(
      'SELECT input_quantity, received_input_quantity FROM stock_purchase_items WHERE purchase_id = $1 AND company_id = $2',
      [purchaseId, companyId]
    )).rows;
    const allReceived = updatedLines.every((l) => Number(l.received_input_quantity) >= Number(l.input_quantity) - 0.0001);
    const nextStatus = allReceived ? 'RECEIVED' : 'PARTIAL';

    await client.query(
      `UPDATE stock_purchases
       SET status = $1, received_date = COALESCE(received_date, clock_timestamp()), received_by = $2, updated_at = clock_timestamp()
       WHERE id = $3 AND company_id = $4`,
      [nextStatus, userId, purchaseId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: allReceived ? 'STOCK_PURCHASE_RECEIVED' : 'STOCK_PURCHASE_PARTIAL_RECEIVED',
      entityType: 'STOCK_PURCHASE',
      entityId: purchaseId,
      newValues: { status: nextStatus, linesReceived: receiveLines.length }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { purchaseId });
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return getStockPurchaseById(companyId, purchaseId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function completePurchaseCosting(companyId, userId, purchaseId, items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new InventoryError('Cost lines are required.', 'VALIDATION_ERROR', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query(
      'SELECT * FROM stock_purchases WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [purchaseId, companyId]
    );
    if (pRes.rows.length === 0) throw new InventoryError('Purchase not found.', 'NOT_FOUND', 404);
    const purchase = pRes.rows[0];

    for (const c of items) {
      const lRes = await client.query(
        'SELECT * FROM stock_purchase_items WHERE id = $1 AND purchase_id = $2 AND company_id = $3 FOR UPDATE',
        [c.purchaseItemId, purchaseId, companyId]
      );
      if (lRes.rows.length === 0) continue;
      const row = lRes.rows[0];
      const inputQty = Number(row.input_quantity);
      const baseQty = Number(row.base_quantity);
      const totalCost = c.totalCost !== undefined ? Number(c.totalCost) : Number(c.unitCost) * inputQty;
      const unitCost = totalCost / inputQty;
      const baseUnitCost = totalCost / baseQty;

      await client.query(
        `UPDATE stock_purchase_items
         SET unit_cost = $1, base_unit_cost = $2, total_cost = $3, cost_missing = FALSE
         WHERE id = $4`,
        [toDecimalString(unitCost, 4), toDecimalString(baseUnitCost, 4), toDecimalString(totalCost, 4), row.id]
      );
    }

    const aggRes = await client.query(
      `SELECT COALESCE(SUM(total_cost), 0) AS subtotal,
              BOOL_OR(cost_missing) AS still_missing
       FROM stock_purchase_items WHERE purchase_id = $1`,
      [purchaseId]
    );
    const subtotal = Number(aggRes.rows[0].subtotal);
    const totalAmount = Math.max(0, subtotal - Number(purchase.discount_amount || 0) + Number(purchase.tax_amount || 0));

    await client.query(
      `UPDATE stock_purchases
       SET subtotal = $1, total_amount = $2, costing_incomplete = $3, updated_at = clock_timestamp()
       WHERE id = $4`,
      [toDecimalString(subtotal, 4), toDecimalString(totalAmount, 4), Boolean(aggRes.rows[0].still_missing), purchaseId]
    );

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { purchaseId });
    return getStockPurchaseById(companyId, purchaseId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 4. PHYSICAL STOCK COUNTS & ADMIN APPROVAL WORKFLOW
// ============================================================================

async function listStockCountSessions(companyId, filters = {}) {
  const conditions = ['scs.company_id = $1'];
  const params = [companyId];
  let idx = 2;
  if (filters.approvalStatus) {
    conditions.push(`scs.approval_status = $${idx++}`);
    params.push(String(filters.approvalStatus).toUpperCase());
  }

  const res = await pool.query(
    `SELECT scs.*, sl.name AS location_name, u.full_name AS started_by_name, au.full_name AS approved_by_name,
            (SELECT COUNT(*)::int FROM stock_count_lines scl WHERE scl.session_id = scs.id) AS line_count,
            (SELECT COALESCE(SUM(ABS(scl.discrepancy_quantity)), 0) FROM stock_count_lines scl WHERE scl.session_id = scs.id) AS total_abs_discrepancy
     FROM stock_count_sessions scs
     JOIN stock_locations sl ON scs.location_id = sl.id
     JOIN users u ON scs.created_by = u.id
     LEFT JOIN users au ON scs.approved_by = au.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY scs.created_at DESC
     LIMIT 60`,
    params
  );

  const sessions = res.rows;
  if (sessions.length > 0) {
    const ids = sessions.map((s) => s.id);
    const linesRes = await pool.query(
      `SELECT scl.*, ii.name AS ingredient_name, ii.sku, u.code AS base_uom_code
       FROM stock_count_lines scl
       JOIN inventory_items ii ON scl.inventory_item_id = ii.id
       JOIN units_of_measurement u ON ii.uom_id = u.id
       WHERE scl.session_id = ANY($1::uuid[])
       ORDER BY ii.name ASC`,
      [ids]
    );
    const bySess = new Map();
    for (const l of linesRes.rows) {
      if (!bySess.has(l.session_id)) bySess.set(l.session_id, []);
      bySess.get(l.session_id).push(l);
    }
    for (const s of sessions) s.lines = bySess.get(s.id) || [];
  }
  return sessions;
}

async function submitStockCount(companyId, userId, roleCode, payload) {
  const { locationId, countType = 'DAILY', notes, lines } = payload || {};
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new InventoryError('At least one ingredient count line is required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? (await client.query('SELECT id, code FROM stock_locations WHERE id = $1 AND company_id = $2 AND is_active = TRUE', [locationId, companyId])).rows[0]
      : await getDefaultStockLocation(client, companyId);
    if (!loc) throw new InventoryError('Stock location not found.', 'INVALID_LOCATION', 404);

    const isAdminOrMgr = ['ADMIN', 'STORE_MANAGER'].includes(String(roleCode || '').toUpperCase());
    let hasDiscrepancy = false;
    const preparedLines = [];

    for (const l of lines) {
      const { inventoryItemId, countedQuantity, uomId, conversionId, reason } = l;
      if (!inventoryItemId || countedQuantity === undefined || Number(countedQuantity) < 0) {
        throw new InventoryError('Each line requires inventoryItemId and non-negative countedQuantity.', 'VALIDATION_ERROR', 400);
      }
      const conv = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, uomId || null, conversionId || null);
      const inputQty = Number(countedQuantity);
      const baseCounted = inputQty * conv.factor;

      const balRes = await client.query(
        `SELECT COALESCE(sb.quantity_on_hand, 0.0000) AS qty,
                COALESCE(sb.average_cost, ii.current_cost, 0.0000) AS cost
         FROM inventory_items ii
         LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.location_id = $3
         WHERE ii.id = $1 AND ii.company_id = $2`,
        [inventoryItemId, companyId, loc.id]
      );
      if (balRes.rows.length === 0) throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);

      const expected = Number(balRes.rows[0].qty);
      const unitCost = Number(balRes.rows[0].cost);
      const diff = baseCounted - expected;
      if (Math.abs(diff) > 0.0001) hasDiscrepancy = true;

      preparedLines.push({
        inventoryItemId,
        expected,
        baseCounted,
        unitCost,
        diff,
        reason: reason || null,
        inputUomId: uomId || conv.baseUomId,
        inputCountedQty: inputQty
      });
    }

    const requiresApproval = hasDiscrepancy && !isAdminOrMgr;
    const approvalStatus = requiresApproval ? 'PENDING_APPROVAL' : (hasDiscrepancy ? 'AUTO_APPROVED' : 'APPROVED');
    const sessionStatus = requiresApproval ? 'IN_PROGRESS' : 'RECONCILED';
    const sessionCode = `CNT-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const sessRes = await client.query(
      `INSERT INTO stock_count_sessions (
         company_id, location_id, session_code, status, count_type, approval_status,
         created_by, reconciled_by, reconciled_at, approved_by, approved_at, notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        companyId, loc.id, sessionCode, sessionStatus, String(countType).toUpperCase(), approvalStatus,
        userId, requiresApproval ? null : userId, requiresApproval ? null : new Date(),
        requiresApproval ? null : userId, requiresApproval ? null : new Date(),
        notes || null
      ]
    );
    const session = sessRes.rows[0];

    for (const pl of preparedLines) {
      await client.query(
        `INSERT INTO stock_count_lines (
           company_id, session_id, inventory_item_id, system_quantity, counted_quantity,
           unit_cost, reason, input_uom_id, input_counted_quantity
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          companyId, session.id, pl.inventoryItemId, toDecimalString(pl.expected, 4),
          toDecimalString(pl.baseCounted, 4), toDecimalString(pl.unitCost, 4),
          pl.reason, pl.inputUomId, toDecimalString(pl.inputCountedQty, 4)
        ]
      );

      if (!requiresApproval && Math.abs(pl.diff) > 0.0001) {
        await recordStockMovementTx(client, {
          companyId,
          inventoryItemId: pl.inventoryItemId,
          locationId: loc.id,
          movementType: 'STOCK_COUNT',
          quantity: toDecimalString(pl.diff, 4),
          unitCost: toDecimalString(pl.unitCost, 4),
          sourceType: 'STOCK_COUNT',
          sourceId: `${session.id}-${pl.inventoryItemId}`.slice(0, 36),
          sourceReference: `CNT-${session.id.slice(0, 8).toUpperCase()}`,
          userId,
          reason: pl.reason || 'Physical stock count reconciliation',
          notes: notes || null
        });
      }
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: requiresApproval ? 'STOCK_COUNT_SUBMITTED_FOR_APPROVAL' : 'STOCK_COUNT_RECONCILED',
      entityType: 'STOCK_COUNT_SESSION',
      entityId: session.id,
      newValues: { approvalStatus, lineCount: preparedLines.length }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { sessionId: session.id, approvalStatus });
    if (!requiresApproval && hasDiscrepancy) {
      publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    }
    return session;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function reviewStockCountSession(companyId, userId, sessionId, { decision, notes }) {
  const act = String(decision || '').toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(act)) {
    throw new InventoryError('Decision must be APPROVE or REJECT.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sRes = await client.query(
      'SELECT * FROM stock_count_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [sessionId, companyId]
    );
    if (sRes.rows.length === 0) throw new InventoryError('Stock count session not found.', 'NOT_FOUND', 404);
    const session = sRes.rows[0];
    if (session.approval_status !== 'PENDING_APPROVAL') {
      throw new InventoryError('Only PENDING_APPROVAL stock count sessions can be reviewed.', 'INVALID_STATUS', 409);
    }

    if (act === 'REJECT') {
      const rej = await client.query(
        `UPDATE stock_count_sessions
         SET approval_status = 'REJECTED', status = 'CANCELLED', approved_by = $1, approved_at = clock_timestamp(), review_notes = $2
         WHERE id = $3 RETURNING *`,
        [userId, notes || null, sessionId]
      );
      await client.query('COMMIT');
      publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { sessionId });
      return rej.rows[0];
    }

    const lines = (await client.query(
      'SELECT * FROM stock_count_lines WHERE session_id = $1 AND company_id = $2',
      [sessionId, companyId]
    )).rows;

    for (const line of lines) {
      const diff = Number(line.discrepancy_quantity || 0);
      if (Math.abs(diff) <= 0.0001) continue;
      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: line.inventory_item_id,
        locationId: session.location_id,
        movementType: 'STOCK_COUNT',
        quantity: toDecimalString(diff, 4),
        unitCost: toDecimalString(line.unit_cost || 0, 4),
        sourceType: 'STOCK_COUNT',
        sourceId: `${session.id}-${line.inventory_item_id}`.slice(0, 36),
        sourceReference: `CNT-${session.id.slice(0, 8).toUpperCase()}`,
        userId,
        reason: line.reason || 'Approved physical stock count discrepancy',
        notes: notes || session.notes || null
      });
    }

    const appRes = await client.query(
      `UPDATE stock_count_sessions
       SET approval_status = 'APPROVED', status = 'RECONCILED', reconciled_at = clock_timestamp(),
           approved_by = $1, approved_at = clock_timestamp(), review_notes = $2
       WHERE id = $3 RETURNING *`,
      [userId, notes || null, sessionId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'STOCK_COUNT_APPROVED',
      entityType: 'STOCK_COUNT_SESSION',
      entityId: sessionId,
      newValues: { lineCount: lines.length }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { sessionId });
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return appRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 5. WASTAGE & STOCK ADJUSTMENTS
// ============================================================================

async function listWastageAndAdjustments(companyId, filters = {}) {
  const conditions = ['sa.company_id = $1'];
  const params = [companyId];
  let idx = 2;
  if (filters.adjustmentType) {
    conditions.push(`sa.adjustment_type = $${idx++}`);
    params.push(String(filters.adjustmentType).toUpperCase());
  }
  if (filters.approvalStatus) {
    conditions.push(`sa.approval_status = $${idx++}`);
    params.push(String(filters.approvalStatus).toUpperCase());
  }

  const res = await pool.query(
    `SELECT sa.*, sl.name AS location_name, u.full_name AS created_by_name, au.full_name AS approved_by_name
     FROM stock_adjustments sa
     JOIN stock_locations sl ON sa.location_id = sl.id
     JOIN users u ON sa.created_by = u.id
     LEFT JOIN users au ON sa.approved_by = au.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY sa.created_at DESC
     LIMIT 80`,
    params
  );

  const list = res.rows;
  if (list.length > 0) {
    const ids = list.map((a) => a.id);
    const itemsRes = await pool.query(
      `SELECT sai.*, ii.name AS ingredient_name, ii.sku, bu.code AS base_uom_code, iu.code AS input_uom_code
       FROM stock_adjustment_items sai
       JOIN inventory_items ii ON sai.inventory_item_id = ii.id
       JOIN units_of_measurement bu ON ii.uom_id = bu.id
       LEFT JOIN units_of_measurement iu ON sai.input_uom_id = iu.id
       WHERE sai.adjustment_id = ANY($1::uuid[])`,
      [ids]
    );
    const byAdj = new Map();
    for (const row of itemsRes.rows) {
      if (!byAdj.has(row.adjustment_id)) byAdj.set(row.adjustment_id, []);
      byAdj.get(row.adjustment_id).push(row);
    }
    for (const a of list) a.items = byAdj.get(a.id) || [];
  }
  return list;
}

async function submitWastageOrAdjustment(companyId, userId, roleCode, payload) {
  const { locationId, adjustmentType = 'WASTAGE', reason, notes, items } = payload || {};
  const type = String(adjustmentType).toUpperCase();
  if (!['INCREASE', 'DECREASE', 'WASTAGE', 'RETURN_RESTOCK'].includes(type)) {
    throw new InventoryError('Invalid adjustment type.', 'INVALID_ADJUSTMENT_TYPE', 400);
  }
  if (!reason || !String(reason).trim()) {
    throw new InventoryError('A reason is required for wastage or stock adjustment.', 'VALIDATION_ERROR', 400);
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new InventoryError('At least one ingredient is required.', 'VALIDATION_ERROR', 400);
  }

  const isAdminOrMgr = ['ADMIN', 'STORE_MANAGER'].includes(String(roleCode || '').toUpperCase());
  // Cashiers can record WASTAGE immediately; sensitive INCREASE/DECREASE/RETURN_RESTOCK require admin approval
  const requiresApproval = !isAdminOrMgr && type !== 'WASTAGE';
  const approvalStatus = requiresApproval ? 'PENDING_APPROVAL' : 'APPROVED';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? (await client.query('SELECT id FROM stock_locations WHERE id = $1 AND company_id = $2 AND is_active = TRUE', [locationId, companyId])).rows[0]
      : await getDefaultStockLocation(client, companyId);
    if (!loc) throw new InventoryError('Stock location not found.', 'INVALID_LOCATION', 404);

    const adjRes = await client.query(
      `INSERT INTO stock_adjustments (
         company_id, location_id, adjustment_type, reason, notes,
         approval_status, approved_by, approved_at, created_by, responsible_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
       RETURNING *`,
      [
        companyId, loc.id, type, String(reason).trim(), notes || null,
        approvalStatus, requiresApproval ? null : userId, requiresApproval ? null : new Date(), userId
      ]
    );
    const adj = adjRes.rows[0];

    const movementType = type === 'WASTAGE' ? 'WASTAGE' : type === 'RETURN_RESTOCK' ? 'RETURN_RESTOCK' : type === 'INCREASE' ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT';
    const isOutbound = type === 'WASTAGE' || type === 'DECREASE';

    for (const line of items) {
      const { inventoryItemId, quantity, uomId, conversionId, notes: lineNotes } = line;
      if (!inventoryItemId || !quantity || Number(quantity) <= 0) {
        throw new InventoryError('Each item requires inventoryItemId and positive quantity.', 'VALIDATION_ERROR', 400);
      }
      const conv = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, uomId || null, conversionId || null);
      const inputQty = Number(quantity);
      const baseQty = inputQty * conv.factor;
      const signedQty = isOutbound ? -Math.abs(baseQty) : Math.abs(baseQty);

      const costRes = await client.query(
        `SELECT COALESCE(sb.average_cost, ii.current_cost, 0.0000) AS cost
         FROM inventory_items ii
         LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.location_id = $3
         WHERE ii.id = $1 AND ii.company_id = $2`,
        [inventoryItemId, companyId, loc.id]
      );
      if (costRes.rows.length === 0) throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
      const unitCost = Number(costRes.rows[0].cost);

      await client.query(
        `INSERT INTO stock_adjustment_items (
           company_id, adjustment_id, inventory_item_id, quantity, unit_cost, notes,
           input_quantity, input_uom_id, conversion_factor_snapshot
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          companyId, adj.id, inventoryItemId, toDecimalString(signedQty, 4),
          toDecimalString(unitCost, 4), lineNotes || null,
          toDecimalString(inputQty, 4), uomId || conv.baseUomId, toDecimalString(conv.factor, 6)
        ]
      );

      if (!requiresApproval) {
        await recordStockMovementTx(client, {
          companyId,
          inventoryItemId,
          locationId: loc.id,
          movementType,
          quantity: toDecimalString(signedQty, 4),
          unitCost: toDecimalString(unitCost, 4),
          sourceType: type === 'WASTAGE' ? 'WASTAGE_ADJUSTMENT' : 'STOCK_ADJUSTMENT',
          sourceId: `${adj.id}-${inventoryItemId}`.slice(0, 36),
          sourceReference: `${type}-${adj.id.slice(0, 8).toUpperCase()}`,
          userId,
          reason: String(reason).trim(),
          notes: lineNotes || notes || null,
          inputQuantity: inputQty,
          inputUomId: uomId || conv.baseUomId,
          conversionFactorSnapshot: conv.factor,
          conversionLabelSnapshot: conv.label
        });
      }
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: requiresApproval ? 'STOCK_ADJUSTMENT_PENDING' : `STOCK_${type}_RECORDED`,
      entityType: 'STOCK_ADJUSTMENT',
      entityId: adj.id,
      newValues: { type, approvalStatus, itemCount: items.length }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { adjustmentId: adj.id, adjustmentType: type });
    if (!requiresApproval) publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return adj;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function reviewStockAdjustment(companyId, userId, adjustmentId, { decision, notes }) {
  const act = String(decision || '').toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(act)) {
    throw new InventoryError('Decision must be APPROVE or REJECT.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const aRes = await client.query(
      'SELECT * FROM stock_adjustments WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [adjustmentId, companyId]
    );
    if (aRes.rows.length === 0) throw new InventoryError('Stock adjustment not found.', 'NOT_FOUND', 404);
    const adj = aRes.rows[0];
    if (adj.approval_status !== 'PENDING_APPROVAL') {
      throw new InventoryError('Only PENDING_APPROVAL adjustments can be reviewed.', 'INVALID_STATUS', 409);
    }

    if (act === 'REJECT') {
      const rej = await client.query(
        `UPDATE stock_adjustments SET approval_status = 'REJECTED', approved_by = $1, approved_at = clock_timestamp(), review_notes = $2
         WHERE id = $3 RETURNING *`,
        [userId, notes || null, adjustmentId]
      );
      await client.query('COMMIT');
      publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { adjustmentId });
      return rej.rows[0];
    }

    const items = (await client.query(
      'SELECT * FROM stock_adjustment_items WHERE adjustment_id = $1 AND company_id = $2',
      [adjustmentId, companyId]
    )).rows;
    const movementType = adj.adjustment_type === 'WASTAGE' ? 'WASTAGE' : adj.adjustment_type === 'RETURN_RESTOCK' ? 'RETURN_RESTOCK' : adj.adjustment_type === 'INCREASE' ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT';

    for (const item of items) {
      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: item.inventory_item_id,
        locationId: adj.location_id,
        movementType,
        quantity: toDecimalString(item.quantity, 4),
        unitCost: toDecimalString(item.unit_cost || 0, 4),
        sourceType: 'STOCK_ADJUSTMENT',
        sourceId: `${adj.id}-${item.inventory_item_id}`.slice(0, 36),
        sourceReference: `${adj.adjustment_type}-${adj.id.slice(0, 8).toUpperCase()}`,
        userId,
        reason: adj.reason,
        notes: notes || item.notes || adj.notes || null,
        inputQuantity: item.input_quantity,
        inputUomId: item.input_uom_id,
        conversionFactorSnapshot: item.conversion_factor_snapshot
      });
    }

    const appRes = await client.query(
      `UPDATE stock_adjustments SET approval_status = 'APPROVED', approved_by = $1, approved_at = clock_timestamp(), review_notes = $2
       WHERE id = $3 RETURNING *`,
      [userId, notes || null, adjustmentId]
    );
    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'inventory', 'INVENTORY_UPDATED', { adjustmentId });
    publishPublicMenuEvent(companyId, { type: 'STOCK_UPDATED' });
    return appRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 6. INVENTORY DASHBOARD & CASHIER OPERATIONAL CONTEXT
// ============================================================================

async function getOutletInventoryDashboard(companyId, filters = {}) {
  const { locationId, categoryId, search } = filters;
  const conditions = ['ii.company_id = $1', 'ii.is_active = TRUE'];
  const params = [companyId];
  let idx = 2;
  if (categoryId) {
    conditions.push(`ii.category_id = $${idx++}`);
    params.push(categoryId);
  }
  if (search) {
    conditions.push(`(ii.name ILIKE $${idx} OR ii.sku ILIKE $${idx})`);
    params.push(`%${search}%`);
    idx++;
  }

  let balJoin = 'LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.company_id = ii.company_id';
  if (locationId) {
    balJoin += ` AND sb.location_id = $${idx++}`;
    params.push(locationId);
  }

  const itemsRes = await pool.query(
    `SELECT ii.id, ii.sku, ii.name, ii.item_type, ii.category_id, ic.name AS category_name,
            ii.uom_id, u.code AS uom_code, u.name AS uom_name,
            ii.minimum_stock, ii.reorder_level, ii.current_cost,
            COALESCE(SUM(sb.quantity_on_hand), 0.0000) AS quantity_on_hand,
            COALESCE(SUM(sb.reserved_quantity), 0.0000) AS reserved_quantity,
            COALESCE(SUM(sb.quantity_on_hand - sb.reserved_quantity), 0.0000) AS available_quantity,
            COALESCE(SUM(sb.quantity_on_hand * sb.average_cost), 0.0000) AS valuation_amount,
            MAX(sb.updated_at) AS last_updated_at
     FROM inventory_items ii
     JOIN units_of_measurement u ON ii.uom_id = u.id
     LEFT JOIN inventory_categories ic ON ii.category_id = ic.id
     ${balJoin}
     WHERE ${conditions.join(' AND ')}
     GROUP BY ii.id, ic.name, u.code, u.name
     ORDER BY ii.name ASC`,
    params
  );

  const items = itemsRes.rows.map((r) => {
    const avail = Number(r.available_quantity || 0);
    const min = Number(r.minimum_stock || 0);
    const reorder = Number(r.reorder_level || 0);
    const threshold = Math.max(min, reorder);
    const stock_status = avail <= 0 ? 'OUT_OF_STOCK' : (threshold > 0 && avail <= threshold ? 'LOW_STOCK' : 'NORMAL');
    return { ...r, stock_status };
  });

  const [todayStatsRes, pendingCountsRes, pendingAdjRes, missingRecipeRes, activeResCountRes, activeAlertsRes] = await Promise.all([
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN movement_type = 'PURCHASE_RECEIPT' THEN total_cost ELSE 0 END), 0) AS received_today_value,
         COALESCE(SUM(CASE WHEN movement_type = 'SALE' THEN ABS(total_cost) ELSE 0 END), 0) AS consumed_today_value,
         COALESCE(SUM(CASE WHEN movement_type = 'WASTAGE' THEN ABS(total_cost) ELSE 0 END), 0) AS wastage_today_value,
         COALESCE(SUM(CASE WHEN movement_type = 'BATCH_PRODUCTION_IN' THEN total_cost ELSE 0 END), 0) AS batch_today_value,
         COUNT(*) FILTER (WHERE cost_missing = TRUE)::int AS incomplete_cost_movements
       FROM stock_movement_ledger
       WHERE company_id = $1 AND effective_date = CURRENT_DATE`,
      [companyId]
    ),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM stock_count_sessions WHERE company_id = $1 AND approval_status = 'PENDING_APPROVAL'`, [companyId]),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM stock_adjustments WHERE company_id = $1 AND approval_status = 'PENDING_APPROVAL'`, [companyId]),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM products p
       WHERE p.company_id = $1 AND p.is_active = TRUE
         AND NOT EXISTS (SELECT 1 FROM product_recipes pr WHERE pr.product_id = p.id AND pr.company_id = p.company_id AND pr.is_active = TRUE)
         AND NOT EXISTS (SELECT 1 FROM product_inventory_mappings pim WHERE pim.product_id = p.id AND pim.company_id = p.company_id AND pim.is_active = TRUE)`,
      [companyId]
    ),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM stock_reservations WHERE company_id = $1 AND status = 'ACTIVE'`, [companyId]),
    pool.query(
      `SELECT ia.*, ii.name AS ingredient_name, ii.sku, u.code AS uom_code, sl.name AS location_name
       FROM inventory_alerts ia
       JOIN inventory_items ii ON ia.inventory_item_id = ii.id
       JOIN units_of_measurement u ON ii.uom_id = u.id
       JOIN stock_locations sl ON ia.location_id = sl.id
       WHERE ia.company_id = $1 AND ia.status = 'ACTIVE'
       ORDER BY CASE WHEN ia.severity = 'CRITICAL' THEN 0 ELSE 1 END, ia.updated_at DESC`,
      [companyId]
    )
  ]);

  const ts = todayStatsRes.rows[0] || {};
  return {
    summary: {
      totalIngredients: items.length,
      lowStockCount: items.filter((i) => i.stock_status === 'LOW_STOCK').length,
      outOfStockCount: items.filter((i) => i.stock_status === 'OUT_OF_STOCK').length,
      totalValuation: toDecimalString(items.reduce((s, i) => s + Number(i.valuation_amount || 0), 0), 2),
      receivedTodayValue: toDecimalString(ts.received_today_value || 0, 2),
      consumedTodayValue: toDecimalString(ts.consumed_today_value || 0, 2),
      wastageTodayValue: toDecimalString(ts.wastage_today_value || 0, 2),
      batchTodayValue: toDecimalString(ts.batch_today_value || 0, 2),
      activeReservationsCount: activeResCountRes.rows[0]?.cnt || 0,
      pendingCountApprovals: pendingCountsRes.rows[0]?.cnt || 0,
      pendingAdjustmentApprovals: pendingAdjRes.rows[0]?.cnt || 0,
      productsMissingRecipes: missingRecipeRes.rows[0]?.cnt || 0,
      incompleteCostMovements: ts.incomplete_cost_movements || 0
    },
    alerts: items.filter((i) => i.stock_status !== 'NORMAL'),
    activeAlerts: activeAlertsRes.rows,
    items
  };
}

async function getCashierStockContext(companyId, filters = {}) {
  const [dash, locs, sups, uoms, convs, counts, wastages] = await Promise.all([
    getOutletInventoryDashboard(companyId, filters),
    pool.query('SELECT id, name, code, is_default FROM stock_locations WHERE company_id = $1 AND is_active = TRUE ORDER BY is_default DESC, name ASC', [companyId]),
    pool.query('SELECT id, name, code FROM suppliers WHERE company_id = $1 AND is_active = TRUE ORDER BY name ASC', [companyId]),
    pool.query('SELECT id, name, code, symbol, dimension FROM units_of_measurement WHERE company_id = $1 AND is_active = TRUE ORDER BY dimension ASC, name ASC', [companyId]),
    pool.query('SELECT id, inventory_item_id, from_uom_id, label, conversion_factor FROM ingredient_unit_conversions WHERE company_id = $1 AND is_active = TRUE', [companyId]),
    listStockCountSessions(companyId, {}),
    listWastageAndAdjustments(companyId, {})
  ]);

  // Strip sensitive valuation / unit cost figures from cashier operational view
  const safeItems = dash.items.map(({ current_cost: _c, valuation_amount: _v, ...rest }) => rest);
  const safeAlerts = dash.alerts.map(({ current_cost: _c, valuation_amount: _v, ...rest }) => rest);

  return {
    summary: {
      totalIngredients: dash.summary.totalIngredients,
      lowStockCount: dash.summary.lowStockCount,
      outOfStockCount: dash.summary.outOfStockCount
    },
    items: safeItems,
    alerts: safeAlerts,
    activeAlerts: dash.activeAlerts || [],
    locations: locs.rows,
    suppliers: sups.rows,
    uoms: uoms.rows,
    conversions: convs.rows,
    recentCounts: counts.slice(0, 15),
    recentWastages: wastages.slice(0, 15)
  };
}

module.exports = {
  initializeOpeningStock,
  listSuppliers,
  getSupplierById,
  createSupplier,
  updateSupplier,
  linkSupplierIngredient,
  recordSupplierPayment,
  listStockPurchases,
  getStockPurchaseById,
  createStockPurchase,
  receivePurchaseOrder,
  completePurchaseCosting,
  listStockCountSessions,
  submitStockCount,
  reviewStockCountSession,
  listWastageAndAdjustments,
  submitWastageOrAdjustment,
  reviewStockAdjustment,
  getOutletInventoryDashboard,
  getCashierStockContext
};
