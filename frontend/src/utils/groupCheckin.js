/**
 * Pure frontend helpers for Feature 10: Group Check-In & Public Bill Check-In UI.
 */

const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,80}$/;

export function extractGroupCheckinTokenFromPath(pathname = '') {
  const match = String(pathname || '').match(/^\/check-in\/([^/?#]+)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function isValidGroupCheckinToken(token) {
  return typeof token === 'string' && TOKEN_REGEX.test(token.trim());
}

export function validateGroupCheckinSettings(form = {}) {
  const errors = [];
  const maxP = Number(form.max_participants_per_invoice);
  if (!Number.isInteger(maxP) || maxP < 2 || maxP > 20) {
    errors.push('Maximum participants per invoice must be between 2 and 20.');
  }
  const valMin = Number(form.qr_validity_minutes);
  if (!Number.isInteger(valMin) || valMin < 1 || valMin > 120) {
    errors.push('QR validity duration must be between 1 and 120 minutes.');
  }
  const minBill = Number(form.min_qualifying_bill_amount ?? 0);
  if (!Number.isFinite(minBill) || minBill < 0) {
    errors.push('Minimum qualifying bill amount must be 0 or greater.');
  }
  if (!String(form.checkin_instructions || '').trim() || String(form.checkin_instructions).trim().length < 2) {
    errors.push('Check-in instructions are required.');
  }
  return { valid: errors.length === 0, errors };
}

export function validatePublicGroupClaimForm({ fullName, phone, privacyAcknowledged, otpRequired = false, otp = '' }) {
  const errors = {};
  if (otpRequired) {
    const cleanOtp = String(otp || '').trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      errors.otp = 'Please enter the 6-digit bill OTP provided by the cashier.';
    }
  }
  const cleanName = String(fullName || '').trim();
  if (cleanName.length < 2 || cleanName.length > 150) {
    errors.fullName = 'Please enter your full name (2–150 characters).';
  }
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    errors.phone = 'Please enter a valid 10–15 digit mobile number.';
  }
  if (privacyAcknowledged !== true) {
    errors.privacyAcknowledged = 'Please acknowledge the privacy notice to continue.';
  }
  return { valid: Object.keys(errors).length === 0, errors };
}

export function formatOtpCountdown(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return '';
  const diffSec = Math.max(0, Math.floor((new Date(expiresAt).getTime() - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatCapacitySummary(capacity = {}) {
  const approved = Number(capacity.approved_count || 0);
  const max = Number(capacity.max_participants || 0);
  const remaining = Math.max(0, max - approved);
  return `${approved} / ${max} joined (${remaining} remaining)`;
}

export function computeGroupHeadcountBreakdown({
  totalGroupSize,
  hasPrimaryCustomer = false,
  maxParticipants = 20
} = {}) {
  const maxCap = Math.max(2, Math.min(20, parseInt(maxParticipants, 10) || 20));
  const primaryCount = hasPrimaryCustomer ? 1 : 0;
  const minTotal = primaryCount + 1;
  const parsed = parseInt(totalGroupSize, 10);
  const safeTotal = Number.isFinite(parsed)
    ? Math.max(minTotal, Math.min(maxCap, parsed))
    : Math.min(maxCap, Math.max(minTotal, primaryCount + 2));
  const additionalGuestSlots = Math.max(1, safeTotal - primaryCount);
  return {
    totalGroupSize: safeTotal,
    primaryCustomerCount: primaryCount,
    additionalGuestSlots,
    minTotal,
    maxTotal: maxCap
  };
}
