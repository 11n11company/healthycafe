export const WHATSAPP_EVENT_TYPES = [
  { value: 'CUSTOMER_WELCOME', label: 'Customer Welcome', desc: 'Sent after verified customer registration with promotional WhatsApp consent.' },
  { value: 'POINTS_EARNED', label: 'Points Earned', desc: 'Sent after paid invoice settlement awards loyalty points.' },
  { value: 'STREAK_PROGRESS', label: 'Streak Progress', desc: 'Sent when a customer completes a qualifying visit toward their reward.' },
  { value: 'STREAK_NEAR_REWARD', label: 'Near-Reward Milestone (e.g. 3rd Visit)', desc: 'Sent when remaining visits reach your configured threshold (default 1 visit remaining).' },
  { value: 'STREAK_REMINDER', label: 'Streak Reminder', desc: 'Scheduled reminder for active streak participants who have not qualified today.' },
  { value: 'REWARD_UNLOCKED', label: 'Reward Unlocked (Free Coffee)', desc: 'Sent when completing the visit cycle unlocks a durable reward (e.g. 4th visit free item).' },
  { value: 'REWARD_EXPIRY_REMINDER', label: 'Unused & Expiring Reward Reminder', desc: 'Reminds customers with unused rewards after N days (default 7 days) or before reward expiry.' },
  { value: 'REWARD_REDEEMED', label: 'Reward Redeemed', desc: 'Confirmation sent when a reward is redeemed on invoice settlement.' },
  { value: 'CUSTOMER_REENGAGEMENT', label: 'Customer Re-engagement', desc: 'Scheduled outreach for consented inactive customers.' }
];

export const ALLOWED_TEMPLATE_VARIABLES = [
  'first_name',
  'cafe_name',
  'points_earned',
  'points_balance',
  'completed_days',
  'required_days',
  'remaining_days',
  'reward_name',
  'reward_expiry',
  'inactivity_days',
  'portal_url',
  'menu_url'
];

export function validateWhatsAppSettingsInput(settings = {}) {
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
  if (!timeRe.test(String(settings.quiet_hours_start || ''))) {
    return 'Quiet hours start must be HH:MM or HH:MM:SS.';
  }
  if (!timeRe.test(String(settings.quiet_hours_end || ''))) {
    return 'Quiet hours end must be HH:MM or HH:MM:SS.';
  }
  const maxDay = Number(settings.max_messages_per_customer_per_day);
  const maxWeek = Number(settings.max_messages_per_customer_per_week);
  if (!Number.isInteger(maxDay) || maxDay < 1 || maxDay > 10) {
    return 'Per-customer daily limit must be between 1 and 10.';
  }
  if (!Number.isInteger(maxWeek) || maxWeek < maxDay || maxWeek > 30) {
    return 'Per-customer weekly limit must be at least the daily limit (max 30).';
  }
  const retries = Number(settings.max_retry_attempts);
  if (!Number.isInteger(retries) || retries < 0 || retries > 10) {
    return 'Max retry attempts must be between 0 and 10.';
  }
  if (settings.unused_reward_reminder_days !== undefined && settings.unused_reward_reminder_days !== null) {
    const unusedDays = Number(settings.unused_reward_reminder_days);
    if (!Number.isInteger(unusedDays) || unusedDays < 1 || unusedDays > 90) {
      return 'Unused reward reminder days must be between 1 and 90.';
    }
  }
  return null;
}

export function validateWhatsAppTemplateInput(tpl = {}) {
  const name = String(tpl.meta_template_name || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{2,120}$/.test(name)) {
    return 'Meta template name must be 2-120 lowercase letters, numbers, or underscores.';
  }
  if (!Array.isArray(tpl.parameter_schema) || tpl.parameter_schema.length > 10) {
    return 'Template may define at most 10 ordered parameters.';
  }
  for (const param of tpl.parameter_schema) {
    if (!ALLOWED_TEMPLATE_VARIABLES.includes(param?.name)) {
      return `Unsupported template variable: ${param?.name || ''}`;
    }
  }
  return null;
}

export function formatWhatsAppStatusBadge(status) {
  const map = {
    QUEUED: 'ui-badge--neutral',
    PROCESSING: 'ui-badge--accent',
    PROVIDER_ACCEPTED: 'ui-badge--accent',
    SENT: 'ui-badge--accent',
    DELIVERED: 'ui-badge--success',
    READ: 'ui-badge--success',
    RETRY_SCHEDULED: 'ui-badge--warning',
    SUPPRESSED: 'ui-badge--neutral',
    CANCELLED: 'ui-badge--neutral',
    FAILED_PERMANENT: 'ui-badge--danger',
    DELIVERY_UNKNOWN: 'ui-badge--warning'
  };
  return map[status] || 'ui-badge--neutral';
}

const SAMPLE_QUICK_WA_VARS = {
  name: 'Aisha',
  first_name: 'Aisha',
  remaining_visits: '1',
  visit_word: 'visit',
  completed_visits: '3',
  required_visits: '4',
  reward_text: '1x Free Coffee'
};

export function interpolateQuickWhatsAppPreview(template = '', cafeName = 'HealthyCafe') {
  const vars = {
    ...SAMPLE_QUICK_WA_VARS,
    cafe_name: cafeName || 'HealthyCafe'
  };
  return String(template || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (match, key) => (
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match
  ));
}
