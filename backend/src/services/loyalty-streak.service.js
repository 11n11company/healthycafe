/**
 * HealthyCafe Cloud POS — Daily Streak Progression Engine & Durable Recovery Service (Feature 06)
 *
 * Implements:
 * 1. Configurable daily streak progression (2..365 days, PER_INVOICE vs DAILY_CUMULATIVE,
 *    RESET_STREAK vs GRACE_1_DAY, repeatable vs one-time), independent of purchase points.
 * 2. Locked per-cycle program_version_id so active cycles finish on the rule version they started with.
 * 3. Maximum 1 qualifying day per business date in the configured store timezone.
 * 4. Deterministic streak & unissued-achievement reconciliation on refunds, credit notes,
 *    soft-deletions, voids, and invoice restorations.
 * 5. Durable, idempotent gateway settlement loyalty recovery preserving settlement-time evidence.
 *
 * Does NOT issue redeemable rewards, QR registration, or WhatsApp notifications.
 */

const { pool } = require('../config/database');
const logger = require('../utils/logger');
const { toPaise, fromPaise } = require('./report-calculations');
const { recordAuditEventTx } = require('./audit.service');
const { promoteDueScheduledVersionsTx } = require('./loyalty.service');
const { getStoreTimezone } = require('./customer-activity.service');
const { recordPointsForSettledInvoiceTx } = require('./loyalty-points.service');
const {
  issueRewardForAchievementTx,
  reconcileRewardForAchievementTx,
  enqueueRewardIssuanceTx,
  processPendingRewardIssuanceQueue,
  computeEffectiveRewardStatus
} = require('./loyalty-rewards.service');
const { enqueueWhatsappAutomationEventTx } = require('./whatsapp-automation.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class LoyaltyStreakError extends Error {
  constructor(message, code = 'LOYALTY_STREAK_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'LoyaltyStreakError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'Customer ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new LoyaltyStreakError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

/**
 * Pure UTC calendar-day difference (currDateStr - prevDateStr in whole days).
 * Avoids OS local timezone and DST skew.
 */
function calendarDayDiff(prevDateStr, currDateStr) {
  if (!prevDateStr || !currDateStr) return null;
  const [py, pm, pd] = String(prevDateStr).slice(0, 10).split('-').map(Number);
  const [cy, cm, cd] = String(currDateStr).slice(0, 10).split('-').map(Number);
  const prevMs = Date.UTC(py, pm - 1, pd);
  const currMs = Date.UTC(cy, cm - 1, cd);
  return Math.round((currMs - prevMs) / 86400000);
}

/**
 * Builds an immutable JSON snapshot of the configured reward metadata at achievement time
 * without issuing any redeemable reward voucher.
 */
function buildRewardSnapshot(version) {
  return {
    programName: version.program_name,
    versionNumber: Number(version.version_number),
    rewardType: version.reward_type,
    rewardProductId: version.reward_product_id || null,
    rewardQuantity: Number(version.reward_quantity || 1),
    rewardDiscountPercent: version.reward_discount_percent !== null && version.reward_discount_percent !== undefined
      ? String(version.reward_discount_percent)
      : null,
    rewardDiscountAmount: version.reward_discount_amount !== null && version.reward_discount_amount !== undefined
      ? String(version.reward_discount_amount)
      : null,
    rewardBonusPoints: version.reward_bonus_points !== null && version.reward_bonus_points !== undefined
      ? Number(version.reward_bonus_points)
      : null,
    rewardValidityDays: Number(version.reward_validity_days || 30)
  };
}

/**
 * Computes authoritative valid paid invoices and net eligible spend (in paise)
 * for a single customer on a single store-timezone business date.
 */
async function evaluateBusinessDateSpendTx(client, {
  companyId,
  customerId,
  businessDate,
  storeTimezone,
  ruleConfig
}) {
  const res = await client.query(
    `WITH day_invoices AS (
       SELECT
         i.id,
         i.grand_total::numeric(14,2) AS original_total,
         i.settled_at,
         i.created_at,
         EXISTS (
           SELECT 1 FROM payments px WHERE px.invoice_id = i.id AND px.company_id = $1
         ) AS has_payment_rows,
         COALESCE((
           SELECT SUM(p.amount)::numeric(14,2)
           FROM payments p
           WHERE p.invoice_id = i.id AND p.company_id = $1 AND p.status = 'SUCCESS'
         ), 0.00) AS successful_payment_total,
         COALESCE((
           SELECT SUM(rv.amount)::numeric(14,2)
           FROM refund_vouchers rv
           WHERE rv.invoice_id = i.id AND rv.company_id = $1 AND rv.status = 'COMPLETED'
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
             WHERE cn.invoice_id = i.id AND cn.company_id = $1 AND cn.status = 'ISSUED'
             GROUP BY COALESCE(cn.refund_voucher_id, cn.id)
           ) cn_excess
         ), 0.00) AS extra_cn_total
       FROM invoices i
       WHERE i.company_id = $1
         AND i.customer_id = $2
         AND NOT COALESCE(i.is_deleted, FALSE)
         AND COALESCE(i.is_active, TRUE)
         AND i.payment_status = 'PAID'
         AND i.loyalty_reward_id IS NULL
         AND (COALESCE(i.settled_at, i.created_at) AT TIME ZONE $3)::date = $4::date
       ORDER BY COALESCE(i.settled_at, i.created_at) ASC, i.id ASC
     )
     SELECT
       id,
       GREATEST(0.00::numeric(14,2), original_total - LEAST(original_total, rv_total + extra_cn_total)) AS net_eligible
     FROM day_invoices
     WHERE (NOT has_payment_rows OR successful_payment_total >= original_total)`,
    [companyId, customerId, storeTimezone, businessDate]
  );

  const minSpendPaise = toPaise(ruleConfig.min_qualifying_spend ?? '0.00');
  const basis = String(ruleConfig.spend_evaluation_basis || 'PER_INVOICE').toUpperCase();

  let totalDayPaise = 0n;
  let qualifyingSpendPaise = 0n;
  let triggeringInvoiceId = null;

  for (const row of res.rows) {
    const netPaise = toPaise(row.net_eligible);
    if (netPaise <= 0n) continue;
    totalDayPaise += netPaise;

    if (basis === 'PER_INVOICE' && netPaise >= minSpendPaise) {
      qualifyingSpendPaise += netPaise;
      if (!triggeringInvoiceId) triggeringInvoiceId = row.id;
    } else if (basis === 'DAILY_CUMULATIVE' && !triggeringInvoiceId) {
      triggeringInvoiceId = row.id;
    }
  }

  const purchaseQualified = basis === 'DAILY_CUMULATIVE'
    ? (totalDayPaise > 0n && totalDayPaise >= minSpendPaise)
    : (qualifyingSpendPaise > 0n);

  // Also check approved group check-in participation evidence on this business date
  const grpRes = await client.query(
    `SELECT p.invoice_id
     FROM invoice_customer_participants p
     JOIN invoices i ON i.id = p.invoice_id AND i.company_id = p.company_id
     LEFT JOIN invoice_group_checkin_sessions s ON s.id = p.session_id AND s.company_id = p.company_id
     LEFT JOIN group_checkin_settings gs ON gs.company_id = p.company_id
     WHERE p.company_id = $1
       AND p.customer_id = $2
       AND p.settlement_business_date = $3::date
       AND p.participant_role = 'GROUP_PARTICIPANT'
       AND p.approval_status = 'APPROVED'
       AND p.is_streak_eligible = TRUE
       AND p.eligibility_status = 'ELIGIBLE'
       AND i.payment_status = 'PAID'
       AND COALESCE(i.is_deleted, FALSE) = FALSE
       AND COALESCE(i.is_active, TRUE) = TRUE
       AND GREATEST(
         i.grand_total - COALESCE((SELECT SUM(rv.amount) FROM refund_vouchers rv WHERE rv.invoice_id = i.id AND rv.company_id = $1 AND rv.status = 'COMPLETED'), 0.00)
         - COALESCE((SELECT SUM(cn_excess.excess_amt) FROM (SELECT GREATEST(0.00::numeric(14,2), SUM(cn.grand_total)::numeric(14,2) - COALESCE(MAX(linked_rv.amount), 0.00)::numeric(14,2)) AS excess_amt FROM gst_credit_notes cn LEFT JOIN refund_vouchers linked_rv ON linked_rv.id = cn.refund_voucher_id AND linked_rv.company_id = $1 AND linked_rv.status = 'COMPLETED' WHERE cn.invoice_id = i.id AND cn.company_id = $1 AND cn.status = 'ISSUED' GROUP BY COALESCE(cn.refund_voucher_id, cn.id)) cn_excess), 0.00),
         0.00
       ) >= GREATEST(0.01, COALESCE(s.min_qualifying_bill_snapshot, gs.min_qualifying_bill_amount, 0.00))
     LIMIT 1`,
    [companyId, customerId, businessDate]
  );
  const hasGroupEvidence = grpRes.rows.length > 0;
  const isQualified = purchaseQualified || hasGroupEvidence;
  const effectiveTriggeringId = purchaseQualified
    ? triggeringInvoiceId
    : (hasGroupEvidence ? grpRes.rows[0].invoice_id : null);

  return {
    isQualified,
    hasGroupEvidence,
    qualifyingSpendPaise: (basis === 'DAILY_CUMULATIVE' || !purchaseQualified) ? totalDayPaise : qualifyingSpendPaise,
    triggeringInvoiceId: effectiveTriggeringId
  };
}

/**
 * Resolves the authoritative published version for a new streak cycle at settlement time.
 */
async function resolveActiveStreakVersionTx(client, companyId, settlementRefTime = null) {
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

  await promoteDueScheduledVersionsTx(client, companyId, settings.active_program_id, settlementRefTime);

  const verRes = await client.query(
    `SELECT *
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
  if (verRes.rows.length === 0) return null;
  const version = verRes.rows[0];
  if (!version.streak_enabled) return null;
  return version;
}

/**
 * Advances daily streak progression atomically when an invoice settles to PAID.
 * Must run inside the caller's transaction.
 */
async function recordStreakForSettledInvoiceTx(client, {
  companyId,
  invoiceId,
  customerId,
  userId = null,
  forcedVersionId = null
}) {
  if (!customerId) return null;

  const storeTimezone = getStoreTimezone();
  const invRes = await client.query(
    `SELECT id, invoice_number, payment_status, is_deleted, settled_at, created_at,
            (COALESCE(settled_at, created_at) AT TIME ZONE $3)::date::text AS business_date
     FROM invoices
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [invoiceId, companyId, storeTimezone]
  );
  if (invRes.rows.length === 0) return null;
  const inv = invRes.rows[0];
  if (inv.payment_status !== 'PAID' || inv.is_deleted) return null;

  // Serialize per-customer streak state and verify loyalty_consent = TRUE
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

  // Check if customer has an existing IN_PROGRESS cycle (locks its original program_version_id)
  const activeCycleRes = await client.query(
    `SELECT c.*, c.started_at_date::text AS started_at_date_str, c.last_qualifying_date::text AS last_qualifying_date_str,
            v.program_name, v.reward_type, v.reward_product_id, v.reward_quantity,
            v.reward_discount_percent, v.reward_discount_amount, v.reward_bonus_points,
            v.reward_validity_days, v.version_number
     FROM loyalty_streak_cycles c
     JOIN loyalty_program_versions v ON v.id = c.program_version_id AND v.company_id = c.company_id
     WHERE c.company_id = $1 AND c.customer_id = $2 AND c.status = 'IN_PROGRESS'
     FOR UPDATE OF c`,
    [companyId, customerId]
  );
  let activeCycle = activeCycleRes.rows[0] || null;

  // Verify global loyalty is currently enabled (unless replaying a preserved recovery snapshot)
  let globalActiveVersion = null;
  if (forcedVersionId) {
    const fvRes = await client.query(
      `SELECT * FROM loyalty_program_versions WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [forcedVersionId, companyId]
    );
    globalActiveVersion = fvRes.rows[0]?.streak_enabled ? fvRes.rows[0] : null;
  } else {
    globalActiveVersion = await resolveActiveStreakVersionTx(client, companyId, inv.settled_at || null);
  }

  if (!globalActiveVersion) {
    return null;
  }

  // Program switching must never silently transfer incompatible progress from another program
  if (activeCycle && !forcedVersionId && activeCycle.program_id !== globalActiveVersion.program_id) {
    await client.query(
      `UPDATE loyalty_streak_cycles
       SET status = 'RESET',
           reset_at = clock_timestamp(),
           reset_reason = 'PROGRAM_SWITCHED',
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2`,
      [activeCycle.id, companyId]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'LOYALTY_STREAK_RESET',
      entityType: 'LOYALTY_STREAK_CYCLE',
      entityId: activeCycle.id,
      newValues: {
        customer_id: customerId,
        previous_program_id: activeCycle.program_id,
        new_program_id: globalActiveVersion.program_id,
        previous_completed_days: Number(activeCycle.completed_days)
      }
    });
    activeCycle = null;
  }

  const businessDate = inv.business_date;

  // If an IN_PROGRESS cycle exists, check same-day qualification or missed-day reset against its locked version
  if (activeCycle) {
    const cycleVersion = {
      id: activeCycle.program_version_id,
      program_id: activeCycle.program_id,
      program_name: activeCycle.program_name,
      version_number: activeCycle.version_number,
      required_streak_days: activeCycle.required_streak_days,
      min_qualifying_spend: activeCycle.min_qualifying_spend,
      spend_evaluation_basis: activeCycle.spend_evaluation_basis,
      missed_day_policy: activeCycle.missed_day_policy,
      is_repeatable: activeCycle.is_repeatable,
      reward_type: activeCycle.reward_type,
      reward_product_id: activeCycle.reward_product_id,
      reward_quantity: activeCycle.reward_quantity,
      reward_discount_percent: activeCycle.reward_discount_percent,
      reward_discount_amount: activeCycle.reward_discount_amount,
      reward_bonus_points: activeCycle.reward_bonus_points,
      reward_validity_days: activeCycle.reward_validity_days
    };

    const existingDayRes = await client.query(
      `SELECT id, is_qualified, cycle_id
       FROM loyalty_streak_day_logs
       WHERE company_id = $1 AND customer_id = $2 AND business_date = $3::date
       FOR UPDATE`,
      [companyId, customerId, businessDate]
    );
    const existingDay = existingDayRes.rows[0] || null;

    // Evaluate spend on businessDate using the active cycle's locked rule
    const evalRes = await evaluateBusinessDateSpendTx(client, {
      companyId,
      customerId,
      businessDate,
      storeTimezone,
      ruleConfig: cycleVersion
    });

    if (!evalRes.isQualified) {
      return { cycleId: activeCycle.id, qualified: false, reason: 'BELOW_MIN_SPEND' };
    }

    // Same business date already qualified -> update spend total only (max 1 qualifying day per business date)
    if (existingDay && existingDay.is_qualified && existingDay.cycle_id === activeCycle.id) {
      await client.query(
        `UPDATE loyalty_streak_day_logs
         SET qualifying_spend = $1, updated_at = clock_timestamp()
         WHERE id = $2`,
        [fromPaise(evalRes.qualifyingSpendPaise), existingDay.id]
      );
      return {
        cycleId: activeCycle.id,
        qualified: true,
        alreadyQualifiedToday: true,
        completedDays: Number(activeCycle.completed_days),
        requiredDays: Number(activeCycle.required_streak_days)
      };
    }

    // Check calendar gap from last_qualifying_date (use ::text string, never JS Date.toISOString)
    const dayDiff = activeCycle.last_qualifying_date_str
      ? calendarDayDiff(activeCycle.last_qualifying_date_str, businessDate)
      : 1;

    // Out-of-order historical recovery (e.g. Monday recovered after Tuesday already progressed):
    // Insert into cycle day logs if not already qualified on that date and recompute chronologically.
    if (dayDiff !== null && dayDiff < 0) {
      await client.query(
        `INSERT INTO loyalty_streak_day_logs (
           company_id, customer_id, cycle_id, program_version_id, business_date,
           qualifying_spend, is_qualified, triggering_invoice_id
         ) VALUES ($1, $2, $3, $4, $5::date, $6, TRUE, $7)
         ON CONFLICT (company_id, customer_id, business_date) DO UPDATE
         SET cycle_id = EXCLUDED.cycle_id,
             program_version_id = EXCLUDED.program_version_id,
             qualifying_spend = EXCLUDED.qualifying_spend,
             is_qualified = TRUE,
             triggering_invoice_id = COALESCE(loyalty_streak_day_logs.triggering_invoice_id, EXCLUDED.triggering_invoice_id),
             updated_at = clock_timestamp()`,
        [
          companyId,
          customerId,
          activeCycle.id,
          cycleVersion.id,
          businessDate,
          fromPaise(evalRes.qualifyingSpendPaise),
          evalRes.triggeringInvoiceId || invoiceId
        ]
      );
      const recomputed = await recomputeCycleByIdTx(client, {
        companyId,
        customerId,
        cycleId: activeCycle.id,
        userId,
        reason: 'OUT_OF_ORDER_RECOVERY'
      });
      return {
        cycleId: activeCycle.id,
        programVersionId: cycleVersion.id,
        qualified: true,
        outOfOrderRecomputed: true,
        completedDays: recomputed?.completedDays || Number(activeCycle.completed_days),
        requiredDays: Number(cycleVersion.required_streak_days),
        achieved: Boolean(recomputed?.meetsCompletion)
      };
    }
    if (dayDiff === 0 && existingDay && existingDay.is_qualified) {
      return {
        cycleId: activeCycle.id,
        qualified: true,
        alreadyQualifiedToday: true,
        completedDays: Number(activeCycle.completed_days),
        requiredDays: Number(activeCycle.required_streak_days)
      };
    }

    const graceUsed = Number(activeCycle.grace_days_used || 0);
    const neverResets = cycleVersion.missed_day_policy === 'NEVER_RESET';
    const isGraceEligible = cycleVersion.missed_day_policy === 'GRACE_1_DAY' && graceUsed === 0;
    const maxAllowedGap = isGraceEligible ? 2 : 1;

    if (!neverResets && dayDiff !== null && dayDiff > maxAllowedGap) {
      // Missed too many days (or second missed day when 1 grace day was already used) -> RESET cycle
      const resetReason = (cycleVersion.missed_day_policy === 'GRACE_1_DAY' && dayDiff === 2 && graceUsed >= 1)
        ? 'SECOND_MISSED_DAY_EXCEEDED_GRACE'
        : `MISSED_DAY_GAP_${dayDiff}_DAYS`;

      await client.query(
        `UPDATE loyalty_streak_cycles
         SET status = 'RESET',
             reset_at = clock_timestamp(),
             reset_reason = $1,
             updated_at = clock_timestamp()
         WHERE id = $2 AND company_id = $3`,
        [resetReason, activeCycle.id, companyId]
      );

      await recordAuditEventTx(client, {
        companyId,
        userId,
        action: 'LOYALTY_STREAK_RESET',
        entityType: 'LOYALTY_STREAK_CYCLE',
        entityId: activeCycle.id,
        newValues: {
          customer_id: customerId,
          previous_completed_days: Number(activeCycle.completed_days),
          gap_days: dayDiff,
          grace_days_used: graceUsed,
          missed_day_policy: cycleVersion.missed_day_policy
        }
      });

      activeCycle = null; // Fall through to start a new cycle with globalActiveVersion
    } else {
      // Streak continues on the locked cycle!
      const nextDays = Number(activeCycle.completed_days) + 1;
      const nextGraceUsed = graceUsed + (dayDiff === 2 ? 1 : 0);
      const isCompleted = nextDays >= Number(activeCycle.required_streak_days);

      await client.query(
        `INSERT INTO loyalty_streak_day_logs (
           company_id, customer_id, cycle_id, program_version_id, business_date,
           qualifying_spend, is_qualified, triggering_invoice_id
         ) VALUES ($1, $2, $3, $4, $5::date, $6, TRUE, $7)
         ON CONFLICT (company_id, customer_id, business_date) DO UPDATE
         SET cycle_id = EXCLUDED.cycle_id,
             program_version_id = EXCLUDED.program_version_id,
             qualifying_spend = EXCLUDED.qualifying_spend,
             is_qualified = TRUE,
             triggering_invoice_id = COALESCE(loyalty_streak_day_logs.triggering_invoice_id, EXCLUDED.triggering_invoice_id),
             updated_at = clock_timestamp()`,
        [
          companyId,
          customerId,
          activeCycle.id,
          cycleVersion.id,
          businessDate,
          fromPaise(evalRes.qualifyingSpendPaise),
          evalRes.triggeringInvoiceId || invoiceId
        ]
      );

      await client.query(
        `UPDATE loyalty_streak_cycles
         SET completed_days = $1,
             grace_days_used = $2,
             last_qualifying_date = $3::date,
             status = $4::varchar,
             completed_at = CASE WHEN $4::varchar = 'COMPLETED' THEN clock_timestamp() ELSE NULL END,
             updated_at = clock_timestamp()
         WHERE id = $5 AND company_id = $6`,
        [
          nextDays,
          nextGraceUsed,
          businessDate,
          isCompleted ? 'COMPLETED' : 'IN_PROGRESS',
          activeCycle.id,
          companyId
        ]
      );

      let achievementId = null;
      if (isCompleted) {
        const rewardSnapshot = buildRewardSnapshot(cycleVersion);
        const achRes = await client.query(
          `INSERT INTO loyalty_streak_achievements (
             company_id, customer_id, cycle_id, program_id, program_version_id,
             achieved_business_date, required_streak_days, reward_type, reward_snapshot, status
           ) VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9::jsonb, 'RECORDED')
           ON CONFLICT (company_id, cycle_id) DO NOTHING
           RETURNING id`,
          [
            companyId,
            customerId,
            activeCycle.id,
            cycleVersion.program_id,
            cycleVersion.id,
            businessDate,
            Number(cycleVersion.required_streak_days),
            cycleVersion.reward_type,
            JSON.stringify(rewardSnapshot)
          ]
        );
        achievementId = achRes.rows[0]?.id || null;

        await recordAuditEventTx(client, {
          companyId,
          userId,
          action: 'LOYALTY_STREAK_ACHIEVED',
          entityType: 'LOYALTY_STREAK_ACHIEVEMENT',
          entityId: achievementId || activeCycle.id,
          newValues: {
            customer_id: customerId,
            cycle_id: activeCycle.id,
            program_version_id: cycleVersion.id,
            achieved_business_date: businessDate,
            required_streak_days: Number(cycleVersion.required_streak_days),
            reward_type: cycleVersion.reward_type
          }
        });

        if (achievementId) {
          try {
            await client.query('SAVEPOINT sp_auto_reward_issue');
            await issueRewardForAchievementTx(client, {
              companyId,
              achievementId,
              actorType: 'SYSTEM',
              actorUserId: userId
            });
            await client.query('RELEASE SAVEPOINT sp_auto_reward_issue');
          } catch (rewErr) {
            await client.query('ROLLBACK TO SAVEPOINT sp_auto_reward_issue').catch(() => {});
            await enqueueRewardIssuanceTx(client, {
              companyId,
              achievementId,
              customerId,
              status: 'FAILED_RETRYABLE',
              errorCode: rewErr.code || 'ISSUANCE_ERROR'
            });
            logger.warn('Deferred automatic reward issuance to durable queue', {
              achievementId,
              companyId,
              error: rewErr.message
            });
          }
        }
      }

      const requiredDays = Number(cycleVersion.required_streak_days);
      const remainingDays = Math.max(0, requiredDays - nextDays);
      await enqueueWhatsappAutomationEventTx(client, {
        companyId,
        customerId,
        eventType: 'STREAK_PROGRESS',
        sourceEventRef: businessDate,
        sourceEntityId: activeCycle.id,
        idempotencyKey: `STREAK_PROGRESS:${activeCycle.id}:${businessDate}`,
        variables: {
          completed_days: String(nextDays),
          required_days: String(requiredDays),
          remaining_days: String(remainingDays)
        }
      });
      if (!isCompleted && remainingDays > 0) {
        await enqueueWhatsappAutomationEventTx(client, {
          companyId,
          customerId,
          eventType: 'STREAK_NEAR_REWARD',
          sourceEventRef: businessDate,
          sourceEntityId: activeCycle.id,
          idempotencyKey: `STREAK_NEAR_REWARD:${activeCycle.id}:${remainingDays}`,
          variables: {
            completed_days: String(nextDays),
            required_days: String(requiredDays),
            remaining_days: String(remainingDays)
          }
        });
      }

      return {
        cycleId: activeCycle.id,
        programVersionId: cycleVersion.id,
        qualified: true,
        completedDays: nextDays,
        requiredDays,
        achieved: isCompleted,
        achievementId
      };
    }
  }

  // Start a new cycle under globalActiveVersion
  if (!globalActiveVersion) return null;

  // Check repeatability before starting a new cycle
  if (!globalActiveVersion.is_repeatable) {
    const prevAch = await client.query(
      `SELECT id FROM loyalty_streak_achievements
       WHERE company_id = $1 AND customer_id = $2 AND program_id = $3 AND status = 'RECORDED'
       LIMIT 1`,
      [companyId, customerId, globalActiveVersion.program_id]
    );
    if (prevAch.rows.length > 0) {
      return { qualified: false, reason: 'NON_REPEATABLE_ALREADY_ACHIEVED' };
    }
  }

  const evalRes = await evaluateBusinessDateSpendTx(client, {
    companyId,
    customerId,
    businessDate,
    storeTimezone,
    ruleConfig: globalActiveVersion
  });

  if (!evalRes.isQualified) {
    return { qualified: false, reason: 'BELOW_MIN_SPEND' };
  }

  // Check if businessDate was already counted in a COMPLETED cycle (avoid double-counting same day across cycles)
  const sameDayRes = await client.query(
    `SELECT id, is_qualified, cycle_id FROM loyalty_streak_day_logs
     WHERE company_id = $1 AND customer_id = $2 AND business_date = $3::date
     FOR UPDATE`,
    [companyId, customerId, businessDate]
  );
  if (sameDayRes.rows[0]?.is_qualified) {
    await client.query(
      `UPDATE loyalty_streak_day_logs SET qualifying_spend = $1, updated_at = clock_timestamp() WHERE id = $2`,
      [fromPaise(evalRes.qualifyingSpendPaise), sameDayRes.rows[0].id]
    );
    return {
      cycleId: sameDayRes.rows[0].cycle_id,
      qualified: true,
      alreadyQualifiedToday: true
    };
  }

  const newCycleRes = await client.query(
    `INSERT INTO loyalty_streak_cycles (
       company_id, customer_id, program_id, program_version_id,
       required_streak_days, min_qualifying_spend, spend_evaluation_basis,
       missed_day_policy, is_repeatable, completed_days, status,
       started_at_date, last_qualifying_date
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 'IN_PROGRESS', $10::date, $10::date)
     RETURNING id`,
    [
      companyId,
      customerId,
      globalActiveVersion.program_id,
      globalActiveVersion.id,
      Number(globalActiveVersion.required_streak_days),
      globalActiveVersion.min_qualifying_spend,
      globalActiveVersion.spend_evaluation_basis,
      globalActiveVersion.missed_day_policy,
      Boolean(globalActiveVersion.is_repeatable),
      businessDate
    ]
  );
  const newCycleId = newCycleRes.rows[0].id;

  await client.query(
    `INSERT INTO loyalty_streak_day_logs (
       company_id, customer_id, cycle_id, program_version_id, business_date,
       qualifying_spend, is_qualified, triggering_invoice_id
     ) VALUES ($1, $2, $3, $4, $5::date, $6, TRUE, $7)
     ON CONFLICT (company_id, customer_id, business_date) DO UPDATE
     SET cycle_id = EXCLUDED.cycle_id,
         program_version_id = EXCLUDED.program_version_id,
         qualifying_spend = EXCLUDED.qualifying_spend,
         is_qualified = TRUE,
         triggering_invoice_id = COALESCE(loyalty_streak_day_logs.triggering_invoice_id, EXCLUDED.triggering_invoice_id),
         updated_at = clock_timestamp()`,
    [
      companyId,
      customerId,
      newCycleId,
      globalActiveVersion.id,
      businessDate,
      fromPaise(evalRes.qualifyingSpendPaise),
      evalRes.triggeringInvoiceId || invoiceId
    ]
  );

  const newRequiredDays = Number(globalActiveVersion.required_streak_days);
  const newRemainingDays = Math.max(0, newRequiredDays - 1);
  await enqueueWhatsappAutomationEventTx(client, {
    companyId,
    customerId,
    eventType: 'STREAK_PROGRESS',
    sourceEventRef: businessDate,
    sourceEntityId: newCycleId,
    idempotencyKey: `STREAK_PROGRESS:${newCycleId}:${businessDate}`,
    variables: {
      completed_days: '1',
      required_days: String(newRequiredDays),
      remaining_days: String(newRemainingDays)
    }
  });
  if (newRemainingDays > 0) {
    await enqueueWhatsappAutomationEventTx(client, {
      companyId,
      customerId,
      eventType: 'STREAK_NEAR_REWARD',
      sourceEventRef: businessDate,
      sourceEntityId: newCycleId,
      idempotencyKey: `STREAK_NEAR_REWARD:${newCycleId}:${newRemainingDays}`,
      variables: {
        completed_days: '1',
        required_days: String(newRequiredDays),
        remaining_days: String(newRemainingDays)
      }
    });
  }

  return {
    cycleId: newCycleId,
    programVersionId: globalActiveVersion.id,
    qualified: true,
    completedDays: 1,
    requiredDays: newRequiredDays,
    achieved: false
  };
}

/**
 * Reconciles streak day logs, cycles, and unissued achievements when an invoice is
 * refunded, credit-noted, soft-deleted, voided, or restored.
 * Works regardless of whether global loyalty was subsequently disabled or reconfigured.
 */
async function recordGroupStreakForParticipantTx(client, {
  companyId,
  invoiceId,
  customerId,
  userId = null,
  forcedVersionId = null
}) {
  const custRes = await client.query(
    `SELECT id, is_active, loyalty_consent
     FROM customers
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [customerId, companyId]
  );
  if (custRes.rows.length === 0) return null;
  const cust = custRes.rows[0];
  if (!cust.is_active || cust.loyalty_consent !== true) {
    return null;
  }
  return recordStreakForSettledInvoiceTx(client, {
    companyId,
    invoiceId,
    customerId,
    userId,
    forcedVersionId
  });
}

async function reconcileSingleCustomerDayTx(client, {
  companyId,
  customerId,
  invoiceId,
  businessDate,
  storeTimezone,
  transactionType,
  userId,
  reason,
  inv,
  forcedVersionId = null,
  isGroupParticipant = false
}) {
  await client.query(
    `SELECT id FROM customers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [customerId, companyId]
  );

  const dayLogRes = await client.query(
    `SELECT d.*, c.required_streak_days, c.min_qualifying_spend, c.spend_evaluation_basis,
            c.missed_day_policy, c.status AS cycle_status, c.program_id, c.program_version_id AS cycle_version_id
     FROM loyalty_streak_day_logs d
     LEFT JOIN loyalty_streak_cycles c ON c.id = d.cycle_id AND c.company_id = d.company_id
     WHERE d.company_id = $1 AND d.customer_id = $2 AND d.business_date = $3::date
     FOR UPDATE OF d`,
    [companyId, customerId, businessDate]
  );

  if (dayLogRes.rows.length === 0) {
    if (transactionType === 'RESTORE_CREDIT' && inv.payment_status === 'PAID' && !inv.is_deleted) {
      if (isGroupParticipant) {
        return recordGroupStreakForParticipantTx(client, {
          companyId,
          invoiceId,
          customerId,
          userId,
          forcedVersionId
        });
      }
      return recordStreakForSettledInvoiceTx(client, {
        companyId,
        invoiceId,
        customerId,
        userId
      });
    }
    return null;
  }

  const dayLog = dayLogRes.rows[0];
  if (!dayLog.cycle_id) return null;

  const evalRes = await evaluateBusinessDateSpendTx(client, {
    companyId,
    customerId,
    businessDate,
    storeTimezone,
    ruleConfig: {
      min_qualifying_spend: dayLog.min_qualifying_spend ?? '0.00',
      spend_evaluation_basis: dayLog.spend_evaluation_basis || 'PER_INVOICE'
    }
  });

  const wasQualified = Boolean(dayLog.is_qualified);
  await client.query(
    `UPDATE loyalty_streak_day_logs
     SET qualifying_spend = $1,
         is_qualified = $2,
         updated_at = clock_timestamp()
     WHERE id = $3`,
    [fromPaise(evalRes.qualifyingSpendPaise), evalRes.isQualified, dayLog.id]
  );

  if (wasQualified === evalRes.isQualified) {
    return { changed: false, businessDate, isQualified: evalRes.isQualified };
  }

  return recomputeCycleByIdTx(client, {
    companyId,
    customerId,
    cycleId: dayLog.cycle_id,
    userId,
    reason,
    changedBusinessDate: businessDate,
    isQualified: evalRes.isQualified
  });
}

async function reconcileStreakForInvoiceTx(client, {
  companyId,
  invoiceId,
  transactionType,
  userId = null,
  reason = null
}) {
  const storeTimezone = getStoreTimezone();
  const invRes = await client.query(
    `SELECT id, customer_id, payment_status, COALESCE(is_active, TRUE) AS is_active, is_deleted, settled_at, created_at,
            grand_total::numeric(14,2) AS grand_total,
            (COALESCE(settled_at, created_at) AT TIME ZONE $3)::date::text AS business_date
     FROM invoices
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [invoiceId, companyId, storeTimezone]
  );
  if (invRes.rows.length === 0) return null;
  const inv = invRes.rows[0];
  const businessDate = inv.business_date;

  let primaryResult = null;
  if (inv.customer_id) {
    primaryResult = await reconcileSingleCustomerDayTx(client, {
      companyId,
      customerId: inv.customer_id,
      invoiceId,
      businessDate,
      storeTimezone,
      transactionType,
      userId,
      reason,
      inv,
      isGroupParticipant: false
    });
  }

  // Reconcile any approved group participants attached to this invoice
  const groupPartsRes = await client.query(
    `SELECT p.*, p.settlement_business_date::text AS settlement_business_date_str, s.min_qualifying_bill_snapshot, gs.min_qualifying_bill_amount
     FROM invoice_customer_participants p
     LEFT JOIN invoice_group_checkin_sessions s ON s.id = p.session_id AND s.company_id = p.company_id
     LEFT JOIN group_checkin_settings gs ON gs.company_id = p.company_id
     WHERE p.company_id = $1 AND p.invoice_id = $2 AND p.participant_role = 'GROUP_PARTICIPANT' AND p.approval_status = 'APPROVED'
     FOR UPDATE OF p`,
    [companyId, invoiceId]
  );

  if (groupPartsRes.rows.length > 0 || inv.payment_status !== 'PAID' || inv.is_deleted || !inv.is_active) {
    const netRes = await client.query(
      `SELECT GREATEST(
         $3::numeric - COALESCE((SELECT SUM(rv.amount) FROM refund_vouchers rv WHERE rv.invoice_id = $2 AND rv.company_id = $1 AND rv.status = 'COMPLETED'), 0.00)
         - COALESCE((SELECT SUM(cn_excess.excess_amt) FROM (SELECT GREATEST(0.00::numeric(14,2), SUM(cn.grand_total)::numeric(14,2) - COALESCE(MAX(linked_rv.amount), 0.00)::numeric(14,2)) AS excess_amt FROM gst_credit_notes cn LEFT JOIN refund_vouchers linked_rv ON linked_rv.id = cn.refund_voucher_id AND linked_rv.company_id = $1 AND linked_rv.status = 'COMPLETED' WHERE cn.invoice_id = $2 AND cn.company_id = $1 AND cn.status = 'ISSUED' GROUP BY COALESCE(cn.refund_voucher_id, cn.id)) cn_excess), 0.00),
         0.00
       )::numeric(14,2) AS net_amount`,
      [companyId, invoiceId, inv.grand_total]
    );
    const netPaise = toPaise(netRes.rows[0]?.net_amount || 0);
    const invoiceInvalid = inv.payment_status !== 'PAID' || inv.is_deleted || !inv.is_active || netPaise <= 0n;

    if (invoiceInvalid) {
      await client.query(
        `UPDATE invoice_group_checkin_sessions
         SET status = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = $3, updated_at = clock_timestamp()
         WHERE company_id = $1 AND invoice_id = $2 AND status = 'OPEN'`,
        [companyId, invoiceId, String(transactionType || 'INVOICE_INVALIDATED').slice(0, 200)]
      );
    }

    for (const part of groupPartsRes.rows) {
      if (!part.is_streak_eligible) continue;
      const minPaise = toPaise(part.min_qualifying_bill_snapshot ?? part.min_qualifying_bill_amount ?? 0);
      const stillEligible = !invoiceInvalid && netPaise >= minPaise;
      const nextEligStatus = stillEligible ? 'ELIGIBLE' : (inv.is_deleted ? 'INEFFECTIVE' : 'REVOKED');

      await client.query(
        `UPDATE invoice_customer_participants
         SET eligibility_status = $3::varchar,
             revoked_at = CASE WHEN $3::text = 'ELIGIBLE' THEN NULL ELSE COALESCE(revoked_at, clock_timestamp()) END,
             revoked_reason = CASE WHEN $3::text = 'ELIGIBLE' THEN NULL ELSE $4 END,
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [part.id, companyId, nextEligStatus, reason || transactionType]
      );

      await reconcileSingleCustomerDayTx(client, {
        companyId,
        customerId: part.customer_id,
        invoiceId,
        businessDate: part.settlement_business_date_str || businessDate,
        storeTimezone,
        transactionType,
        userId,
        reason,
        inv,
        forcedVersionId: part.program_version_id,
        isGroupParticipant: true
      });
    }
  }

  return primaryResult;
}

/**
 * Deterministically recomputes a streak cycle's uninterrupted day count, grace-day usage,
 * status, and unissued achievement record from its qualified loyalty_streak_day_logs.
 */
async function recomputeCycleByIdTx(client, {
  companyId,
  customerId,
  cycleId,
  userId = null,
  reason = null,
  changedBusinessDate = null,
  isQualified = true
}) {
  const cycleRes = await client.query(
    `SELECT c.*, v.program_name, v.version_number, v.reward_type, v.reward_product_id,
            v.reward_quantity, v.reward_discount_percent, v.reward_discount_amount,
            v.reward_bonus_points, v.reward_validity_days
     FROM loyalty_streak_cycles c
     JOIN loyalty_program_versions v ON v.id = c.program_version_id AND v.company_id = c.company_id
     WHERE c.id = $1 AND c.company_id = $2
     FOR UPDATE OF c`,
    [cycleId, companyId]
  );
  if (cycleRes.rows.length === 0) return null;
  const cycle = cycleRes.rows[0];

  const cycleDaysRes = await client.query(
    `SELECT business_date::text AS business_date
     FROM loyalty_streak_day_logs
     WHERE company_id = $1 AND cycle_id = $2 AND is_qualified = TRUE
     ORDER BY business_date ASC`,
    [companyId, cycle.id]
  );

  let uninterruptedCount = 0;
  let graceDaysUsed = 0;
  let lastDate = null;
  let startDate = null;

  for (const r of cycleDaysRes.rows) {
    if (!lastDate) {
      uninterruptedCount = 1;
      graceDaysUsed = 0;
      startDate = r.business_date;
      lastDate = r.business_date;
    } else {
      const gap = calendarDayDiff(lastDate, r.business_date);
      const canUseGrace = cycle.missed_day_policy === 'GRACE_1_DAY' && graceDaysUsed === 0;
      if (cycle.missed_day_policy === 'NEVER_RESET' || gap === 1) {
        uninterruptedCount += 1;
        lastDate = r.business_date;
      } else if (gap === 2 && canUseGrace) {
        uninterruptedCount += 1;
        graceDaysUsed = 1;
        lastDate = r.business_date;
      } else {
        uninterruptedCount = 1;
        graceDaysUsed = 0;
        startDate = r.business_date;
        lastDate = r.business_date;
      }
    }
  }

  const requiredDays = Number(cycle.required_streak_days);
  const meetsCompletion = uninterruptedCount >= requiredDays;

  if (uninterruptedCount === 0) {
    await client.query(
      `UPDATE loyalty_streak_cycles
       SET completed_days = 0,
           grace_days_used = 0,
           status = 'REVOKED',
           last_qualifying_date = NULL,
           completed_at = NULL,
           reset_at = clock_timestamp(),
           reset_reason = $1,
           updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3`,
      [reason ? String(reason).slice(0, 200) : 'QUALIFYING_PURCHASE_REVERSED', cycle.id, companyId]
    );
  } else {
    let targetStatus = meetsCompletion ? 'COMPLETED' : 'IN_PROGRESS';
    if (targetStatus === 'IN_PROGRESS' && cycle.status !== 'IN_PROGRESS') {
      const otherActive = await client.query(
        `SELECT id FROM loyalty_streak_cycles
         WHERE company_id = $1 AND customer_id = $2 AND status = 'IN_PROGRESS' AND id != $3
         LIMIT 1`,
        [companyId, customerId, cycle.id]
      );
      if (otherActive.rows.length > 0) {
        targetStatus = 'REVOKED';
      }
    }

    await client.query(
      `UPDATE loyalty_streak_cycles
       SET completed_days = $1,
           grace_days_used = $2,
           started_at_date = COALESCE($3::date, started_at_date),
           last_qualifying_date = $4::date,
           status = $5::varchar,
           completed_at = CASE WHEN $5::varchar = 'COMPLETED' THEN COALESCE(completed_at, clock_timestamp()) ELSE NULL END,
           updated_at = clock_timestamp()
       WHERE id = $6 AND company_id = $7`,
      [uninterruptedCount, graceDaysUsed, startDate, lastDate, targetStatus, cycle.id, companyId]
    );
  }

  // Reconcile unissued achievement record if completion state changed
  const achRes = await client.query(
    `SELECT id, status FROM loyalty_streak_achievements WHERE company_id = $1 AND cycle_id = $2 FOR UPDATE`,
    [companyId, cycle.id]
  );
  if (achRes.rows.length > 0) {
    const ach = achRes.rows[0];
    if (!meetsCompletion && ach.status === 'RECORDED') {
      await client.query(
        `UPDATE loyalty_streak_achievements
         SET status = 'REVOKED',
             revoked_at = clock_timestamp(),
             revoked_reason = $1,
             updated_at = clock_timestamp()
         WHERE id = $2`,
        [reason ? String(reason).slice(0, 300) : `Streak day ${changedBusinessDate || ''} invalidated`, ach.id]
      );
      await recordAuditEventTx(client, {
        companyId,
        userId,
        action: 'LOYALTY_STREAK_ACHIEVEMENT_REVOKED',
        entityType: 'LOYALTY_STREAK_ACHIEVEMENT',
        entityId: ach.id,
        newValues: {
          customer_id: customerId,
          cycle_id: cycle.id,
          invalidated_business_date: changedBusinessDate,
          recomputed_days: uninterruptedCount
        }
      });

      await reconcileRewardForAchievementTx(client, {
        companyId,
        achievementId: ach.id,
        targetStatus: 'REVOKED',
        reason: reason || `Streak day ${changedBusinessDate || ''} invalidated`,
        actorType: 'SYSTEM',
        actorUserId: userId
      });
    } else if (meetsCompletion && ach.status === 'REVOKED') {
      await client.query(
        `UPDATE loyalty_streak_achievements
         SET status = 'RECORDED',
             revoked_at = NULL,
             revoked_reason = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1`,
        [ach.id]
      );
      await recordAuditEventTx(client, {
        companyId,
        userId,
        action: 'LOYALTY_STREAK_ACHIEVED',
        entityType: 'LOYALTY_STREAK_ACHIEVEMENT',
        entityId: ach.id,
        newValues: {
          customer_id: customerId,
          cycle_id: cycle.id,
          restored_business_date: changedBusinessDate || lastDate,
          recomputed_days: uninterruptedCount
        }
      });

      await reconcileRewardForAchievementTx(client, {
        companyId,
        achievementId: ach.id,
        targetStatus: 'RECORDED',
        reason: reason || 'Streak achievement restored',
        actorType: 'SYSTEM',
        actorUserId: userId
      });
    }
  } else if (meetsCompletion) {
    const rewardSnapshot = buildRewardSnapshot(cycle);
    const insAch = await client.query(
      `INSERT INTO loyalty_streak_achievements (
         company_id, customer_id, cycle_id, program_id, program_version_id,
         achieved_business_date, required_streak_days, reward_type, reward_snapshot, status
       ) VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9::jsonb, 'RECORDED')
       ON CONFLICT (company_id, cycle_id) DO NOTHING
       RETURNING id`,
      [
        companyId,
        customerId,
        cycle.id,
        cycle.program_id,
        cycle.program_version_id,
        lastDate,
        requiredDays,
        cycle.reward_type,
        JSON.stringify(rewardSnapshot)
      ]
    );
    if (insAch.rows[0]) {
      await recordAuditEventTx(client, {
        companyId,
        userId,
        action: 'LOYALTY_STREAK_ACHIEVED',
        entityType: 'LOYALTY_STREAK_ACHIEVEMENT',
        entityId: insAch.rows[0].id,
        newValues: { customer_id: customerId, cycle_id: cycle.id, restored_business_date: lastDate }
      });

      try {
        await client.query('SAVEPOINT sp_recompute_reward_issue');
        await issueRewardForAchievementTx(client, {
          companyId,
          achievementId: insAch.rows[0].id,
          actorType: 'SYSTEM',
          actorUserId: userId
        });
        await client.query('RELEASE SAVEPOINT sp_recompute_reward_issue');
      } catch (rewErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_recompute_reward_issue').catch(() => {});
        await enqueueRewardIssuanceTx(client, {
          companyId,
          achievementId: insAch.rows[0].id,
          customerId,
          status: 'FAILED_RETRYABLE',
          errorCode: rewErr.code || 'ISSUANCE_ERROR'
        });
      }
    }
  }

  return {
    changed: true,
    businessDate: changedBusinessDate || lastDate,
    isQualified,
    meetsCompletion,
    cycleId: cycle.id,
    completedDays: uninterruptedCount,
    graceDaysUsed,
    requiredDays
  };
}

/**
 * Durable gateway settlement loyalty handler (Requirement 8).
 * Captures settlement-time eligibility & configuration snapshot in loyalty_settlement_recoveries
 * BEFORE executing recoverable points + streak processing inside a PostgreSQL savepoint.
 * Guarantees an already-captured gateway payment never rolls back if loyalty fails.
 */
async function preserveAndProcessGatewayLoyaltyTx(client, {
  companyId,
  invoiceId,
  customerId,
  source = 'GATEWAY_WEBHOOK'
}) {
  if (!customerId) return null;

  const invRes = await client.query(
    `SELECT id, settled_at, grand_total FROM invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) return null;
  const inv = invRes.rows[0];
  const settledAt = inv.settled_at || new Date().toISOString();

  const custRes = await client.query(
    `SELECT is_active, loyalty_consent FROM customers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [customerId, companyId]
  );
  const cust = custRes.rows[0] || { is_active: false, loyalty_consent: false };

  await client.query(
    `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled) VALUES ($1, FALSE) ON CONFLICT (company_id) DO NOTHING`,
    [companyId]
  );
  const settingsRes = await client.query(
    `SELECT is_loyalty_enabled, active_program_id FROM loyalty_settings WHERE company_id = $1 FOR UPDATE`,
    [companyId]
  );
  const settings = settingsRes.rows[0] || { is_loyalty_enabled: false, active_program_id: null };

  let activeVersion = null;
  if (settings.is_loyalty_enabled && settings.active_program_id) {
    await promoteDueScheduledVersionsTx(client, companyId, settings.active_program_id, settledAt);
    const vRes = await client.query(
      `SELECT id, program_id, points_enabled, streak_enabled
       FROM loyalty_program_versions
       WHERE company_id = $1 AND program_id = $2 AND status = 'PUBLISHED'
         AND (effective_from IS NULL OR effective_from <= $3::timestamptz)
       ORDER BY version_number DESC LIMIT 1`,
      [companyId, settings.active_program_id, settledAt]
    );
    activeVersion = vRes.rows[0] || null;
  }

  const loyaltyConsentSnapshot = Boolean(cust.is_active && cust.loyalty_consent);
  const loyaltyEnabledSnapshot = Boolean(settings.is_loyalty_enabled && activeVersion);

  const recRes = await client.query(
    `INSERT INTO loyalty_settlement_recoveries (
       company_id, invoice_id, customer_id, source, settled_at, eligible_amount,
       loyalty_enabled_snapshot, loyalty_consent_snapshot, program_id, program_version_id,
       points_enabled_snapshot, streak_enabled_snapshot, status, attempt_count
     ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, $11, $12, 'PENDING', 0)
     ON CONFLICT (company_id, invoice_id) DO UPDATE
     SET updated_at = clock_timestamp()
     RETURNING id, status`,
    [
      companyId,
      invoiceId,
      customerId,
      source,
      settledAt,
      inv.grand_total,
      loyaltyEnabledSnapshot,
      loyaltyConsentSnapshot,
      activeVersion?.program_id || null,
      activeVersion?.id || null,
      Boolean(activeVersion?.points_enabled),
      Boolean(activeVersion?.streak_enabled)
    ]
  );
  const recoveryId = recRes.rows[0].id;
  if (recRes.rows[0].status === 'COMPLETED' || recRes.rows[0].status === 'SKIPPED_INELIGIBLE') {
    return { recoveryId, status: recRes.rows[0].status, idempotentHit: true };
  }

  if (!loyaltyEnabledSnapshot || !loyaltyConsentSnapshot) {
    await client.query(
      `UPDATE loyalty_settlement_recoveries
       SET status = 'SKIPPED_INELIGIBLE', processed_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [recoveryId]
    );
    return { recoveryId, status: 'SKIPPED_INELIGIBLE' };
  }

  try {
    await client.query('SAVEPOINT sp_gateway_loyalty_exec');
    await recordPointsForSettledInvoiceTx(client, { companyId, invoiceId, customerId, userId: null });
    await recordStreakForSettledInvoiceTx(client, { companyId, invoiceId, customerId, userId: null });
    await client.query('RELEASE SAVEPOINT sp_gateway_loyalty_exec');

    await client.query(
      `UPDATE loyalty_settlement_recoveries
       SET status = 'COMPLETED', attempt_count = attempt_count + 1, processed_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [recoveryId]
    );
    return { recoveryId, status: 'COMPLETED' };
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT sp_gateway_loyalty_exec').catch(() => {});
    await client.query(
      `UPDATE loyalty_settlement_recoveries
       SET status = 'FAILED_RETRYABLE',
           attempt_count = attempt_count + 1,
           last_error = $1,
           updated_at = clock_timestamp()
       WHERE id = $2`,
      [String(err.message || 'Unknown loyalty failure').slice(0, 500), recoveryId]
    );
    logger.error('Durable gateway loyalty recovery queued after settlement failure', {
      recoveryId,
      invoiceId,
      companyId,
      error: err.message
    });
    return { recoveryId, status: 'FAILED_RETRYABLE', error: err.message };
  }
}

const MAX_RECOVERY_ATTEMPTS = 10;
const RECOVERY_ADVISORY_LOCK_KEY = 604501;
let recoveryWorkerTimer = null;

/**
 * Replays pending/failed gateway loyalty recovery records idempotently using their
 * preserved settlement-time configuration and eligibility snapshots.
 * Enforces retry limits (MAX_RECOVERY_ATTEMPTS) and exponential backoff.
 */
async function processPendingLoyaltyRecoveries(companyId = null, dbPool = pool, { ignoreBackoff = true } = {}) {
  const client = await dbPool.connect();
  const results = [];
  try {
    await client.query('BEGIN');
    const params = [];
    let companyClause = '';
    if (companyId) {
      params.push(companyId);
      companyClause = `AND company_id = $${params.length}`;
    }
    const backoffClause = ignoreBackoff ? '' : 'AND (next_retry_at IS NULL OR next_retry_at <= clock_timestamp())';

    const pendingRes = await client.query(
      `SELECT *
       FROM loyalty_settlement_recoveries
       WHERE status IN ('PENDING', 'FAILED_RETRYABLE')
         AND attempt_count < ${MAX_RECOVERY_ATTEMPTS}
         ${companyClause}
         ${backoffClause}
       ORDER BY created_at ASC
       LIMIT 50
       FOR UPDATE SKIP LOCKED`,
      params
    );

    for (const rec of pendingRes.rows) {
      if (!rec.loyalty_enabled_snapshot || !rec.loyalty_consent_snapshot || !rec.program_version_id) {
        await client.query(
          `UPDATE loyalty_settlement_recoveries
           SET status = 'SKIPPED_INELIGIBLE', attempt_count = attempt_count + 1, processed_at = clock_timestamp(), updated_at = clock_timestamp()
           WHERE id = $1`,
          [rec.id]
        );
        results.push({ id: rec.id, invoiceId: rec.invoice_id, status: 'SKIPPED_INELIGIBLE' });
        continue;
      }

      try {
        await client.query('SAVEPOINT sp_recovery_replay');
        if (rec.points_enabled_snapshot) {
          await recordPointsForSettledInvoiceTx(client, {
            companyId: rec.company_id,
            invoiceId: rec.invoice_id,
            customerId: rec.customer_id,
            userId: null,
            forcedVersionId: rec.program_version_id
          });
        }
        if (rec.streak_enabled_snapshot) {
          await recordStreakForSettledInvoiceTx(client, {
            companyId: rec.company_id,
            invoiceId: rec.invoice_id,
            customerId: rec.customer_id,
            userId: null,
            forcedVersionId: rec.program_version_id
          });
        }
        await client.query('RELEASE SAVEPOINT sp_recovery_replay');

        await client.query(
          `UPDATE loyalty_settlement_recoveries
           SET status = 'COMPLETED', attempt_count = attempt_count + 1, last_error = NULL,
               next_retry_at = NULL, processed_at = clock_timestamp(), updated_at = clock_timestamp()
           WHERE id = $1`,
          [rec.id]
        );
        results.push({ id: rec.id, invoiceId: rec.invoice_id, status: 'COMPLETED' });
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_recovery_replay').catch(() => {});
        const nextAttempt = Number(rec.attempt_count || 0) + 1;
        const exhausted = nextAttempt >= MAX_RECOVERY_ATTEMPTS;
        const nextStatus = exhausted ? 'FAILED_PERMANENT' : 'FAILED_RETRYABLE';
        const backoffSecs = Math.min(3600, Math.pow(2, nextAttempt) * 15);
        await client.query(
          `UPDATE loyalty_settlement_recoveries
           SET status = $1, attempt_count = $2,
               next_retry_at = CASE WHEN $1 = 'FAILED_RETRYABLE' THEN clock_timestamp() + make_interval(secs => $3) ELSE NULL END,
               last_error = $4, updated_at = clock_timestamp()
           WHERE id = $5`,
          [nextStatus, nextAttempt, backoffSecs, String(err.message || 'Recovery failed').slice(0, 500), rec.id]
        );
        results.push({ id: rec.id, invoiceId: rec.invoice_id, status: nextStatus, error: err.message });
      }
    }

    await client.query('COMMIT');
    return results;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Lists tenant-scoped loyalty settlement recovery records for admin visibility.
 */
async function listLoyaltyRecoveries(companyId, query = {}, dbPool = pool) {
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));
  const statusFilter = query.status ? String(query.status).trim().toUpperCase() : null;
  const params = [companyId];
  let statusClause = '';
  if (statusFilter) {
    params.push(statusFilter);
    statusClause = `AND r.status = $${params.length}`;
  }
  params.push(limit);

  const res = await dbPool.query(
    `SELECT r.id, r.invoice_id, i.invoice_number, r.customer_id, r.source, r.settled_at,
            r.eligible_amount, r.program_version_id, r.status, r.attempt_count,
            r.next_retry_at, r.last_error, r.processed_at, r.created_at
     FROM loyalty_settlement_recoveries r
     LEFT JOIN invoices i ON i.id = r.invoice_id AND i.company_id = r.company_id
     WHERE r.company_id = $1 ${statusClause}
     ORDER BY r.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return res.rows;
}

/**
 * Single advisory-locked recovery worker tick across all companies.
 */
async function runLoyaltyRecoveryWorkerTick(dbPool = pool) {
  const lockClient = await dbPool.connect();
  let acquired = false;
  try {
    const lockRes = await lockClient.query(`SELECT pg_try_advisory_lock($1) AS locked`, [RECOVERY_ADVISORY_LOCK_KEY]);
    acquired = Boolean(lockRes.rows[0]?.locked);
    if (!acquired) return [];
    const settlementRecoveries = await processPendingLoyaltyRecoveries(null, dbPool, { ignoreBackoff: false });
    await processPendingRewardIssuanceQueue(null, dbPool, { ignoreBackoff: false });
    const { processPendingGroupCheckinRecoveries } = require('./group-checkin.service');
    await processPendingGroupCheckinRecoveries(null, dbPool, { ignoreBackoff: false });
    return settlementRecoveries;
  } finally {
    if (acquired) {
      await lockClient.query(`SELECT pg_advisory_unlock($1)`, [RECOVERY_ADVISORY_LOCK_KEY]).catch(() => {});
    }
    lockClient.release();
  }
}

function startLoyaltyRecoveryWorker(intervalMs = 60000) {
  const enabled = process.env.LOYALTY_RECOVERY_WORKER_ENABLED !== undefined
    ? process.env.LOYALTY_RECOVERY_WORKER_ENABLED === 'true'
    : process.env.NODE_ENV !== 'test';

  if (!enabled || recoveryWorkerTimer) return;

  recoveryWorkerTimer = setInterval(() => {
    runLoyaltyRecoveryWorkerTick(pool).catch((err) => {
      logger.warn('Loyalty recovery worker tick failed', { error: err.message });
    });
  }, Math.max(5000, Number(intervalMs) || 60000));
  if (typeof recoveryWorkerTimer.unref === 'function') {
    recoveryWorkerTimer.unref();
  }
}

function stopLoyaltyRecoveryWorker() {
  if (recoveryWorkerTimer) {
    clearInterval(recoveryWorkerTimer);
    recoveryWorkerTimer = null;
  }
}

/**
 * Returns a customer's active streak cycle (with live expiry/grace evaluation),
 * recent cycles, qualifying days, and recorded/revoked streak achievements.
 */
async function getCustomerStreakStatus(companyId, customerId, dbPool = pool) {
  const validCustomerId = validateUuid(customerId, 'Customer ID');
  const storeTimezone = getStoreTimezone();

  const custRes = await dbPool.query(
    `SELECT id, loyalty_consent, is_active,
            (clock_timestamp() AT TIME ZONE $3)::date::text AS today_business_date
     FROM customers WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [validCustomerId, companyId, storeTimezone]
  );
  if (custRes.rows.length === 0) {
    throw new LoyaltyStreakError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
  }
  const customer = custRes.rows[0];
  const todayBusinessDate = customer.today_business_date;

  const activeCycleRes = await dbPool.query(
    `SELECT c.*, c.started_at_date::text AS started_at_date_str, c.last_qualifying_date::text AS last_qualifying_date_str,
            v.program_name, v.version_number, v.reward_type, v.reward_product_id, v.reward_quantity,
            v.reward_discount_percent, v.reward_discount_amount, v.reward_bonus_points, v.reward_validity_days
     FROM loyalty_streak_cycles c
     JOIN loyalty_program_versions v ON v.id = c.program_version_id AND v.company_id = c.company_id
     WHERE c.company_id = $1 AND c.customer_id = $2 AND c.status = 'IN_PROGRESS'
     LIMIT 1`,
    [companyId, validCustomerId]
  );

  const cycleHistRes = await dbPool.query(
    `SELECT c.id, c.program_id, c.program_version_id, c.required_streak_days, c.min_qualifying_spend,
            c.spend_evaluation_basis, c.missed_day_policy, c.is_repeatable, c.completed_days,
            c.grace_days_used, c.status, c.started_at_date::text AS started_at_date,
            c.last_qualifying_date::text AS last_qualifying_date, c.completed_at, c.reset_at, c.reset_reason,
            v.program_name, v.version_number, v.reward_type
     FROM loyalty_streak_cycles c
     JOIN loyalty_program_versions v ON v.id = c.program_version_id AND v.company_id = c.company_id
     WHERE c.company_id = $1 AND c.customer_id = $2
     ORDER BY c.created_at DESC
     LIMIT 15`,
    [companyId, validCustomerId]
  );

  const achRes = await dbPool.query(
    `SELECT a.*, a.achieved_business_date::text AS achieved_business_date_str, v.program_name, v.version_number,
            r.id AS reward_id, r.status AS reward_status, r.expires_at AS reward_expires_at,
            r.blocked_reason AS reward_blocked_reason
     FROM loyalty_streak_achievements a
     JOIN loyalty_program_versions v ON v.id = a.program_version_id AND v.company_id = a.company_id
     LEFT JOIN loyalty_customer_rewards r ON r.achievement_id = a.id AND r.company_id = a.company_id
     WHERE a.company_id = $1 AND a.customer_id = $2
     ORDER BY a.achieved_at DESC
     LIMIT 20`,
    [companyId, validCustomerId]
  );

  const dayRes = await dbPool.query(
    `SELECT business_date::text AS business_date, qualifying_spend, is_qualified, cycle_id, triggering_invoice_id
     FROM loyalty_streak_day_logs
     WHERE company_id = $1 AND customer_id = $2
     ORDER BY business_date DESC
     LIMIT 30`,
    [companyId, validCustomerId]
  );

  const active = activeCycleRes.rows[0] || null;
  const recordedCount = achRes.rows.filter((r) => r.status === 'RECORDED').length;
  const todayLog = dayRes.rows.find((d) => d.business_date === todayBusinessDate) || null;

  let activeCyclePayload = null;
  if (active) {
    const lastDateStr = active.last_qualifying_date_str || active.last_qualifying_date;
    const gapToToday = lastDateStr ? calendarDayDiff(lastDateStr, todayBusinessDate) : 0;
    const graceUsed = Number(active.grace_days_used || 0);
    const neverResets = active.missed_day_policy === 'NEVER_RESET';
    const maxNextGap = (active.missed_day_policy === 'GRACE_1_DAY' && graceUsed === 0) ? 2 : 1;
    const isExpired = !neverResets && gapToToday !== null && gapToToday > maxNextGap;
    const inGraceWindow = !neverResets && active.missed_day_policy === 'GRACE_1_DAY' && graceUsed === 0 && gapToToday === 2;
    const effectiveCompletedDays = isExpired ? 0 : Number(active.completed_days);
    const requiredDays = Number(active.required_streak_days);

    activeCyclePayload = {
      id: active.id,
      program_id: active.program_id,
      program_version_id: active.program_version_id,
      program_name: active.program_name,
      version_number: Number(active.version_number),
      completed_days: Number(active.completed_days),
      effective_completed_days: effectiveCompletedDays,
      required_streak_days: requiredDays,
      remaining_days: Math.max(0, requiredDays - effectiveCompletedDays),
      min_qualifying_spend: String(active.min_qualifying_spend),
      spend_evaluation_basis: active.spend_evaluation_basis,
      missed_day_policy: active.missed_day_policy,
      grace_days_used: graceUsed,
      in_grace_window: inGraceWindow,
      is_expired: isExpired,
      is_repeatable: Boolean(active.is_repeatable),
      reward_type: active.reward_type,
      reward_preview: buildRewardSnapshot(active),
      started_at_date: active.started_at_date_str || active.started_at_date,
      last_qualifying_date: lastDateStr,
      status: active.status
    };
  }

  return {
    customer_id: validCustomerId,
    loyalty_consent: Boolean(customer.loyalty_consent),
    is_active: Boolean(customer.is_active),
    today_business_date: todayBusinessDate,
    today_qualifying_spend: todayLog ? String(todayLog.qualifying_spend) : '0.00',
    today_is_qualified: Boolean(todayLog?.is_qualified),
    active_cycle: activeCyclePayload,
    recorded_achievements_count: recordedCount,
    cycle_history: cycleHistRes.rows,
    achievements: achRes.rows.map((a) => ({
      ...a,
      reward_effective_status: a.reward_id
        ? computeEffectiveRewardStatus({ status: a.reward_status, expires_at: a.reward_expires_at })
        : null
    })),
    recent_day_logs: dayRes.rows
  };
}

module.exports = {
  LoyaltyStreakError,
  MAX_RECOVERY_ATTEMPTS,
  calendarDayDiff,
  resolveActiveStreakVersionTx,
  recordStreakForSettledInvoiceTx,
  recordGroupStreakForParticipantTx,
  reconcileStreakForInvoiceTx,
  preserveAndProcessGatewayLoyaltyTx,
  processPendingLoyaltyRecoveries,
  listLoyaltyRecoveries,
  runLoyaltyRecoveryWorkerTick,
  startLoyaltyRecoveryWorker,
  stopLoyaltyRecoveryWorker,
  getCustomerStreakStatus
};
