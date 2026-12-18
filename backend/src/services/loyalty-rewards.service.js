/**
 * HealthyCafe Cloud POS — Customizable Reward Management & Automatic Issuance Service (Feature 07)
 *
 * Converts completed RECORDED streak achievements into durable, immutable customer rewards:
 * - FREE_PRODUCT (checks active tenant product; blocks cleanly if inactive without substitution)
 * - PERCENT_DISCOUNT / FIXED_DISCOUNT (validity starts at successful issuance; never extends on restore)
 * - BONUS_POINTS (atomically credits loyalty_point_transactions; reverses & reinstates cleanly)
 *
 * Does NOT implement POS redemption, invoice discount application, inventory deduction, or KOTs.
 */

const { pool } = require('../config/database');
const logger = require('../utils/logger');
const { recordAuditEventTx } = require('./audit.service');
const {
  getOrCreateLoyaltyAccountForUpdateTx,
  appendLedgerEntryTx
} = require('./loyalty-points.service');
const { enqueueWhatsappAutomationEventTx } = require('./whatsapp-automation.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ISSUANCE_QUEUE_ATTEMPTS = 10;

class LoyaltyRewardError extends Error {
  constructor(message, code = 'LOYALTY_REWARD_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'LoyaltyRewardError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new LoyaltyRewardError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

/**
 * Computes effective reward status dynamically at read/check time so expired rewards
 * never depend on a background scheduler to be excluded from available counts.
 */
function computeEffectiveRewardStatus(row, nowMs = Date.now()) {
  if (!row) return 'PENDING';
  if (row.status === 'AVAILABLE' && row.expires_at) {
    const expMs = new Date(row.expires_at).getTime();
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      return 'EXPIRED';
    }
  }
  return row.status;
}

function maskPhone(phoneE164) {
  if (!phoneE164 || typeof phoneE164 !== 'string') return '';
  const len = phoneE164.length;
  if (len <= 4) return '****';
  return `${phoneE164.slice(0, Math.min(3, len - 4))}****${phoneE164.slice(-4)}`;
}

async function appendRewardEventTx(client, {
  companyId,
  rewardId,
  achievementId,
  customerId,
  eventType,
  reason = null,
  actorType = 'SYSTEM',
  actorUserId = null,
  metadata = {}
}) {
  await client.query(
    `INSERT INTO loyalty_reward_events (
       company_id, reward_id, achievement_id, customer_id,
       event_type, reason, actor_type, actor_user_id, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      companyId,
      rewardId,
      achievementId,
      customerId,
      eventType,
      reason ? String(reason).slice(0, 300) : null,
      actorType,
      actorUserId || null,
      JSON.stringify(metadata || {})
    ]
  );
}

/**
 * Enqueues a durable issuance recovery record inside the caller's transaction if
 * synchronous issuance encounters a transient failure.
 */
async function enqueueRewardIssuanceTx(client, {
  companyId,
  achievementId,
  customerId,
  status = 'PENDING',
  errorCode = null
}) {
  const idemKey = `REWARD_ISSUE:${achievementId}`;
  await client.query(
    `INSERT INTO loyalty_reward_issuance_queue (
       company_id, achievement_id, customer_id, status, attempt_count, error_code, idempotency_key
     ) VALUES ($1, $2, $3, $4, 0, $5, $6)
     ON CONFLICT (company_id, achievement_id) DO UPDATE
     SET status = EXCLUDED.status,
         error_code = EXCLUDED.error_code,
         updated_at = clock_timestamp()`,
    [companyId, achievementId, customerId, status, errorCode ? String(errorCode).slice(0, 60) : null, idemKey]
  );
}

/**
 * Atomically converts a RECORDED streak achievement into a durable customer reward
 * using the achievement's original immutable program_version_id configuration.
 * Idempotent per (company_id, achievement_id).
 */
async function issueRewardForAchievementTx(client, {
  companyId,
  achievementId,
  actorType = 'SYSTEM',
  actorUserId = null
}) {
  const achRes = await client.query(
    `SELECT a.id, a.company_id, a.customer_id, a.cycle_id, a.program_id, a.program_version_id,
            a.achieved_business_date, a.achieved_at, a.status AS achievement_status,
            v.program_name, v.version_number, v.reward_type, v.reward_product_id,
            v.reward_quantity, v.reward_discount_percent, v.reward_discount_amount,
            v.reward_bonus_points, v.reward_validity_days,
            p.name AS product_name, p.is_active AS product_is_active, p.company_id AS product_company_id
     FROM loyalty_streak_achievements a
     JOIN loyalty_program_versions v
       ON v.id = a.program_version_id AND v.company_id = a.company_id
     LEFT JOIN products p
       ON p.id = v.reward_product_id AND p.company_id = a.company_id
     WHERE a.id = $1 AND a.company_id = $2
     FOR UPDATE OF a`,
    [achievementId, companyId]
  );

  if (achRes.rows.length === 0) {
    throw new LoyaltyRewardError('Streak achievement not found.', 'ACHIEVEMENT_NOT_FOUND', 404);
  }
  const ach = achRes.rows[0];

  if (ach.achievement_status !== 'RECORDED') {
    return {
      skipped: true,
      reason: 'ACHIEVEMENT_NOT_RECORDED',
      achievementId: ach.id
    };
  }

  // Ensure reward record exists (1:1 durable mapping per achievement)
  const insRes = await client.query(
    `INSERT INTO loyalty_customer_rewards (
       company_id, customer_id, achievement_id, cycle_id, program_id, program_version_id,
       reward_type, reward_product_id, reward_product_name_snapshot, reward_quantity,
       reward_discount_percent, reward_discount_amount, reward_bonus_points,
       currency_code, reward_validity_days, achievement_completed_at, status
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, $12, $13,
       'INR', $14, $15, 'PENDING'
     )
     ON CONFLICT (company_id, achievement_id) DO NOTHING
     RETURNING id`,
    [
      companyId,
      ach.customer_id,
      ach.id,
      ach.cycle_id,
      ach.program_id,
      ach.program_version_id,
      ach.reward_type,
      ach.reward_product_id || null,
      ach.product_name || null,
      Number(ach.reward_quantity || 1),
      ach.reward_discount_percent !== null && ach.reward_discount_percent !== undefined ? ach.reward_discount_percent : null,
      ach.reward_discount_amount !== null && ach.reward_discount_amount !== undefined ? ach.reward_discount_amount : null,
      ach.reward_bonus_points !== null && ach.reward_bonus_points !== undefined ? Number(ach.reward_bonus_points) : null,
      Number(ach.reward_validity_days || 30),
      ach.achieved_at
    ]
  );

  const rewRes = await client.query(
    `SELECT * FROM loyalty_customer_rewards WHERE company_id = $1 AND achievement_id = $2 FOR UPDATE`,
    [companyId, ach.id]
  );
  const reward = rewRes.rows[0];

  if (insRes.rows.length > 0) {
    await appendRewardEventTx(client, {
      companyId,
      rewardId: reward.id,
      achievementId: ach.id,
      customerId: ach.customer_id,
      eventType: 'ISSUANCE_REQUESTED',
      reason: `Streak completed (${ach.program_name} v${ach.version_number})`,
      actorType,
      actorUserId
    });
  }

  // Already issued or fulfilled -> idempotent return
  if (reward.status === 'AVAILABLE' || reward.status === 'FULFILLED') {
    await client.query(
      `UPDATE loyalty_reward_issuance_queue
       SET status = 'COMPLETED', processed_at = COALESCE(processed_at, clock_timestamp()), updated_at = clock_timestamp()
       WHERE company_id = $1 AND achievement_id = $2 AND status IN ('PENDING', 'FAILED_RETRYABLE')`,
      [companyId, ach.id]
    );
    return {
      idempotentHit: true,
      rewardId: reward.id,
      status: reward.status,
      effectiveStatus: computeEffectiveRewardStatus(reward)
    };
  }

  // 1. BONUS_POINTS fulfillment (atomic ledger credit; no expiry)
  if (reward.reward_type === 'BONUS_POINTS') {
    const bonusPoints = Number(reward.reward_bonus_points || 0);
    if (bonusPoints <= 0) {
      throw new LoyaltyRewardError('Configured bonus points must be positive.', 'INVALID_REWARD_CONFIG', 400);
    }

    const accountRow = await getOrCreateLoyaltyAccountForUpdateTx(client, companyId, ach.customer_id);
    const nextSeq = Number(reward.bonus_transition_seq || 0) + 1;
    const isReinstatement = nextSeq > 1;
    const txType = isReinstatement ? 'STREAK_REWARD_BONUS_REINSTATEMENT' : 'STREAK_REWARD_BONUS';
    const idemKey = `STREAK_BONUS:${reward.id}:${nextSeq}`;

    const ledgerRes = await appendLedgerEntryTx(client, {
      companyId,
      accountRow,
      customerId: ach.customer_id,
      programId: reward.program_id,
      programVersionId: reward.program_version_id,
      achievementId: ach.id,
      transactionType: txType,
      pointsDelta: bonusPoints,
      eligibleAmount: '0.00',
      idempotencyKey: idemKey,
      reason: `${ach.program_name} v${ach.version_number} streak bonus (${bonusPoints} pts)`,
      metadata: {
        rewardId: reward.id,
        achievementId: ach.id,
        transitionSeq: nextSeq
      },
      userId: actorUserId
    });

    const updRes = await client.query(
      `UPDATE loyalty_customer_rewards
       SET status = 'FULFILLED',
           issued_at = COALESCE(issued_at, clock_timestamp()),
           expires_at = NULL,
           blocked_reason = NULL,
           revoked_reason = NULL,
           revoked_at = NULL,
           bonus_transition_seq = $1,
           updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3
       RETURNING *`,
      [nextSeq, reward.id, companyId]
    );

    await appendRewardEventTx(client, {
      companyId,
      rewardId: reward.id,
      achievementId: ach.id,
      customerId: ach.customer_id,
      eventType: 'BONUS_POINTS_CREDITED',
      reason: `Credited ${bonusPoints} bonus points`,
      actorType,
      actorUserId,
      metadata: {
        transactionId: ledgerRes?.transactionId || null,
        pointsDelta: bonusPoints,
        balanceAfter: ledgerRes?.balanceAfter ?? null
      }
    });

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'LOYALTY_REWARD_BONUS_CREDITED',
      entityType: 'LOYALTY_REWARD',
      entityId: reward.id,
      newValues: {
        customer_id: ach.customer_id,
        achievement_id: ach.id,
        program_version_id: ach.program_version_id,
        bonus_points: bonusPoints,
        balance_after: ledgerRes?.balanceAfter ?? null
      }
    });

    await client.query(
      `UPDATE loyalty_reward_issuance_queue
       SET status = 'COMPLETED', processed_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE company_id = $1 AND achievement_id = $2`,
      [companyId, ach.id]
    );

    await enqueueWhatsappAutomationEventTx(client, {
      companyId,
      customerId: ach.customer_id,
      eventType: 'REWARD_UNLOCKED',
      sourceEventRef: String(ach.cycle_id),
      sourceEntityId: reward.id,
      idempotencyKey: `REWARD_UNLOCKED:${reward.id}`,
      variables: {
        reward_name: `${bonusPoints} Bonus Points`,
        points_earned: String(bonusPoints),
        points_balance: ledgerRes?.balanceAfter !== undefined && ledgerRes?.balanceAfter !== null ? String(ledgerRes.balanceAfter) : ''
      }
    });

    return {
      issued: true,
      rewardId: reward.id,
      status: updRes.rows[0].status,
      effectiveStatus: 'FULFILLED',
      bonusPointsCredited: bonusPoints
    };
  }

  // 2. FREE_PRODUCT validation: product must exist in tenant and be active
  if (reward.reward_type === 'FREE_PRODUCT') {
    if (!reward.reward_product_id || !ach.product_company_id || !ach.product_is_active) {
      const reasonMsg = !reward.reward_product_id || !ach.product_company_id
        ? 'Configured reward product is unavailable in this company.'
        : `Reward product "${ach.product_name || 'Item'}" is currently inactive.`;

      await client.query(
        `UPDATE loyalty_customer_rewards
         SET status = 'BLOCKED',
             blocked_reason = $1,
             revoked_reason = NULL,
             revoked_at = NULL,
             updated_at = clock_timestamp()
         WHERE id = $2 AND company_id = $3`,
        [reasonMsg.slice(0, 300), reward.id, companyId]
      );

      await appendRewardEventTx(client, {
        companyId,
        rewardId: reward.id,
        achievementId: ach.id,
        customerId: ach.customer_id,
        eventType: 'ISSUANCE_BLOCKED',
        reason: reasonMsg,
        actorType,
        actorUserId,
        metadata: { productId: reward.reward_product_id }
      });

      await recordAuditEventTx(client, {
        companyId,
        userId: actorUserId,
        action: 'LOYALTY_REWARD_BLOCKED',
        entityType: 'LOYALTY_REWARD',
        entityId: reward.id,
        newValues: {
          customer_id: ach.customer_id,
          achievement_id: ach.id,
          reward_product_id: reward.reward_product_id,
          reason: reasonMsg
        }
      });

      return {
        issued: false,
        blocked: true,
        rewardId: reward.id,
        status: 'BLOCKED',
        effectiveStatus: 'BLOCKED',
        blockedReason: reasonMsg
      };
    }
  }

  // 3. Issue FREE_PRODUCT / PERCENT_DISCOUNT / FIXED_DISCOUNT
  // Validity uses elapsed 24-hour periods starting from successful issuance;
  // if previously issued & restored, keep original issued_at & expires_at untouched.
  const validityDays = Number(reward.reward_validity_days || 30);
  const updRes = await client.query(
    `UPDATE loyalty_customer_rewards
     SET status = 'AVAILABLE',
         issued_at = COALESCE(issued_at, clock_timestamp()),
         expires_at = COALESCE(expires_at, clock_timestamp() + make_interval(days => $1)),
         blocked_reason = NULL,
         revoked_reason = NULL,
         revoked_at = NULL,
         updated_at = clock_timestamp()
     WHERE id = $2 AND company_id = $3
     RETURNING *`,
    [validityDays, reward.id, companyId]
  );
  const updatedReward = updRes.rows[0];

  await appendRewardEventTx(client, {
    companyId,
    rewardId: reward.id,
    achievementId: ach.id,
    customerId: ach.customer_id,
    eventType: 'ISSUED',
    reason: `Reward issued under ${ach.program_name} v${ach.version_number}`,
    actorType,
    actorUserId,
    metadata: {
      rewardType: updatedReward.reward_type,
      expiresAt: updatedReward.expires_at
    }
  });

  await recordAuditEventTx(client, {
    companyId,
    userId: actorUserId,
    action: 'LOYALTY_REWARD_ISSUED',
    entityType: 'LOYALTY_REWARD',
    entityId: reward.id,
    newValues: {
      customer_id: ach.customer_id,
      achievement_id: ach.id,
      program_version_id: ach.program_version_id,
      reward_type: updatedReward.reward_type,
      expires_at: updatedReward.expires_at
    }
  });

  await client.query(
    `UPDATE loyalty_reward_issuance_queue
     SET status = 'COMPLETED', processed_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE company_id = $1 AND achievement_id = $2`,
    [companyId, ach.id]
  );

  const unlockedDisplayName = updatedReward.reward_type === 'FREE_PRODUCT'
    ? (Number(updatedReward.reward_quantity || 1) > 1
      ? `Free ${Number(updatedReward.reward_quantity)} x ${updatedReward.reward_product_name_snapshot || 'Item'}`
      : `Free ${updatedReward.reward_product_name_snapshot || 'Item'}`)
    : updatedReward.reward_type === 'PERCENT_DISCOUNT'
      ? `${Number(updatedReward.reward_discount_percent || 0)}% Off`
      : updatedReward.reward_type === 'FIXED_DISCOUNT'
        ? `₹${Number(updatedReward.reward_discount_amount || 0).toFixed(2)} Off`
        : 'Loyalty Reward';

  await enqueueWhatsappAutomationEventTx(client, {
    companyId,
    customerId: ach.customer_id,
    eventType: 'REWARD_UNLOCKED',
    sourceEventRef: String(ach.cycle_id),
    sourceEntityId: updatedReward.id,
    idempotencyKey: `REWARD_UNLOCKED:${updatedReward.id}`,
    variables: {
      reward_name: unlockedDisplayName,
      reward_expiry: updatedReward.expires_at ? new Date(updatedReward.expires_at).toISOString().slice(0, 10) : ''
    }
  });

  return {
    issued: true,
    rewardId: updatedReward.id,
    status: updatedReward.status,
    effectiveStatus: computeEffectiveRewardStatus(updatedReward),
    expiresAt: updatedReward.expires_at
  };
}

/**
 * Reconciles customer rewards when an achievement transitions between RECORDED and REVOKED
 * across refunds, credit notes, soft-deletions, voids, paid parcel cancellations, and restorations.
 */
async function reconcileRewardForAchievementTx(client, {
  companyId,
  achievementId,
  targetStatus,
  reason = null,
  actorType = 'SYSTEM',
  actorUserId = null
}) {
  if (targetStatus === 'REVOKED') {
    await client.query(
      `UPDATE loyalty_reward_issuance_queue
       SET status = 'CANCELLED', updated_at = clock_timestamp()
       WHERE company_id = $1 AND achievement_id = $2 AND status IN ('PENDING', 'FAILED_RETRYABLE')`,
      [companyId, achievementId]
    );

    const rewRes = await client.query(
      `SELECT * FROM loyalty_customer_rewards WHERE company_id = $1 AND achievement_id = $2 FOR UPDATE`,
      [companyId, achievementId]
    );
    if (rewRes.rows.length === 0) return null;
    const reward = rewRes.rows[0];
    if (reward.status === 'REVOKED') {
      return { idempotentHit: true, rewardId: reward.id, status: 'REVOKED' };
    }

    if (reward.status === 'REDEEMED') {
      const recReason = reason
        ? `Achievement revoked after redemption: ${String(reason).slice(0, 220)}`
        : 'Underlying streak achievement revoked after reward was already redeemed';

      await client.query(
        `UPDATE loyalty_reward_redemptions
         SET status = 'RECONCILIATION_REQUIRED',
             reconciliation_reason = $1,
             updated_at = clock_timestamp()
         WHERE company_id = $2 AND reward_id = $3 AND status = 'REDEEMED'`,
        [recReason.slice(0, 300), companyId, reward.id]
      );

      await appendRewardEventTx(client, {
        companyId,
        rewardId: reward.id,
        achievementId,
        customerId: reward.customer_id,
        eventType: 'REDEMPTION_RECONCILIATION_REQUIRED',
        reason: recReason,
        actorType,
        actorUserId
      });

      await recordAuditEventTx(client, {
        companyId,
        userId: actorUserId,
        action: 'LOYALTY_REWARD_RECONCILIATION_REQUIRED',
        entityType: 'LOYALTY_REWARD',
        entityId: reward.id,
        newValues: {
          customer_id: reward.customer_id,
          achievement_id: achievementId,
          redeemed_invoice_id: reward.redeemed_invoice_id || null,
          reason: recReason
        }
      });

      return { rewardId: reward.id, status: 'REDEEMED', reconciliationRequired: true };
    }

    if (reward.status === 'RESERVED') {
      await client.query(
        `UPDATE loyalty_reward_redemptions
         SET status = 'RELEASED',
             released_at = clock_timestamp(),
             reversal_reason = 'Underlying streak achievement revoked',
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND reward_id = $2 AND status = 'RESERVED'`,
        [companyId, reward.id]
      );
      await appendRewardEventTx(client, {
        companyId,
        rewardId: reward.id,
        achievementId,
        customerId: reward.customer_id,
        eventType: 'RESERVATION_RELEASED',
        reason: 'Reservation released because underlying achievement was revoked',
        actorType,
        actorUserId
      });
    }

    let nextSeq = Number(reward.bonus_transition_seq || 0);
    if (reward.reward_type === 'BONUS_POINTS' && reward.status === 'FULFILLED') {
      const bonusPoints = Number(reward.reward_bonus_points || 0);
      if (bonusPoints > 0) {
        const accountRow = await getOrCreateLoyaltyAccountForUpdateTx(client, companyId, reward.customer_id);
        nextSeq += 1;
        const revIdemKey = `STREAK_BONUS_REV:${reward.id}:${nextSeq}`;
        const revLedger = await appendLedgerEntryTx(client, {
          companyId,
          accountRow,
          customerId: reward.customer_id,
          programId: reward.program_id,
          programVersionId: reward.program_version_id,
          achievementId,
          transactionType: 'STREAK_REWARD_BONUS_REVERSAL',
          pointsDelta: -bonusPoints,
          eligibleAmount: '0.00',
          idempotencyKey: revIdemKey,
          reason: reason ? String(reason).slice(0, 300) : 'Streak achievement revoked',
          metadata: {
            rewardId: reward.id,
            achievementId,
            transitionSeq: nextSeq
          },
          userId: actorUserId
        });

        await appendRewardEventTx(client, {
          companyId,
          rewardId: reward.id,
          achievementId,
          customerId: reward.customer_id,
          eventType: 'BONUS_POINTS_REVERSED',
          reason: reason || 'Streak achievement revoked',
          actorType,
          actorUserId,
          metadata: {
            transactionId: revLedger?.transactionId || null,
            pointsDelta: -bonusPoints,
            balanceAfter: revLedger?.balanceAfter ?? null
          }
        });
      }
    }

    const cleanReason = reason ? String(reason).slice(0, 300) : 'Streak achievement revoked';
    await client.query(
      `UPDATE loyalty_customer_rewards
       SET status = 'REVOKED',
           revoked_at = clock_timestamp(),
           revoked_reason = $1,
           bonus_transition_seq = $2,
           updated_at = clock_timestamp()
       WHERE id = $3 AND company_id = $4`,
      [cleanReason, nextSeq, reward.id, companyId]
    );

    await appendRewardEventTx(client, {
      companyId,
      rewardId: reward.id,
      achievementId,
      customerId: reward.customer_id,
      eventType: 'REVOKED',
      reason: cleanReason,
      actorType,
      actorUserId
    });

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'LOYALTY_REWARD_REVOKED',
      entityType: 'LOYALTY_REWARD',
      entityId: reward.id,
      newValues: {
        customer_id: reward.customer_id,
        achievement_id: achievementId,
        reason: cleanReason
      }
    });

    return { rewardId: reward.id, status: 'REVOKED' };
  }

  if (targetStatus === 'RECORDED') {
    const rewRes = await client.query(
      `SELECT * FROM loyalty_customer_rewards WHERE company_id = $1 AND achievement_id = $2 FOR UPDATE`,
      [companyId, achievementId]
    );

    if (rewRes.rows.length === 0) {
      return issueRewardForAchievementTx(client, {
        companyId,
        achievementId,
        actorType,
        actorUserId
      });
    }

    const reward = rewRes.rows[0];
    if (reward.status !== 'REVOKED') {
      return { idempotentHit: true, rewardId: reward.id, status: reward.status };
    }

    const cleanReason = reason ? String(reason).slice(0, 300) : 'Streak achievement restored';
    await appendRewardEventTx(client, {
      companyId,
      rewardId: reward.id,
      achievementId,
      customerId: reward.customer_id,
      eventType: 'RESTORED',
      reason: cleanReason,
      actorType,
      actorUserId
    });

    // For previously issued product/discount rewards, preserve original issued_at & expires_at untouched!
    if (reward.reward_type !== 'BONUS_POINTS' && reward.issued_at !== null) {
      const updRes = await client.query(
        `UPDATE loyalty_customer_rewards
         SET status = 'AVAILABLE',
             revoked_at = NULL,
             revoked_reason = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2
         RETURNING *`,
        [reward.id, companyId]
      );

      await recordAuditEventTx(client, {
        companyId,
        userId: actorUserId,
        action: 'LOYALTY_REWARD_RESTORED',
        entityType: 'LOYALTY_REWARD',
        entityId: reward.id,
        newValues: {
          customer_id: reward.customer_id,
          achievement_id: achievementId,
          expires_at: updRes.rows[0].expires_at
        }
      });

      return {
        rewardId: reward.id,
        status: 'AVAILABLE',
        effectiveStatus: computeEffectiveRewardStatus(updRes.rows[0]),
        expiresAt: updRes.rows[0].expires_at
      };
    }

    // Never-issued (BLOCKED/PENDING) or BONUS_POINTS -> run issuance/reinstatement cleanly
    return issueRewardForAchievementTx(client, {
      companyId,
      achievementId,
      actorType,
      actorUserId
    });
  }

  return null;
}

/**
 * Authorized manual retry for a BLOCKED or PENDING reward.
 * Revalidates achievement status, tenant ownership, and original product availability.
 */
async function retryRewardIssuance(companyId, rewardId, userId, dbPool = pool) {
  const validRewardId = validateUuid(rewardId, 'Reward ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const rewRes = await client.query(
      `SELECT id, achievement_id, status FROM loyalty_customer_rewards
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [validRewardId, companyId]
    );
    if (rewRes.rows.length === 0) {
      throw new LoyaltyRewardError('Reward not found.', 'REWARD_NOT_FOUND', 404);
    }
    const reward = rewRes.rows[0];
    if (reward.status === 'REVOKED') {
      throw new LoyaltyRewardError('Cannot retry a revoked reward whose achievement is invalid.', 'REWARD_REVOKED', 409);
    }
    if (reward.status === 'AVAILABLE' || reward.status === 'FULFILLED') {
      throw new LoyaltyRewardError('Reward has already been issued.', 'REWARD_ALREADY_ISSUED', 409);
    }

    const result = await issueRewardForAchievementTx(client, {
      companyId,
      achievementId: reward.achievement_id,
      actorType: 'ADMIN',
      actorUserId: userId
    });

    await client.query('COMMIT');
    return getCustomerRewardDetail(companyId, null, validRewardId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Authorized manual recovery for a FAILED_PERMANENT or FAILED_RETRYABLE issuance queue entry.
 * Revalidates tenant ownership, achievement RECORDED status, and original product eligibility.
 */
async function retryQueueEntry(companyId, queueId, userId, dbPool = pool) {
  const validQueueId = validateUuid(queueId, 'Queue ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const qRes = await client.query(
      `SELECT id, achievement_id, status
       FROM loyalty_reward_issuance_queue
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [validQueueId, companyId]
    );
    if (qRes.rows.length === 0) {
      throw new LoyaltyRewardError('Reward issuance queue entry not found.', 'QUEUE_ENTRY_NOT_FOUND', 404);
    }
    const qRow = qRes.rows[0];
    if (qRow.status === 'COMPLETED') {
      throw new LoyaltyRewardError('Queue entry has already completed.', 'QUEUE_ALREADY_COMPLETED', 409);
    }
    if (qRow.status === 'CANCELLED') {
      throw new LoyaltyRewardError('Cancelled queue entry cannot be retried.', 'QUEUE_CANCELLED', 409);
    }

    const issueRes = await issueRewardForAchievementTx(client, {
      companyId,
      achievementId: qRow.achievement_id,
      actorType: 'ADMIN',
      actorUserId: userId
    });

    if (issueRes?.skipped && issueRes.reason === 'ACHIEVEMENT_NOT_RECORDED') {
      await client.query(
        `UPDATE loyalty_reward_issuance_queue
         SET status = 'CANCELLED', updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [validQueueId, companyId]
      );
      await client.query('COMMIT');
      throw new LoyaltyRewardError('Achievement is no longer RECORDED; queue entry cancelled.', 'ACHIEVEMENT_NOT_RECORDED', 409);
    }

    if (!issueRes?.blocked) {
      await client.query(
        `UPDATE loyalty_reward_issuance_queue
         SET status = 'COMPLETED',
             attempt_count = attempt_count + 1,
             error_code = NULL,
             next_retry_at = NULL,
             processed_at = clock_timestamp(),
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [validQueueId, companyId]
      );
    }

    await client.query('COMMIT');
    return getCustomerRewardDetail(companyId, null, issueRes.rewardId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Processes durable reward issuance queue rows (and discovers any unissued RECORDED achievements
 * from pre-046 backfill or transient failures) idempotently under SKIP LOCKED.
 */
async function processPendingRewardIssuanceQueue(companyId = null, dbPool = pool, { ignoreBackoff = true } = {}) {
  const client = await dbPool.connect();
  const results = [];
  try {
    await client.query('BEGIN');

    // Backfill discovery: enqueue any RECORDED achievements that have no reward record yet
    const params = [];
    let companyFilter = '';
    if (companyId) {
      params.push(companyId);
      companyFilter = `AND a.company_id = $1`;
    }

    await client.query(
      `INSERT INTO loyalty_reward_issuance_queue (
         company_id, achievement_id, customer_id, status, attempt_count, idempotency_key
       )
       SELECT a.company_id, a.id, a.customer_id, 'PENDING', 0, 'REWARD_ISSUE:' || a.id::text
       FROM loyalty_streak_achievements a
       LEFT JOIN loyalty_customer_rewards r
         ON r.company_id = a.company_id AND r.achievement_id = a.id
       WHERE a.status = 'RECORDED'
         AND r.id IS NULL
         ${companyFilter}
       ON CONFLICT (company_id, achievement_id) DO NOTHING`,
      params
    );

    const qParams = [];
    let qCompanyClause = '';
    if (companyId) {
      qParams.push(companyId);
      qCompanyClause = `AND company_id = $1`;
    }
    const backoffClause = ignoreBackoff ? '' : 'AND (next_retry_at IS NULL OR next_retry_at <= clock_timestamp())';

    const queueRes = await client.query(
      `SELECT *
       FROM loyalty_reward_issuance_queue
       WHERE status IN ('PENDING', 'FAILED_RETRYABLE')
         AND attempt_count < ${MAX_ISSUANCE_QUEUE_ATTEMPTS}
         ${qCompanyClause}
         ${backoffClause}
       ORDER BY created_at ASC
       LIMIT 50
       FOR UPDATE SKIP LOCKED`,
      qParams
    );

    for (const item of queueRes.rows) {
      try {
        await client.query('SAVEPOINT sp_reward_queue_item');
        const res = await issueRewardForAchievementTx(client, {
          companyId: item.company_id,
          achievementId: item.achievement_id,
          actorType: 'RECOVERY_WORKER',
          actorUserId: null
        });
        await client.query('RELEASE SAVEPOINT sp_reward_queue_item');

        await client.query(
          `UPDATE loyalty_reward_issuance_queue
           SET status = 'COMPLETED', attempt_count = attempt_count + 1,
               error_code = NULL, next_retry_at = NULL, processed_at = clock_timestamp(), updated_at = clock_timestamp()
           WHERE id = $1`,
          [item.id]
        );
        results.push({ achievementId: item.achievement_id, status: res?.status || 'COMPLETED' });
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_reward_queue_item').catch(() => {});
        const nextAttempt = Number(item.attempt_count || 0) + 1;
        const exhausted = nextAttempt >= MAX_ISSUANCE_QUEUE_ATTEMPTS;
        const nextStatus = exhausted ? 'FAILED_PERMANENT' : 'FAILED_RETRYABLE';
        const backoffSecs = Math.min(3600, Math.pow(2, nextAttempt) * 15);
        await client.query(
          `UPDATE loyalty_reward_issuance_queue
           SET status = $1,
               attempt_count = $2,
               next_retry_at = CASE WHEN $1 = 'FAILED_RETRYABLE' THEN clock_timestamp() + make_interval(secs => $3) ELSE NULL END,
               error_code = $4,
               updated_at = clock_timestamp()
           WHERE id = $5`,
          [nextStatus, nextAttempt, backoffSecs, String(err.code || 'ISSUANCE_ERROR').slice(0, 60), item.id]
        );
        logger.warn('Reward issuance recovery retry deferred', {
          achievementId: item.achievement_id,
          companyId: item.company_id,
          attempt: nextAttempt,
          status: nextStatus
        });
        results.push({ achievementId: item.achievement_id, status: nextStatus });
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

function formatRewardRow(row) {
  const effectiveStatus = computeEffectiveRewardStatus(row);
  return {
    id: row.id,
    company_id: row.company_id,
    customer_id: row.customer_id,
    customer_name: row.customer_name || null,
    customer_phone_masked: row.customer_phone ? maskPhone(row.customer_phone) : null,
    achievement_id: row.achievement_id,
    cycle_id: row.cycle_id,
    program_id: row.program_id,
    program_version_id: row.program_version_id,
    program_name: row.program_name || null,
    version_number: row.version_number !== undefined ? Number(row.version_number) : null,
    reward_type: row.reward_type,
    reward_product_id: row.reward_product_id || null,
    reward_product_name: row.reward_product_name_snapshot || null,
    reward_quantity: Number(row.reward_quantity || 1),
    reward_discount_percent: row.reward_discount_percent !== null && row.reward_discount_percent !== undefined
      ? String(row.reward_discount_percent)
      : null,
    reward_discount_amount: row.reward_discount_amount !== null && row.reward_discount_amount !== undefined
      ? String(row.reward_discount_amount)
      : null,
    reward_bonus_points: row.reward_bonus_points !== null && row.reward_bonus_points !== undefined
      ? Number(row.reward_bonus_points)
      : null,
    currency_code: row.currency_code || 'INR',
    reward_validity_days: Number(row.reward_validity_days || 30),
    achievement_completed_at: row.achievement_completed_at,
    issued_at: row.issued_at,
    expires_at: row.expires_at,
    status: row.status,
    effective_status: effectiveStatus,
    blocked_reason: row.blocked_reason || null,
    revoked_reason: row.revoked_reason || null,
    revoked_at: row.revoked_at || null,
    redeemed_at: row.redeemed_at || null,
    redeemed_invoice_id: row.redeemed_invoice_id || null,
    redeemed_invoice_number: row.redeemed_invoice_number || null,
    applied_benefit_amount: row.applied_benefit_amount !== null && row.applied_benefit_amount !== undefined
      ? String(row.applied_benefit_amount)
      : null,
    redemption_id: row.redemption_id || null,
    redemption_status: row.redemption_status || null,
    reconciliation_reason: row.reconciliation_reason || null,
    created_at: row.created_at
  };
}

/**
 * Lists paginated rewards for a single tenant customer with dynamic expiry evaluation.
 */
async function listCustomerRewards(companyId, customerId, query = {}, dbPool = pool) {
  const validCustomerId = validateUuid(customerId, 'Customer ID');
  const custCheck = await dbPool.query(
    `SELECT id FROM customers WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [validCustomerId, companyId]
  );
  if (custCheck.rows.length === 0) {
    throw new LoyaltyRewardError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
  }

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 15));
  const offset = (page - 1) * limit;
  const rawStatus = query.status ? String(query.status).trim().toUpperCase() : '';

  const statusCondition = buildEffectiveStatusSqlFilter(rawStatus);

  const countRes = await dbPool.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE r.status = 'AVAILABLE' AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp()))::int AS available_count
     FROM loyalty_customer_rewards r
     WHERE r.company_id = $1 AND r.customer_id = $2 ${statusCondition}`,
    [companyId, validCustomerId]
  );
  const total = countRes.rows[0]?.total || 0;

  const summaryCountRes = await dbPool.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'AVAILABLE' AND (expires_at IS NULL OR expires_at > clock_timestamp()))::int AS available_count
     FROM loyalty_customer_rewards
     WHERE company_id = $1 AND customer_id = $2`,
    [companyId, validCustomerId]
  );

  const rowsRes = await dbPool.query(
    `SELECT r.*, v.program_name, v.version_number,
            inv.invoice_number AS redeemed_invoice_number,
            red.applied_benefit_amount, red.status AS redemption_status, red.reconciliation_reason
     FROM loyalty_customer_rewards r
     JOIN loyalty_program_versions v ON v.id = r.program_version_id AND v.company_id = r.company_id
     LEFT JOIN invoices inv ON inv.id = r.redeemed_invoice_id AND inv.company_id = r.company_id
     LEFT JOIN LATERAL (
       SELECT id AS redemption_id, applied_benefit_amount, status, reconciliation_reason
       FROM loyalty_reward_redemptions
       WHERE company_id = r.company_id AND reward_id = r.id
       ORDER BY created_at DESC
       LIMIT 1
     ) red ON TRUE
     WHERE r.company_id = $1 AND r.customer_id = $2 ${statusCondition}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT $3 OFFSET $4`,
    [companyId, validCustomerId, limit, offset]
  );

  return {
    available_count: summaryCountRes.rows[0]?.available_count || 0,
    items: rowsRes.rows.map(formatRewardRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    }
  };
}

