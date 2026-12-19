/**
 * HealthyCafe Cloud POS — Loyalty Points Engine Service (Feature 05)
 *
 * Implements authoritative, decimal-safe points calculation, append-only points
 * ledger persistence with durable idempotency, atomic account balance updates,
 * settlement-time version snapshotting, and original-rule reversals for refunds,
 * credit notes, soft deletions, restores, and voids.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { toPaise, fromPaise } = require('./report-calculations');
const { recordAuditEventTx } = require('./audit.service');
const { promoteDueScheduledVersionsTx } = require('./loyalty.service');
const { enqueueWhatsappAutomationEventTx } = require('./whatsapp-automation.service');
const { publishStaffDomainEvent, publishCustomerPortalEvent } = require('./realtime-events.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MANUAL_ADJUSTMENT_DELTA = 1000000;

class LoyaltyPointsError extends Error {
  constructor(message, code = 'LOYALTY_POINTS_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'LoyaltyPointsError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'Customer ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new LoyaltyPointsError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

/**
 * Exact BigInt points calculation using integer minor units (paise).
 * Zero floating-point arithmetic. Zero-or-negative spend strictly earns 0 points.
 *
 * @param {bigint|string|number} eligibleSpendPaise Spend in integer paise (1 INR = 100n paise)
 * @param {Object} ruleConfig
 * @returns {number}
 */
function calculatePointsFromSpendPaise(eligibleSpendPaise, ruleConfig = {}) {
  const spendPaise = typeof eligibleSpendPaise === 'bigint'
    ? eligibleSpendPaise
    : toPaise(eligibleSpendPaise);

  if (spendPaise <= 0n) return 0;

  const spendUnitPaise = toPaise(ruleConfig.points_spend_amount ?? ruleConfig.pointsSpendAmount ?? '0.00');
  const rawRate = Number(ruleConfig.points_earned_per_unit ?? ruleConfig.pointsEarnedPerUnit ?? 0);
  const mode = String(ruleConfig.points_rounding_mode || ruleConfig.pointsRoundingMode || 'FLOOR').toUpperCase();

  if (spendUnitPaise <= 0n || !Number.isInteger(rawRate) || rawRate <= 0) {
    return 0;
  }

  const rate = BigInt(rawRate);
  const numerator = spendPaise * rate;
  let result;

  if (mode === 'CEIL') {
    result = (numerator + spendUnitPaise - 1n) / spendUnitPaise;
  } else if (mode === 'ROUND_HALF_UP') {
    result = (numerator * 2n + spendUnitPaise) / (spendUnitPaise * 2n);
  } else {
    // FLOOR (default)
    result = numerator / spendUnitPaise;
  }

  return Number(result);
}

/**
 * Acquires (or lazily creates) the tenant-scoped loyalty account row under FOR UPDATE.
 */
async function getOrCreateLoyaltyAccountForUpdateTx(client, companyId, customerId) {
  await client.query(
    `INSERT INTO loyalty_accounts (
       company_id, customer_id, points_balance, lifetime_points_earned, lifetime_points_reversed
     ) VALUES ($1, $2, 0, 0, 0)
     ON CONFLICT (company_id, customer_id) DO NOTHING`,
    [companyId, customerId]
  );

  const res = await client.query(
    `SELECT id, company_id, customer_id, points_balance, lifetime_points_earned, lifetime_points_reversed,
            last_earned_at, last_transaction_at
     FROM loyalty_accounts
     WHERE company_id = $1 AND customer_id = $2
     FOR UPDATE`,
    [companyId, customerId]
  );
  return res.rows[0];
}

/**
 * Computes deduplicated economic refund/credit adjustments on a single invoice in paise
 * using the same non-double-counting rule as Feature 03 customer activity:
 *   completed refund_vouchers + excess from unlinked or higher-amount gst_credit_notes.
 */
