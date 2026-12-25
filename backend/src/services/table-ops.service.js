/**
 * HealthyCafe Cloud POS — Phase 3A Advanced Table Management Service
 * Supports independent billing groups, customer seat/table transfers,
 * Waiter & Cashier table merging, combined multi-table billing,
 * and realtime Waiter/Cashier SSE synchronization.
 */

const { pool } = require('../config/database');
const tableService = require('./table.service');
const { TableError } = tableService;
const { publishStaffDomainEvent } = require('./realtime-events.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(id, label = 'ID') {
  if (!id || !UUID_REGEX.test(String(id))) {
    throw new TableError(`Invalid ${label}.`, 'VALIDATION_ERROR', 400);
  }
}

async function recordTableAuditTx(client, { companyId, userId, action, entityType, entityId, oldValues = null, newValues = null }) {
  if (!companyId) return;
  await client.query(
    `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, old_values, new_values)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      companyId,
      userId || null,
      action,
      entityType,
      entityId || null,
      oldValues ? JSON.stringify(oldValues) : null,
      newValues ? JSON.stringify(newValues) : null
    ]
  );
}

/**
 * Lists billing groups for a table with active-session occupancy status.
 */
async function listTableBillingGroups(companyId, tableId) {
  assertUuid(tableId, 'tableId');
  const res = await pool.query(
    `SELECT g.*,
            s.id AS active_session_id,
            s.status AS active_session_status,
            s.guest_count,
            s.notes AS session_notes,
            s.started_at
     FROM table_billing_groups g
     LEFT JOIN table_sessions s ON s.billing_group_id = g.id AND s.closed_at IS NULL
     WHERE g.company_id = $1 AND g.table_id = $2 AND g.is_active = TRUE
     ORDER BY g.group_index ASC`,
    [companyId, tableId]
  );
  return res.rows;
}

/**
 * Creates a new independent billing group (split party/seat group) on a physical table.
 */
async function createBillingGroupOnTable(companyId, tableId, userId, { label } = {}) {
  assertUuid(tableId, 'tableId');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tRes = await client.query(
      'SELECT id, name, table_number, billing_group_count FROM restaurant_tables WHERE id = $1 AND company_id = $2 AND is_active = TRUE FOR UPDATE',
      [tableId, companyId]
    );
    if (tRes.rows.length === 0) {
      throw new TableError('Table not found.', 'TABLE_NOT_FOUND', 404);
    }
    const table = tRes.rows[0];
    const maxRes = await client.query(
      'SELECT COALESCE(MAX(group_index), 0)::int AS max_idx FROM table_billing_groups WHERE table_id = $1',
      [tableId]
    );
    const nextIdx = maxRes.rows[0].max_idx + 1;
    if (nextIdx > 26) {
      throw new TableError('Maximum of 26 independent billing groups per table reached.', 'GROUP_LIMIT_REACHED', 400);
    }
    const suffix = String.fromCharCode(64 + nextIdx); // 2 -> B, 3 -> C
    const displayLabel = (label && String(label).trim()) || `${table.name} (${suffix})`;

    const gRes = await client.query(
      `INSERT INTO table_billing_groups (company_id, table_id, group_index, group_suffix, display_label, is_active)
       VALUES ($1, $2, $3, $4, $5, TRUE)
       RETURNING *`,
      [companyId, tableId, nextIdx, suffix, displayLabel]
    );

    await client.query(
      'UPDATE restaurant_tables SET billing_group_count = GREATEST(billing_group_count, $1), updated_at = clock_timestamp() WHERE id = $2',
      [nextIdx, tableId]
    );

    await recordTableAuditTx(client, {
      companyId,
      userId,
      action: 'TABLE_BILLING_GROUP_CREATED',
      entityType: 'TABLE_BILLING_GROUP',
      entityId: gRes.rows[0].id,
      newValues: { tableId, groupIndex: nextIdx, displayLabel }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'table', 'TABLE_UPDATED', { tableId, billingGroupId: gRes.rows[0].id });
    return gRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Opens an independent session on a specific billing group (protecting other groups on the same table).
 */
async function openBillingGroupSession(companyId, tableId, billingGroupId, waiterId, options = {}) {
  assertUuid(tableId, 'tableId');
  assertUuid(billingGroupId, 'billingGroupId');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const gRes = await client.query(
      `SELECT g.*, t.is_active AS table_active
       FROM table_billing_groups g
       JOIN restaurant_tables t ON g.table_id = t.id
       WHERE g.id = $1 AND g.table_id = $2 AND g.company_id = $3 AND g.is_active = TRUE
       FOR UPDATE OF g`,
      [billingGroupId, tableId, companyId]
    );
    if (gRes.rows.length === 0 || !gRes.rows[0].table_active) {
      throw new TableError('Billing group not found for table.', 'NOT_FOUND', 404);
    }
    const group = gRes.rows[0];

    const existing = await client.query(
      'SELECT id FROM table_sessions WHERE billing_group_id = $1 AND closed_at IS NULL LIMIT 1',
      [billingGroupId]
    );
    if (existing.rows.length > 0) {
      throw new TableError(`Billing group "${group.display_label}" is already occupied.`, 'BILLING_GROUP_OCCUPIED', 409);
    }

    const sessRes = await client.query(
      `INSERT INTO table_sessions (
         company_id, table_id, billing_group_id, group_label_snapshot,
         waiter_id, guest_count, notes, status, started_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'OCCUPIED', clock_timestamp())
       RETURNING *`,
      [
        companyId, tableId, billingGroupId, group.display_label,
        waiterId, Number(options.guestCount || 1), options.notes || null
      ]
    );

    await recordTableAuditTx(client, {
      companyId,
      userId: waiterId,
      action: 'BILLING_GROUP_SESSION_OPENED',
      entityType: 'TABLE_SESSION',
      entityId: sessRes.rows[0].id,
      newValues: { tableId, billingGroupId, displayLabel: group.display_label }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'table', 'TABLE_UPDATED', { tableId, tableSessionId: sessRes.rows[0].id });
    return sessRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Transfers an active table session (customers, items, KOTs, QR sessions) to another available table/group.
 */
async function transferTableSession(companyId, sessionId, targetTableId, userId, { targetBillingGroupId = null, reason = null } = {}) {
  assertUuid(sessionId, 'sessionId');
  assertUuid(targetTableId, 'targetTableId');
  if (targetBillingGroupId) assertUuid(targetBillingGroupId, 'targetBillingGroupId');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const sessRes = await client.query(
      'SELECT * FROM table_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [sessionId, companyId]
    );
    if (sessRes.rows.length === 0) {
      throw new TableError('Table session not found.', 'SESSION_NOT_FOUND', 404);
    }
    const session = sessRes.rows[0];
    if (session.closed_at) {
      throw new TableError('Cannot transfer a closed table session.', 'SESSION_ALREADY_CLOSED', 400);
    }
    if (session.table_id === targetTableId && (!targetBillingGroupId || targetBillingGroupId === session.billing_group_id)) {
      throw new TableError('Source and target table/group are the same.', 'INVALID_TRANSFER', 400);
    }

    const targetTableRes = await client.query(
      'SELECT * FROM restaurant_tables WHERE id = $1 AND company_id = $2 AND is_active = TRUE FOR UPDATE',
      [targetTableId, companyId]
    );
    if (targetTableRes.rows.length === 0) {
      throw new TableError('Target table not found.', 'TABLE_NOT_FOUND', 404);
    }
    const targetTable = targetTableRes.rows[0];

    let destGroup;
    if (targetBillingGroupId) {
      const gRes = await client.query(
        'SELECT * FROM table_billing_groups WHERE id = $1 AND table_id = $2 AND company_id = $3 AND is_active = TRUE FOR UPDATE',
        [targetBillingGroupId, targetTableId, companyId]
      );
      if (gRes.rows.length === 0) throw new TableError('Target billing group not found.', 'NOT_FOUND', 404);
      destGroup = gRes.rows[0];
    } else {
      const gRes = await client.query(
        'SELECT * FROM table_billing_groups WHERE table_id = $1 AND company_id = $2 AND is_active = TRUE ORDER BY group_index ASC LIMIT 1 FOR UPDATE',
        [targetTableId, companyId]
      );
      destGroup = gRes.rows[0];
    }

    if (!destGroup) {
      throw new TableError('No active billing group found on target table.', 'NOT_FOUND', 404);
    }

    // Independent billing group protection: block transfer into an occupied group
    const occRes = await client.query(
      'SELECT id FROM table_sessions WHERE billing_group_id = $1 AND closed_at IS NULL AND id != $2 LIMIT 1',
      [destGroup.id, sessionId]
    );
    if (occRes.rows.length > 0) {
      throw new TableError(`Target table "${destGroup.display_label}" is already occupied. Use Merge instead.`, 'TARGET_TABLE_OCCUPIED', 409);
    }

    const prevTableId = session.table_id;
    const updRes = await client.query(
      `UPDATE table_sessions
       SET table_id = $1,
           billing_group_id = $2,
           group_label_snapshot = $3,
           updated_at = clock_timestamp()
       WHERE id = $4
       RETURNING *`,
      [targetTableId, destGroup.id, destGroup.display_label, sessionId]
    );

    // Keep QR sessions and QR orders aligned with the transferred table
    await client.query('SAVEPOINT sp_qr_transfer');
    try {
      await client.query(
        `UPDATE qr_ordering_sessions
         SET table_id = $1, table_name = $2, updated_at = clock_timestamp()
         WHERE table_session_id = $3 AND company_id = $4`,
        [targetTableId, targetTable.name, sessionId, companyId]
      );
      await client.query(
        `UPDATE qr_orders
         SET table_id = $1, updated_at = clock_timestamp()
         WHERE table_session_id = $2 AND company_id = $3`,
        [targetTableId, sessionId, companyId]
      );
      await client.query(
        'UPDATE stock_reservations SET billing_group_id = $1, updated_at = clock_timestamp() WHERE table_session_id = $2 AND company_id = $3 AND status = \'ACTIVE\'',
        [destGroup.id, sessionId, companyId]
      );
      await client.query('RELEASE SAVEPOINT sp_qr_transfer');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT sp_qr_transfer').catch(() => {});
    }

    await recordTableAuditTx(client, {
      companyId,
      userId,
      action: 'TABLE_SESSION_TRANSFERRED',
      entityType: 'TABLE_SESSION',
      entityId: sessionId,
      oldValues: { tableId: prevTableId, billingGroupId: session.billing_group_id },
      newValues: { tableId: targetTableId, billingGroupId: destGroup.id, reason: reason || null }
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'table', 'TABLE_UPDATED', {
      tableId: targetTableId,
      previousTableId: prevTableId,
      tableSessionId: sessionId,
      action: 'TRANSFERRED'
    });
    return updRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Merges one or more active source sessions into an active target session atomically.
 * Moves all active items, KOTs, and QR orders/sessions; closes source sessions.
 */
async function mergeTableSessionsTx(client, companyId, targetSessionId, sourceSessionIds, userId, { reason = null, action = 'TABLE_SESSIONS_MERGED' } = {}) {
  assertUuid(targetSessionId, 'targetSessionId');
  const uniqueSources = [...new Set((sourceSessionIds || []).filter((id) => id && id !== targetSessionId))];
  if (uniqueSources.length === 0) {
    throw new TableError('At least one distinct source session is required to merge.', 'VALIDATION_ERROR', 400);
  }
  for (const sId of uniqueSources) assertUuid(sId, 'sourceSessionId');

  const allIdsSorted = [targetSessionId, ...uniqueSources].sort();
  const lockedSessions = new Map();
  for (const id of allIdsSorted) {
    const r = await client.query('SELECT * FROM table_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE', [id, companyId]);
    if (r.rows.length === 0) {
      throw new TableError('One or more table sessions were not found.', 'SESSION_NOT_FOUND', 404);
    }
    const row = r.rows[0];
    if (row.closed_at) {
      throw new TableError('Cannot merge a closed table session.', 'SESSION_ALREADY_CLOSED', 400);
    }
    lockedSessions.set(id, row);
  }

  const target = lockedSessions.get(targetSessionId);
  let addedGuests = 0;
  const existingMergedFrom = Array.isArray(target.merged_from_table_ids) ? target.merged_from_table_ids : [];
  const mergedFromSet = new Set(existingMergedFrom);

  for (const srcId of uniqueSources) {
    const src = lockedSessions.get(srcId);
    addedGuests += Number(src.guest_count || 0);
    mergedFromSet.add(src.table_id);

    // Move order items, KOTs, QR orders, QR ordering sessions to targetSessionId
    await client.query(
      'UPDATE table_order_items SET session_id = $1, updated_at = clock_timestamp() WHERE session_id = $2 AND company_id = $3',
      [targetSessionId, srcId, companyId]
    );
    await client.query(
      'UPDATE kots SET table_session_id = $1 WHERE table_session_id = $2 AND company_id = $3',
      [targetSessionId, srcId, companyId]
    );
    await client.query(
      'UPDATE stock_reservations SET table_session_id = $1, billing_group_id = $2, updated_at = clock_timestamp() WHERE table_session_id = $3 AND company_id = $4 AND status = \'ACTIVE\'',
      [targetSessionId, target.billing_group_id, srcId, companyId]
    );
    await client.query('SAVEPOINT sp_qr_merge');
    try {
      await client.query(
        'UPDATE qr_orders SET table_session_id = $1, updated_at = clock_timestamp() WHERE table_session_id = $2 AND company_id = $3',
        [targetSessionId, srcId, companyId]
      );
      await client.query(
        'UPDATE qr_ordering_sessions SET table_session_id = $1, updated_at = clock_timestamp() WHERE table_session_id = $2 AND company_id = $3',
        [targetSessionId, srcId, companyId]
      );
      await client.query('RELEASE SAVEPOINT sp_qr_merge');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT sp_qr_merge').catch(() => {});
    }

    await client.query(
      `UPDATE table_sessions
       SET status = 'CANCELLED',
           closed_at = clock_timestamp(),
           merged_into_session_id = $1,
           updated_at = clock_timestamp()
       WHERE id = $2`,
      [targetSessionId, srcId]
    );
  }

  const nextStatus = target.status === 'BILL_REQUESTED' ? 'BILL_REQUESTED' : 'OCCUPIED';
  const updTarget = await client.query(
    `UPDATE table_sessions
     SET guest_count = guest_count + $1,
         merged_from_table_ids = $2::jsonb,
         status = $3,
         updated_at = clock_timestamp()
     WHERE id = $4
     RETURNING *`,
    [
      addedGuests,
      JSON.stringify(Array.from(mergedFromSet)),
      nextStatus,
      targetSessionId
    ]
  );

  await recordTableAuditTx(client, {
    companyId,
    userId,
    action,
    entityType: 'TABLE_SESSION',
    entityId: targetSessionId,
    newValues: { targetSessionId, mergedSourceSessionIds: uniqueSources, reason: reason || null }
  });

  return {
    targetSession: updTarget.rows[0],
    mergedSourceSessionIds: uniqueSources,
    affectedTableIds: [target.table_id, ...uniqueSources.map((id) => lockedSessions.get(id).table_id)]
  };
}

async function mergeTableSessions(companyId, targetSessionId, sourceSessionIds, userId, options = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await mergeTableSessionsTx(client, companyId, targetSessionId, sourceSessionIds, userId, options);
    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'table', 'TABLE_UPDATED', {
      tableSessionId: targetSessionId,
      affectedTableIds: result.affectedTableIds,
      action: 'MERGED'
    });
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Combined multi-table billing: atomically merges the selected open sessions into the primary session
 * and settles them in one combined GST invoice via checkoutTableSession.
 */
async function checkoutCombinedTableSessions(companyId, sessionIds, cashierId, checkoutPayload = {}) {
  const uniqueIds = [...new Set((sessionIds || []).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new TableError('At least one table session ID is required for combined billing.', 'VALIDATION_ERROR', 400);
  }
  for (const id of uniqueIds) assertUuid(id, 'sessionId');

  if (uniqueIds.length === 1) {
    return await tableService.checkoutTableSession(companyId, uniqueIds[0], cashierId, checkoutPayload);
  }

  const [primarySessionId, ...secondaryIds] = uniqueIds;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await mergeTableSessionsTx(client, companyId, primarySessionId, secondaryIds, cashierId, {
      action: 'COMBINED_BILL_MERGED',
      reason: 'Combined multi-table billing'
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // Settle the unified primary session through authoritative checkoutTableSession
  const checkoutRes = await tableService.checkoutTableSession(companyId, primarySessionId, cashierId, checkoutPayload);
  const invoiceId = checkoutRes?.invoice?.id || checkoutRes?.id || null;

  if (invoiceId) {
    await pool.query(
      'UPDATE invoices SET combined_table_session_ids = $1::jsonb WHERE id = $2 AND company_id = $3',
      [JSON.stringify(uniqueIds), invoiceId, companyId]
    );
    await pool.query(
      'UPDATE table_sessions SET invoice_id = $1 WHERE id = ANY($2::uuid[]) AND company_id = $3 AND invoice_id IS NULL',
      [invoiceId, secondaryIds, companyId]
    );
  }

  publishStaffDomainEvent(companyId, 'table', 'TABLE_UPDATED', {
    tableSessionId: primarySessionId,
    combinedSessionIds: uniqueIds,
    invoiceId,
    action: 'COMBINED_CHECKOUT'
  });

  return {
    ...checkoutRes,
    combinedSessionIds: uniqueIds
  };
}

module.exports = {
  listTableBillingGroups,
  createBillingGroupOnTable,
  openBillingGroupSession,
  transferTableSession,
  mergeTableSessions,
  checkoutCombinedTableSessions
};
