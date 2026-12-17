const PORTAL_TOKEN_PATH_REGEX = /^\/loyalty\/([A-Za-z0-9_-]{16,128})\/?$/;
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

export function extractCustomerPortalTokenFromPath(pathname = '') {
  if (typeof pathname !== 'string') return null;
  const match = pathname.trim().match(PORTAL_TOKEN_PATH_REGEX);
  return match ? match[1] : null;
}

export function isValidPortalToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(token.trim());
}

export function isValidOtpCode(code) {
  return typeof code === 'string' && /^\d{6}$/.test(code.trim());
}

export function formatRewardSummary(reward) {
  if (!reward) return '';
  if (reward.reward_type === 'FREE_PRODUCT') {
    const qty = Number(reward.reward_quantity || 1);
    return `${qty}× ${reward.product_name || reward.title || 'Free Item'}`;
  }
  if (reward.reward_type === 'PERCENT_DISCOUNT') {
    return `${reward.discount_percent || 0}% Off`;
  }
  if (reward.reward_type === 'FIXED_DISCOUNT') {
    return `₹${Number(reward.discount_amount || 0).toFixed(2)} Off`;
  }
  if (reward.reward_type === 'BONUS_POINTS') {
    return `+${reward.bonus_points || 0} Bonus Points (credited to ledger)`;
  }
  return reward.title || reward.reward_type;
}

export function computeStreakProgressPercent(currentDays = 0, requiredDays = 0) {
  const req = Number(requiredDays || 0);
  if (req <= 0) return 0;
  const cur = Math.max(0, Number(currentDays || 0));
  return Math.min(100, Math.round((cur / req) * 100));
}

export function validatePortalSettingsPayload(settings = {}) {
  const title = String(settings.portal_title || '').trim();
  if (!title || title.length > 100) {
    return { valid: false, error: 'Portal title must be 1–100 characters.' };
  }
  const msg = String(settings.welcome_message || '').trim();
  if (msg.length > 300) {
    return { valid: false, error: 'Welcome message cannot exceed 300 characters.' };
  }
  const color = String(settings.accent_color || '').trim();
  if (!HEX_COLOR_REGEX.test(color)) {
    return { valid: false, error: 'Accent color must be a valid 6-digit hex color (e.g. #065F46).' };
  }
  return { valid: true, error: null };
}
