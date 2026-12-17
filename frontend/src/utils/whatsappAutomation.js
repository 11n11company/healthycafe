export const WHATSAPP_EVENT_TYPES = [
  { value: 'CUSTOMER_WELCOME', label: 'Customer Welcome', desc: 'Sent after verified customer registration or WhatsApp opt-in.' },
  { value: 'POINTS_EARNED', label: 'Points Earned', desc: 'Sent after paid invoice settlement awards loyalty points.' },
  { value: 'STREAK_PROGRESS', label: 'Streak Progress', desc: 'Sent when a customer completes a qualifying streak day.' },
  { value: 'STREAK_NEAR_REWARD', label: 'Near Reward Alert', desc: 'Sent when remaining streak days reach your configured threshold.' },
  { value: 'STREAK_REMINDER', label: 'Streak Reminder', desc: 'Scheduled reminder for active streak participants who have not qualified today.' },
  { value: 'REWARD_UNLOCKED', label: 'Reward Unlocked', desc: 'Sent when a completed streak issues a durable reward.' },
  { value: 'REWARD_EXPIRY_REMINDER', label: 'Reward Expiry Reminder', desc: 'Scheduled alert before an available reward expires.' },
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
