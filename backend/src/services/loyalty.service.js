/**
 * HealthyCafe Cloud POS — Admin Loyalty Program Customization Service (Feature 04)
 *
 * Manages tenant-scoped loyalty program definitions, draft edits, immutable
 * version publication, global enable/disable state, and audit logging.
 * Does NOT calculate points, advance streaks, or issue/redeem rewards.
 */

const { pool } = require('../config/database');
const { recordAuditEvent, recordAuditEventTx } = require('./audit.service');
const { toPaise, fromPaise } = require('./report-calculations');
const { publishStaffDomainEvent } = require('./realtime-events.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_REGEX = /^[A-Z0-9_]{2,50}$/;

const ALLOWED_SPEND_BASIS = new Set(['PER_INVOICE', 'DAILY_CUMULATIVE']);
const ALLOWED_MISSED_DAY_POLICIES = new Set(['RESET_STREAK', 'GRACE_1_DAY', 'NEVER_RESET']);
const ALLOWED_REWARD_TYPES = new Set(['FREE_PRODUCT', 'PERCENT_DISCOUNT', 'FIXED_DISCOUNT', 'BONUS_POINTS']);
const ALLOWED_ROUNDING_MODES = new Set(['FLOOR', 'ROUND_HALF_UP', 'CEIL']);
const ALLOWED_METADATA_KEYS = new Set(['allowQrCheckinExtension', 'eligibleChannels', 'transitionNote']);

const ALLOWED_PROGRAM_PAYLOAD_KEYS = new Set([
  'companyId',
  'company_id',
  'code',
  'programName',
  'program_name',
  'name',
  'streakEnabled',
  'streak_enabled',
  'requiredStreakDays',
  'required_streak_days',
  'minQualifyingSpend',
  'min_qualifying_spend',
  'spendEvaluationBasis',
  'spend_evaluation_basis',
  'missedDayPolicy',
  'missed_day_policy',
  'isRepeatable',
  'is_repeatable',
  'rewardType',
  'reward_type',
  'rewardProductId',
  'reward_product_id',
  'rewardQuantity',
  'reward_quantity',
  'rewardDiscountPercent',
  'reward_discount_percent',
  'rewardDiscountAmount',
  'reward_discount_amount',
  'rewardBonusPoints',
  'reward_bonus_points',
  'rewardValidityDays',
  'reward_validity_days',
  'pointsEnabled',
  'points_enabled',
  'pointsSpendAmount',
  'points_spend_amount',
  'pointsEarnedPerUnit',
  'points_earned_per_unit',
  'pointsRoundingMode',
  'points_rounding_mode',
  'effectiveFrom',
  'effective_from',
  'ruleMetadata',
  'rule_metadata',
  'expectedUpdatedAt',
  'expected_updated_at',
  'updatedAt'
]);

class LoyaltyError extends Error {
  constructor(message, code = 'LOYALTY_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'LoyaltyError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'Program ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new LoyaltyError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

function parseStrictInteger(val, label, min, max) {
  if (typeof val === 'boolean' || val === null || val === undefined || val === '') {
    throw new LoyaltyError(`${label} must be an integer between ${min} and ${max}.`, 'INVALID_LOYALTY_CONFIG', 400);
  }
  const num = typeof val === 'number' ? val : (/^-?\d+$/.test(String(val).trim()) ? Number(String(val).trim()) : NaN);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new LoyaltyError(`${label} must be an integer between ${min} and ${max}.`, 'INVALID_LOYALTY_CONFIG', 400);
  }
  return num;
}

function parseNonNegativeDecimal(val, label, { allowZero = true, maxPaise = 999999999n } = {}) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    throw new LoyaltyError(`${label} must be a valid decimal amount.`, 'INVALID_LOYALTY_CONFIG', 400);
  }
  const str = String(val).trim();
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(str)) {
    throw new LoyaltyError(`${label} must be a valid numeric amount with up to 2 decimal places.`, 'INVALID_LOYALTY_CONFIG', 400);
  }
  const paise = toPaise(str);
  if (allowZero ? paise < 0n : paise <= 0n) {
    throw new LoyaltyError(
      allowZero ? `${label} cannot be negative.` : `${label} must be greater than zero.`,
      'INVALID_LOYALTY_CONFIG',
      400
    );
  }
  if (paise > maxPaise) {
    throw new LoyaltyError(`${label} exceeds allowed maximum.`, 'INVALID_LOYALTY_CONFIG', 400);
  }
  return fromPaise(paise);
}

function parseBoolean(val, label) {
  if (typeof val !== 'boolean') {
    throw new LoyaltyError(`${label} must be a boolean.`, 'INVALID_LOYALTY_CONFIG', 400);
  }
  return val;
}

function sanitizeRuleMetadata(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LoyaltyError('ruleMetadata must be a plain JSON object.', 'INVALID_LOYALTY_CONFIG', 400);
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_METADATA_KEYS.has(k)) {
      throw new LoyaltyError(`Unsupported ruleMetadata key "${k}".`, 'INVALID_LOYALTY_CONFIG', 400);
    }
    if (k === 'allowQrCheckinExtension') {
      out[k] = Boolean(v);
    } else if (k === 'eligibleChannels') {
      if (!Array.isArray(v)) {
        throw new LoyaltyError('eligibleChannels must be an array.', 'INVALID_LOYALTY_CONFIG', 400);
      }
      const allowed = new Set(['POS', 'DINE_IN', 'PARCEL', 'QR_CHECKIN']);
      const cleaned = [];
      for (const ch of v) {
        const up = String(ch).toUpperCase();
        if (!allowed.has(up)) {
          throw new LoyaltyError(`Unsupported eligible channel "${ch}".`, 'INVALID_LOYALTY_CONFIG', 400);
        }
        if (!cleaned.includes(up)) cleaned.push(up);
      }
      out[k] = cleaned;
    } else if (k === 'transitionNote') {
      out[k] = typeof v === 'string' ? v.trim().slice(0, 250) : '';
    }
  }
  return out;
}

function pickField(payload, camel, snake, fallback = undefined) {
  if (payload[camel] !== undefined) return payload[camel];
  if (payload[snake] !== undefined) return payload[snake];
  return fallback;
}

/**
 * Validates and normalizes a loyalty program configuration payload, verifying
 * reward-type consistency and active tenant product ownership where applicable.
 */