async function computeInvoiceNetEligiblePaiseTx(client, companyId, invoiceRow) {
  const grandTotalPaise = toPaise(invoiceRow.grand_total);
  if (
    invoiceRow.is_deleted
    || invoiceRow.payment_status === 'VOIDED'
    || invoiceRow.payment_status === 'REFUNDED'
    || grandTotalPaise <= 0n
  ) {
    return 0n;
  }

  const adjRes = await client.query(
    `SELECT
       COALESCE((
         SELECT SUM(rv.amount)::numeric(14,2)
         FROM refund_vouchers rv
         WHERE rv.invoice_id = $1 AND rv.company_id = $2 AND rv.status = 'COMPLETED'
       ), 0.00) AS rv_total,
       COALESCE((
         SELECT SUM(cn_excess.excess_amt)::numeric(14,2)
         FROM (
           SELECT GREATEST(
             0.00,
             cn.grand_total - COALESCE((
               SELECT SUM(rv2.amount)
               FROM refund_vouchers rv2
               WHERE rv2.id = cn.refund_voucher_id
                 AND rv2.company_id = $2
                 AND rv2.status = 'COMPLETED'
             ), 0.00)
           ) AS excess_amt
           FROM gst_credit_notes cn
           WHERE cn.invoice_id = $1
             AND cn.company_id = $2
             AND cn.status = 'ISSUED'
         ) cn_excess
       ), 0.00) AS cn_excess_total`,
    [invoiceRow.id, companyId]
  );

  const rvPaise = toPaise(adjRes.rows[0]?.rv_total || '0.00');
  const cnPaise = toPaise(adjRes.rows[0]?.cn_excess_total || '0.00');
  const totalAdjustedPaise = rvPaise + cnPaise;
  const remaining = grandTotalPaise - totalAdjustedPaise;
  return remaining > 0n ? remaining : 0n;
}

/**
 * Inserts an immutable ledger entry and atomically synchronizes the loyalty account balance.
 * Guarded by idempotency key; never mutates account twice for the same key.
 */
async function appendLedgerEntryTx(client, {
  companyId,
  accountRow,
  customerId,
  programId = null,
  programVersionId = null,
  invoiceId = null,
  refundVoucherId = null,
  creditNoteId = null,
  achievementId = null,
  transactionType,
  pointsDelta,
  eligibleAmount = '0.00',
  idempotencyKey,
  reason = null,
  metadata = {},
  userId = null
}) {
  const deltaBig = BigInt(pointsDelta);
  if (deltaBig === 0n) {
    return null;
  }

  const existing = await client.query(
    `SELECT id, balance_after, points_delta FROM loyalty_point_transactions
     WHERE company_id = $1 AND idempotency_key = $2
     LIMIT 1`,
    [companyId, idempotencyKey]
  );
  if (existing.rows.length > 0) {
    return {
      inserted: false,
      idempotentHit: true,
      transactionId: existing.rows[0].id,
      pointsDelta: Number(existing.rows[0].points_delta),
      balanceAfter: Number(existing.rows[0].balance_after)
    };
  }

  const prevBalance = BigInt(accountRow.points_balance || 0);
  const newBalance = prevBalance + deltaBig;
  const addEarned = deltaBig > 0n ? deltaBig : 0n;
  const addReversed = deltaBig < 0n ? -deltaBig : 0n;
  const nextEarned = BigInt(accountRow.lifetime_points_earned || 0) + addEarned;
  const nextReversed = BigInt(accountRow.lifetime_points_reversed || 0) + addReversed;

  const insRes = await client.query(
    `INSERT INTO loyalty_point_transactions (
       company_id, loyalty_account_id, customer_id, program_id, program_version_id,
       invoice_id, refund_voucher_id, credit_note_id, achievement_id,
       transaction_type, points_delta, balance_after, eligible_amount,
       idempotency_key, reason, metadata, created_by
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11, $12, $13,
       $14, $15, $16::jsonb, $17
     )
     ON CONFLICT (company_id, idempotency_key) DO NOTHING
     RETURNING id, points_delta, balance_after, created_at`,
    [
      companyId,
      accountRow.id,
      customerId,
      programId,
      programVersionId,
      invoiceId,
      refundVoucherId,
      creditNoteId,
      achievementId,
      transactionType,
      deltaBig.toString(),
      newBalance.toString(),
      eligibleAmount,
      idempotencyKey,
      reason,
      JSON.stringify(metadata || {}),
      userId || null
    ]
  );

  if (insRes.rows.length === 0) {
    return {
      inserted: false,
      idempotentHit: true,
      pointsDelta: Number(deltaBig),
      balanceAfter: Number(prevBalance)
    };
  }

  await client.query(
    `UPDATE loyalty_accounts
     SET points_balance = $1,
         lifetime_points_earned = $2,
         lifetime_points_reversed = $3,
         last_earned_at = CASE WHEN $4 THEN clock_timestamp() ELSE last_earned_at END,
         last_transaction_at = clock_timestamp(),
         updated_at = clock_timestamp()
     WHERE id = $5 AND company_id = $6`,
    [
      newBalance.toString(),
      nextEarned.toString(),
      nextReversed.toString(),
      deltaBig > 0n && (transactionType === 'EARN' || transactionType === 'STREAK_REWARD_BONUS' || transactionType === 'STREAK_REWARD_BONUS_REINSTATEMENT'),
      accountRow.id,
      companyId
    ]
  );

  // Keep local account snapshot current if multiple entries happen within one tx
  accountRow.points_balance = newBalance.toString();
  accountRow.lifetime_points_earned = nextEarned.toString();
  accountRow.lifetime_points_reversed = nextReversed.toString();

  return {
    inserted: true,
    idempotentHit: false,
    transactionId: insRes.rows[0].id,
    pointsDelta: Number(insRes.rows[0].points_delta),
    balanceAfter: Number(insRes.rows[0].balance_after),
    createdAt: insRes.rows[0].created_at
  };
}