function buildEffectiveStatusSqlFilter(rawStatus) {
  switch (rawStatus) {
    case 'AVAILABLE':
      return "AND r.status = 'AVAILABLE' AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())";
    case 'EXPIRED':
      return "AND r.status = 'AVAILABLE' AND r.expires_at IS NOT NULL AND r.expires_at <= clock_timestamp()";
    case 'RESERVED':
      return "AND r.status = 'RESERVED'";
    case 'REDEEMED':
      return "AND r.status = 'REDEEMED'";
    case 'FULFILLED':
      return "AND r.status = 'FULFILLED'";
    case 'BLOCKED':
      return "AND r.status = 'BLOCKED'";
    case 'REVOKED':
      return "AND r.status = 'REVOKED'";
    case 'PENDING':
      return "AND r.status = 'PENDING'";
    default:
      return '';
  }
}

/**
 * Returns tenant-scoped reward details and immutable lifecycle events.
 */
async function getCustomerRewardDetail(companyId, customerId, rewardId, dbPool = pool) {
  const validRewardId = validateUuid(rewardId, 'Reward ID');
  const params = [validRewardId, companyId];
  let custClause = '';
  if (customerId) {
    params.push(validateUuid(customerId, 'Customer ID'));
    custClause = `AND r.customer_id = $3`;
  }

  const rewRes = await dbPool.query(
    `SELECT r.*, v.program_name, v.version_number, c.full_name AS customer_name, c.phone_e164 AS customer_phone
     FROM loyalty_customer_rewards r
     JOIN loyalty_program_versions v ON v.id = r.program_version_id AND v.company_id = r.company_id
     JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
     WHERE r.id = $1 AND r.company_id = $2 ${custClause}
     LIMIT 1`,
    params
  );

  if (rewRes.rows.length === 0) {
    throw new LoyaltyRewardError('Reward not found.', 'REWARD_NOT_FOUND', 404);
  }

  const eventsRes = await dbPool.query(
    `SELECT id, event_type, reason, actor_type, actor_user_id, metadata, created_at
     FROM loyalty_reward_events
     WHERE company_id = $1 AND reward_id = $2
     ORDER BY created_at ASC, id ASC`,
    [companyId, validRewardId]
  );

  return {
    ...formatRewardRow(rewRes.rows[0]),
    events: eventsRes.rows
  };
}