async function validateAndNormalizeProgramConfig(companyId, rawPayload = {}, existingDraft = null, dbClient = pool) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new LoyaltyError('Configuration payload must be a JSON object.', 'INVALID_LOYALTY_CONFIG', 400);
  }

  for (const key of Object.keys(rawPayload)) {
    if (!ALLOWED_PROGRAM_PAYLOAD_KEYS.has(key)) {
      throw new LoyaltyError(`Unsupported configuration field "${key}".`, 'UNKNOWN_CONFIGURATION_FIELD', 400);
    }
  }

  const base = existingDraft || {
    program_name: 'HealthyCafe Loyalty Rewards',
    streak_enabled: true,
    required_streak_days: 4,
    min_qualifying_spend: '0.00',
    spend_evaluation_basis: 'PER_INVOICE',
    missed_day_policy: 'NEVER_RESET',
    is_repeatable: true,
    reward_type: 'FREE_PRODUCT',
    reward_product_id: null,
    reward_quantity: 1,
    reward_discount_percent: null,
    reward_discount_amount: null,
    reward_bonus_points: null,
    reward_validity_days: 30,
    points_enabled: false,
    points_spend_amount: '100.00',
    points_earned_per_unit: 10,
    points_rounding_mode: 'FLOOR',
    effective_from: null,
    rule_metadata: { allowQrCheckinExtension: true }
  };

  const rawName = pickField(rawPayload, 'programName', 'program_name', rawPayload.name ?? base.program_name);
  const programName = typeof rawName === 'string' ? rawName.trim() : '';
  if (programName.length < 2 || programName.length > 120) {
    throw new LoyaltyError('Program name must be between 2 and 120 characters.', 'INVALID_LOYALTY_CONFIG', 400);
  }

  const streakEnabled = parseBoolean(
    pickField(rawPayload, 'streakEnabled', 'streak_enabled', base.streak_enabled),
    'streakEnabled'
  );
  const requiredStreakDays = parseStrictInteger(
    pickField(rawPayload, 'requiredStreakDays', 'required_streak_days', base.required_streak_days),
    'requiredStreakDays',
    2,
    365
  );
  const minQualifyingSpend = parseNonNegativeDecimal(
    pickField(rawPayload, 'minQualifyingSpend', 'min_qualifying_spend', base.min_qualifying_spend),
    'minQualifyingSpend',
    { allowZero: true }
  );

  const spendEvaluationBasis = String(
    pickField(rawPayload, 'spendEvaluationBasis', 'spend_evaluation_basis', base.spend_evaluation_basis)
  ).trim().toUpperCase();
  if (!ALLOWED_SPEND_BASIS.has(spendEvaluationBasis)) {
    throw new LoyaltyError(
      'spendEvaluationBasis must be PER_INVOICE or DAILY_CUMULATIVE.',
      'INVALID_LOYALTY_CONFIG',
      400
    );
  }

  const missedDayPolicy = String(
    pickField(rawPayload, 'missedDayPolicy', 'missed_day_policy', base.missed_day_policy)
  ).trim().toUpperCase();
  if (!ALLOWED_MISSED_DAY_POLICIES.has(missedDayPolicy)) {
    throw new LoyaltyError(
      'missedDayPolicy must be RESET_STREAK, GRACE_1_DAY, or NEVER_RESET.',
      'INVALID_LOYALTY_CONFIG',
      400
    );
  }

  const isRepeatable = parseBoolean(
    pickField(rawPayload, 'isRepeatable', 'is_repeatable', base.is_repeatable),
    'isRepeatable'
  );

  const rewardType = String(
    pickField(rawPayload, 'rewardType', 'reward_type', base.reward_type)
  ).trim().toUpperCase();
  if (!ALLOWED_REWARD_TYPES.has(rewardType)) {
    throw new LoyaltyError(
      'rewardType must be FREE_PRODUCT, PERCENT_DISCOUNT, FIXED_DISCOUNT, or BONUS_POINTS.',
      'UNSUPPORTED_REWARD_TYPE',
      400
    );
  }

  const rewardQuantity = parseStrictInteger(
    pickField(rawPayload, 'rewardQuantity', 'reward_quantity', base.reward_quantity),
    'rewardQuantity',
    1,
    100
  );
  const rewardValidityDays = parseStrictInteger(
    pickField(rawPayload, 'rewardValidityDays', 'reward_validity_days', base.reward_validity_days),
    'rewardValidityDays',
    1,
    365
  );

  // Extract explicit reward payload fields (preserving base only if same rewardType & field omitted)
  const sameRewardType = rewardType === base.reward_type;
  const rawRewardProductId = pickField(
    rawPayload,
    'rewardProductId',
    'reward_product_id',
    sameRewardType ? base.reward_product_id : null
  );
  const rawDiscountPercent = pickField(
    rawPayload,
    'rewardDiscountPercent',
    'reward_discount_percent',
    sameRewardType ? base.reward_discount_percent : null
  );
  const rawDiscountAmount = pickField(
    rawPayload,
    'rewardDiscountAmount',
    'reward_discount_amount',
    sameRewardType ? base.reward_discount_amount : null
  );
  const rawBonusPoints = pickField(
    rawPayload,
    'rewardBonusPoints',
    'reward_bonus_points',
    sameRewardType ? base.reward_bonus_points : null
  );

  let rewardProductId = null;
  let rewardDiscountPercent = null;
  let rewardDiscountAmount = null;
  let rewardBonusPoints = null;

  if (rewardType === 'FREE_PRODUCT') {
    if (rawDiscountPercent !== null && rawDiscountPercent !== undefined && rawDiscountPercent !== '') {
      throw new LoyaltyError('rewardDiscountPercent is not valid for FREE_PRODUCT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawDiscountAmount !== null && rawDiscountAmount !== undefined && rawDiscountAmount !== '') {
      throw new LoyaltyError('rewardDiscountAmount is not valid for FREE_PRODUCT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawBonusPoints !== null && rawBonusPoints !== undefined && rawBonusPoints !== '') {
      throw new LoyaltyError('rewardBonusPoints is not valid for FREE_PRODUCT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }

    if (!rawRewardProductId) {
      throw new LoyaltyError('rewardProductId is required for FREE_PRODUCT rewards.', 'INVALID_REWARD_PRODUCT', 400);
    }
    rewardProductId = validateUuid(rawRewardProductId, 'Reward product ID');

    const prodRes = await dbClient.query(
      `SELECT id, name, is_active
       FROM products
       WHERE id = $1 AND company_id = $2
       LIMIT 1`,
      [rewardProductId, companyId]
    );
    if (prodRes.rows.length === 0) {
      throw new LoyaltyError('Reward product not found for this company.', 'INVALID_REWARD_PRODUCT', 400);
    }
    if (!prodRes.rows[0].is_active) {
      throw new LoyaltyError('Selected reward product is inactive and cannot be configured.', 'INACTIVE_REWARD_PRODUCT', 400);
    }
  } else if (rewardType === 'PERCENT_DISCOUNT') {
    if (rawRewardProductId) {
      throw new LoyaltyError('rewardProductId cannot be set on PERCENT_DISCOUNT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawDiscountAmount !== null && rawDiscountAmount !== undefined && rawDiscountAmount !== '') {
      throw new LoyaltyError('rewardDiscountAmount cannot be set on PERCENT_DISCOUNT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawBonusPoints !== null && rawBonusPoints !== undefined && rawBonusPoints !== '') {
      throw new LoyaltyError('rewardBonusPoints cannot be set on PERCENT_DISCOUNT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    rewardDiscountPercent = parseNonNegativeDecimal(rawDiscountPercent, 'rewardDiscountPercent', {
      allowZero: false,
      maxPaise: 10000n
    });
  } else if (rewardType === 'FIXED_DISCOUNT') {
    if (rawRewardProductId) {
      throw new LoyaltyError('rewardProductId cannot be set on FIXED_DISCOUNT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawDiscountPercent !== null && rawDiscountPercent !== undefined && rawDiscountPercent !== '') {
      throw new LoyaltyError('rewardDiscountPercent cannot be set on FIXED_DISCOUNT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawBonusPoints !== null && rawBonusPoints !== undefined && rawBonusPoints !== '') {
      throw new LoyaltyError('rewardBonusPoints cannot be set on FIXED_DISCOUNT rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    rewardDiscountAmount = parseNonNegativeDecimal(rawDiscountAmount, 'rewardDiscountAmount', { allowZero: false });
  } else if (rewardType === 'BONUS_POINTS') {
    if (rawRewardProductId) {
      throw new LoyaltyError('rewardProductId cannot be set on BONUS_POINTS rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawDiscountPercent !== null && rawDiscountPercent !== undefined && rawDiscountPercent !== '') {
      throw new LoyaltyError('rewardDiscountPercent cannot be set on BONUS_POINTS rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    if (rawDiscountAmount !== null && rawDiscountAmount !== undefined && rawDiscountAmount !== '') {
      throw new LoyaltyError('rewardDiscountAmount cannot be set on BONUS_POINTS rewards.', 'INCONSISTENT_REWARD_CONFIG', 400);
    }
    rewardBonusPoints = parseStrictInteger(rawBonusPoints, 'rewardBonusPoints', 1, 1000000);
  }

  // Points rules
  const pointsEnabled = parseBoolean(
    pickField(rawPayload, 'pointsEnabled', 'points_enabled', base.points_enabled),
    'pointsEnabled'
  );
  const pointsSpendAmount = parseNonNegativeDecimal(
    pickField(rawPayload, 'pointsSpendAmount', 'points_spend_amount', base.points_spend_amount),
    'pointsSpendAmount',
    { allowZero: false }
  );
  const pointsEarnedPerUnit = parseStrictInteger(
    pickField(rawPayload, 'pointsEarnedPerUnit', 'points_earned_per_unit', base.points_earned_per_unit),
    'pointsEarnedPerUnit',
    1,
    100000
  );
  const pointsRoundingMode = String(
    pickField(rawPayload, 'pointsRoundingMode', 'points_rounding_mode', base.points_rounding_mode)
  ).trim().toUpperCase();
  if (!ALLOWED_ROUNDING_MODES.has(pointsRoundingMode)) {
    throw new LoyaltyError(
      'pointsRoundingMode must be FLOOR, ROUND_HALF_UP, or CEIL.',
      'INVALID_LOYALTY_CONFIG',
      400
    );
  }

  // Effective date (optional)
  const rawEffectiveFrom = pickField(rawPayload, 'effectiveFrom', 'effective_from', base.effective_from);
  let effectiveFrom = null;
  if (rawEffectiveFrom !== null && rawEffectiveFrom !== undefined && rawEffectiveFrom !== '') {
    const dt = new Date(rawEffectiveFrom);
    if (Number.isNaN(dt.getTime())) {
      throw new LoyaltyError('effectiveFrom must be a valid ISO timestamp.', 'INVALID_LOYALTY_CONFIG', 400);
    }
    effectiveFrom = dt.toISOString();
  }

  const ruleMetadata = sanitizeRuleMetadata(
    pickField(rawPayload, 'ruleMetadata', 'rule_metadata', base.rule_metadata)
  );

  return {
    programName,
    streakEnabled,
    requiredStreakDays,
    minQualifyingSpend,
    spendEvaluationBasis,
    missedDayPolicy,
    isRepeatable,
    rewardType,
    rewardProductId,
    rewardQuantity,
    rewardDiscountPercent,
    rewardDiscountAmount,
    rewardBonusPoints,
    rewardValidityDays,
    pointsEnabled,
    pointsSpendAmount,
    pointsEarnedPerUnit,
    pointsRoundingMode,
    effectiveFrom,
    ruleMetadata
  };
}

function mapVersionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    company_id: row.company_id,
    program_id: row.program_id,
    version_number: Number(row.version_number),
    status: row.status,
    program_name: row.program_name,
    streak_enabled: Boolean(row.streak_enabled),
    required_streak_days: Number(row.required_streak_days),
    min_qualifying_spend: fromPaise(toPaise(row.min_qualifying_spend)),
    spend_evaluation_basis: row.spend_evaluation_basis,
    missed_day_policy: row.missed_day_policy,
    is_repeatable: Boolean(row.is_repeatable),
    reward_type: row.reward_type,
    reward_product_id: row.reward_product_id || null,
    reward_product_name: row.reward_product_name || null,
    reward_product_is_active: row.reward_product_is_active !== undefined ? row.reward_product_is_active : null,
    reward_quantity: Number(row.reward_quantity),
    reward_discount_percent: row.reward_discount_percent !== null && row.reward_discount_percent !== undefined
      ? fromPaise(toPaise(row.reward_discount_percent))
      : null,
    reward_discount_amount: row.reward_discount_amount !== null && row.reward_discount_amount !== undefined
      ? fromPaise(toPaise(row.reward_discount_amount))
      : null,
    reward_bonus_points: row.reward_bonus_points !== null && row.reward_bonus_points !== undefined
      ? Number(row.reward_bonus_points)
      : null,
    reward_validity_days: Number(row.reward_validity_days),
    points_enabled: Boolean(row.points_enabled),
    points_spend_amount: fromPaise(toPaise(row.points_spend_amount)),
    points_earned_per_unit: Number(row.points_earned_per_unit),
    points_rounding_mode: row.points_rounding_mode,
    rule_metadata: row.rule_metadata || {},
    effective_from: row.effective_from || null,
    published_at: row.published_at || null,
    superseded_at: row.superseded_at || null,
    created_by: row.created_by || null,
    created_by_name: row.created_by_name || null,
    updated_by: row.updated_by || null,
    published_by: row.published_by || null,
    published_by_name: row.published_by_name || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

const VERSION_SELECT_SQL = `
  SELECT
    v.*,
    p.name AS reward_product_name,
    p.is_active AS reward_product_is_active,
    cu.full_name AS created_by_name,
    pu.full_name AS published_by_name
  FROM loyalty_program_versions v
  LEFT JOIN products p ON p.id = v.reward_product_id AND p.company_id = v.company_id
  LEFT JOIN users cu ON cu.id = v.created_by
  LEFT JOIN users pu ON pu.id = v.published_by
`;

/**
 * Promotes any SCHEDULED versions whose effective_from has arrived, keeping
 * previously active rules uninterrupted until exact scheduled activation time.
 * Caller must already hold (or acquire) a lock on loyalty_settings for companyId.
 */
async function promoteDueScheduledVersionsTx(client, companyId, programId = null, asOfTimestamp = null) {
  const params = [companyId];
  let programClause = '';
  if (programId) {
    params.push(programId);
    programClause = `AND program_id = $${params.length}`;
  }
  const tsClause = asOfTimestamp ? `$${params.push(asOfTimestamp)}::timestamptz` : 'clock_timestamp()';

  const dueRes = await client.query(
    `SELECT id, program_id, program_name, effective_from
     FROM loyalty_program_versions
     WHERE company_id = $1
       ${programClause}
       AND status = 'SCHEDULED'
       AND effective_from IS NOT NULL
       AND effective_from <= ${tsClause}
     ORDER BY effective_from ASC, version_number ASC
     FOR UPDATE`,
    params
  );

  for (const sched of dueRes.rows) {
    await client.query(
      `UPDATE loyalty_program_versions
       SET status = 'SUPERSEDED',
           superseded_at = COALESCE(superseded_at, $3::timestamptz, clock_timestamp()),
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND program_id = $2 AND status = 'PUBLISHED'`,
      [companyId, sched.program_id, sched.effective_from]
    );

    await client.query(
      `UPDATE loyalty_program_versions
       SET status = 'PUBLISHED',
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2 AND status = 'SCHEDULED'`,
      [sched.id, companyId]
    );

    await client.query(
      `UPDATE loyalty_programs
       SET name = $1,
           current_published_version_id = $2,
           updated_at = clock_timestamp()
       WHERE id = $3 AND company_id = $4`,
      [sched.program_name, sched.id, sched.program_id, companyId]
    );
  }

  return dueRes.rows.length;
}

/**
 * Checks quickly whether any due SCHEDULED version awaits promotion and promotes safely under lock.
 */
async function promoteDueScheduledIfAny(companyId, dbPool = pool) {
  const checkRes = await dbPool.query(
    `SELECT 1 FROM loyalty_program_versions
     WHERE company_id = $1
       AND status = 'SCHEDULED'
       AND effective_from IS NOT NULL
       AND effective_from <= clock_timestamp()
     LIMIT 1`,
    [companyId]
  );
  if (checkRes.rows.length === 0) return;

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled) VALUES ($1, FALSE) ON CONFLICT (company_id) DO NOTHING`,
      [companyId]
    );
    await client.query(
      `SELECT company_id FROM loyalty_settings WHERE company_id = $1 FOR UPDATE`,
      [companyId]
    );
    await promoteDueScheduledVersionsTx(client, companyId);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Returns global loyalty settings alongside active program, draft, scheduled, and published versions.
 */
async function getLoyaltySettings(companyId, dbPool = pool) {
  await promoteDueScheduledIfAny(companyId, dbPool);

  const settingsRes = await dbPool.query(
    `SELECT company_id, is_loyalty_enabled, active_program_id, updated_at
     FROM loyalty_settings
     WHERE company_id = $1
     LIMIT 1`,
    [companyId]
  );

  const settings = settingsRes.rows[0] || {
    company_id: companyId,
    is_loyalty_enabled: false,
    active_program_id: null,
    updated_at: null
  };

  let program = null;
  if (settings.active_program_id) {
    const pRes = await dbPool.query(
      `SELECT * FROM loyalty_programs WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [settings.active_program_id, companyId]
    );
    program = pRes.rows[0] || null;
  } else {
    const pRes = await dbPool.query(
      `SELECT * FROM loyalty_programs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [companyId]
    );
    program = pRes.rows[0] || null;
  }

  let draftVersion = null;
  let publishedVersion = null;
  let scheduledVersion = null;
  let versionHistoryCount = 0;

  if (program) {
    const verRes = await dbPool.query(
      `${VERSION_SELECT_SQL}
       WHERE v.company_id = $1 AND v.program_id = $2
       ORDER BY v.version_number DESC`,
      [companyId, program.id]
    );
    versionHistoryCount = verRes.rows.length;
    for (const row of verRes.rows) {
      if (row.status === 'DRAFT' && !draftVersion) draftVersion = mapVersionRow(row);
      if (row.status === 'PUBLISHED' && !publishedVersion) publishedVersion = mapVersionRow(row);
      if (row.status === 'SCHEDULED' && !scheduledVersion) scheduledVersion = mapVersionRow(row);
    }
  }

  const hasPublishedOrScheduled = Boolean(publishedVersion || scheduledVersion);
  const isLoyaltyEnabled = Boolean(settings.is_loyalty_enabled && hasPublishedOrScheduled);
  const pubEffectiveMs = publishedVersion?.effective_from ? new Date(publishedVersion.effective_from).getTime() : null;
  const publishedIsActiveNow = Boolean(
    publishedVersion && (pubEffectiveMs === null || !Number.isFinite(pubEffectiveMs) || pubEffectiveMs <= Date.now())
  );
  const isEffectiveNow = Boolean(isLoyaltyEnabled && publishedIsActiveNow);
  const effectiveStatus = !hasPublishedOrScheduled
    ? 'UNPUBLISHED'
    : (!isLoyaltyEnabled ? 'DISABLED' : (publishedIsActiveNow ? 'ACTIVE' : 'SCHEDULED'));

  return {
    is_loyalty_enabled: isLoyaltyEnabled,
    is_effective_now: isEffectiveNow,
    effective_status: effectiveStatus,
    active_program_id: program ? program.id : null,
    active_program: program,
    published_version: publishedVersion,
    scheduled_version: scheduledVersion,
    draft_version: draftVersion,
    version_history_count: versionHistoryCount,
    updated_at: settings.updated_at || null
  };
}

/**
 * Enables or disables global loyalty (requires a published version before enabling).
 */
async function updateLoyaltySettings(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const rawEnabled = payload.isLoyaltyEnabled !== undefined ? payload.isLoyaltyEnabled : payload.is_loyalty_enabled;
  if (typeof rawEnabled !== 'boolean') {
    throw new LoyaltyError('isLoyaltyEnabled must be a boolean.', 'INVALID_LOYALTY_CONFIG', 400);
  }

  const requestedProgramId = payload.activeProgramId !== undefined
    ? payload.activeProgramId
    : payload.active_program_id;

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const prevRes = await client.query(
      `SELECT is_loyalty_enabled, active_program_id FROM loyalty_settings WHERE company_id = $1 FOR UPDATE`,
      [companyId]
    );
    const prev = prevRes.rows[0] || { is_loyalty_enabled: false, active_program_id: null };

    let targetProgramId = requestedProgramId ? validateUuid(requestedProgramId, 'Program ID') : prev.active_program_id;
    if (!targetProgramId) {
      const fallbackRes = await client.query(
        `SELECT lp.id
         FROM loyalty_programs lp
         WHERE lp.company_id = $1
           AND (
             lp.current_published_version_id IS NOT NULL
             OR EXISTS (
               SELECT 1 FROM loyalty_program_versions v
               WHERE v.program_id = lp.id AND v.status IN ('PUBLISHED', 'SCHEDULED')
             )
           )
         ORDER BY lp.updated_at DESC
         LIMIT 1`,
        [companyId]
      );
      targetProgramId = fallbackRes.rows[0]?.id || null;
    }

    if (rawEnabled) {
      if (!targetProgramId) {
        throw new LoyaltyError(
          'Publish a loyalty program configuration before enabling loyalty.',
          'NO_PUBLISHED_LOYALTY_PROGRAM',
          400
        );
      }
      const pubCheck = await client.query(
        `SELECT id FROM loyalty_program_versions WHERE company_id = $1 AND program_id = $2 AND status IN ('PUBLISHED', 'SCHEDULED') LIMIT 1`,
        [companyId, targetProgramId]
      );
      if (pubCheck.rows.length === 0) {
        throw new LoyaltyError(
          'Publish a loyalty program configuration before enabling loyalty.',
          'NO_PUBLISHED_LOYALTY_PROGRAM',
          400
        );
      }
    } else if (targetProgramId) {
      // Ensure requested targetProgramId belongs to company
      const pCheck = await client.query(
        `SELECT id FROM loyalty_programs WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [targetProgramId, companyId]
      );
      if (pCheck.rows.length === 0) {
        throw new LoyaltyError('Loyalty program not found.', 'LOYALTY_PROGRAM_NOT_FOUND', 404);
      }
    }

    await client.query(
      `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled, active_program_id, updated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id) DO UPDATE
       SET is_loyalty_enabled = EXCLUDED.is_loyalty_enabled,
           active_program_id = COALESCE(EXCLUDED.active_program_id, loyalty_settings.active_program_id),
           updated_by = EXCLUDED.updated_by,
           updated_at = CURRENT_TIMESTAMP`,
      [companyId, rawEnabled, targetProgramId, userId || null]
    );

    if (targetProgramId) {
      await client.query(
        `UPDATE loyalty_programs
         SET is_enabled = $1, updated_by = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND company_id = $4`,
        [rawEnabled, userId || null, targetProgramId, companyId]
      );
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'LOYALTY_SETTINGS_UPDATED',
      entityType: 'LOYALTY_SETTINGS',
      entityId: companyId,
      oldValues: {
        is_loyalty_enabled: Boolean(prev.is_loyalty_enabled),
        active_program_id: prev.active_program_id
      },
      newValues: {
        is_loyalty_enabled: rawEnabled,
        active_program_id: targetProgramId
      },
      ipAddress: auditContext.ipAddress,
      userAgent: auditContext.userAgent
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'loyalty', 'LOYALTY_SETTINGS_UPDATED', { enabled: rawEnabled });
    return getLoyaltySettings(companyId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Lists all loyalty programs for a tenant company with current published/draft pointers.
 */
async function listLoyaltyPrograms(companyId, dbPool = pool) {
  await promoteDueScheduledIfAny(companyId, dbPool);

  const progRes = await dbPool.query(
    `SELECT lp.*,
            (SELECT COUNT(*)::int FROM loyalty_program_versions v WHERE v.program_id = lp.id) AS version_count
     FROM loyalty_programs lp
     WHERE lp.company_id = $1
     ORDER BY lp.created_at DESC`,
    [companyId]
  );

  const items = [];
  for (const p of progRes.rows) {
    const verRes = await dbPool.query(
      `${VERSION_SELECT_SQL}
       WHERE v.company_id = $1 AND v.program_id = $2 AND v.status IN ('PUBLISHED', 'SCHEDULED', 'DRAFT')
       ORDER BY v.version_number DESC`,
      [companyId, p.id]
    );
    const published = verRes.rows.find((r) => r.status === 'PUBLISHED');
    const scheduled = verRes.rows.find((r) => r.status === 'SCHEDULED');
    const draft = verRes.rows.find((r) => r.status === 'DRAFT');
    items.push({
      ...p,
      published_version: published ? mapVersionRow(published) : null,
      scheduled_version: scheduled ? mapVersionRow(scheduled) : null,
      draft_version: draft ? mapVersionRow(draft) : null
    });
  }

  return items;
}

/**
 * Retrieves a single loyalty program with its published, scheduled, draft versions, and history.
 */
async function getLoyaltyProgramById(companyId, programId, dbPool = pool) {
  const validId = validateUuid(programId);
  await promoteDueScheduledIfAny(companyId, dbPool);

  const progRes = await dbPool.query(
    `SELECT * FROM loyalty_programs WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [validId, companyId]
  );
  if (progRes.rows.length === 0) {
    throw new LoyaltyError('Loyalty program not found.', 'LOYALTY_PROGRAM_NOT_FOUND', 404);
  }

  const verRes = await dbPool.query(
    `${VERSION_SELECT_SQL}
     WHERE v.company_id = $1 AND v.program_id = $2
     ORDER BY v.version_number DESC`,
    [companyId, validId]
  );

  const versions = verRes.rows.map(mapVersionRow);
  return {
    ...progRes.rows[0],
    published_version: versions.find((v) => v.status === 'PUBLISHED') || null,
    scheduled_version: versions.find((v) => v.status === 'SCHEDULED') || null,
    draft_version: versions.find((v) => v.status === 'DRAFT') || null,
    versions
  };
}

/**
 * Creates a new loyalty program with an initial validated DRAFT version (version 1).
 * Remains disabled until explicitly published.
 */
async function createLoyaltyProgram(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const normalized = await validateAndNormalizeProgramConfig(companyId, payload, null, client);
    let code = payload.code ? String(payload.code).trim().toUpperCase() : null;
    if (code && !CODE_REGEX.test(code)) {
      throw new LoyaltyError('Program code must be 2-50 uppercase letters, digits, or underscores.', 'INVALID_LOYALTY_CONFIG', 400);
    }
    if (!code) {
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM loyalty_programs WHERE company_id = $1`,
        [companyId]
      );
      code = countRes.rows[0].cnt === 0 ? 'DEFAULT' : `PROGRAM_${countRes.rows[0].cnt + 1}`;
    }

    const progRes = await client.query(
      `INSERT INTO loyalty_programs (company_id, code, name, is_enabled, created_by, updated_by)
       VALUES ($1, $2, $3, FALSE, $4, $4)
       RETURNING *`,
      [companyId, code, normalized.programName, userId || null]
    );
    const program = progRes.rows[0];

    await client.query(
      `INSERT INTO loyalty_program_versions (
         company_id, program_id, version_number, status, program_name,
         streak_enabled, required_streak_days, min_qualifying_spend, spend_evaluation_basis,
         missed_day_policy, is_repeatable,
         reward_type, reward_product_id, reward_quantity, reward_discount_percent,
         reward_discount_amount, reward_bonus_points, reward_validity_days,
         points_enabled, points_spend_amount, points_earned_per_unit, points_rounding_mode,
         effective_from, rule_metadata, created_by, updated_by
       ) VALUES (
         $1, $2, 1, 'DRAFT', $3,
         $4, $5, $6, $7,
         $8, $9,
         $10, $11, $12, $13,
         $14, $15, $16,
         $17, $18, $19, $20,
         $21, $22::jsonb, $23, $23
       )`,
      [
        companyId, program.id, normalized.programName,
        normalized.streakEnabled, normalized.requiredStreakDays, normalized.minQualifyingSpend, normalized.spendEvaluationBasis,
        normalized.missedDayPolicy, normalized.isRepeatable,
        normalized.rewardType, normalized.rewardProductId, normalized.rewardQuantity, normalized.rewardDiscountPercent,
        normalized.rewardDiscountAmount, normalized.rewardBonusPoints, normalized.rewardValidityDays,
        normalized.pointsEnabled, normalized.pointsSpendAmount, normalized.pointsEarnedPerUnit, normalized.pointsRoundingMode,
        normalized.effectiveFrom, JSON.stringify(normalized.ruleMetadata), userId || null
      ]
    );

    await client.query(
      `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled, active_program_id, updated_by)
       VALUES ($1, FALSE, $2, $3)
       ON CONFLICT (company_id) DO UPDATE
       SET active_program_id = COALESCE(loyalty_settings.active_program_id, EXCLUDED.active_program_id),
           updated_by = EXCLUDED.updated_by,
           updated_at = CURRENT_TIMESTAMP`,
      [companyId, program.id, userId || null]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'LOYALTY_PROGRAM_CREATED',
      entityType: 'LOYALTY_PROGRAM',
      entityId: program.id,
      newValues: {
        program_name: normalized.programName,
        code,
        version_number: 1,
        status: 'DRAFT'
      },
      ipAddress: auditContext.ipAddress,
      userAgent: auditContext.userAgent
    });

    await client.query('COMMIT');
    return getLoyaltyProgramById(companyId, program.id, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      throw new LoyaltyError('A loyalty program with this code already exists.', 'DUPLICATE_LOYALTY_PROGRAM', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Updates the current DRAFT version (or creates a new DRAFT version without mutating
 * previously PUBLISHED/SUPERSEDED versions).
 */
async function updateLoyaltyProgramDraft(companyId, userId, programId, payload = {}, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(programId);
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    const progRes = await client.query(
      `SELECT * FROM loyalty_programs WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (progRes.rows.length === 0) {
      throw new LoyaltyError('Loyalty program not found.', 'LOYALTY_PROGRAM_NOT_FOUND', 404);
    }

    const verRes = await client.query(
      `SELECT * FROM loyalty_program_versions
       WHERE company_id = $1 AND program_id = $2
       ORDER BY version_number DESC
       FOR UPDATE`,
      [companyId, validId]
    );

    const existingDraft = verRes.rows.find((v) => v.status === 'DRAFT') || null;
    const latestPublished = verRes.rows.find((v) => v.status === 'SCHEDULED')
      || verRes.rows.find((v) => v.status === 'PUBLISHED')
      || verRes.rows[0]
      || null;
    const baseVersion = existingDraft || latestPublished;

    // Optimistic concurrency check to prevent silent stale draft overwrites
    const rawExpectedUpdatedAt = payload.expectedUpdatedAt || payload.expected_updated_at || payload.updatedAt;
    if (rawExpectedUpdatedAt && baseVersion?.updated_at) {
      const clientTime = new Date(rawExpectedUpdatedAt).getTime();
      const serverTime = new Date(baseVersion.updated_at).getTime();
      if (!Number.isNaN(clientTime) && !Number.isNaN(serverTime) && Math.abs(clientTime - serverTime) > 1000) {
        throw new LoyaltyError(
          'Loyalty draft was modified concurrently by another administrator. Please reload and review the latest configuration.',
          'CONCURRENT_MODIFICATION',
          409
        );
      }
    }

    const normalized = await validateAndNormalizeProgramConfig(companyId, payload, baseVersion, client);

    let savedVersion;
    let draftAction;
    if (existingDraft) {
      const upRes = await client.query(
        `UPDATE loyalty_program_versions
         SET program_name = $1,
             streak_enabled = $2,
             required_streak_days = $3,
             min_qualifying_spend = $4,
             spend_evaluation_basis = $5,
             missed_day_policy = $6,
             is_repeatable = $7,
             reward_type = $8,
             reward_product_id = $9,
             reward_quantity = $10,
             reward_discount_percent = $11,
             reward_discount_amount = $12,
             reward_bonus_points = $13,
             reward_validity_days = $14,
             points_enabled = $15,
             points_spend_amount = $16,
             points_earned_per_unit = $17,
             points_rounding_mode = $18,
             effective_from = $19,
             rule_metadata = $20::jsonb,
             updated_by = $21,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $22 AND company_id = $23 AND status = 'DRAFT'
         RETURNING *`,
        [
          normalized.programName,
          normalized.streakEnabled, normalized.requiredStreakDays, normalized.minQualifyingSpend, normalized.spendEvaluationBasis,
          normalized.missedDayPolicy, normalized.isRepeatable,
          normalized.rewardType, normalized.rewardProductId, normalized.rewardQuantity, normalized.rewardDiscountPercent,
          normalized.rewardDiscountAmount, normalized.rewardBonusPoints, normalized.rewardValidityDays,
          normalized.pointsEnabled, normalized.pointsSpendAmount, normalized.pointsEarnedPerUnit, normalized.pointsRoundingMode,
          normalized.effectiveFrom, JSON.stringify(normalized.ruleMetadata), userId || null,
          existingDraft.id, companyId
        ]
      );
      savedVersion = upRes.rows[0];
      draftAction = 'LOYALTY_DRAFT_UPDATED';
    } else {
      const nextVersionNum = (verRes.rows[0]?.version_number || 0) + 1;
      const insRes = await client.query(
        `INSERT INTO loyalty_program_versions (
           company_id, program_id, version_number, status, program_name,
           streak_enabled, required_streak_days, min_qualifying_spend, spend_evaluation_basis,
           missed_day_policy, is_repeatable,
           reward_type, reward_product_id, reward_quantity, reward_discount_percent,
           reward_discount_amount, reward_bonus_points, reward_validity_days,
           points_enabled, points_spend_amount, points_earned_per_unit, points_rounding_mode,
           effective_from, rule_metadata, created_by, updated_by
         ) VALUES (
           $1, $2, $3, 'DRAFT', $4,
           $5, $6, $7, $8,
           $9, $10,
           $11, $12, $13, $14,
           $15, $16, $17,
           $18, $19, $20, $21,
           $22, $23::jsonb, $24, $24
         ) RETURNING *`,
        [
          companyId, validId, nextVersionNum, normalized.programName,
          normalized.streakEnabled, normalized.requiredStreakDays, normalized.minQualifyingSpend, normalized.spendEvaluationBasis,
          normalized.missedDayPolicy, normalized.isRepeatable,
          normalized.rewardType, normalized.rewardProductId, normalized.rewardQuantity, normalized.rewardDiscountPercent,
          normalized.rewardDiscountAmount, normalized.rewardBonusPoints, normalized.rewardValidityDays,
          normalized.pointsEnabled, normalized.pointsSpendAmount, normalized.pointsEarnedPerUnit, normalized.pointsRoundingMode,
          normalized.effectiveFrom, JSON.stringify(normalized.ruleMetadata), userId || null
        ]
      );
      savedVersion = insRes.rows[0];
      draftAction = 'LOYALTY_DRAFT_CREATED';
    }

    await client.query(
      `UPDATE loyalty_programs
       SET updated_by = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND company_id = $3`,
      [userId || null, validId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: draftAction,
      entityType: 'LOYALTY_PROGRAM',
      entityId: validId,
      newValues: {
        version_id: savedVersion.id,
        version_number: savedVersion.version_number,
        program_name: savedVersion.program_name,
        required_streak_days: savedVersion.required_streak_days,
        reward_type: savedVersion.reward_type
      },
      ipAddress: auditContext.ipAddress,
      userAgent: auditContext.userAgent
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'loyalty', 'LOYALTY_SETTINGS_UPDATED', { programId: validId });
    return getLoyaltyProgramById(companyId, validId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Atomically publishes the program's active DRAFT version, superseding any previous
 * PUBLISHED version without modifying historical rows and locking against concurrency.
 */
async function publishLoyaltyProgram(companyId, userId, programId, payload = {}, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(programId);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    // Serialize all program publications & active-program switches within the same company
    await client.query(
      `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled, updated_by)
       VALUES ($1, FALSE, $2)
       ON CONFLICT (company_id) DO NOTHING`,
      [companyId, userId || null]
    );
    const settingsRes = await client.query(
      `SELECT is_loyalty_enabled, active_program_id
       FROM loyalty_settings
       WHERE company_id = $1
       FOR UPDATE`,
      [companyId]
    );
    const lockedSettings = settingsRes.rows[0];
    const enableProgram = payload.enableProgram !== undefined
      ? Boolean(payload.enableProgram)
      : Boolean(lockedSettings.is_loyalty_enabled);

    const progRes = await client.query(
      `SELECT * FROM loyalty_programs WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (progRes.rows.length === 0) {
      throw new LoyaltyError('Loyalty program not found.', 'LOYALTY_PROGRAM_NOT_FOUND', 404);
    }

    const draftRes = await client.query(
      `SELECT * FROM loyalty_program_versions
       WHERE company_id = $1 AND program_id = $2 AND status = 'DRAFT'
       FOR UPDATE`,
      [companyId, validId]
    );
    if (draftRes.rows.length === 0) {
      throw new LoyaltyError(
        'No draft changes exist to publish for this loyalty program.',
        'NO_DRAFT_TO_PUBLISH',
        409
      );
    }
    const draft = draftRes.rows[0];

    // Re-validate reward product right before publish in case it was deactivated
    if (draft.reward_type === 'FREE_PRODUCT') {
      const prodRes = await client.query(
        `SELECT id, is_active FROM products WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [draft.reward_product_id, companyId]
      );
      if (prodRes.rows.length === 0) {
        throw new LoyaltyError('Configured reward product no longer exists in this company.', 'INVALID_REWARD_PRODUCT', 400);
      }
      if (!prodRes.rows[0].is_active) {
        throw new LoyaltyError('Configured reward product is inactive. Select an active product before publishing.', 'INACTIVE_REWARD_PRODUCT', 400);
      }
    }

    await promoteDueScheduledVersionsTx(client, companyId, validId);

    const isFutureEffective = Boolean(draft.effective_from && new Date(draft.effective_from).getTime() > Date.now());

    // Archive any prior unactivated future SCHEDULED version being replaced by this publication
    await client.query(
      `UPDATE loyalty_program_versions
       SET status = 'ARCHIVED',
           superseded_at = clock_timestamp(),
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND program_id = $2 AND status = 'SCHEDULED'`,
      [companyId, validId]
    );

    const prevPubRes = await client.query(
      `SELECT id, version_number, program_name FROM loyalty_program_versions
       WHERE company_id = $1 AND program_id = $2 AND status = 'PUBLISHED'
       FOR UPDATE`,
      [companyId, validId]
    );
    const prevPublished = prevPubRes.rows[0] || null;

    if (isFutureEffective) {
      // Keep prevPublished active until scheduled effective_from arrives (zero earning gap)
      await client.query(
        `UPDATE loyalty_program_versions
         SET status = 'SCHEDULED',
             published_at = clock_timestamp(),
             published_by = $1,
             updated_by = $1,
             updated_at = clock_timestamp()
         WHERE id = $2 AND company_id = $3`,
        [userId || null, draft.id, companyId]
      );

      await client.query(
        `UPDATE loyalty_programs
         SET name = $1,
             is_enabled = $2,
             current_published_version_id = $3,
             updated_by = $4,
             updated_at = clock_timestamp()
         WHERE id = $5 AND company_id = $6`,
        [
          prevPublished ? prevPublished.program_name : draft.program_name,
          enableProgram,
          prevPublished ? prevPublished.id : null,
          userId || null,
          validId,
          companyId
        ]
      );
    } else {
      if (prevPublished) {
        await client.query(
          `UPDATE loyalty_program_versions
           SET status = 'SUPERSEDED',
               superseded_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE id = $1 AND company_id = $2`,
          [prevPublished.id, companyId]
        );
      }

      await client.query(
        `UPDATE loyalty_program_versions
         SET status = 'PUBLISHED',
             effective_from = COALESCE(effective_from, clock_timestamp()),
             published_at = clock_timestamp(),
             published_by = $1,
             updated_by = $1,
             updated_at = clock_timestamp()
         WHERE id = $2 AND company_id = $3`,
        [userId || null, draft.id, companyId]
      );

      await client.query(
        `UPDATE loyalty_programs
         SET name = $1,
             is_enabled = $2,
             current_published_version_id = $3,
             updated_by = $4,
             updated_at = clock_timestamp()
         WHERE id = $5 AND company_id = $6`,
        [draft.program_name, enableProgram, draft.id, userId || null, validId, companyId]
      );
    }

    // Ensure no competing sibling program stays marked enabled when another program is activated
    await client.query(
      `UPDATE loyalty_programs
       SET is_enabled = FALSE,
           updated_by = $1,
           updated_at = clock_timestamp()
       WHERE company_id = $2 AND id != $3 AND is_enabled = TRUE`,
      [userId || null, companyId, validId]
    );

    await client.query(
      `INSERT INTO loyalty_settings (company_id, is_loyalty_enabled, active_program_id, updated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id) DO UPDATE
       SET is_loyalty_enabled = EXCLUDED.is_loyalty_enabled,
           active_program_id = EXCLUDED.active_program_id,
           updated_by = EXCLUDED.updated_by,
           updated_at = clock_timestamp()`,
      [companyId, enableProgram, validId, userId || null]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'LOYALTY_PROGRAM_PUBLISHED',
      entityType: 'LOYALTY_PROGRAM',
      entityId: validId,
      oldValues: prevPublished ? { published_version_id: prevPublished.id, version_number: prevPublished.version_number } : null,
      newValues: {
        published_version_id: draft.id,
        version_number: draft.version_number,
        is_enabled: enableProgram
      },
      ipAddress: auditContext.ipAddress,
      userAgent: auditContext.userAgent
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'loyalty', 'LOYALTY_SETTINGS_UPDATED', { programId: validId });
    return getLoyaltyProgramById(companyId, validId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Lists immutable configuration version history for a loyalty program.
 */
async function listLoyaltyProgramVersions(companyId, programId, dbPool = pool) {
  const validId = validateUuid(programId);
  const progCheck = await dbPool.query(
    `SELECT id FROM loyalty_programs WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [validId, companyId]
  );
  if (progCheck.rows.length === 0) {
    throw new LoyaltyError('Loyalty program not found.', 'LOYALTY_PROGRAM_NOT_FOUND', 404);
  }

  const verRes = await dbPool.query(
    `${VERSION_SELECT_SQL}
     WHERE v.company_id = $1 AND v.program_id = $2
     ORDER BY v.version_number DESC`,
    [companyId, validId]
  );

  return verRes.rows.map(mapVersionRow);
}

module.exports = {
  LoyaltyError,
  promoteDueScheduledVersionsTx,
  getLoyaltySettings,
  updateLoyaltySettings,
  listLoyaltyPrograms,
  getLoyaltyProgramById,
  createLoyaltyProgram,
  updateLoyaltyProgramDraft,
  publishLoyaltyProgram,
  listLoyaltyProgramVersions
};