/**
 * Settlement-time loyalty points engine hook.
 * Must run INSIDE the invoice payment settlement transaction while the invoice row is locked FOR UPDATE.
 * Locks loyalty_settings FOR UPDATE, promotes any scheduled version due by settlement time,
 * captures the authoritative program_version_id on the invoice, verifies loyalty_consent = TRUE
 * (keeping whatsapp_consent strictly independent), and awards points atomically.
 */
async function recordPointsForSettledInvoiceTx(client, {
  companyId,
  invoiceId,
  customerId,
  userId = null,
  forcedVersionId = null
}) {
  if (!customerId) {
    return null;
  }

  const invRes = await client.query(
    `SELECT id, company_id, invoice_number, payment_status, grand_total, settled_at,
            is_deleted, loyalty_program_version_id
     FROM invoices
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) return null;
  const inv = invRes.rows[0];
  if (inv.payment_status !== 'PAID' || inv.is_deleted) {
    return null;
  }

  // Enforce explicit loyalty participation consent at settlement (never checks whatsapp_consent).
  // During durable recovery replay (forcedVersionId), settlement-time consent was already verified & snapshotted.
  const custRes = await client.query(
    `SELECT id, is_active, loyalty_consent
     FROM customers
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [customerId, companyId]
  );
  if (custRes.rows.length === 0) return null;
  const cust = custRes.rows[0];
  if (!forcedVersionId && (!cust.is_active || cust.loyalty_consent !== true)) {
    return null;
  }

  let activeVersion = null;
  if (forcedVersionId) {
    const fRes = await client.query(
      `SELECT id, program_id, version_number, program_name, points_enabled,
              points_spend_amount, points_earned_per_unit, points_rounding_mode,
              effective_from, published_at
       FROM loyalty_program_versions
       WHERE id = $1 AND company_id = $2
       LIMIT 1
       FOR SHARE`,
      [forcedVersionId, companyId]
    );
    activeVersion = fRes.rows[0] || null;
  } else {
    // Lock company-level loyalty settings to serialize rule evaluation against publication
    await client.query(
      `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled)
       VALUES ($1, FALSE)
       ON CONFLICT (company_id) DO NOTHING`,
      [companyId]
    );
    const settingsRes = await client.query(
      `SELECT company_id, is_loyalty_enabled, active_program_id
       FROM loyalty_settings
       WHERE company_id = $1
       FOR UPDATE`,
      [companyId]
    );
    const settings = settingsRes.rows[0];
    if (!settings || !settings.is_loyalty_enabled || !settings.active_program_id) {
      return null;
    }

    const settlementRefTime = inv.settled_at || null;
    await promoteDueScheduledVersionsTx(client, companyId, settings.active_program_id, settlementRefTime);

    const verRes = await client.query(
      `SELECT id, program_id, version_number, program_name, points_enabled,
              points_spend_amount, points_earned_per_unit, points_rounding_mode,
              effective_from, published_at
       FROM loyalty_program_versions
       WHERE company_id = $1
         AND program_id = $2
         AND status = 'PUBLISHED'
         AND (effective_from IS NULL OR effective_from <= COALESCE($3::timestamptz, clock_timestamp()))
       ORDER BY version_number DESC
       LIMIT 1
       FOR SHARE`,
      [companyId, settings.active_program_id, settlementRefTime]
    );
    activeVersion = verRes.rows[0] || null;
  }

  if (!activeVersion) {
    return null;
  }

  // Snapshot the authoritative configuration version directly on the invoice at settlement time
  await client.query(
    `UPDATE invoices
     SET loyalty_program_version_id = $1
     WHERE id = $2 AND company_id = $3 AND loyalty_program_version_id IS NULL`,
    [activeVersion.id, invoiceId, companyId]
  );

  if (!activeVersion.points_enabled) {
    return {
      capturedVersionId: activeVersion.id,
      versionNumber: activeVersion.version_number,
      earnedPoints: 0,
      skippedReason: 'POINTS_DISABLED'
    };
  }

  const eligiblePaise = await computeInvoiceNetEligiblePaiseTx(client, companyId, inv);
  const earnedPoints = calculatePointsFromSpendPaise(eligiblePaise, activeVersion);
  if (earnedPoints <= 0) {
    return {
      capturedVersionId: activeVersion.id,
      versionNumber: activeVersion.version_number,
      earnedPoints: 0,
      skippedReason: 'ZERO_POINTS_ELIGIBLE'
    };
  }

  const idempotencyKey = `EARN:${invoiceId}`;
  const preCheck = await client.query(
    `SELECT id, balance_after, points_delta FROM loyalty_point_transactions
     WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1`,
    [companyId, idempotencyKey]
  );
  if (preCheck.rows.length > 0) {
    return {
      capturedVersionId: activeVersion.id,
      versionNumber: activeVersion.version_number,
      earnedPoints: Number(preCheck.rows[0].points_delta),
      balanceAfter: Number(preCheck.rows[0].balance_after),
      idempotentHit: true
    };
  }

  const accountRow = await getOrCreateLoyaltyAccountForUpdateTx(client, companyId, customerId);
  const entry = await appendLedgerEntryTx(client, {
    companyId,
    accountRow,
    customerId,
    programId: activeVersion.program_id,
    programVersionId: activeVersion.id,
    invoiceId,
    transactionType: 'EARN',
    pointsDelta: earnedPoints,
    eligibleAmount: fromPaise(eligiblePaise),
    idempotencyKey,
    reason: `Purchase settlement (${inv.invoice_number})`,
    metadata: {
      invoiceNumber: inv.invoice_number,
      versionNumber: activeVersion.version_number,
      pointsSpendAmount: String(activeVersion.points_spend_amount),
      pointsEarnedPerUnit: Number(activeVersion.points_earned_per_unit),
      pointsRoundingMode: activeVersion.points_rounding_mode
    },
    userId
  });

  if (entry?.inserted) {
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'LOYALTY_POINTS_EARNED',
      entityType: 'LOYALTY_ACCOUNT',
      entityId: accountRow.id,
      newValues: {
        customer_id: customerId,
        invoice_id: invoiceId,
        program_version_id: activeVersion.id,
        points_delta: entry.pointsDelta,
        balance_after: entry.balanceAfter
      }
    });

    await enqueueWhatsappAutomationEventTx(client, {
      companyId,
      customerId,
      eventType: 'POINTS_EARNED',
      sourceEventRef: invoiceId,
      sourceEntityId: entry.transactionId,
      idempotencyKey: `POINTS:${entry.transactionId}`,
      variables: {
        points_earned: String(entry.pointsDelta),
        points_balance: String(entry.balanceAfter)
      }
    });
  }

  return {
    capturedVersionId: activeVersion.id,
    versionNumber: activeVersion.version_number,
    earnedPoints: entry ? entry.pointsDelta : 0,
    balanceAfter: entry ? entry.balanceAfter : Number(accountRow.points_balance),
    transactionId: entry ? entry.transactionId : null,
    idempotentHit: Boolean(entry?.idempotentHit)
  };
}

