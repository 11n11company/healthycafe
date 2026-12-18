/**
 * Pure validation, offer preview, diffing, and payload helpers
 * for Admin Loyalty Program Customization (Feature 04).
 */

export const DEFAULT_LOYALTY_FORM = {
  programName: 'HealthyCafe Loyalty Rewards',
  streakEnabled: true,
  requiredStreakDays: 4,
  minQualifyingSpend: '0.00',
  spendEvaluationBasis: 'PER_INVOICE',
  missedDayPolicy: 'NEVER_RESET',
  isRepeatable: true,
  allowQrCheckinExtension: true,
  rewardType: 'FREE_PRODUCT',
  rewardProductId: '',
  rewardQuantity: 1,
  rewardDiscountPercent: '',
  rewardDiscountAmount: '',
  rewardBonusPoints: '',
  rewardValidityDays: 30,
  pointsEnabled: false,
  pointsSpendAmount: '100.00',
  pointsEarnedPerUnit: 10,
  pointsRoundingMode: 'FLOOR',
  effectiveFrom: ''
};

export function toLocalDateTimeInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function mapVersionToForm(version) {
  if (!version) return { ...DEFAULT_LOYALTY_FORM };
  return {
    programName: version.program_name || DEFAULT_LOYALTY_FORM.programName,
    streakEnabled: Boolean(version.streak_enabled),
    requiredStreakDays: Number(version.required_streak_days ?? 4),
    minQualifyingSpend: String(version.min_qualifying_spend ?? '0.00'),
    spendEvaluationBasis: version.spend_evaluation_basis || 'PER_INVOICE',
    missedDayPolicy: version.missed_day_policy || 'NEVER_RESET',
    isRepeatable: Boolean(version.is_repeatable),
    allowQrCheckinExtension: Boolean(version.rule_metadata?.allowQrCheckinExtension),
    rewardType: version.reward_type || 'FREE_PRODUCT',
    rewardProductId: version.reward_product_id || '',
    rewardQuantity: Number(version.reward_quantity ?? 1),
    rewardDiscountPercent: version.reward_discount_percent !== null && version.reward_discount_percent !== undefined
      ? String(version.reward_discount_percent)
      : '',
    rewardDiscountAmount: version.reward_discount_amount !== null && version.reward_discount_amount !== undefined
      ? String(version.reward_discount_amount)
      : '',
    rewardBonusPoints: version.reward_bonus_points !== null && version.reward_bonus_points !== undefined
      ? String(version.reward_bonus_points)
      : '',
    rewardValidityDays: Number(version.reward_validity_days ?? 30),
    pointsEnabled: Boolean(version.points_enabled),
    pointsSpendAmount: String(version.points_spend_amount ?? '100.00'),
    pointsEarnedPerUnit: Number(version.points_earned_per_unit ?? 10),
    pointsRoundingMode: version.points_rounding_mode || 'FLOOR',
    effectiveFrom: toLocalDateTimeInput(version.effective_from)
  };
}