/**
 * Administrator overview of all tenant rewards with summary metrics, pagination, and status filter.
 */
async function listAdminLoyaltyRewards(companyId, query = {}, dbPool = pool) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
  const offset = (page - 1) * limit;
  const rawStatus = query.status ? String(query.status).trim().toUpperCase() : '';
  const statusCondition = buildEffectiveStatusSqlFilter(rawStatus);
  const rawSearch = query.search ? String(query.search).trim() : '';
  const hasSearch = rawSearch.length > 0;
  const searchPattern = `%${rawSearch}%`;

  const summaryRes = await dbPool.query(
    `SELECT
       COUNT(*)::int AS total_rewards,
       COUNT(*) FILTER (WHERE status = 'AVAILABLE' AND (expires_at IS NULL OR expires_at > clock_timestamp()))::int AS available_rewards,
       COUNT(*) FILTER (WHERE status = 'RESERVED')::int AS reserved_rewards,
       COUNT(*) FILTER (WHERE status = 'REDEEMED')::int AS redeemed_rewards,
       COUNT(*) FILTER (WHERE status = 'AVAILABLE' AND expires_at IS NOT NULL AND expires_at <= clock_timestamp())::int AS expired_rewards,
       COUNT(*) FILTER (WHERE status = 'FULFILLED')::int AS fulfilled_bonus_rewards,
       COUNT(*) FILTER (WHERE status = 'BLOCKED')::int AS blocked_rewards,
       COUNT(*) FILTER (WHERE status = 'REVOKED')::int AS revoked_rewards
     FROM loyalty_customer_rewards
     WHERE company_id = $1`,
    [companyId]
  );

  const countParams = hasSearch ? [companyId, searchPattern] : [companyId];
  const searchClause = hasSearch ? ` AND (c.full_name ILIKE $2 OR c.phone_e164 ILIKE $2)` : '';
  const countRes = await dbPool.query(
    `SELECT COUNT(*)::int AS total
     FROM loyalty_customer_rewards r
     JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
     WHERE r.company_id = $1 ${statusCondition}${searchClause}`,
    countParams
  );
  const total = countRes.rows[0]?.total || 0;

  const listParams = hasSearch ? [companyId, searchPattern, limit, offset] : [companyId, limit, offset];
  const limitParam = hasSearch ? '$3' : '$2';
  const offsetParam = hasSearch ? '$4' : '$3';

  const rowsRes = await dbPool.query(
    `SELECT r.*, v.program_name, v.version_number, c.full_name AS customer_name, c.phone_e164 AS customer_phone,
            inv.invoice_number AS redeemed_invoice_number,
            red.applied_benefit_amount, red.status AS redemption_status, red.reconciliation_reason
     FROM loyalty_customer_rewards r
     JOIN loyalty_program_versions v ON v.id = r.program_version_id AND v.company_id = r.company_id
     JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
     LEFT JOIN invoices inv ON inv.id = r.redeemed_invoice_id AND inv.company_id = r.company_id
     LEFT JOIN LATERAL (
       SELECT id AS redemption_id, applied_benefit_amount, status, reconciliation_reason
       FROM loyalty_reward_redemptions
       WHERE company_id = r.company_id AND reward_id = r.id
       ORDER BY created_at DESC
       LIMIT 1
     ) red ON TRUE
     WHERE r.company_id = $1 ${statusCondition}${searchClause}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams
  );

  const queueSummaryRes = await dbPool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_count,
       COUNT(*) FILTER (WHERE status = 'FAILED_RETRYABLE')::int AS failed_retryable_count,
       COUNT(*) FILTER (WHERE status = 'FAILED_PERMANENT')::int AS failed_permanent_count
     FROM loyalty_reward_issuance_queue
     WHERE company_id = $1`,
    [companyId]
  );

  const failedQueueRes = await dbPool.query(
    `SELECT q.id, q.achievement_id, q.customer_id, q.status, q.attempt_count, q.error_code,
            q.next_retry_at, q.created_at, q.updated_at,
            c.full_name AS customer_name, c.phone_e164 AS customer_phone,
            a.achieved_business_date, v.program_name, v.version_number, v.reward_type
     FROM loyalty_reward_issuance_queue q
     JOIN customers c ON c.id = q.customer_id AND c.company_id = q.company_id
     JOIN loyalty_streak_achievements a ON a.id = q.achievement_id AND a.company_id = q.company_id
     JOIN loyalty_program_versions v ON v.id = a.program_version_id AND v.company_id = a.company_id
     WHERE q.company_id = $1
       AND q.status IN ('FAILED_PERMANENT', 'FAILED_RETRYABLE')
     ORDER BY (q.status = 'FAILED_PERMANENT') DESC, q.updated_at DESC
     LIMIT 25`,
    [companyId]
  );

  return {
    summary: summaryRes.rows[0] || {
      total_rewards: 0,
      available_rewards: 0,
      expired_rewards: 0,
      fulfilled_bonus_rewards: 0,
      blocked_rewards: 0,
      revoked_rewards: 0
    },
    queue_summary: queueSummaryRes.rows[0] || {
      pending_count: 0,
      failed_retryable_count: 0,
      failed_permanent_count: 0
    },
    failed_queue_items: failedQueueRes.rows.map((q) => ({
      id: q.id,
      achievement_id: q.achievement_id,
      customer_id: q.customer_id,
      customer_name: q.customer_name || null,
      customer_phone_masked: q.customer_phone ? maskPhone(q.customer_phone) : null,
      achieved_business_date: q.achieved_business_date,
      program_name: q.program_name || null,
      version_number: q.version_number !== undefined ? Number(q.version_number) : null,
      reward_type: q.reward_type,
      status: q.status,
      attempt_count: Number(q.attempt_count || 0),
      error_code: q.error_code || null,
      next_retry_at: q.next_retry_at,
      created_at: q.created_at,
      updated_at: q.updated_at
    })),
    items: rowsRes.rows.map(formatRewardRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    }
  };
}

module.exports = {
  LoyaltyRewardError,
  computeEffectiveRewardStatus,
  issueRewardForAchievementTx,
  reconcileRewardForAchievementTx,
  enqueueRewardIssuanceTx,
  retryRewardIssuance,
  retryQueueEntry,
  processPendingRewardIssuanceQueue,
  listCustomerRewards,
  getCustomerRewardDetail,
  listAdminLoyaltyRewards
};