/**
 * Reconciles loyalty points for an existing invoice after refunds, standalone/excess
 * credit notes, soft deletions, restores, or voids.
 * Strictly uses the ORIGINAL program_version_id captured on the EARN transaction,
 * regardless of whether global loyalty was subsequently disabled or reconfigured.
 */
async function reconcileInvoicePointsTx(client, {
  companyId,
  invoiceId,
  transactionType,
  refId = null,
  userId = null,
  reason = null
}) {
  const earnRes = await client.query(
    `SELECT id, customer_id, program_id, program_version_id, points_delta
     FROM loyalty_point_transactions
     WHERE company_id = $1 AND invoice_id = $2 AND transaction_type = 'EARN'
     ORDER BY created_at ASC
     LIMIT 1`,
    [companyId, invoiceId]
  );

  if (earnRes.rows.length === 0) {
    // Invoice never earned points (anonymous, unconsented, loyalty disabled, or zero earned)
    return null;
  }
  const earnTx = earnRes.rows[0];
  const customerId = earnTx.customer_id;

  // Serialize mutations on this customer's loyalty account
  const accountRow = await getOrCreateLoyaltyAccountForUpdateTx(client, companyId, customerId);

  const netRes = await client.query(
    `SELECT
       COALESCE(SUM(points_delta), 0)::bigint AS net_invoice_points,
       COUNT(*) FILTER (WHERE transaction_type IN ('DELETE_REVERSAL', 'RESTORE_CREDIT'))::int AS delete_restore_cycles
     FROM loyalty_point_transactions
     WHERE company_id = $1 AND invoice_id = $2`,
    [companyId, invoiceId]
  );
  const netInvoicePoints = BigInt(netRes.rows[0].net_invoice_points || 0);
  const nextCycle = Number(netRes.rows[0].delete_restore_cycles || 0) + 1;

  const invRes = await client.query(
    `SELECT id, invoice_number, payment_status, grand_total, is_deleted, loyalty_program_version_id
     FROM invoices
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) return null;
  const inv = invRes.rows[0];

  const versionId = earnTx.program_version_id || inv.loyalty_program_version_id;
  if (!versionId) return null;

  const verRes = await client.query(
    `SELECT id, program_id, version_number, points_enabled,
            points_spend_amount, points_earned_per_unit, points_rounding_mode
     FROM loyalty_program_versions
     WHERE id = $1 AND company_id = $2
     LIMIT 1`,
    [versionId, companyId]
  );
  if (verRes.rows.length === 0) return null;
  const originalVersion = verRes.rows[0];

  const remainingEligiblePaise = await computeInvoiceNetEligiblePaiseTx(client, companyId, inv);
  const targetPoints = BigInt(calculatePointsFromSpendPaise(remainingEligiblePaise, originalVersion));
  const delta = targetPoints - netInvoicePoints;

  const isReversalType = [
    'REFUND_REVERSAL',
    'CREDIT_NOTE_REVERSAL',
    'DELETE_REVERSAL',
    'VOID_REVERSAL'
  ].includes(transactionType);

  if (isReversalType && delta >= 0n) {
    return { changed: false, delta: 0, netInvoicePoints: Number(netInvoicePoints) };
  }
  if (transactionType === 'RESTORE_CREDIT' && delta <= 0n) {
    return { changed: false, delta: 0, netInvoicePoints: Number(netInvoicePoints) };
  }
  if (delta === 0n) {
    return { changed: false, delta: 0, netInvoicePoints: Number(netInvoicePoints) };
  }

  let idempotencyKey;
  let refundVoucherId = null;
  let creditNoteId = null;
  if (transactionType === 'REFUND_REVERSAL') {
    refundVoucherId = refId;
    idempotencyKey = `REFUND_REVERSAL:${refId}`;
  } else if (transactionType === 'CREDIT_NOTE_REVERSAL') {
    creditNoteId = refId;
    idempotencyKey = `CREDIT_NOTE_REVERSAL:${refId}`;
  } else if (transactionType === 'DELETE_REVERSAL') {
    idempotencyKey = `DELETE_REVERSAL:${invoiceId}:${nextCycle}`;
  } else if (transactionType === 'RESTORE_CREDIT') {
    idempotencyKey = `RESTORE_CREDIT:${invoiceId}:${nextCycle}`;
  } else if (transactionType === 'VOID_REVERSAL') {
    idempotencyKey = `VOID_REVERSAL:${invoiceId}`;
  } else {
    idempotencyKey = `${transactionType}:${invoiceId}:${crypto.randomUUID()}`;
  }

  const entry = await appendLedgerEntryTx(client, {
    companyId,
    accountRow,
    customerId,
    programId: originalVersion.program_id,
    programVersionId: originalVersion.id,
    invoiceId,
    refundVoucherId,
    creditNoteId,
    transactionType,
    pointsDelta: delta,
    eligibleAmount: fromPaise(remainingEligiblePaise),
    idempotencyKey,
    reason: reason ? String(reason).trim().slice(0, 300) : `${transactionType} for ${inv.invoice_number}`,
    metadata: {
      invoiceNumber: inv.invoice_number,
      originalVersionNumber: originalVersion.version_number,
      previousInvoicePoints: Number(netInvoicePoints),
      targetInvoicePoints: Number(targetPoints),
      remainingEligibleAmount: fromPaise(remainingEligiblePaise)
    },
    userId
  });

  if (entry?.inserted) {
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: delta < 0n ? 'LOYALTY_POINTS_REVERSED' : 'LOYALTY_POINTS_RESTORED',
      entityType: 'LOYALTY_ACCOUNT',
      entityId: accountRow.id,
      newValues: {
        customer_id: customerId,
        invoice_id: invoiceId,
        transaction_type: transactionType,
        program_version_id: originalVersion.id,
        points_delta: entry.pointsDelta,
        balance_after: entry.balanceAfter
      }
    });

    if (delta < 0n) {
      try {
        await client.query('SAVEPOINT sp_wa_points_suppress');
        await client.query(
          `UPDATE whatsapp_message_outbox
           SET status = 'SUPPRESSED',
               suppression_reason = 'SOURCE_POINTS_REVERSED',
               updated_at = CURRENT_TIMESTAMP
           WHERE company_id = $1
             AND customer_id = $2
             AND event_type = 'POINTS_EARNED'
             AND source_event_ref = $3
             AND status IN ('QUEUED', 'RETRY_SCHEDULED')`,
          [companyId, customerId, String(invoiceId)]
        );
        await client.query('RELEASE SAVEPOINT sp_wa_points_suppress');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_wa_points_suppress').catch(() => {});
      }
    }
  }

  return {
    changed: Boolean(entry?.inserted),
    delta: entry ? entry.pointsDelta : 0,
    balanceAfter: entry ? entry.balanceAfter : Number(accountRow.points_balance),
    transactionId: entry ? entry.transactionId : null,
    idempotentHit: Boolean(entry?.idempotentHit)
  };
}

/**
 * Authorized manual admin points adjustment (audit-logged, idempotent, zero-balance floor on debit).
 */
async function adjustCustomerPointsManually(
  companyId,
  userId,
  customerId,
  payload = {},
  dbPool = pool,
  auditContext = {}
) {
  const validCustomerId = validateUuid(customerId, 'Customer ID');
  const rawDelta = payload.pointsDelta !== undefined ? payload.pointsDelta : payload.points_delta;
  const parsedDelta = typeof rawDelta === 'number'
    ? rawDelta
    : (/^-?\d+$/.test(String(rawDelta ?? '').trim()) ? Number(String(rawDelta).trim()) : NaN);

  if (!Number.isInteger(parsedDelta) || parsedDelta === 0 || Math.abs(parsedDelta) > MAX_MANUAL_ADJUSTMENT_DELTA) {
    throw new LoyaltyPointsError(
      `pointsDelta must be a non-zero whole integer within +/-${MAX_MANUAL_ADJUSTMENT_DELTA}.`,
      'INVALID_POINTS_ADJUSTMENT',
      400
    );
  }

  const rawReason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
  if (rawReason.length < 3 || rawReason.length > 300) {
    throw new LoyaltyPointsError(
      'Adjustment reason must be between 3 and 300 characters.',
      'REASON_REQUIRED',
      400
    );
  }

  const rawIdem = payload.idempotencyKey || payload.idempotency_key || auditContext.idempotencyKey || '';
  const cleanIdem = typeof rawIdem === 'string' ? rawIdem.trim().slice(0, 100) : '';
  const idempotencyKey = cleanIdem
    ? `ADMIN_ADJUSTMENT:${validCustomerId}:${cleanIdem}`
    : `ADMIN_ADJUSTMENT:${validCustomerId}:${crypto.randomUUID()}`;

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const custRes = await client.query(
      `SELECT id, is_active, loyalty_consent
       FROM customers
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [validCustomerId, companyId]
    );
    if (custRes.rows.length === 0) {
      throw new LoyaltyPointsError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
    }
    const customer = custRes.rows[0];

    if (parsedDelta > 0 && !customer.loyalty_consent) {
      throw new LoyaltyPointsError(
        'Customer has not granted loyalty participation consent.',
        'LOYALTY_CONSENT_REQUIRED',
        400
      );
    }

    const accountRow = await getOrCreateLoyaltyAccountForUpdateTx(client, companyId, validCustomerId);

    // Check idempotency key before debit balance check so retries return exact stored outcome
    const existing = await client.query(
      `SELECT id, points_delta, balance_after, created_at
       FROM loyalty_point_transactions
       WHERE company_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [companyId, idempotencyKey]
    );
    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      if (Number(row.points_delta) !== parsedDelta) {
        throw new LoyaltyPointsError(
          'Idempotency key was previously used with a different adjustment amount.',
          'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH',
          409
        );
      }
      await client.query('COMMIT');
      return {
        transaction_id: row.id,
        customer_id: validCustomerId,
        points_delta: Number(row.points_delta),
        balance_after: Number(row.balance_after),
        idempotent_hit: true
      };
    }

    const nextBalance = BigInt(accountRow.points_balance || 0) + BigInt(parsedDelta);
    if (parsedDelta < 0 && nextBalance < 0n) {
      throw new LoyaltyPointsError(
        `Insufficient loyalty points balance (${accountRow.points_balance}) for debit of ${Math.abs(parsedDelta)}.`,
        'INSUFFICIENT_POINTS_BALANCE',
        400
      );
    }

    const entry = await appendLedgerEntryTx(client, {
      companyId,
      accountRow,
      customerId: validCustomerId,
      transactionType: 'ADMIN_ADJUSTMENT',
      pointsDelta: parsedDelta,
      eligibleAmount: '0.00',
      idempotencyKey,
      reason: rawReason,
      metadata: {
        manualAdjustment: true,
        previousBalance: Number(BigInt(accountRow.points_balance || 0) - BigInt(parsedDelta))
      },
      userId
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'LOYALTY_POINTS_ADJUSTED',
      entityType: 'LOYALTY_ACCOUNT',
      entityId: accountRow.id,
      newValues: {
        customer_id: validCustomerId,
        points_delta: entry.pointsDelta,
        balance_after: entry.balanceAfter,
        reason: rawReason
      },
      ipAddress: auditContext.ipAddress,
      userAgent: auditContext.userAgent
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'loyalty', 'LOYALTY_UPDATED', { customerId: validCustomerId });
    publishStaffDomainEvent(companyId, 'customer', 'CUSTOMER_ACTIVITY_UPDATED', { customerId: validCustomerId });
    publishCustomerPortalEvent(companyId, validCustomerId, { type: 'LOYALTY_UPDATED' });
    return {
      transaction_id: entry.transactionId,
      customer_id: validCustomerId,
      points_delta: entry.pointsDelta,
      balance_after: entry.balanceAfter,
      idempotent_hit: false
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Returns authoritative points summary for a tenant customer.
 */
async function getCustomerLoyaltyOverview(companyId, customerId, dbPool = pool) {
  const validCustomerId = validateUuid(customerId, 'Customer ID');
  const custRes = await dbPool.query(
    `SELECT id, loyalty_consent, whatsapp_consent, is_active
     FROM customers
     WHERE id = $1 AND company_id = $2
     LIMIT 1`,
    [validCustomerId, companyId]
  );
  if (custRes.rows.length === 0) {
    throw new LoyaltyPointsError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
  }
  const customer = custRes.rows[0];

  const accRes = await dbPool.query(
    `SELECT id, points_balance, lifetime_points_earned, lifetime_points_reversed,
            last_earned_at, last_transaction_at, created_at, updated_at
     FROM loyalty_accounts
     WHERE company_id = $1 AND customer_id = $2
     LIMIT 1`,
    [companyId, validCustomerId]
  );
  const acc = accRes.rows[0] || null;

  return {
    customer_id: validCustomerId,
    loyalty_consent: Boolean(customer.loyalty_consent),
    whatsapp_consent: Boolean(customer.whatsapp_consent),
    is_active: Boolean(customer.is_active),
    points_balance: acc ? Number(acc.points_balance) : 0,
    lifetime_points_earned: acc ? Number(acc.lifetime_points_earned) : 0,
    lifetime_points_reversed: acc ? Number(acc.lifetime_points_reversed) : 0,
    last_earned_at: acc?.last_earned_at || null,
    last_transaction_at: acc?.last_transaction_at || null
  };
}

/**
 * Returns paginated append-only loyalty point ledger transactions for a tenant customer.
 */
async function listCustomerLoyaltyTransactions(companyId, customerId, query = {}, dbPool = pool) {
  const validCustomerId = validateUuid(customerId, 'Customer ID');

  const custRes = await dbPool.query(
    `SELECT id FROM customers WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [validCustomerId, companyId]
  );
  if (custRes.rows.length === 0) {
    throw new LoyaltyPointsError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
  }

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 15));
  const offset = (page - 1) * limit;

  const allowedTypes = new Set([
    'EARN',
    'REFUND_REVERSAL',
    'CREDIT_NOTE_REVERSAL',
    'DELETE_REVERSAL',
    'VOID_REVERSAL',
    'RESTORE_CREDIT',
    'ADMIN_ADJUSTMENT'
  ]);
  const rawType = query.type ? String(query.type).trim().toUpperCase() : '';
  const filterType = allowedTypes.has(rawType) ? rawType : null;

  const params = [companyId, validCustomerId];
  let typeClause = '';
  if (filterType) {
    params.push(filterType);
    typeClause = `AND t.transaction_type = $${params.length}`;
  }

  const countRes = await dbPool.query(
    `SELECT COUNT(*)::int AS total
     FROM loyalty_point_transactions t
     WHERE t.company_id = $1 AND t.customer_id = $2 ${typeClause}`,
    params
  );
  const total = countRes.rows[0]?.total || 0;

  const listParams = [...params, limit, offset];
  const rowsRes = await dbPool.query(
    `SELECT
       t.id,
       t.transaction_type,
       t.points_delta,
       t.balance_after,
       t.eligible_amount,
       t.invoice_id,
       i.invoice_number,
       t.refund_voucher_id,
       t.credit_note_id,
       cn.credit_note_number,
       t.program_id,
       t.program_version_id,
       v.version_number,
       v.program_name,
       t.reason,
       t.metadata,
       t.created_at
     FROM loyalty_point_transactions t
     LEFT JOIN invoices i ON i.id = t.invoice_id AND i.company_id = t.company_id
     LEFT JOIN gst_credit_notes cn ON cn.id = t.credit_note_id AND cn.company_id = t.company_id
     LEFT JOIN loyalty_program_versions v ON v.id = t.program_version_id AND v.company_id = t.company_id
     WHERE t.company_id = $1 AND t.customer_id = $2 ${typeClause}
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  );

  return {
    items: rowsRes.rows.map((r) => ({
      ...r,
      points_delta: Number(r.points_delta),
      balance_after: Number(r.balance_after),
      eligible_amount: String(r.eligible_amount ?? '0.00')
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    }
  };
}

module.exports = {
  LoyaltyPointsError,
  calculatePointsFromSpendPaise,
  getOrCreateLoyaltyAccountForUpdateTx,
  appendLedgerEntryTx,
  recordPointsForSettledInvoiceTx,
  reconcileInvoicePointsTx,
  adjustCustomerPointsManually,
  getCustomerLoyaltyOverview,
  listCustomerLoyaltyTransactions
};