export function validateLoyaltyForm(form) {
  const errors = [];
  const name = typeof form.programName === 'string' ? form.programName.trim() : '';
  if (name.length < 2 || name.length > 120) {
    errors.push('Program name must be between 2 and 120 characters.');
  }

  const days = Number(form.requiredStreakDays);
  if (!Number.isInteger(days) || days < 2 || days > 365) {
    errors.push('Required consecutive days must be a whole number between 2 and 365.');
  }

  const minSpend = Number(form.minQualifyingSpend);
  if (!Number.isFinite(minSpend) || minSpend < 0) {
    errors.push('Minimum qualifying spend cannot be negative.');
  }

  const qty = Number(form.rewardQuantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
    errors.push('Reward quantity must be an integer between 1 and 100.');
  }

  const validity = Number(form.rewardValidityDays);
  if (!Number.isInteger(validity) || validity < 1 || validity > 365) {
    errors.push('Reward validity must be an integer between 1 and 365 days.');
  }

  if (form.rewardType === 'FREE_PRODUCT') {
    if (!form.rewardProductId) {
      errors.push('Select an active reward product from your catalog.');
    }
  } else if (form.rewardType === 'PERCENT_DISCOUNT') {
    const pct = Number(form.rewardDiscountPercent);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      errors.push('Discount percentage must be greater than 0 and at most 100.');
    }
  } else if (form.rewardType === 'FIXED_DISCOUNT') {
    const amt = Number(form.rewardDiscountAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      errors.push('Fixed discount amount must be greater than 0.');
    }
  } else if (form.rewardType === 'BONUS_POINTS') {
    const pts = Number(form.rewardBonusPoints);
    if (!Number.isInteger(pts) || pts < 1) {
      errors.push('Bonus points must be a positive whole number.');
    }
  }

  const spendUnit = Number(form.pointsSpendAmount);
  const ptsPerUnit = Number(form.pointsEarnedPerUnit);
  if (form.pointsEnabled) {
    if (!Number.isFinite(spendUnit) || spendUnit <= 0) {
      errors.push('Points spend threshold must be greater than zero.');
    }
    if (!Number.isInteger(ptsPerUnit) || ptsPerUnit < 1) {
      errors.push('Points earned per spend unit must be a positive integer.');
    }
  }

  if (form.effectiveFrom) {
    const dt = new Date(form.effectiveFrom);
    if (Number.isNaN(dt.getTime())) {
      errors.push('Effective start date/time must be valid.');
    }
  }

  return { valid: errors.length === 0, errors };
}

export function buildLoyaltySavePayload(form, expectedUpdatedAt = null) {
  const payload = {
    programName: String(form.programName || '').trim(),
    streakEnabled: Boolean(form.streakEnabled),
    requiredStreakDays: Number(form.requiredStreakDays),
    minQualifyingSpend: Number(form.minQualifyingSpend || 0).toFixed(2),
    spendEvaluationBasis: form.spendEvaluationBasis || 'PER_INVOICE',
    missedDayPolicy: form.missedDayPolicy || 'RESET_STREAK',
    isRepeatable: Boolean(form.isRepeatable),
    rewardType: form.rewardType || 'FREE_PRODUCT',
    rewardQuantity: Number(form.rewardQuantity || 1),
    rewardValidityDays: Number(form.rewardValidityDays || 30),
    pointsEnabled: Boolean(form.pointsEnabled),
    pointsSpendAmount: Number(form.pointsSpendAmount || 100).toFixed(2),
    pointsEarnedPerUnit: Number(form.pointsEarnedPerUnit || 10),
    pointsRoundingMode: form.pointsRoundingMode || 'FLOOR',
    effectiveFrom: form.effectiveFrom ? new Date(form.effectiveFrom).toISOString() : null,
    ruleMetadata: {
      allowQrCheckinExtension: Boolean(form.allowQrCheckinExtension)
    },
    rewardProductId: null,
    rewardDiscountPercent: null,
    rewardDiscountAmount: null,
    rewardBonusPoints: null,
    ...(expectedUpdatedAt ? { expectedUpdatedAt } : {})
  };

  if (payload.rewardType === 'FREE_PRODUCT') {
    payload.rewardProductId = form.rewardProductId || null;
  } else if (payload.rewardType === 'PERCENT_DISCOUNT') {
    payload.rewardDiscountPercent = form.rewardDiscountPercent !== '' ? Number(form.rewardDiscountPercent).toFixed(2) : null;
  } else if (payload.rewardType === 'FIXED_DISCOUNT') {
    payload.rewardDiscountAmount = form.rewardDiscountAmount !== '' ? Number(form.rewardDiscountAmount).toFixed(2) : null;
  } else if (payload.rewardType === 'BONUS_POINTS') {
    payload.rewardBonusPoints = form.rewardBonusPoints !== '' ? Number(form.rewardBonusPoints) : null;
  }

  return payload;
}

export function describeReward(form, products = []) {
  const qty = Number(form.rewardQuantity || 1);
  if (form.rewardType === 'FREE_PRODUCT') {
    const product = products.find((p) => p.id === form.rewardProductId);
    const prodLabel = product ? product.name : 'selected product';
    return `${qty} × free ${prodLabel}`;
  }
  if (form.rewardType === 'PERCENT_DISCOUNT') {
    const pct = form.rewardDiscountPercent ? `${Number(form.rewardDiscountPercent)}%` : '0%';
    return `${qty > 1 ? `${qty} × ` : ''}${pct} off discount voucher`;
  }
  if (form.rewardType === 'FIXED_DISCOUNT') {
    const amt = form.rewardDiscountAmount ? `₹${Number(form.rewardDiscountAmount).toFixed(2)}` : '₹0.00';
    return `${qty > 1 ? `${qty} × ` : ''}${amt} off voucher`;
  }
  if (form.rewardType === 'BONUS_POINTS') {
    const pts = Number(form.rewardBonusPoints || 0) * qty;
    return `${pts} bonus loyalty points`;
  }
  return 'configured reward';
}

export function buildLoyaltyOfferPreview(form, products = []) {
  const parts = [];
  if (form.streakEnabled) {
    const days = Number(form.requiredStreakDays || 0);
    const minSpend = Number(form.minQualifyingSpend || 0);
    const basisLabel = form.spendEvaluationBasis === 'DAILY_CUMULATIVE'
      ? 'cumulative daily spend'
      : 'qualifying invoice';
    const thresholdText = minSpend > 0
      ? `min ₹${minSpend.toFixed(2)} ${basisLabel}`
      : 'any valid paid purchase';
    const rewardText = describeReward(form, products);
    const validity = Number(form.rewardValidityDays || 30);
    const repeatText = form.isRepeatable ? 'Repeatable.' : 'One-time reward.';
    const dayLabel = form.missedDayPolicy === 'NEVER_RESET'
      ? 'qualifying visit days (non-consecutive)'
      : 'consecutive qualifying purchase days';
    parts.push(
      `Complete ${days} ${dayLabel} (${thresholdText}) and earn ${rewardText} (valid for ${validity} days). ${repeatText}`
    );
  }

  if (form.pointsEnabled) {
    const spend = Number(form.pointsSpendAmount || 0).toFixed(2);
    const pts = Number(form.pointsEarnedPerUnit || 0);
    const roundingMap = {
      FLOOR: 'rounded down',
      ROUND_HALF_UP: 'rounded half-up',
      CEIL: 'rounded up'
    };
    const roundLabel = roundingMap[form.pointsRoundingMode] || 'rounded down';
    parts.push(`Earn ${pts} loyalty points for every ₹${spend} spent (${roundLabel}).`);
  }

  if (parts.length === 0) {
    return 'Enable either Daily Streak Rewards or Purchase Points above to preview your customer offer.';
  }
  return parts.join(' ');
}

const DIFF_FIELDS = [
  ['programName', 'Program Name'],
  ['streakEnabled', 'Daily Streak Enabled'],
  ['requiredStreakDays', 'Required Streak Days'],
  ['minQualifyingSpend', 'Minimum Spend (₹)'],
  ['spendEvaluationBasis', 'Spend Evaluation Basis'],
  ['missedDayPolicy', 'Missed-Day Policy'],
  ['isRepeatable', 'Repeatable'],
  ['allowQrCheckinExtension', 'QR Check-In Extension'],
  ['rewardType', 'Reward Type'],
  ['rewardProductId', 'Reward Product'],
  ['rewardQuantity', 'Reward Quantity'],
  ['rewardDiscountPercent', 'Discount %'],
  ['rewardDiscountAmount', 'Discount Amount (₹)'],
  ['rewardBonusPoints', 'Bonus Points'],
  ['rewardValidityDays', 'Reward Validity (Days)'],
  ['pointsEnabled', 'Purchase Points Enabled'],
  ['pointsSpendAmount', 'Points Spend Unit (₹)'],
  ['pointsEarnedPerUnit', 'Points Per Unit'],
  ['pointsRoundingMode', 'Points Rounding'],
  ['effectiveFrom', 'Effective From']
];

export function computeLoyaltyConfigDiff(draftForm, publishedVersion) {
  if (!publishedVersion) return [];
  const pubForm = mapVersionToForm(publishedVersion);
  const diffs = [];
  for (const [key, label] of DIFF_FIELDS) {
    const dVal = String(draftForm[key] ?? '');
    const pVal = String(pubForm[key] ?? '');
    if (dVal !== pVal) {
      diffs.push({ field: key, label, publishedValue: pVal || '—', draftValue: dVal || '—' });
    }
  }
  return diffs;
}
