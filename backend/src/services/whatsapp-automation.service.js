const crypto = require('crypto');
const { pool } = require('../config/database');
const config = require('../config/env');
const { normalizePhoneNumber, maskPhoneNumber } = require('../utils/phone');
const {
  getWhatsAppProviderReadiness,
  sendTemplateMessage,
  verifyTemplateWithProvider
} = require('./whatsapp-provider.service');
const { publishStaffDomainEvent } = require('./realtime-events.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AUTOMATION_EVENT_TYPES = Object.freeze([
  'CUSTOMER_WELCOME',
  'POINTS_EARNED',
  'STREAK_PROGRESS',
  'STREAK_NEAR_REWARD',
  'STREAK_REMINDER',
  'REWARD_UNLOCKED',
  'REWARD_EXPIRY_REMINDER',
  'REWARD_REDEEMED',
  'CUSTOMER_REENGAGEMENT'
]);

const ALLOWED_TEMPLATE_VARIABLES = Object.freeze([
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
]);

const TERMINAL_OR_ACCEPTED_STATUSES = new Set([
  'PROVIDER_ACCEPTED',
  'SENT',
  'DELIVERED',
  'READ',
  'DELIVERY_UNKNOWN'
]);

const STATUS_RANK = Object.freeze({
  PROVIDER_ACCEPTED: 1,
  SENT: 2,
  DELIVERED: 3,
  READ: 4
});

class WhatsAppAutomationError extends Error {
  constructor(message, code = 'WHATSAPP_AUTOMATION_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'WhatsAppAutomationError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const DEFAULT_QUICK_NEAR_STREAK_TEMPLATE =
  'Hi {{name}}, you are just {{remaining_visits}} {{visit_word}} away from getting {{reward_text}} at {{cafe_name}}! Visit us soon to claim it.';
const DEFAULT_QUICK_GENERAL_TEMPLATE =
  'Hi {{name}}, thank you for visiting {{cafe_name}}! Ask our counter about your latest loyalty rewards on your next visit.';

const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  provider_config_ref: 'ENV_DEFAULT',
  business_phone_number_id: null,
  display_phone_number: null,
  default_language: 'en_US',
  timezone: 'Asia/Kolkata',
  quiet_hours_start: '22:00:00',
  quiet_hours_end: '08:00:00',
  max_messages_per_customer_per_day: 2,
  max_messages_per_customer_per_week: 5,
  tenant_daily_cap: 500,
  tenant_monthly_cap: 10000,
  max_retry_attempts: 3,
  retry_base_delay_seconds: 60,
  unused_reward_reminder_days: 7,
  quick_message_near_streak_template: DEFAULT_QUICK_NEAR_STREAK_TEMPLATE,
  quick_message_general_template: DEFAULT_QUICK_GENERAL_TEMPLATE
});

function validateUuid(value, label = 'ID') {
  if (!value || !UUID_REGEX.test(String(value).trim())) {
    throw new WhatsAppAutomationError(`Invalid ${label} format.`, 'INVALID_UUID', 400);
  }
  return String(value).trim();
}

function formatRewardDisplayName(row) {
  if (!row) return 'Loyalty Reward';
  if (row.reward_type === 'FREE_PRODUCT') {
    const qty = Number(row.reward_quantity || 1);
    const prod = row.reward_product_name_snapshot || 'Complimentary Item';
    return qty > 1 ? `Free ${qty} x ${prod}` : `Free ${prod}`;
  }
  if (row.reward_type === 'PERCENT_DISCOUNT') {
    return `${Number(row.reward_discount_percent || 0)}% Off`;
  }
  if (row.reward_type === 'FIXED_DISCOUNT') {
    return `₹${Number(row.reward_discount_amount || 0).toFixed(2)} Off`;
  }
  if (row.reward_type === 'BONUS_POINTS') {
    return `${Number(row.reward_bonus_points || 0)} Bonus Points`;
  }
  return 'Loyalty Reward';
}

function hashPhone(companyId, phoneE164) {
  const secret = (process.env.CUSTOMER_PORTAL_HMAC_SECRET || config.jwtAccessSecret || 'hc-wa-phone-hmac-test-only').trim();
  return crypto.createHmac('sha256', secret).update(`wa_phone:${companyId}:${phoneE164}`).digest('hex');
}

function lockKeyInt(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest().readInt32BE(0);
}

function hashOpaqueToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function isTemplateEligibleForDispatch(tpl, nodeEnv = process.env.NODE_ENV) {
  if (!tpl) return { ok: false, reason: 'TEMPLATE_NOT_FOUND' };
  const isActive = tpl.tpl_active !== undefined ? Boolean(tpl.tpl_active) : Boolean(tpl.is_active);
  if (!isActive) return { ok: false, reason: 'TEMPLATE_INACTIVE' };
  if (tpl.provider_approval_status !== 'APPROVED') {
    return { ok: false, reason: `TEMPLATE_NOT_APPROVED_${tpl.provider_approval_status || 'UNVERIFIED'}` };
  }
  if (nodeEnv === 'production') {
    if (tpl.verification_source !== 'META_API_VERIFIED') {
      return { ok: false, reason: 'TEMPLATE_PROVIDER_VERIFICATION_REQUIRED' };
    }
    const verifiedAtMs = tpl.provider_verified_at ? new Date(tpl.provider_verified_at).getTime() : 0;
    if (!verifiedAtMs || (Date.now() - verifiedAtMs) > (24 * 3600 * 1000)) {
      return { ok: false, reason: 'TEMPLATE_VERIFICATION_STALE' };
    }
  }
  return { ok: true };
}

function mapSettingsRow(row, companyId) {
  if (!row) {
    return { company_id: companyId, ...DEFAULT_SETTINGS, updated_by: null, updated_at: null };
  }
  return {
    company_id: row.company_id,
    enabled: Boolean(row.enabled),
    provider_config_ref: row.provider_config_ref || DEFAULT_SETTINGS.provider_config_ref,
    business_phone_number_id: row.business_phone_number_id || null,
    display_phone_number: row.display_phone_number || null,
    default_language: row.default_language || DEFAULT_SETTINGS.default_language,
    timezone: row.timezone || DEFAULT_SETTINGS.timezone,
    quiet_hours_start: String(row.quiet_hours_start || DEFAULT_SETTINGS.quiet_hours_start),
    quiet_hours_end: String(row.quiet_hours_end || DEFAULT_SETTINGS.quiet_hours_end),
    max_messages_per_customer_per_day: Number(row.max_messages_per_customer_per_day),
    max_messages_per_customer_per_week: Number(row.max_messages_per_customer_per_week),
    tenant_daily_cap: row.tenant_daily_cap === null ? null : Number(row.tenant_daily_cap),
    tenant_monthly_cap: row.tenant_monthly_cap === null ? null : Number(row.tenant_monthly_cap),
    max_retry_attempts: Number(row.max_retry_attempts),
    retry_base_delay_seconds: Number(row.retry_base_delay_seconds),
    unused_reward_reminder_days: Number(row.unused_reward_reminder_days || DEFAULT_SETTINGS.unused_reward_reminder_days),
    quick_message_near_streak_template: row.quick_message_near_streak_template || DEFAULT_QUICK_NEAR_STREAK_TEMPLATE,
    quick_message_general_template: row.quick_message_general_template || DEFAULT_QUICK_GENERAL_TEMPLATE,
    updated_by: row.updated_by || null,
    updated_at: row.updated_at || null
  };
}

async function recordAuditEventTx(client, {
  companyId,
  userId = null,
  action,
  entityType,
  entityId,
  oldValues = null,
  newValues = null,
  ipAddress = null,
  userAgent = null
}) {
  await client.query(
    `INSERT INTO audit_logs (
       id, company_id, user_id, action, entity_type, entity_id,
       old_values, new_values, ip_address, user_agent
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      crypto.randomUUID(),
      companyId,
      userId,
      action,
      entityType,
      entityId,
      oldValues ? JSON.stringify(oldValues) : null,
      newValues ? JSON.stringify(newValues) : null,
      ipAddress,
      userAgent
    ]
  );
}

// ============================================================================
// 1. SETTINGS, TEMPLATES, RULES & SYNTHETIC PREVIEW
// ============================================================================

async function getSettings(companyId, dbPool = pool) {
  const res = await dbPool.query(`SELECT * FROM whatsapp_automation_settings WHERE company_id = $1`, [companyId]);
  return {
    settings: mapSettingsRow(res.rows[0] || null, companyId),
    providerReadiness: getWhatsAppProviderReadiness()
  };
}

function validateTimeString(val, label) {
  const str = String(val || '').trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(str)) {
    throw new WhatsAppAutomationError(`${label} must be HH:MM or HH:MM:SS.`, 'INVALID_TIME', 400);
  }
  return str.length === 5 ? `${str}:00` : str;
}

function parseIntBounded(val, label, min, max, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new WhatsAppAutomationError(`${label} must be an integer between ${min} and ${max}.`, 'INVALID_SETTING', 400);
  }
  return n;
}

async function updateSettings(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(`SELECT * FROM whatsapp_automation_settings WHERE company_id = $1 FOR UPDATE`, [companyId]);
    const current = mapSettingsRow(curRes.rows[0] || null, companyId);

    const enabled = payload.enabled !== undefined ? Boolean(payload.enabled) : current.enabled;
    if (enabled && process.env.NODE_ENV === 'production' && !getWhatsAppProviderReadiness().ready) {
      throw new WhatsAppAutomationError(
        'Cannot enable WhatsApp automation in production before Meta Cloud API credentials are configured.',
        'WHATSAPP_PROVIDER_UNAVAILABLE',
        503
      );
    }

    const qStart = payload.quiet_hours_start !== undefined ? validateTimeString(payload.quiet_hours_start, 'quiet_hours_start') : current.quiet_hours_start;
    const qEnd = payload.quiet_hours_end !== undefined ? validateTimeString(payload.quiet_hours_end, 'quiet_hours_end') : current.quiet_hours_end;
    const maxDay = parseIntBounded(payload.max_messages_per_customer_per_day, 'max_messages_per_customer_per_day', 1, 10, current.max_messages_per_customer_per_day);
    const maxWeek = parseIntBounded(payload.max_messages_per_customer_per_week, 'max_messages_per_customer_per_week', 1, 30, current.max_messages_per_customer_per_week);
    if (maxWeek < maxDay) {
      throw new WhatsAppAutomationError('Weekly customer limit cannot be less than daily limit.', 'INVALID_SETTING', 400);
    }
    const tenantDailyCap = payload.tenant_daily_cap === null ? null : parseIntBounded(payload.tenant_daily_cap, 'tenant_daily_cap', 1, 100000, current.tenant_daily_cap);
    const tenantMonthlyCap = payload.tenant_monthly_cap === null ? null : parseIntBounded(payload.tenant_monthly_cap, 'tenant_monthly_cap', 1, 3000000, current.tenant_monthly_cap);
    const maxRetry = parseIntBounded(payload.max_retry_attempts, 'max_retry_attempts', 0, 10, current.max_retry_attempts);
    const baseDelay = parseIntBounded(payload.retry_base_delay_seconds, 'retry_base_delay_seconds', 10, 3600, current.retry_base_delay_seconds);
    const unusedRewardReminderDays = parseIntBounded(
      payload.unused_reward_reminder_days,
      'unused_reward_reminder_days',
      1,
      90,
      current.unused_reward_reminder_days
    );

    const bpnId = payload.business_phone_number_id !== undefined
      ? (payload.business_phone_number_id ? String(payload.business_phone_number_id).trim().slice(0, 64) : null)
      : current.business_phone_number_id;
    const displayNum = payload.display_phone_number !== undefined
      ? (payload.display_phone_number ? String(payload.display_phone_number).trim().slice(0, 32) : null)
      : current.display_phone_number;
    const defaultLang = String(payload.default_language ?? current.default_language).trim().slice(0, 16) || 'en_US';
    const timezone = String(payload.timezone ?? current.timezone).trim().slice(0, 64) || 'Asia/Kolkata';

    const nearStreakTpl = payload.quick_message_near_streak_template !== undefined
      ? validateQuickMessageTemplate(payload.quick_message_near_streak_template, 'quick_message_near_streak_template')
      : current.quick_message_near_streak_template;
    const generalTpl = payload.quick_message_general_template !== undefined
      ? validateQuickMessageTemplate(payload.quick_message_general_template, 'quick_message_general_template')
      : current.quick_message_general_template;

    const up = await client.query(
      `INSERT INTO whatsapp_automation_settings (
         company_id, enabled, business_phone_number_id, display_phone_number,
         default_language, timezone, quiet_hours_start, quiet_hours_end,
         max_messages_per_customer_per_day, max_messages_per_customer_per_week,
         tenant_daily_cap, tenant_monthly_cap, max_retry_attempts, retry_base_delay_seconds,
         unused_reward_reminder_days,
         quick_message_near_streak_template, quick_message_general_template,
         updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, CURRENT_TIMESTAMP)
       ON CONFLICT (company_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         business_phone_number_id = EXCLUDED.business_phone_number_id,
         display_phone_number = EXCLUDED.display_phone_number,
         default_language = EXCLUDED.default_language,
         timezone = EXCLUDED.timezone,
         quiet_hours_start = EXCLUDED.quiet_hours_start,
         quiet_hours_end = EXCLUDED.quiet_hours_end,
         max_messages_per_customer_per_day = EXCLUDED.max_messages_per_customer_per_day,
         max_messages_per_customer_per_week = EXCLUDED.max_messages_per_customer_per_week,
         tenant_daily_cap = EXCLUDED.tenant_daily_cap,
         tenant_monthly_cap = EXCLUDED.tenant_monthly_cap,
         max_retry_attempts = EXCLUDED.max_retry_attempts,
         retry_base_delay_seconds = EXCLUDED.retry_base_delay_seconds,
         unused_reward_reminder_days = EXCLUDED.unused_reward_reminder_days,
         quick_message_near_streak_template = EXCLUDED.quick_message_near_streak_template,
         quick_message_general_template = EXCLUDED.quick_message_general_template,
         updated_by = EXCLUDED.updated_by,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        companyId, enabled, bpnId, displayNum, defaultLang, timezone,
        qStart, qEnd, maxDay, maxWeek, tenantDailyCap, tenantMonthlyCap,
        maxRetry, baseDelay, unusedRewardReminderDays, nearStreakTpl, generalTpl, userId
      ]
    );

    const mapped = mapSettingsRow(up.rows[0], companyId);
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_SETTINGS_UPDATED',
      entityType: 'WHATSAPP_SETTINGS',
      entityId: companyId,
      oldValues: current,
      newValues: mapped,
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'whatsapp', 'WHATSAPP_UPDATED');
    return { settings: mapped, providerReadiness: getWhatsAppProviderReadiness() };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      throw new WhatsAppAutomationError('This business phone number ID is already linked to another company.', 'DUPLICATE_BUSINESS_PHONE_ID', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function listTemplates(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT * FROM whatsapp_message_templates WHERE company_id = $1 ORDER BY event_type ASC, created_at DESC`,
    [companyId]
  );
  return res.rows;
}

function validateParameterSchema(schema) {
  if (!Array.isArray(schema)) {
    throw new WhatsAppAutomationError('parameter_schema must be an array.', 'INVALID_TEMPLATE_SCHEMA', 400);
  }
  if (schema.length > 10) {
    throw new WhatsAppAutomationError('Templates may define at most 10 body parameters.', 'INVALID_TEMPLATE_SCHEMA', 400);
  }
  return schema.map((entry, idx) => {
    const varName = String(entry?.name || '').trim();
    if (!ALLOWED_TEMPLATE_VARIABLES.includes(varName)) {
      throw new WhatsAppAutomationError(
        `Unsupported template variable at index ${idx}: '${varName}'.`,
        'INVALID_TEMPLATE_VARIABLE',
        400
      );
    }
    const maxLen = Math.min(200, Math.max(1, Number.parseInt(entry?.maxLength, 10) || 64));
    return { name: varName, type: 'text', maxLength: maxLen };
  });
}

async function upsertTemplate(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const eventType = String(payload.event_type ?? payload.eventType ?? '').trim().toUpperCase();
  if (!AUTOMATION_EVENT_TYPES.includes(eventType)) {
    throw new WhatsAppAutomationError('Invalid automation event_type.', 'INVALID_EVENT_TYPE', 400);
  }
  const metaTemplateName = String(payload.meta_template_name ?? payload.metaTemplateName ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_]{2,120}$/.test(metaTemplateName)) {
    throw new WhatsAppAutomationError('meta_template_name must be lowercase alphanumeric/underscores (2-120 chars).', 'INVALID_TEMPLATE_NAME', 400);
  }
  const languageCode = String(payload.language_code ?? payload.languageCode ?? 'en_US').trim().slice(0, 16);
  const category = String(payload.category ?? 'MARKETING').trim().toUpperCase();
  if (!['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)) {
    throw new WhatsAppAutomationError('category must be MARKETING, UTILITY, or AUTHENTICATION.', 'INVALID_TEMPLATE_CATEGORY', 400);
  }
  const approvalStatus = String(payload.provider_approval_status ?? payload.providerApprovalStatus ?? 'UNVERIFIED').trim().toUpperCase();
  if (!['UNVERIFIED', 'PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED'].includes(approvalStatus)) {
    throw new WhatsAppAutomationError('Invalid provider_approval_status.', 'INVALID_APPROVAL_STATUS', 400);
  }
  const paramSchema = validateParameterSchema(payload.parameter_schema ?? payload.parameterSchema ?? []);
  const buttonType = payload.button_link_type ? String(payload.button_link_type).trim().toUpperCase() : null;
  if (buttonType && !['CUSTOMER_PORTAL', 'GENERAL_MENU'].includes(buttonType)) {
    throw new WhatsAppAutomationError('button_link_type must be CUSTOMER_PORTAL or GENERAL_MENU.', 'INVALID_BUTTON_TYPE', 400);
  }
  const buttonConfig = buttonType ? { linkType: buttonType } : null;
  const isActive = payload.is_active !== undefined ? Boolean(payload.is_active) : true;

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const id = payload.id ? validateUuid(payload.id, 'templateId') : crypto.randomUUID();
    const res = await client.query(
      `INSERT INTO whatsapp_message_templates (
         id, company_id, event_type, meta_template_name, language_code, category,
         provider_approval_status, verification_source, provider_verified_at, provider_template_id,
         last_sync_error, parameter_schema, button_config, is_active, created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ADMIN_DECLARED', NULL, NULL, NULL, $8::jsonb, $9::jsonb, $10, $11, $11)
       ON CONFLICT (company_id, meta_template_name, language_code) DO UPDATE SET
         event_type = EXCLUDED.event_type,
         category = EXCLUDED.category,
         provider_approval_status = EXCLUDED.provider_approval_status,
         verification_source = 'ADMIN_DECLARED',
         provider_verified_at = NULL,
         provider_template_id = NULL,
         last_sync_error = NULL,
         parameter_schema = EXCLUDED.parameter_schema,
         button_config = EXCLUDED.button_config,
         is_active = EXCLUDED.is_active,
         revision = whatsapp_message_templates.revision + 1,
         updated_by = EXCLUDED.updated_by,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        id, companyId, eventType, metaTemplateName, languageCode, category,
        approvalStatus, JSON.stringify(paramSchema), buttonConfig ? JSON.stringify(buttonConfig) : null,
        isActive, userId
      ]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_TEMPLATE_UPSERTED',
      entityType: 'WHATSAPP_TEMPLATE',
      entityId: res.rows[0].id,
      newValues: { event_type: eventType, meta_template_name: metaTemplateName, provider_approval_status: approvalStatus, verification_source: 'ADMIN_DECLARED', is_active: isActive },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return res.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function syncAndVerifyTemplate(companyId, userId, templateId, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(templateId, 'templateId');
  const existingRes = await dbPool.query(
    `SELECT * FROM whatsapp_message_templates WHERE id = $1 AND company_id = $2`,
    [validId, companyId]
  );
  if (existingRes.rows.length === 0) {
    throw new WhatsAppAutomationError('Template not found for this company.', 'TEMPLATE_NOT_FOUND', 404);
  }
  const tpl = existingRes.rows[0];
  const paramCount = Array.isArray(tpl.parameter_schema) ? tpl.parameter_schema.length : 0;

  // Execute provider lookup strictly OUTSIDE database transactions
  const verification = await verifyTemplateWithProvider({
    metaTemplateName: tpl.meta_template_name,
    languageCode: tpl.language_code,
    expectedCategory: tpl.category,
    expectedParamCount: paramCount,
    expectedButtonLinkType: tpl.button_config?.linkType || null
  });

  const isVerifiedOk = ['META_API_VERIFIED', 'MOCK_VERIFIED'].includes(verification.verificationSource) && Boolean(verification.compatible);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE whatsapp_message_templates
       SET verification_source = $1,
           provider_approval_status = $2,
           provider_verified_at = $3::timestamptz,
           provider_template_id = COALESCE($4, provider_template_id),
           last_sync_error = $5,
           updated_by = $6,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $7 AND company_id = $8
       RETURNING *`,
      [
        verification.verificationSource,
        verification.compatible === false && verification.providerApprovalStatus === 'APPROVED'
          ? 'UNVERIFIED'
          : verification.providerApprovalStatus,
        isVerifiedOk ? new Date() : null,
        verification.providerTemplateId || null,
        verification.safeErrorCode || null,
        userId || null,
        validId,
        companyId
      ]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_TEMPLATE_VERIFIED',
      entityType: 'WHATSAPP_TEMPLATE',
      entityId: validId,
      newValues: {
        verification_source: upd.rows[0].verification_source,
        provider_approval_status: upd.rows[0].provider_approval_status,
        compatible: Boolean(verification.compatible),
        safe_error_code: verification.safeErrorCode || null
      },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return { template: upd.rows[0], verification };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listRules(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT r.*, t.meta_template_name, t.language_code, t.provider_approval_status, t.is_active AS template_active
     FROM whatsapp_automation_rules r
     LEFT JOIN whatsapp_message_templates t ON t.id = r.template_id AND t.company_id = r.company_id
     WHERE r.company_id = $1`,
    [companyId]
  );
  const byEvent = new Map(res.rows.map((r) => [r.event_type, r]));
  return AUTOMATION_EVENT_TYPES.map((evt) => byEvent.get(evt) || {
    company_id: companyId,
    event_type: evt,
    is_enabled: false,
    template_id: null,
    trigger_config: {},
    priority: evt === 'REWARD_UNLOCKED' ? 10 : evt === 'STREAK_PROGRESS' ? 50 : 100,
    min_interval_minutes: 0,
    max_customer_per_day: null,
    max_customer_per_week: null
  });
}

function validateTriggerConfig(eventType, rawCfg = {}) {
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
    throw new WhatsAppAutomationError('trigger_config must be a JSON object.', 'INVALID_TRIGGER_CONFIG', 400);
  }
  const clean = {};
  if (rawCfg.remainingDays !== undefined) clean.remainingDays = parseIntBounded(rawCfg.remainingDays, 'remainingDays', 1, 30, 1);
  if (rawCfg.offsetDays !== undefined) clean.offsetDays = parseIntBounded(rawCfg.offsetDays, 'offsetDays', 1, 60, 1);
  if (rawCfg.unusedDays !== undefined) clean.unusedDays = parseIntBounded(rawCfg.unusedDays, 'unusedDays', 1, 90, 7);
  if (rawCfg.inactivityDays !== undefined) clean.inactivityDays = parseIntBounded(rawCfg.inactivityDays, 'inactivityDays', 3, 365, 14);
  if (rawCfg.cooldownDays !== undefined) clean.cooldownDays = parseIntBounded(rawCfg.cooldownDays, 'cooldownDays', 3, 365, 14);
  if (rawCfg.reminderHourLocal !== undefined) clean.reminderHourLocal = parseIntBounded(rawCfg.reminderHourLocal, 'reminderHourLocal', 0, 23, 10);
  if (rawCfg.minCompletedDays !== undefined) clean.minCompletedDays = parseIntBounded(rawCfg.minCompletedDays, 'minCompletedDays', 1, 364, 1);
  if (rawCfg.maxPerCycle !== undefined) clean.maxPerCycle = parseIntBounded(rawCfg.maxPerCycle, 'maxPerCycle', 1, 30, 3);
  if (rawCfg.suppressLowerStreakProgress !== undefined) clean.suppressLowerStreakProgress = Boolean(rawCfg.suppressLowerStreakProgress);
  return clean;
}

async function updateRule(companyId, userId, eventTypeRaw, payload = {}, dbPool = pool, auditContext = {}) {
  const eventType = String(eventTypeRaw || '').trim().toUpperCase();
  if (!AUTOMATION_EVENT_TYPES.includes(eventType)) {
    throw new WhatsAppAutomationError('Invalid automation event type.', 'INVALID_EVENT_TYPE', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const isEnabled = payload.is_enabled !== undefined ? Boolean(payload.is_enabled) : false;
    const templateId = payload.template_id ? validateUuid(payload.template_id, 'template_id') : null;

    if (templateId) {
      const tplRes = await client.query(
        `SELECT id, event_type, is_active FROM whatsapp_message_templates WHERE id = $1 AND company_id = $2`,
        [templateId, companyId]
      );
      if (tplRes.rows.length === 0) {
        throw new WhatsAppAutomationError('Template not found for this company.', 'TEMPLATE_NOT_FOUND', 404);
      }
      if (tplRes.rows[0].event_type !== eventType) {
        throw new WhatsAppAutomationError('Template event_type does not match rule event_type.', 'TEMPLATE_EVENT_MISMATCH', 400);
      }
    }
    if (isEnabled && !templateId) {
      throw new WhatsAppAutomationError('An active mapped template is required before enabling an automation rule.', 'TEMPLATE_REQUIRED', 400);
    }

    const triggerConfig = validateTriggerConfig(eventType, payload.trigger_config || {});
    const priority = parseIntBounded(payload.priority, 'priority', 1, 1000, eventType === 'REWARD_UNLOCKED' ? 10 : 100);
    const minInterval = parseIntBounded(payload.min_interval_minutes, 'min_interval_minutes', 0, 43200, 0);

    const up = await client.query(
      `INSERT INTO whatsapp_automation_rules (
         company_id, event_type, is_enabled, template_id, trigger_config,
         priority, min_interval_minutes, updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, CURRENT_TIMESTAMP)
       ON CONFLICT (company_id, event_type) DO UPDATE SET
         is_enabled = EXCLUDED.is_enabled,
         template_id = EXCLUDED.template_id,
         trigger_config = EXCLUDED.trigger_config,
         priority = EXCLUDED.priority,
         min_interval_minutes = EXCLUDED.min_interval_minutes,
         updated_by = EXCLUDED.updated_by,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [companyId, eventType, isEnabled, templateId, JSON.stringify(triggerConfig), priority, minInterval, userId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_RULE_UPDATED',
      entityType: 'WHATSAPP_RULE',
      entityId: up.rows[0].id,
      newValues: { event_type: eventType, is_enabled: isEnabled, template_id: templateId, trigger_config: triggerConfig },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return up.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function buildTemplateComponentsFromSchema(schema = [], variables = {}) {
  if (!Array.isArray(schema) || schema.length === 0) return [];
  const params = schema.map((def) => {
    const raw = variables[def.name] !== undefined && variables[def.name] !== null
      ? String(variables[def.name])
      : '';
    const trimmed = raw.trim().slice(0, def.maxLength || 64) || 'Customer';
    return { type: 'text', text: trimmed };
  });
  return [{ type: 'body', parameters: params }];
}

async function previewTemplate(companyId, templateId, dbPool = pool) {
  const validId = validateUuid(templateId, 'templateId');
  const res = await dbPool.query(
    `SELECT t.*, c.trade_name, c.legal_name
     FROM whatsapp_message_templates t
     JOIN companies c ON c.id = t.company_id
     WHERE t.id = $1 AND t.company_id = $2`,
    [validId, companyId]
  );
  if (res.rows.length === 0) {
    throw new WhatsAppAutomationError('Template not found.', 'TEMPLATE_NOT_FOUND', 404);
  }
  const tpl = res.rows[0];
  const syntheticVars = {
    first_name: 'Aarav',
    cafe_name: tpl.trade_name || tpl.legal_name || 'HealthyCafe',
    points_earned: '25',
    points_balance: '145',
    completed_days: '3',
    required_days: '5',
    remaining_days: '2',
    reward_name: 'Complimentary Signature Drink',
    reward_expiry: '2026-12-31',
    inactivity_days: '14',
    portal_url: 'https://portal.example.invalid/loyalty/sample',
    menu_url: 'https://menu.example.invalid/menu/sample'
  };
  return {
    template_id: tpl.id,
    meta_template_name: tpl.meta_template_name,
    language_code: tpl.language_code,
    provider_approval_status: tpl.provider_approval_status,
    synthetic: true,
    components: buildTemplateComponentsFromSchema(tpl.parameter_schema || [], syntheticVars)
  };
}

// ============================================================================
// 2. RECIPIENT IDENTITY & CONSENT ELIGIBILITY
// ============================================================================

async function evaluateCustomerMessagingEligibilityTx(client, { companyId, customerId, expectedPhoneHash = null }) {
  const custRes = await client.query(
    `SELECT id, full_name, phone_e164, is_active, phone_verification_status, phone_verification_method, whatsapp_consent
     FROM customers
     WHERE id = $1 AND company_id = $2`,
    [customerId, companyId]
  );
  if (custRes.rows.length === 0) {
    return { eligible: false, reason: 'CUSTOMER_NOT_FOUND' };
  }
  const cust = custRes.rows[0];
  if (!cust.is_active) {
    return { eligible: false, reason: 'CUSTOMER_INACTIVE' };
  }

  const currentPhoneHash = hashPhone(companyId, cust.phone_e164);
  if (expectedPhoneHash && currentPhoneHash !== expectedPhoneHash) {
    return { eligible: false, reason: 'RECIPIENT_PHONE_CHANGED' };
  }

  // Require active consent in customer_consents AND recipient-bound phone verification OR explicit webhook authorization
  const [consRes, waAuthRes] = await Promise.all([
    client.query(
      `SELECT is_granted, collection_source
       FROM customer_consents
       WHERE company_id = $1 AND customer_id = $2 AND consent_type = 'WHATSAPP_PROMOTIONAL'
       ORDER BY created_at DESC
       LIMIT 1`,
      [companyId, customerId]
    ),
    client.query(
      `SELECT 1 FROM whatsapp_recipient_authorizations
       WHERE company_id = $1 AND customer_id = $2 AND phone_hash = $3 AND revoked_at IS NULL
       LIMIT 1`,
      [companyId, customerId, currentPhoneHash]
    )
  ]);
  const consentGranted = consRes.rows.length > 0
    ? Boolean(consRes.rows[0].is_granted)
    : Boolean(cust.whatsapp_consent);

  if (!consentGranted) {
    return { eligible: false, reason: 'WHATSAPP_CONSENT_MISSING_OR_WITHDRAWN' };
  }

  // Strictly bind authorization to the exact current normalized mobile identity
  const hasRecipientBoundWaAuth = waAuthRes.rows.length > 0;
  if (cust.phone_verification_status !== 'VERIFIED' && !hasRecipientBoundWaAuth) {
    return { eligible: false, reason: 'MOBILE_OWNERSHIP_UNVERIFIED' };
  }

  return {
    eligible: true,
    customer: cust,
    phoneHash: currentPhoneHash,
    maskedPhone: maskPhoneNumber(cust.phone_e164)
  };
}

function normalizeDisplayPhoneDigits(displayPhoneNumber) {
  const digits = String(displayPhoneNumber || '').replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function buildWhatsAppConnectPayload(settings, cafeName = 'HealthyCafe', opaqueToken = null, expiresAt = null) {
  const digits = normalizeDisplayPhoneDigits(settings?.display_phone_number);
  const prodReady = process.env.NODE_ENV !== 'production' || getWhatsAppProviderReadiness().ready;
  if (!settings?.enabled || !digits || !prodReady) {
    return {
      available: false,
      reason: !settings?.enabled
        ? 'WHATSAPP_AUTOMATION_DISABLED'
        : !digits
          ? 'BUSINESS_PHONE_UNCONFIGURED'
          : 'WHATSAPP_PROVIDER_UNAVAILABLE'
    };
  }
  const commandText = opaqueToken ? `CONFIRM WHATSAPP ${opaqueToken}` : 'CONFIRM WHATSAPP';
  return {
    available: true,
    display_phone_number: settings.display_phone_number,
    command_text: commandText,
    wa_url: `https://wa.me/${digits}?text=${encodeURIComponent(commandText)}`,
    consent_notice: `Send this pre-filled message from your registered WhatsApp number to authorize ${cafeName} loyalty updates and reward alerts. Reply STOP anytime to unsubscribe.`,
    expires_at: expiresAt ? new Date(expiresAt).toISOString() : null
  };
}

async function issueWhatsAppAuthorizationTokenTx(client, {
  companyId,
  customerId,
  phoneE164,
  sourceContext = 'QR_REGISTRATION'
}) {
  const rawToken = `wa_${crypto.randomBytes(18).toString('base64url')}`;
  const tokenHash = hashOpaqueToken(rawToken);
  const phoneHash = hashPhone(companyId, phoneE164);

  // Invalidate prior unconsumed tokens for same (company, customer, sourceContext)
  await client.query(
    `UPDATE whatsapp_authorization_tokens
     SET invalidated_at = CURRENT_TIMESTAMP
     WHERE company_id = $1 AND customer_id = $2 AND source_context = $3
       AND consumed_at IS NULL AND invalidated_at IS NULL`,
    [companyId, customerId, sourceContext]
  );

  const ins = await client.query(
    `INSERT INTO whatsapp_authorization_tokens (
       id, company_id, customer_id, phone_hash, token_hash, source_context, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP + INTERVAL '30 minutes')
     RETURNING expires_at`,
    [crypto.randomUUID(), companyId, customerId, phoneHash, tokenHash, sourceContext]
  );

  return {
    rawToken,
    expiresAt: ins.rows[0]?.expires_at || null
  };
}

async function getPublicWhatsAppConnectAvailability(companyId, dbPool = pool) {
  const [setRes, compRes] = await Promise.all([
    dbPool.query(`SELECT * FROM whatsapp_automation_settings WHERE company_id = $1`, [companyId]),
    dbPool.query(`SELECT trade_name, legal_name FROM companies WHERE id = $1`, [companyId])
  ]);
  const settings = mapSettingsRow(setRes.rows[0] || null, companyId);
  const cafeName = compRes.rows[0]?.trade_name || compRes.rows[0]?.legal_name || 'HealthyCafe';
  const payload = buildWhatsAppConnectPayload(settings, cafeName, null, null);
  return {
    available: payload.available,
    reason: payload.reason || null,
    display_phone_number: payload.display_phone_number || null,
    consent_notice: payload.consent_notice || null
  };
}

async function getCustomerWhatsAppConnectLink(companyId, userId, customerId, sourceContext = 'ADMIN_CRM', dbPool = pool) {
  const validCustomerId = validateUuid(customerId, 'customerId');
  const allowedCtx = ['QR_REGISTRATION', 'ADMIN_CRM', 'POS_CHECKOUT', 'GROUP_CHECKIN', 'PORTAL_LINK'].includes(sourceContext)
    ? sourceContext
    : 'ADMIN_CRM';
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const [setRes, custRes, compRes] = await Promise.all([
      client.query(`SELECT * FROM whatsapp_automation_settings WHERE company_id = $1`, [companyId]),
      client.query(`SELECT id, phone_e164, is_active FROM customers WHERE id = $1 AND company_id = $2 FOR UPDATE`, [validCustomerId, companyId]),
      client.query(`SELECT trade_name, legal_name FROM companies WHERE id = $1`, [companyId])
    ]);
    if (custRes.rows.length === 0) {
      throw new WhatsAppAutomationError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
    }
    const cust = custRes.rows[0];
    if (!cust.is_active) {
      throw new WhatsAppAutomationError('Cannot generate WhatsApp connection link for inactive customer.', 'CUSTOMER_INACTIVE', 409);
    }
    const settings = mapSettingsRow(setRes.rows[0] || null, companyId);
    const cafeName = compRes.rows[0]?.trade_name || compRes.rows[0]?.legal_name || 'HealthyCafe';
    const baseCheck = buildWhatsAppConnectPayload(settings, cafeName, null, null);
    if (!baseCheck.available) {
      await client.query('COMMIT');
      return baseCheck;
    }
    const issued = await issueWhatsAppAuthorizationTokenTx(client, {
      companyId,
      customerId: validCustomerId,
      phoneE164: cust.phone_e164,
      sourceContext: allowedCtx
    });
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_CONNECT_LINK_ISSUED',
      entityType: 'CUSTOMER',
      entityId: validCustomerId,
      newValues: { source_context: allowedCtx }
    });
    await client.query('COMMIT');
    return buildWhatsAppConnectPayload(settings, cafeName, issued.rawToken, issued.expiresAt);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function validateQuickMessageTemplate(raw, fieldName) {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  if (clean.length < 10 || clean.length > 1000) {
    throw new WhatsAppAutomationError(
      `${fieldName} must be between 10 and 1000 characters.`,
      'INVALID_QUICK_TEMPLATE',
      400
    );
  }
  return clean;
}

function renderQuickMessageTemplate(templateStr, vars = {}) {
  return String(templateStr || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null) {
      return String(vars[key]);
    }
    return match;
  });
}

async function updateQuickMessageTemplates(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const nearRaw = payload.quick_message_near_streak_template ?? payload.nearStreakTemplate;
  const genRaw = payload.quick_message_general_template ?? payload.generalTemplate;

  if (nearRaw === undefined && genRaw === undefined) {
    throw new WhatsAppAutomationError('Provide at least one template to update.', 'INVALID_QUICK_TEMPLATE', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM whatsapp_automation_settings WHERE company_id = $1 FOR UPDATE`,
      [companyId]
    );
    const current = mapSettingsRow(curRes.rows[0] || null, companyId);

    const nextNear = nearRaw !== undefined
      ? validateQuickMessageTemplate(nearRaw, 'Near-streak template')
      : current.quick_message_near_streak_template;
    const nextGeneral = genRaw !== undefined
      ? validateQuickMessageTemplate(genRaw, 'General message template')
      : current.quick_message_general_template;

    const up = await client.query(
      `INSERT INTO whatsapp_automation_settings (
         company_id, quick_message_near_streak_template, quick_message_general_template, updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT (company_id) DO UPDATE SET
         quick_message_near_streak_template = EXCLUDED.quick_message_near_streak_template,
         quick_message_general_template = EXCLUDED.quick_message_general_template,
         updated_by = EXCLUDED.updated_by,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [companyId, nextNear, nextGeneral, userId]
    );

    const mapped = mapSettingsRow(up.rows[0], companyId);
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_QUICK_TEMPLATES_UPDATED',
      entityType: 'WHATSAPP_SETTINGS',
      entityId: companyId,
      oldValues: {
        quick_message_near_streak_template: current.quick_message_near_streak_template,
        quick_message_general_template: current.quick_message_general_template
      },
      newValues: {
        quick_message_near_streak_template: mapped.quick_message_near_streak_template,
        quick_message_general_template: mapped.quick_message_general_template
      },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return {
      quick_message_near_streak_template: mapped.quick_message_near_streak_template,
      quick_message_general_template: mapped.quick_message_general_template
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function getQuickWhatsAppMessageDraft(companyId, customerId, dbPool = pool) {
  const validCustomerId = validateUuid(customerId, 'customerId');

  const [custRes, setRes, compRes, cycleRes, pubProgRes] = await Promise.all([
    dbPool.query(
      `SELECT id, full_name, phone_e164, is_active, whatsapp_consent, loyalty_consent
       FROM customers
       WHERE id = $1 AND company_id = $2
       LIMIT 1`,
      [validCustomerId, companyId]
    ),
    dbPool.query(`SELECT * FROM whatsapp_automation_settings WHERE company_id = $1 LIMIT 1`, [companyId]),
    dbPool.query(`SELECT trade_name, legal_name FROM companies WHERE id = $1 LIMIT 1`, [companyId]),
    dbPool.query(
      `SELECT c.completed_days, c.required_streak_days, v.reward_type,
              p.name AS reward_product_name_snapshot, v.reward_quantity,
              v.reward_discount_percent, v.reward_discount_amount, v.reward_bonus_points
       FROM loyalty_streak_cycles c
       JOIN loyalty_program_versions v ON v.id = c.program_version_id AND v.company_id = c.company_id
       LEFT JOIN products p ON p.id = v.reward_product_id AND p.company_id = v.company_id
       WHERE c.company_id = $1 AND c.customer_id = $2 AND c.status = 'IN_PROGRESS'
       ORDER BY c.updated_at DESC
       LIMIT 1`,
      [companyId, validCustomerId]
    ),
    dbPool.query(
      `SELECT v.required_streak_days, v.reward_type,
              p.name AS reward_product_name_snapshot, v.reward_quantity,
              v.reward_discount_percent, v.reward_discount_amount, v.reward_bonus_points
       FROM loyalty_settings s
       JOIN loyalty_program_versions v
         ON v.program_id = s.active_program_id
        AND v.company_id = s.company_id
        AND v.status = 'PUBLISHED'
       LEFT JOIN products p ON p.id = v.reward_product_id AND p.company_id = v.company_id
       WHERE s.company_id = $1
         AND s.is_loyalty_enabled = TRUE
       ORDER BY v.version_number DESC
       LIMIT 1`,
      [companyId]
    )
  ]);

  if (custRes.rows.length === 0) {
    throw new WhatsAppAutomationError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
  }
  const cust = custRes.rows[0];
  if (!cust.is_active) {
    throw new WhatsAppAutomationError('Cannot send WhatsApp message to an inactive customer.', 'CUSTOMER_INACTIVE', 409);
  }

  const settings = mapSettingsRow(setRes.rows[0] || null, companyId);
  const cafeName = compRes.rows[0]?.trade_name || compRes.rows[0]?.legal_name || 'HealthyCafe';
  const digits = normalizeDisplayPhoneDigits(cust.phone_e164);

  const activeCycle = cycleRes.rows[0] || null;
  const pubProg = pubProgRes.rows[0] || null;
  const sourceRule = activeCycle || pubProg;

  const completedVisits = activeCycle ? Number(activeCycle.completed_days || 0) : 0;
  const requiredVisits = sourceRule ? Number(sourceRule.required_streak_days || 1) : 1;
  const remainingVisits = sourceRule ? Math.max(1, requiredVisits - completedVisits) : 1;
  const visitWord = remainingVisits === 1 ? 'visit' : 'visits';
  const rewardText = sourceRule ? formatRewardDisplayName(sourceRule) : 'a free reward';

  const fullName = String(cust.full_name || 'Customer').trim() || 'Customer';
  const firstName = fullName.split(/\s+/)[0] || fullName;

  const templateVars = {
    name: fullName,
    first_name: firstName,
    remaining_visits: String(remainingVisits),
    visit_word: visitWord,
    completed_visits: String(completedVisits),
    required_visits: String(requiredVisits),
    reward_text: rewardText,
    cafe_name: cafeName
  };

  const nearRendered = renderQuickMessageTemplate(settings.quick_message_near_streak_template, templateVars);
  const generalRendered = renderQuickMessageTemplate(settings.quick_message_general_template, templateVars);

  return {
    customer_id: cust.id,
    full_name: fullName,
    masked_phone: maskPhoneNumber(cust.phone_e164),
    has_valid_phone: Boolean(digits),
    whatsapp_consent: Boolean(cust.whatsapp_consent),
    loyalty_consent: Boolean(cust.loyalty_consent),
    streak: {
      in_progress: Boolean(activeCycle),
      has_active_program: Boolean(sourceRule),
      completed_visits: completedVisits,
      required_visits: sourceRule ? requiredVisits : null,
      remaining_visits: sourceRule ? remainingVisits : null,
      reward_text: rewardText
    },
    templates: {
      near_streak: settings.quick_message_near_streak_template,
      general: settings.quick_message_general_template
    },
    rendered: {
      near_streak: nearRendered,
      general: generalRendered
    },
    wa_urls: {
      near_streak: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(nearRendered)}` : null,
      general: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(generalRendered)}` : null
    },
    placeholders: [
      '{{name}}',
      '{{first_name}}',
      '{{remaining_visits}}',
      '{{visit_word}}',
      '{{completed_visits}}',
      '{{required_visits}}',
      '{{reward_text}}',
      '{{cafe_name}}'
    ]
  };
}

async function openQuickWhatsAppMessage(companyId, userId, customerId, payload = {}, dbPool = pool, auditContext = {}) {
  const validCustomerId = validateUuid(customerId, 'customerId');
  const rawMessage = typeof (payload.messageText ?? payload.message_text) === 'string'
    ? String(payload.messageText ?? payload.message_text).trim()
    : '';
  if (!rawMessage || rawMessage.length > 1000) {
    throw new WhatsAppAutomationError(
      'Message text must be between 1 and 1000 characters.',
      'INVALID_QUICK_MESSAGE',
      400
    );
  }
  const templateType = ['NEAR_STREAK', 'GENERAL', 'CUSTOM'].includes(String(payload.templateType || '').toUpperCase())
    ? String(payload.templateType).toUpperCase()
    : 'CUSTOM';

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const custRes = await client.query(
      `SELECT id, phone_e164, is_active, whatsapp_consent
       FROM customers
       WHERE id = $1 AND company_id = $2
       LIMIT 1`,
      [validCustomerId, companyId]
    );
    if (custRes.rows.length === 0) {
      throw new WhatsAppAutomationError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
    }
    const cust = custRes.rows[0];
    if (!cust.is_active) {
      throw new WhatsAppAutomationError('Cannot send WhatsApp message to an inactive customer.', 'CUSTOMER_INACTIVE', 409);
    }
    const digits = normalizeDisplayPhoneDigits(cust.phone_e164);
    if (!digits) {
      throw new WhatsAppAutomationError('Customer does not have a valid WhatsApp mobile number.', 'INVALID_PHONE', 400);
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_QUICK_LINK_OPENED',
      entityType: 'CUSTOMER',
      entityId: validCustomerId,
      newValues: {
        template_type: templateType,
        whatsapp_consent: Boolean(cust.whatsapp_consent),
        message_length: rawMessage.length
      },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return {
      customer_id: cust.id,
      masked_phone: maskPhoneNumber(cust.phone_e164),
      whatsapp_consent: Boolean(cust.whatsapp_consent),
      wa_url: `https://wa.me/${digits}?text=${encodeURIComponent(rawMessage)}`
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 3. TRANSACTIONAL OUTBOX ENQUEUE (FAIL-SAFE SAVEPOINT PATTERN)
// ============================================================================

async function enqueueWhatsappAutomationEventTx(client, {
  companyId,
  customerId,
  eventType,
  sourceEventRef = null,
  sourceEntityId = null,
  idempotencyKey,
  variables = {},
  scheduledAt = null
}) {
  if (!companyId || !customerId || !AUTOMATION_EVENT_TYPES.includes(eventType) || !idempotencyKey) {
    return null;
  }

  await client.query('SAVEPOINT sp_wa_enqueue');
  try {
    const [setRes, ruleRes] = await Promise.all([
      client.query(`SELECT enabled FROM whatsapp_automation_settings WHERE company_id = $1`, [companyId]),
      client.query(
        `SELECT r.*, t.id AS tpl_id, t.meta_template_name, t.language_code, t.category,
                t.provider_approval_status, t.verification_source, t.provider_verified_at,
                t.parameter_schema, t.button_config, t.is_active AS tpl_active
         FROM whatsapp_automation_rules r
         JOIN whatsapp_message_templates t ON t.id = r.template_id AND t.company_id = r.company_id
         WHERE r.company_id = $1 AND r.event_type = $2`,
        [companyId, eventType]
      )
    ]);

    if (!setRes.rows[0]?.enabled) {
      await client.query('RELEASE SAVEPOINT sp_wa_enqueue');
      return null;
    }
    const rule = ruleRes.rows[0];
    if (!rule || !rule.is_enabled || !isTemplateEligibleForDispatch(rule).ok) {
      await client.query('RELEASE SAVEPOINT sp_wa_enqueue');
      return null;
    }

    // Threshold check for STREAK_NEAR_REWARD
    if (eventType === 'STREAK_NEAR_REWARD') {
      const targetRemaining = Number(rule.trigger_config?.remainingDays ?? 1);
      const actualRemaining = Number(variables?.remaining_days);
      if (!Number.isInteger(actualRemaining) || actualRemaining <= 0 || actualRemaining !== targetRemaining) {
        await client.query('RELEASE SAVEPOINT sp_wa_enqueue');
        return null;
      }
    }

    // Priority suppression: if STREAK_PROGRESS is triggered alongside REWARD_UNLOCKED for same cycle/invoice
    if (eventType === 'STREAK_PROGRESS' && sourceEntityId && rule.trigger_config?.suppressLowerStreakProgress !== false) {
      const higherRes = await client.query(
        `SELECT 1 FROM whatsapp_message_outbox
         WHERE company_id = $1 AND customer_id = $2
           AND event_type = 'REWARD_UNLOCKED'
           AND (source_entity_id = $3 OR source_event_ref = $3::text)
           AND status NOT IN ('CANCELLED', 'SUPPRESSED')
         LIMIT 1`,
        [companyId, customerId, sourceEntityId]
      );
      if (higherRes.rows.length > 0) {
        await client.query('RELEASE SAVEPOINT sp_wa_enqueue');
        return null;
      }
    }

    const elig = await evaluateCustomerMessagingEligibilityTx(client, { companyId, customerId });
    const custNameRes = elig.customer
      ? { rows: [elig.customer] }
      : await client.query(`SELECT full_name, phone_e164 FROM customers WHERE id = $1 AND company_id = $2`, [customerId, companyId]);
    const custRow = custNameRes.rows[0];
    if (!custRow) {
      await client.query('RELEASE SAVEPOINT sp_wa_enqueue');
      return null;
    }

    const compRes = await client.query(`SELECT trade_name, legal_name FROM companies WHERE id = $1`, [companyId]);
    const firstName = String(custRow.full_name || 'Guest').trim().split(/\s+/)[0].slice(0, 40);
    const enrichedVars = {
      first_name: firstName,
      cafe_name: compRes.rows[0]?.trade_name || compRes.rows[0]?.legal_name || 'HealthyCafe',
      ...variables
    };

    const snapshot = {
      meta_template_name: rule.meta_template_name,
      language_code: rule.language_code,
      category: rule.category,
      parameter_schema: rule.parameter_schema || [],
      components: buildTemplateComponentsFromSchema(rule.parameter_schema || [], enrichedVars)
    };

    const phoneHash = elig.phoneHash || hashPhone(companyId, custRow.phone_e164);
    const maskedPhone = elig.maskedPhone || maskPhoneNumber(custRow.phone_e164);
    const initialStatus = elig.eligible ? 'QUEUED' : 'SUPPRESSED';
    const suppressionReason = elig.eligible ? null : elig.reason;

    const insRes = await client.query(
      `INSERT INTO whatsapp_message_outbox (
         id, company_id, customer_id, event_type, source_event_ref, source_entity_id,
         template_id, template_snapshot, recipient_phone_hash, recipient_masked,
         idempotency_key, status, scheduled_at, suppression_reason
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8::jsonb, $9, $10,
         $11, $12, COALESCE($13::timestamptz, CURRENT_TIMESTAMP), $14
       )
       ON CONFLICT (company_id, idempotency_key) DO UPDATE
         SET status = EXCLUDED.status,
             suppression_reason = NULL,
             template_id = EXCLUDED.template_id,
             template_snapshot = EXCLUDED.template_snapshot,
             recipient_phone_hash = EXCLUDED.recipient_phone_hash,
             recipient_masked = EXCLUDED.recipient_masked,
             scheduled_at = EXCLUDED.scheduled_at,
             updated_at = CURRENT_TIMESTAMP
         WHERE whatsapp_message_outbox.status = 'SUPPRESSED'
           AND EXCLUDED.status = 'QUEUED'
       RETURNING id, status`,
      [
        crypto.randomUUID(),
        companyId,
        customerId,
        eventType,
        sourceEventRef,
        sourceEntityId,
        rule.tpl_id,
        JSON.stringify(snapshot),
        phoneHash,
        maskedPhone,
        idempotencyKey,
        initialStatus,
        scheduledAt,
        suppressionReason
      ]
    );

    await client.query('RELEASE SAVEPOINT sp_wa_enqueue');
    return insRes.rows[0] || null;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT sp_wa_enqueue').catch(() => {});
    // Persist durable recovery item within caller Tx (if caller Tx rolls back, recovery rolls back too)
    try {
      await client.query('SAVEPOINT sp_wa_recovery_enqueue');
      await client.query(
        `INSERT INTO whatsapp_outbox_recovery_queue (
           id, company_id, customer_id, event_type, source_event_ref, source_entity_id,
           idempotency_key, variables_json, scheduled_at, status, last_error
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, 'PENDING', $10)
         ON CONFLICT (company_id, idempotency_key) DO NOTHING`,
        [
          crypto.randomUUID(),
          companyId,
          customerId,
          eventType,
          sourceEventRef,
          sourceEntityId,
          idempotencyKey,
          JSON.stringify(variables || {}),
          scheduledAt,
          String(err?.message || 'OUTBOX_ENQUEUE_FAILED').slice(0, 200)
        ]
      );
      await client.query('RELEASE SAVEPOINT sp_wa_recovery_enqueue');
      return { recoveredDeferred: true, idempotencyKey };
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT sp_wa_recovery_enqueue').catch(() => {});
      return null;
    }
  }
}

async function revokeWhatsappAuthorizationsForCustomerTx(client, { companyId, customerId, reason }) {
  const safeReason = String(reason || 'AUTHORIZATION_REVOKED').slice(0, 160);
  await client.query(
    `UPDATE whatsapp_recipient_authorizations
     SET revoked_at = CURRENT_TIMESTAMP,
         revoked_reason = $1
     WHERE company_id = $2 AND customer_id = $3 AND revoked_at IS NULL`,
    [safeReason, companyId, customerId]
  ).catch((e) => {
    if (e.code !== '42P01') throw e;
  });
  await client.query(
    `UPDATE whatsapp_authorization_tokens
     SET invalidated_at = CURRENT_TIMESTAMP
     WHERE company_id = $1 AND customer_id = $2 AND consumed_at IS NULL AND invalidated_at IS NULL`,
    [companyId, customerId]
  ).catch((e) => {
    if (e.code !== '42P01') throw e;
  });
}

async function suppressPendingWhatsappForCustomerTx(client, { companyId, customerId, reason }) {
  const reasonStr = String(reason || 'SUPPRESSED').slice(0, 160);
  if (['PHONE_CHANGED', 'CUSTOMER_DEACTIVATED', 'WHATSAPP_CONSENT_WITHDRAWN', 'PORTAL_WHATSAPP_CONSENT_WITHDRAWN', 'INBOUND_WHATSAPP_STOP', 'META_131050_USER_OPT_OUT'].includes(reasonStr)) {
    await revokeWhatsappAuthorizationsForCustomerTx(client, { companyId, customerId, reason: reasonStr });
  }
  const res = await client.query(
    `UPDATE whatsapp_message_outbox
     SET status = 'SUPPRESSED',
         suppression_reason = $1,
         cap_slot_reserved_at = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE company_id = $2
       AND customer_id = $3
       AND status IN ('QUEUED', 'RETRY_SCHEDULED')`,
    [reasonStr, companyId, customerId]
  ).catch((e) => {
    if (e.code === '42P01') return { rowCount: 0 };
    throw e;
  });
  return res.rowCount || 0;
}

// ============================================================================
// 4. PRE-DISPATCH VALIDATION & DELIVERY WORKER
// ============================================================================

async function isSourceEventStillValidTx(client, msg) {
  if (msg.event_type === 'POINTS_EARNED' && msg.source_entity_id) {
    // Suppress if the underlying invoice points transaction was reversed
    const rev = await client.query(
      `SELECT 1 FROM loyalty_point_transactions
       WHERE company_id = $1 AND customer_id = $2
         AND invoice_id = (SELECT invoice_id FROM loyalty_point_transactions WHERE id = $3 LIMIT 1)
         AND points_delta < 0
       LIMIT 1`,
      [msg.company_id, msg.customer_id, msg.source_entity_id]
    );
    if (rev.rows.length > 0) return { valid: false, reason: 'SOURCE_POINTS_REVERSED' };
  }

  if ((msg.event_type === 'REWARD_UNLOCKED' || msg.event_type === 'REWARD_EXPIRY_REMINDER') && msg.source_entity_id) {
    const rw = await client.query(
      `SELECT reward_type, status, expires_at FROM loyalty_customer_rewards WHERE id = $1 AND company_id = $2`,
      [msg.source_entity_id, msg.company_id]
    );
    if (rw.rows.length === 0) return { valid: false, reason: 'REWARD_NOT_FOUND' };
    const r = rw.rows[0];
    const isUnlockedBonus = msg.event_type === 'REWARD_UNLOCKED' && r.reward_type === 'BONUS_POINTS' && r.status === 'FULFILLED';
    if (!isUnlockedBonus && (r.status !== 'AVAILABLE' || (r.expires_at && new Date(r.expires_at).getTime() <= Date.now()))) {
      return { valid: false, reason: `REWARD_NOT_AVAILABLE_${r.status}` };
    }
  }

  if (msg.event_type === 'STREAK_REMINDER' && msg.source_entity_id) {
    const cyc = await client.query(
      `SELECT status, last_qualifying_date::text AS last_qual_str
       FROM loyalty_streak_cycles
       WHERE id = $1 AND company_id = $2`,
      [msg.source_entity_id, msg.company_id]
    );
    if (cyc.rows.length === 0 || cyc.rows[0].status !== 'IN_PROGRESS') {
      return { valid: false, reason: 'STREAK_CYCLE_NO_LONGER_ACTIVE' };
    }
    const todayStr = msg.source_event_ref;
    if (todayStr && cyc.rows[0].last_qual_str &&
        String(cyc.rows[0].last_qual_str).slice(0, 10) >= todayStr) {
      return { valid: false, reason: 'CUSTOMER_ALREADY_QUALIFIED_TODAY' };
    }
  }

  if (msg.event_type === 'CUSTOMER_REENGAGEMENT' && msg.scheduled_at) {
    const actRes = await client.query(
      `SELECT 1 FROM invoices
       WHERE company_id = $1 AND customer_id = $2
         AND is_deleted = FALSE AND payment_status = 'PAID'
         AND created_at > $3
       LIMIT 1`,
      [msg.company_id, msg.customer_id, msg.scheduled_at]
    );
    if (actRes.rows.length > 0) {
      return { valid: false, reason: 'CUSTOMER_RETURNED_BEFORE_DISPATCH' };
    }
  }

  return { valid: true };
}

function isInsideQuietHours(settings, nowDate = new Date()) {
  try {
    const timeStr = new Intl.DateTimeFormat('en-GB', {
      timeZone: settings.timezone || 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(nowDate);
    const start = String(settings.quiet_hours_start || '22:00:00');
    const end = String(settings.quiet_hours_end || '08:00:00');
    if (start === end) return false;
    if (start > end) {
      // Crosses midnight (e.g. 22:00 -> 08:00)
      return timeStr >= start || timeStr < end;
    }
    return timeStr >= start && timeStr < end;
  } catch {
    return false;
  }
}

async function checkAndReserveFrequencyCapsTx(client, settings, msg) {
  await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [
    lockKeyInt(msg.company_id),
    lockKeyInt('wa_freq_cap')
  ]);
  const tz = settings.timezone || 'Asia/Kolkata';
  const countsRes = await client.query(
    `SELECT
       COUNT(*) FILTER (
         WHERE customer_id = $2
           AND (COALESCE(accepted_at, cap_slot_reserved_at) AT TIME ZONE $3)::date = (CURRENT_TIMESTAMP AT TIME ZONE $3)::date
       )::int AS cust_day,
       COUNT(*) FILTER (
         WHERE customer_id = $2
           AND COALESCE(accepted_at, cap_slot_reserved_at) >= (date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE $3) - INTERVAL '6 days') AT TIME ZONE $3
       )::int AS cust_week,
       COUNT(*) FILTER (
         WHERE (COALESCE(accepted_at, cap_slot_reserved_at) AT TIME ZONE $3)::date = (CURRENT_TIMESTAMP AT TIME ZONE $3)::date
       )::int AS tenant_day,
       COUNT(*) FILTER (
         WHERE date_trunc('month', COALESCE(accepted_at, cap_slot_reserved_at) AT TIME ZONE $3)
             = date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE $3)
       )::int AS tenant_month
     FROM whatsapp_message_outbox
     WHERE company_id = $1
       AND id <> $4
       AND (
         status IN ('PROVIDER_ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'DELIVERY_UNKNOWN')
         OR (status = 'PROCESSING' AND cap_slot_reserved_at IS NOT NULL AND lease_expires_at > CURRENT_TIMESTAMP)
       )`,
    [msg.company_id, msg.customer_id, tz, msg.id]
  );
  const c = countsRes.rows[0];
  if (c.cust_day >= settings.max_messages_per_customer_per_day) {
    return { allowed: false, reason: 'CUSTOMER_DAILY_FREQUENCY_CAP' };
  }
  if (c.cust_week >= settings.max_messages_per_customer_per_week) {
    return { allowed: false, reason: 'CUSTOMER_WEEKLY_FREQUENCY_CAP' };
  }
  if (settings.tenant_daily_cap && c.tenant_day >= settings.tenant_daily_cap) {
    return { allowed: false, reason: 'TENANT_DAILY_CAP_REACHED' };
  }
  if (settings.tenant_monthly_cap && c.tenant_month >= settings.tenant_monthly_cap) {
    return { allowed: false, reason: 'TENANT_MONTHLY_CAP_REACHED' };
  }
  return { allowed: true };
}

async function processSingleClaimedOutboxMessage(msg, dbPool = pool) {
  const preClient = await dbPool.connect();
  let sendParams = null;
  let maxRetryAttempts = 3;
  let baseDelaySec = 60;

  try {
    await preClient.query('BEGIN');
    const [setRes, ruleRes] = await Promise.all([
      preClient.query(`SELECT * FROM whatsapp_automation_settings WHERE company_id = $1`, [msg.company_id]),
      preClient.query(
        `SELECT r.*, t.is_active AS tpl_active, t.provider_approval_status,
                t.verification_source, t.provider_verified_at, t.category AS tpl_category
         FROM whatsapp_automation_rules r
         JOIN whatsapp_message_templates t ON t.id = r.template_id AND t.company_id = r.company_id
         WHERE r.company_id = $1 AND r.event_type = $2`,
        [msg.company_id, msg.event_type]
      )
    ]);

    const settings = mapSettingsRow(setRes.rows[0] || null, msg.company_id);
    maxRetryAttempts = settings.max_retry_attempts;
    baseDelaySec = settings.retry_base_delay_seconds;
    const rule = ruleRes.rows[0];

    let suppressReason = null;
    if (!settings.enabled) suppressReason = 'GLOBAL_AUTOMATION_DISABLED';
    else if (!rule || !rule.is_enabled) suppressReason = 'RULE_OR_TEMPLATE_DISABLED';
    else {
      const tplCheck = isTemplateEligibleForDispatch(rule);
      if (!tplCheck.ok) suppressReason = tplCheck.reason;
    }

    if (!suppressReason) {
      const elig = await evaluateCustomerMessagingEligibilityTx(preClient, {
        companyId: msg.company_id,
        customerId: msg.customer_id,
        expectedPhoneHash: msg.recipient_phone_hash
      });
      if (!elig.eligible) {
        suppressReason = elig.reason;
      } else {
        sendParams = {
          companyId: msg.company_id,
          recipient: elig.customer.phone_e164,
          templateName: msg.template_snapshot?.meta_template_name,
          languageCode: msg.template_snapshot?.language_code || settings.default_language,
          templateCategory: rule.tpl_category || msg.template_snapshot?.category || 'MARKETING',
          components: msg.template_snapshot?.components || [],
          logicalMessageId: msg.id,
          phoneNumberId: settings.business_phone_number_id
        };
      }
    }

    if (!suppressReason) {
      const srcCheck = await isSourceEventStillValidTx(preClient, msg);
      if (!srcCheck.valid) suppressReason = srcCheck.reason;
    }

    if (!suppressReason && isInsideQuietHours(settings)) {
      await preClient.query(
        `UPDATE whatsapp_message_outbox
         SET status = 'RETRY_SCHEDULED',
             next_retry_at = CURRENT_TIMESTAMP + INTERVAL '30 minutes',
             lease_expires_at = NULL,
             cap_slot_reserved_at = NULL,
             suppression_reason = 'DEFERRED_QUIET_HOURS',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [msg.id]
      );
      await preClient.query('COMMIT');
      return { status: 'DEFERRED_QUIET_HOURS' };
    }

    if (!suppressReason) {
      const capCheck = await checkAndReserveFrequencyCapsTx(preClient, settings, msg);
      if (!capCheck.allowed) suppressReason = capCheck.reason;
    }

    if (suppressReason) {
      await preClient.query(
        `UPDATE whatsapp_message_outbox
         SET status = 'SUPPRESSED',
             suppression_reason = $1,
             lease_expires_at = NULL,
             cap_slot_reserved_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [suppressReason, msg.id]
      );
      await preClient.query(
        `INSERT INTO whatsapp_message_attempts (company_id, outbox_message_id, attempt_number, completed_at, outcome, safe_error_code)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP, 'SUPPRESSED', $4)`,
        [msg.company_id, msg.id, msg.attempt_count + 1, suppressReason.slice(0, 80)]
      );
      await preClient.query('COMMIT');
      return { status: 'SUPPRESSED', reason: suppressReason };
    }

    // Reserve frequency cap slot and mark dispatch_started_at before releasing DB transaction
    await preClient.query(
      `UPDATE whatsapp_message_outbox
       SET cap_slot_reserved_at = CURRENT_TIMESTAMP,
           dispatch_started_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [msg.id]
    );
    await preClient.query('COMMIT');
  } catch (err) {
    await preClient.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    preClient.release();
  }

  // External HTTP call happens strictly OUTSIDE any database transaction!
  let sendResult;
  try {
    sendResult = await sendTemplateMessage(sendParams);
  } catch (err) {
    sendResult = {
      outcome: 'TRANSIENT_FAILURE',
      safeErrorCode: String(err?.code || 'PROVIDER_UNAVAILABLE').slice(0, 80),
      retryable: true
    };
  }

  // Persist dispatch outcome
  const postClient = await dbPool.connect();
  try {
    await postClient.query('BEGIN');
    const nextAttempt = msg.attempt_count + 1;

    await postClient.query(
      `INSERT INTO whatsapp_message_attempts (
         company_id, outbox_message_id, attempt_number, completed_at, outcome, safe_error_code, provider_message_id
       ) VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5, $6)`,
      [msg.company_id, msg.id, nextAttempt, sendResult.outcome, sendResult.safeErrorCode || null, sendResult.providerMessageId || null]
    );

    if (sendResult.outcome === 'ACCEPTED') {
      await postClient.query(
        `UPDATE whatsapp_message_outbox
         SET status = 'PROVIDER_ACCEPTED',
             attempt_count = $1,
             provider_message_id = $2,
             accepted_at = CURRENT_TIMESTAMP,
             lease_expires_at = NULL,
             cap_slot_reserved_at = NULL,
             safe_error_code = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [nextAttempt, sendResult.providerMessageId, msg.id]
      );

      // Reconcile any early Meta delivery status webhooks that arrived before wamid persistence
      const earlyEvts = await postClient.query(
        `SELECT id, delivery_status, provider_event_at, safe_error_code
         FROM whatsapp_delivery_events
         WHERE company_id = $1
           AND (provider_message_id = $2 OR biz_opaque_callback_data = $3)
           AND reconciled = FALSE
         ORDER BY received_at ASC
         FOR UPDATE`,
        [msg.company_id, sendResult.providerMessageId, msg.id]
      );
      if (earlyEvts.rows.length > 0) {
        let bestStatus = 'PROVIDER_ACCEPTED';
        let bestRank = STATUS_RANK.PROVIDER_ACCEPTED;
        let sentAt = null;
        let deliveredAt = null;
        let readAt = null;
        let failErr = null;
        for (const ev of earlyEvts.rows) {
          if (ev.delivery_status === 'failed') {
            bestStatus = 'FAILED_PERMANENT';
            failErr = ev.safe_error_code || 'META_FAILED';
            break;
          }
          const stUp = ev.delivery_status.toUpperCase();
          const rank = STATUS_RANK[stUp] || 0;
          if (stUp === 'SENT' && !sentAt) sentAt = ev.provider_event_at || new Date();
          if (stUp === 'DELIVERED' && !deliveredAt) deliveredAt = ev.provider_event_at || new Date();
          if (stUp === 'READ' && !readAt) readAt = ev.provider_event_at || new Date();
          if (rank > bestRank) {
            bestRank = rank;
            bestStatus = stUp;
          }
        }
        await postClient.query(
          `UPDATE whatsapp_message_outbox
           SET status = $1,
               sent_at = COALESCE(sent_at, $2),
               delivered_at = COALESCE(delivered_at, $3),
               read_at = COALESCE(read_at, $4),
               safe_error_code = COALESCE($5, safe_error_code),
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $6`,
          [bestStatus, sentAt, deliveredAt, readAt, failErr, msg.id]
        );
        await postClient.query(
          `UPDATE whatsapp_delivery_events
           SET outbox_message_id = $1, reconciled = TRUE
           WHERE id = ANY($2::uuid[])`,
          [msg.id, earlyEvts.rows.map((e) => e.id)]
        );
      }
    } else if (sendResult.outcome === 'AMBIGUOUS_TIMEOUT') {
      await postClient.query(
        `UPDATE whatsapp_message_outbox
         SET status = 'DELIVERY_UNKNOWN',
             attempt_count = $1,
             lease_expires_at = NULL,
             cap_slot_reserved_at = NULL,
             safe_error_code = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [nextAttempt, sendResult.safeErrorCode, msg.id]
      );
    } else if (sendResult.retryable && nextAttempt <= maxRetryAttempts) {
      const delaySec = Math.min(3600, baseDelaySec * (2 ** (nextAttempt - 1)));
      await postClient.query(
        `UPDATE whatsapp_message_outbox
         SET status = 'RETRY_SCHEDULED',
             attempt_count = $1,
             next_retry_at = CURRENT_TIMESTAMP + ($2 * INTERVAL '1 second'),
             lease_expires_at = NULL,
             cap_slot_reserved_at = NULL,
             dispatch_started_at = NULL,
             safe_error_code = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [nextAttempt, delaySec, sendResult.safeErrorCode, msg.id]
      );
    } else {
      await postClient.query(
        `UPDATE whatsapp_message_outbox
         SET status = 'FAILED_PERMANENT',
             attempt_count = $1,
             lease_expires_at = NULL,
             cap_slot_reserved_at = NULL,
             safe_error_code = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [nextAttempt, sendResult.safeErrorCode || 'PERMANENT_FAILURE', msg.id]
      );
      if (sendResult.userOptOut) {
        await postClient.query(
          `INSERT INTO customer_consents (
             id, company_id, customer_id, consent_type, is_granted, collection_source, withdrawn_at
           ) VALUES ($1, $2, $3, 'WHATSAPP_PROMOTIONAL', FALSE, 'WHATSAPP_WEBHOOK', CURRENT_TIMESTAMP)`,
          [crypto.randomUUID(), msg.company_id, msg.customer_id]
        );
        await postClient.query(
          `UPDATE customers SET whatsapp_consent = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND company_id = $2`,
          [msg.customer_id, msg.company_id]
        );
        await suppressPendingWhatsappForCustomerTx(postClient, {
          companyId: msg.company_id,
          customerId: msg.customer_id,
          reason: 'META_131050_USER_OPT_OUT'
        });
      }
    }

    await postClient.query('COMMIT');
    publishStaffDomainEvent(msg.company_id, 'whatsapp', 'WHATSAPP_UPDATED', { entityId: msg.id, status: sendResult.outcome });
    return { status: sendResult.outcome, providerMessageId: sendResult.providerMessageId || null };
  } catch (err) {
    await postClient.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    postClient.release();
  }
}

async function processPendingWhatsappEnqueueRecoveries(dbPool = pool, { batchSize = 25 } = {}) {
  const client = await dbPool.connect();
  let recovered = 0;
  try {
    await client.query('BEGIN');
    // Stale > 7 days expired cleanly without flooding historical notifications
    await client.query(
      `UPDATE whatsapp_outbox_recovery_queue
       SET status = 'SKIPPED_INELIGIBLE',
           last_error = 'RECOVERY_WINDOW_EXPIRED',
           processed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('PENDING', 'FAILED_RETRYABLE')
         AND created_at < CURRENT_TIMESTAMP - INTERVAL '7 days'`
    );

    const rowsRes = await client.query(
      `SELECT *
       FROM whatsapp_outbox_recovery_queue
       WHERE status IN ('PENDING', 'FAILED_RETRYABLE')
         AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP)
       ORDER BY created_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [Math.min(50, Math.max(1, batchSize))]
    );

    for (const rec of rowsRes.rows) {
      const nextAttempt = Number(rec.attempt_count || 0) + 1;
      await client.query('SAVEPOINT sp_worq_item');
      try {
        // Re-validate source event before recovering
        const srcCheck = await isSourceEventStillValidTx(client, {
          company_id: rec.company_id,
          customer_id: rec.customer_id,
          event_type: rec.event_type,
          source_event_ref: rec.source_event_ref,
          source_entity_id: rec.source_entity_id,
          scheduled_at: rec.scheduled_at
        });
        if (!srcCheck.valid) {
          await client.query('RELEASE SAVEPOINT sp_worq_item');
          await client.query(
            `UPDATE whatsapp_outbox_recovery_queue
             SET status = 'SKIPPED_INELIGIBLE',
                 attempt_count = $1,
                 last_error = $2,
                 processed_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [nextAttempt, srcCheck.reason.slice(0, 180), rec.id]
          );
          continue;
        }

        const out = await enqueueWhatsappAutomationEventTx(client, {
          companyId: rec.company_id,
          customerId: rec.customer_id,
          eventType: rec.event_type,
          sourceEventRef: rec.source_event_ref,
          sourceEntityId: rec.source_entity_id,
          idempotencyKey: rec.idempotency_key,
          variables: rec.variables_json || {},
          scheduledAt: rec.scheduled_at
        });

        await client.query('RELEASE SAVEPOINT sp_worq_item');
        if (out && out.recoveredDeferred) {
          throw new Error('Recovery enqueue deferred again');
        }
        await client.query(
          `UPDATE whatsapp_outbox_recovery_queue
           SET status = $1,
               attempt_count = $2,
               last_error = NULL,
               processed_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $3`,
          [out ? 'RECOVERED' : 'SKIPPED_INELIGIBLE', nextAttempt, rec.id]
        );
        if (out) recovered += 1;
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_worq_item').catch(() => {});
        const exhausted = nextAttempt >= 5;
        const backoff = Math.min(3600, 30 * (2 ** (nextAttempt - 1)));
        await client.query(
          `UPDATE whatsapp_outbox_recovery_queue
           SET status = $1,
               attempt_count = $2,
               next_retry_at = CASE WHEN $1 = 'FAILED_RETRYABLE' THEN CURRENT_TIMESTAMP + ($3 * INTERVAL '1 second') ELSE NULL END,
               last_error = $4,
               processed_at = CASE WHEN $1 = 'FAILED_PERMANENT' THEN CURRENT_TIMESTAMP ELSE NULL END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $5`,
          [exhausted ? 'FAILED_PERMANENT' : 'FAILED_RETRYABLE', nextAttempt, backoff, String(err?.message || 'RECOVERY_ERROR').slice(0, 180), rec.id]
        );
      }
    }

    await client.query('COMMIT');
    return { recovered, scanned: rowsRes.rows.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function runWhatsappDeliveryWorkerTick(dbPool = pool, { batchSize = 20 } = {}) {
  await processPendingWhatsappEnqueueRecoveries(dbPool, { batchSize: 25 }).catch(() => {});

  const client = await dbPool.connect();
  let claimed = [];
  try {
    await client.query('BEGIN');

    // Stale crash recovery:
    // 1. If worker crashed AFTER dispatch started (provider call may have succeeded), transition safely to DELIVERY_UNKNOWN!
    await client.query(
      `UPDATE whatsapp_message_outbox
       SET status = 'DELIVERY_UNKNOWN',
           lease_expires_at = NULL,
           cap_slot_reserved_at = NULL,
           safe_error_code = 'WORKER_CRASH_AMBIGUOUS_DISPATCH',
           updated_at = CURRENT_TIMESTAMP
       WHERE status = 'PROCESSING'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= CURRENT_TIMESTAMP
         AND dispatch_started_at IS NOT NULL`
    );
    // 2. If worker crashed BEFORE provider call started, safely re-queue!
    await client.query(
      `UPDATE whatsapp_message_outbox
       SET status = 'QUEUED',
           lease_expires_at = NULL,
           cap_slot_reserved_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE status = 'PROCESSING'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= CURRENT_TIMESTAMP
         AND dispatch_started_at IS NULL`
    );

    const claimRes = await client.query(
      `UPDATE whatsapp_message_outbox o
       SET status = 'PROCESSING',
           lease_expires_at = CURRENT_TIMESTAMP + INTERVAL '2 minutes',
           updated_at = CURRENT_TIMESTAMP
       FROM (
         SELECT id
         FROM whatsapp_message_outbox
         WHERE (
           (status = 'QUEUED' AND scheduled_at <= CURRENT_TIMESTAMP)
           OR (status = 'RETRY_SCHEDULED' AND COALESCE(next_retry_at, scheduled_at) <= CURRENT_TIMESTAMP)
         )
         ORDER BY scheduled_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ) sub
       WHERE o.id = sub.id
       RETURNING o.*`,
      [Math.min(50, Math.max(1, batchSize))]
    );
    claimed = claimRes.rows;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  let processed = 0;
  for (const msg of claimed) {
    await processSingleClaimedOutboxMessage(msg, dbPool);
    processed += 1;
  }
  return { claimed: claimed.length, processed };
}

// ============================================================================
// 5. SCHEDULED AUTOMATION EVALUATOR
// ============================================================================

async function runWhatsappSchedulerTick(dbPool = pool, { batchSize = 100 } = {}) {
  const lockClient = await dbPool.connect();
  try {
    const lockRes = await lockClient.query(`SELECT pg_try_advisory_lock(9414053) AS locked`);
    if (!lockRes.rows[0]?.locked) {
      return { skipped: true, scheduled: 0 };
    }

    let scheduledCount = 0;
    const enabledRes = await lockClient.query(
      `SELECT company_id, timezone, unused_reward_reminder_days FROM whatsapp_automation_settings WHERE enabled = TRUE`
    );

    for (const comp of enabledRes.rows) {
      const rulesRes = await lockClient.query(
        `SELECT * FROM whatsapp_automation_rules
         WHERE company_id = $1 AND is_enabled = TRUE
           AND event_type IN ('STREAK_REMINDER', 'REWARD_EXPIRY_REMINDER', 'CUSTOMER_REENGAGEMENT')`,
        [comp.company_id]
      );

      for (const rule of rulesRes.rows) {
        const cfg = rule.trigger_config || {};
        if (rule.event_type === 'STREAK_REMINDER') {
          const remRes = await lockClient.query(
            `SELECT c.id AS cycle_id, c.customer_id, c.completed_days, c.required_streak_days,
                    (NOW() AT TIME ZONE COALESCE($2, 'Asia/Kolkata'))::date::text AS today_date
             FROM loyalty_streak_cycles c
             WHERE c.company_id = $1
               AND c.status = 'IN_PROGRESS'
               AND c.completed_days >= $3
               AND (c.last_qualifying_date IS NULL
                    OR c.last_qualifying_date < (NOW() AT TIME ZONE COALESCE($2, 'Asia/Kolkata'))::date)
             LIMIT $4`,
            [comp.company_id, comp.timezone, cfg.minCompletedDays || 1, batchSize]
          );
          for (const row of remRes.rows) {
            try {
              await lockClient.query('BEGIN');
              const out = await enqueueWhatsappAutomationEventTx(lockClient, {
                companyId: comp.company_id,
                customerId: row.customer_id,
                eventType: 'STREAK_REMINDER',
                sourceEventRef: row.today_date,
                sourceEntityId: row.cycle_id,
                idempotencyKey: `STREAK_REMINDER:${row.cycle_id}:${row.today_date}`,
                variables: {
                  completed_days: String(row.completed_days),
                  required_days: String(row.required_streak_days),
                  remaining_days: String(Math.max(0, Number(row.required_streak_days) - Number(row.completed_days)))
                }
              });
              await lockClient.query('COMMIT');
              if (out) scheduledCount += 1;
            } catch {
              await lockClient.query('ROLLBACK').catch(() => {});
            }
          }
        } else if (rule.event_type === 'REWARD_EXPIRY_REMINDER') {
          const offsetDays = cfg.offsetDays || 2;
          const unusedDays = Number(cfg.unusedDays || comp.unused_reward_reminder_days || 7);
          const expRes = await lockClient.query(
            `SELECT id, customer_id, reward_type, reward_product_name_snapshot, reward_quantity,
                    reward_discount_percent, reward_discount_amount, reward_bonus_points, expires_at
             FROM loyalty_customer_rewards
             WHERE company_id = $1
               AND status = 'AVAILABLE'
               AND expires_at IS NOT NULL
               AND expires_at > CURRENT_TIMESTAMP
               AND expires_at <= CURRENT_TIMESTAMP + ($2 * INTERVAL '1 day')
             LIMIT $3`,
            [comp.company_id, offsetDays, batchSize]
          );
          for (const row of expRes.rows) {
            try {
              await lockClient.query('BEGIN');
              const out = await enqueueWhatsappAutomationEventTx(lockClient, {
                companyId: comp.company_id,
                customerId: row.customer_id,
                eventType: 'REWARD_EXPIRY_REMINDER',
                sourceEventRef: String(offsetDays),
                sourceEntityId: row.id,
                idempotencyKey: `REWARD_EXPIRY:${row.id}:${offsetDays}`,
                variables: {
                  reward_name: formatRewardDisplayName(row),
                  reward_expiry: new Date(row.expires_at).toISOString().slice(0, 10)
                }
              });
              await lockClient.query('COMMIT');
              if (out) scheduledCount += 1;
            } catch {
              await lockClient.query('ROLLBACK').catch(() => {});
            }
          }

          // Also remind customers holding an unused AVAILABLE reward after N days (default 7 days)
          const unusedRes = await lockClient.query(
            `SELECT id, customer_id, reward_type, reward_product_name_snapshot, reward_quantity,
                    reward_discount_percent, reward_discount_amount, reward_bonus_points,
                    COALESCE(issued_at, created_at) AS issued_at_ts, expires_at
             FROM loyalty_customer_rewards
             WHERE company_id = $1
               AND status = 'AVAILABLE'
               AND COALESCE(issued_at, created_at) <= CURRENT_TIMESTAMP - ($2 * INTERVAL '1 day')
               AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP + ($3 * INTERVAL '1 day'))
             LIMIT $4`,
            [comp.company_id, unusedDays, offsetDays, batchSize]
          );
          for (const row of unusedRes.rows) {
            try {
              await lockClient.query('BEGIN');
              const out = await enqueueWhatsappAutomationEventTx(lockClient, {
                companyId: comp.company_id,
                customerId: row.customer_id,
                eventType: 'REWARD_EXPIRY_REMINDER',
                sourceEventRef: `unused_${unusedDays}d`,
                sourceEntityId: row.id,
                idempotencyKey: `UNUSED_REWARD:${row.id}:${unusedDays}`,
                variables: {
                  reward_name: formatRewardDisplayName(row),
                  reward_expiry: row.expires_at ? new Date(row.expires_at).toISOString().slice(0, 10) : 'No Expiry'
                }
              });
              await lockClient.query('COMMIT');
              if (out) scheduledCount += 1;
            } catch {
              await lockClient.query('ROLLBACK').catch(() => {});
            }
          }
        } else if (rule.event_type === 'CUSTOMER_REENGAGEMENT') {
          const inactDays = cfg.inactivityDays || 14;
          const reRes = await lockClient.query(
            `SELECT c.id AS customer_id,
                    (NOW() AT TIME ZONE COALESCE($2, 'Asia/Kolkata'))::date::text AS episode_date
             FROM customers c
             WHERE c.company_id = $1
               AND c.is_active = TRUE
               AND COALESCE(c.whatsapp_consent, FALSE) = TRUE
               AND NOT EXISTS (
                 SELECT 1 FROM invoices i
                 WHERE i.company_id = c.company_id
                   AND i.customer_id = c.id
                   AND i.is_deleted = FALSE
                   AND i.payment_status = 'PAID'
                   AND i.created_at > CURRENT_TIMESTAMP - ($3 * INTERVAL '1 day')
               )
               AND EXISTS (
                 SELECT 1 FROM invoices i2
                 WHERE i2.company_id = c.company_id
                   AND i2.customer_id = c.id
                   AND i2.is_deleted = FALSE
                   AND i2.payment_status = 'PAID'
               )
             LIMIT $4`,
            [comp.company_id, comp.timezone, inactDays, batchSize]
          );
          for (const row of reRes.rows) {
            try {
              await lockClient.query('BEGIN');
              const out = await enqueueWhatsappAutomationEventTx(lockClient, {
                companyId: comp.company_id,
                customerId: row.customer_id,
                eventType: 'CUSTOMER_REENGAGEMENT',
                sourceEventRef: row.episode_date,
                idempotencyKey: `REENGAGEMENT:${row.customer_id}:${row.episode_date}`,
                variables: { inactivity_days: String(inactDays) }
              });
              await lockClient.query('COMMIT');
              if (out) scheduledCount += 1;
            } catch {
              await lockClient.query('ROLLBACK').catch(() => {});
            }
          }
        }
      }
    }

    return { skipped: false, scheduled: scheduledCount };
  } finally {
    await lockClient.query(`SELECT pg_advisory_unlock(9414053)`).catch(() => {});
    lockClient.release();
  }
}

let workerTimer = null;
let schedulerTimer = null;

function startWhatsappAutomationWorkers(dbPool = pool) {
  const workerEnabled = process.env.NODE_ENV !== 'test' && process.env.WHATSAPP_AUTOMATION_WORKER_ENABLED === 'true';
  const schedulerEnabled = process.env.NODE_ENV !== 'test' && process.env.WHATSAPP_AUTOMATION_SCHEDULER_ENABLED === 'true';

  if (workerEnabled && !workerTimer) {
    workerTimer = setInterval(() => {
      runWhatsappDeliveryWorkerTick(dbPool).catch(() => {});
    }, 15000);
    workerTimer.unref();
  }
  if (schedulerEnabled && !schedulerTimer) {
    schedulerTimer = setInterval(() => {
      runWhatsappSchedulerTick(dbPool).catch(() => {});
    }, 60000);
    schedulerTimer.unref();
  }
}

function stopWhatsappAutomationWorkers() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

// ============================================================================
// 6. META WEBHOOK STATUSES & EXPLICIT INBOUND OPT-OUT
// ============================================================================

async function handleExplicitInboundOptInTx(client, { companyId, normalizedPhone, rawToken = null, inboundWamid = null }) {
  const senderPhoneHash = hashPhone(companyId, normalizedPhone);

  if (rawToken) {
    const tokenHash = hashOpaqueToken(rawToken);
    const tokRes = await client.query(
      `SELECT id, customer_id, phone_hash, expires_at, consumed_at, invalidated_at
       FROM whatsapp_authorization_tokens
       WHERE company_id = $1 AND token_hash = $2
       FOR UPDATE`,
      [companyId, tokenHash]
    );
    if (tokRes.rows.length === 0) return { authorized: false, reason: 'TOKEN_NOT_FOUND_OR_CROSS_COMPANY' };
    const tok = tokRes.rows[0];
    if (tok.consumed_at) return { authorized: false, reason: 'TOKEN_ALREADY_CONSUMED' };
    if (tok.invalidated_at) return { authorized: false, reason: 'TOKEN_INVALIDATED' };
    if (new Date(tok.expires_at).getTime() <= Date.now()) {
      return { authorized: false, reason: 'TOKEN_EXPIRED' };
    }
    if (tok.phone_hash !== senderPhoneHash) {
      await recordAuditEventTx(client, {
        companyId,
        action: 'WHATSAPP_INBOUND_AUTH_SENDER_MISMATCH',
        entityType: 'CUSTOMER',
        entityId: tok.customer_id,
        newValues: { token_id: tok.id }
      });
      return { authorized: false, reason: 'SENDER_PHONE_MISMATCH' };
    }

    const custRes = await client.query(
      `SELECT id, phone_e164, is_active FROM customers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [tok.customer_id, companyId]
    );
    if (custRes.rows.length === 0 || !custRes.rows[0].is_active) {
      return { authorized: false, reason: 'CUSTOMER_INACTIVE_OR_MISSING' };
    }
    if (hashPhone(companyId, custRes.rows[0].phone_e164) !== senderPhoneHash) {
      return { authorized: false, reason: 'CUSTOMER_PHONE_CHANGED' };
    }

    await client.query(
      `UPDATE whatsapp_authorization_tokens SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [tok.id]
    );
    await client.query(
      `INSERT INTO whatsapp_recipient_authorizations (
         id, company_id, customer_id, phone_hash, collection_source, authorization_token_id, inbound_wamid
       ) VALUES ($1, $2, $3, $4, 'WHATSAPP_WEBHOOK', $5, $6)
       ON CONFLICT DO NOTHING`,
      [crypto.randomUUID(), companyId, tok.customer_id, senderPhoneHash, tok.id, inboundWamid]
    );
    await client.query(
      `UPDATE customers SET whatsapp_consent = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND company_id = $2`,
      [tok.customer_id, companyId]
    );
    await client.query(
      `INSERT INTO customer_consents (
         id, company_id, customer_id, consent_type, is_granted, collection_source, granted_at, notes
       ) VALUES ($1, $2, $3, 'WHATSAPP_PROMOTIONAL', TRUE, 'WHATSAPP_WEBHOOK', CURRENT_TIMESTAMP, 'Authorized via inbound WhatsApp confirmation token')`,
      [crypto.randomUUID(), companyId, tok.customer_id]
    );
    await recordAuditEventTx(client, {
      companyId,
      action: 'WHATSAPP_INBOUND_AUTHORIZED',
      entityType: 'CUSTOMER',
      entityId: tok.customer_id,
      newValues: { via: 'CORRELATION_TOKEN', collection_source: 'WHATSAPP_WEBHOOK' }
    });
    await enqueueWhatsappAutomationEventTx(client, {
      companyId,
      customerId: tok.customer_id,
      eventType: 'CUSTOMER_WELCOME',
      sourceEventRef: 'WHATSAPP_WEBHOOK',
      sourceEntityId: tok.customer_id,
      idempotencyKey: `WELCOME:${tok.customer_id}`
    });
    return { authorized: true, customerId: tok.customer_id };
  }

  // Tokenless explicit opt-in instruction (e.g. CONFIRM WHATSAPP / START LOYALTY) -> match existing same-company active customer only
  const custRes = await client.query(
    `SELECT id, is_active FROM customers WHERE company_id = $1 AND phone_e164 = $2 FOR UPDATE`,
    [companyId, normalizedPhone]
  );
  if (custRes.rows.length === 0 || !custRes.rows[0].is_active) {
    return { authorized: false, reason: 'CUSTOMER_NOT_FOUND_OR_INACTIVE' };
  }
  const cid = custRes.rows[0].id;
  await client.query(
    `INSERT INTO whatsapp_recipient_authorizations (
       id, company_id, customer_id, phone_hash, collection_source, inbound_wamid
     ) VALUES ($1, $2, $3, $4, 'WHATSAPP_WEBHOOK', $5)
     ON CONFLICT DO NOTHING`,
    [crypto.randomUUID(), companyId, cid, senderPhoneHash, inboundWamid]
  );
  await client.query(
    `UPDATE customers SET whatsapp_consent = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND company_id = $2`,
    [cid, companyId]
  );
  await client.query(
    `INSERT INTO customer_consents (
       id, company_id, customer_id, consent_type, is_granted, collection_source, granted_at, notes
     ) VALUES ($1, $2, $3, 'WHATSAPP_PROMOTIONAL', TRUE, 'WHATSAPP_WEBHOOK', CURRENT_TIMESTAMP, 'Authorized via inbound WhatsApp command')`,
    [crypto.randomUUID(), companyId, cid]
  );
  await recordAuditEventTx(client, {
    companyId,
    action: 'WHATSAPP_INBOUND_AUTHORIZED',
    entityType: 'CUSTOMER',
    entityId: cid,
    newValues: { via: 'EXPLICIT_COMMAND', collection_source: 'WHATSAPP_WEBHOOK' }
  });
  await enqueueWhatsappAutomationEventTx(client, {
    companyId,
    customerId: cid,
    eventType: 'CUSTOMER_WELCOME',
    sourceEventRef: 'WHATSAPP_WEBHOOK',
    sourceEntityId: cid,
    idempotencyKey: `WELCOME:${cid}`
  });
  return { authorized: true, customerId: cid };
}

async function processWhatsappWebhookPayload(payload = {}, dbPool = pool) {
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
    return { processedStatuses: 0, processedInboundOptOuts: 0, processedInboundAuthorizations: 0 };
  }

  let processedStatuses = 0;
  let processedInboundOptOuts = 0;
  let processedInboundAuthorizations = 0;
  const touchedCompanyIds = new Set();
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    for (const entry of payload.entry) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const val = change?.value || {};
        const phoneNumberId = val?.metadata?.phone_number_id ? String(val.metadata.phone_number_id).trim() : null;
        if (!phoneNumberId) continue;

        // Resolve tenant strictly from trusted business_phone_number_id configuration
        const compRes = await client.query(
          `SELECT company_id FROM whatsapp_automation_settings WHERE business_phone_number_id = $1 LIMIT 1`,
          [phoneNumberId]
        );
        if (compRes.rows.length === 0) continue;
        const companyId = compRes.rows[0].company_id;
        touchedCompanyIds.add(companyId);

        // 1. Outbound delivery statuses (match by wamid OR biz_opaque_callback_data)
        const statuses = Array.isArray(val.statuses) ? val.statuses : [];
        for (const st of statuses) {
          const wamid = String(st?.id || '').trim();
          const stName = String(st?.status || '').trim().toLowerCase();
          if (!wamid || !['sent', 'delivered', 'read', 'failed'].includes(stName)) continue;

          const bizOpaque = st?.biz_opaque_callback_data && UUID_REGEX.test(String(st.biz_opaque_callback_data).trim())
            ? String(st.biz_opaque_callback_data).trim()
            : null;

          const evtFingerprint = crypto.createHash('sha256')
            .update(`${wamid}:${stName}:${st?.timestamp || ''}`)
            .digest('hex');

          const outRes = await client.query(
            `SELECT id, status, provider_message_id FROM whatsapp_message_outbox
             WHERE company_id = $1 AND (provider_message_id = $2 OR ($3::uuid IS NOT NULL AND id = $3::uuid))
             LIMIT 1
             FOR UPDATE`,
            [companyId, wamid, bizOpaque]
          );
          const outboxRow = outRes.rows[0] || null;
          const safeErr = Array.isArray(st?.errors) && st.errors[0]?.code
            ? `META_${st.errors[0].code}`
            : null;
          const evtTime = st?.timestamp && /^\d+$/.test(String(st.timestamp))
            ? new Date(Number(st.timestamp) * 1000)
            : null;

          const evtIns = await client.query(
            `INSERT INTO whatsapp_delivery_events (
               id, company_id, outbox_message_id, provider_message_id, biz_opaque_callback_data,
               event_fingerprint, delivery_status, provider_event_at, reconciled, safe_error_code
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (company_id, event_fingerprint) DO NOTHING
             RETURNING id`,
            [crypto.randomUUID(), companyId, outboxRow?.id || null, wamid, bizOpaque, evtFingerprint, stName, evtTime, Boolean(outboxRow), safeErr]
          );
          if (evtIns.rows.length === 0) continue; // Duplicate webhook event

          if (outboxRow) {
            if (!outboxRow.provider_message_id) {
              await client.query(
                `UPDATE whatsapp_message_outbox
                 SET provider_message_id = $1,
                     accepted_at = COALESCE(accepted_at, CURRENT_TIMESTAMP),
                     lease_expires_at = NULL,
                     cap_slot_reserved_at = NULL,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2`,
                [wamid, outboxRow.id]
              );
            }
            if (stName === 'failed') {
              await client.query(
                `UPDATE whatsapp_message_outbox
                 SET status = 'FAILED_PERMANENT',
                     safe_error_code = COALESCE($1, safe_error_code),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2 AND status IN ('PROCESSING', 'PROVIDER_ACCEPTED', 'SENT', 'DELIVERY_UNKNOWN')`,
                [safeErr, outboxRow.id]
              );
            } else {
              const targetStatus = stName.toUpperCase();
              const currentRank = outboxRow.status === 'DELIVERY_UNKNOWN' || outboxRow.status === 'PROCESSING'
                ? 0
                : (STATUS_RANK[outboxRow.status] || 0);
              const targetRank = STATUS_RANK[targetStatus] || 0;
              const tsCol = targetStatus === 'SENT' ? 'sent_at' : targetStatus === 'DELIVERED' ? 'delivered_at' : 'read_at';
              await client.query(
                `UPDATE whatsapp_message_outbox
                 SET status = CASE WHEN $1 > $2 THEN $3 ELSE status END,
                     ${tsCol} = COALESCE(${tsCol}, $4, CURRENT_TIMESTAMP),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $5`,
                [targetRank, currentRank, targetStatus, evtTime, outboxRow.id]
              );
            }
          }
          processedStatuses += 1;
        }

        // 2. Inbound messages -> explicit STOP opt-out OR explicit consent authorization command
        const messages = Array.isArray(val.messages) ? val.messages : [];
        for (const msg of messages) {
          const rawBody = String(msg?.text?.body || '').trim();
          if (!rawBody) continue;
          const upperBody = rawBody.replace(/\s+/g, ' ').toUpperCase();
          const inboundWamid = msg?.id ? String(msg.id).trim().slice(0, 128) : null;

          const fromDigits = String(msg?.from || '').replace(/\D/g, '');
          const norm = normalizePhoneNumber(fromDigits ? `+${fromDigits}` : '');
          if (!norm.valid || !norm.normalized) continue;

          if (['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'OPT OUT'].includes(upperBody)) {
            const custRes = await client.query(
              `SELECT id FROM customers WHERE company_id = $1 AND phone_e164 = $2 FOR UPDATE`,
              [companyId, norm.normalized]
            );
            if (custRes.rows.length > 0) {
              const cid = custRes.rows[0].id;
              await client.query(
                `UPDATE customers SET whatsapp_consent = FALSE, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND company_id = $2`,
                [cid, companyId]
              );
              await client.query(
                `INSERT INTO customer_consents (
                   id, company_id, customer_id, consent_type, is_granted, collection_source, withdrawn_at
                 ) VALUES ($1, $2, $3, 'WHATSAPP_PROMOTIONAL', FALSE, 'WHATSAPP_WEBHOOK', CURRENT_TIMESTAMP)`,
                [crypto.randomUUID(), companyId, cid]
              );
              await suppressPendingWhatsappForCustomerTx(client, {
                companyId,
                customerId: cid,
                reason: 'INBOUND_WHATSAPP_STOP'
              });
              await recordAuditEventTx(client, {
                companyId,
                action: 'WHATSAPP_INBOUND_OPT_OUT',
                entityType: 'CUSTOMER',
                entityId: cid
              });
              processedInboundOptOuts += 1;
            }
            continue;
          }

          // Check explicit opt-in instructions (with or without single-use opaque correlation token)
          const tokMatch = /^CONFIRM\s+WHATSAPP\s+([A-Za-z0-9_-]{12,128})$/i.exec(rawBody);
          if (tokMatch) {
            const authRes = await handleExplicitInboundOptInTx(client, {
              companyId,
              normalizedPhone: norm.normalized,
              rawToken: tokMatch[1],
              inboundWamid
            });
            if (authRes.authorized) processedInboundAuthorizations += 1;
            continue;
          }

          if (['CONFIRM WHATSAPP', 'START LOYALTY', 'YES LOYALTY UPDATES'].includes(upperBody)) {
            const authRes = await handleExplicitInboundOptInTx(client, {
              companyId,
              normalizedPhone: norm.normalized,
              rawToken: null,
              inboundWamid
            });
            if (authRes.authorized) processedInboundAuthorizations += 1;
          }
        }
      }
    }

    await client.query('COMMIT');
    if (processedStatuses > 0 || processedInboundOptOuts > 0 || processedInboundAuthorizations > 0) {
      for (const cid of touchedCompanyIds || []) {
        publishStaffDomainEvent(cid, 'whatsapp', 'WHATSAPP_UPDATED');
      }
    }
    return { processedStatuses, processedInboundOptOuts, processedInboundAuthorizations };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 7. ADMIN MESSAGE MONITOR, RETRY & CANCEL
// ============================================================================

async function listOutboxMessages(companyId, query = {}, dbPool = pool) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));
  const offset = (page - 1) * limit;

  const params = [companyId];
  let where = 'WHERE o.company_id = $1';
  if (query.status && query.status !== 'ALL') {
    params.push(String(query.status).trim().toUpperCase());
    where += ` AND o.status = $${params.length}`;
  }
  const evtFilter = query.eventType || query.event_type;
  if (evtFilter && evtFilter !== 'ALL') {
    params.push(String(evtFilter).trim().toUpperCase());
    where += ` AND o.event_type = $${params.length}`;
  }

  const [summaryRes, attemptsRes, countRes, rowsRes] = await Promise.all([
    dbPool.query(
      `SELECT
         COUNT(*)::int AS logical_total,
         COUNT(*) FILTER (WHERE status IN ('QUEUED', 'RETRY_SCHEDULED', 'PROCESSING'))::int AS queued,
         COUNT(*) FILTER (WHERE status IN ('PROVIDER_ACCEPTED', 'SENT'))::int AS accepted_or_sent,
         COUNT(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered,
         COUNT(*) FILTER (WHERE status = 'READ')::int AS read,
         COUNT(*) FILTER (WHERE status = 'FAILED_PERMANENT')::int AS failed,
         COUNT(*) FILTER (WHERE status = 'SUPPRESSED')::int AS suppressed,
         COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled,
         COUNT(*) FILTER (WHERE status = 'DELIVERY_UNKNOWN')::int AS delivery_unknown
       FROM whatsapp_message_outbox
       WHERE company_id = $1`,
      [companyId]
    ),
    dbPool.query(
      `SELECT COUNT(*)::int AS provider_attempts
       FROM whatsapp_message_attempts
       WHERE company_id = $1 AND outcome <> 'SUPPRESSED'`,
      [companyId]
    ),
    dbPool.query(`SELECT COUNT(*)::int AS total FROM whatsapp_message_outbox o ${where}`, params),
    dbPool.query(
      `SELECT o.id, o.event_type, o.recipient_masked, o.status, o.attempt_count,
              o.scheduled_at, o.accepted_at, o.sent_at, o.delivered_at, o.read_at,
              o.safe_error_code, o.suppression_reason, o.created_at,
              (o.template_snapshot->>'meta_template_name') AS template_name
       FROM whatsapp_message_outbox o
       ${where}
       ORDER BY o.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    )
  ]);

  const total = countRes.rows[0]?.total || 0;
  return {
    summary: {
      ...summaryRes.rows[0],
      provider_attempts: attemptsRes.rows[0]?.provider_attempts || 0
    },
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    items: rowsRes.rows
  };
}

async function retryOutboxMessage(companyId, userId, messageId, dbPool = pool, auditContext = {}, options = {}) {
  const validId = validateUuid(messageId, 'messageId');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT * FROM whatsapp_message_outbox WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (res.rows.length === 0) {
      throw new WhatsAppAutomationError('WhatsApp outbox message not found.', 'OUTBOX_NOT_FOUND', 404);
    }
    const msg = res.rows[0];
    if (TERMINAL_OR_ACCEPTED_STATUSES.has(msg.status) || msg.status === 'PROCESSING' || msg.status === 'CANCELLED') {
      throw new WhatsAppAutomationError(
        `Cannot retry message in status ${msg.status}.`,
        'RETRY_NOT_ALLOWED',
        409
      );
    }
    if (msg.status === 'FAILED_PERMANENT' && !options?.confirmRetry) {
      throw new WhatsAppAutomationError(
        'Retrying a permanently failed WhatsApp message requires explicit confirmation.',
        'CONFIRMATION_REQUIRED',
        400
      );
    }
    const elig = await evaluateCustomerMessagingEligibilityTx(client, {
      companyId,
      customerId: msg.customer_id,
      expectedPhoneHash: msg.recipient_phone_hash
    });
    if (!elig.eligible) {
      throw new WhatsAppAutomationError(
        `Cannot retry message: ${elig.reason}.`,
        elig.reason,
        409
      );
    }
    const srcCheck = await isSourceEventStillValidTx(client, msg);
    if (!srcCheck.valid) {
      throw new WhatsAppAutomationError(
        `Cannot retry obsolete message: ${srcCheck.reason}.`,
        srcCheck.reason,
        409
      );
    }
    const upd = await client.query(
      `UPDATE whatsapp_message_outbox
       SET status = 'QUEUED',
           next_retry_at = NULL,
           safe_error_code = NULL,
           suppression_reason = NULL,
           dispatch_started_at = NULL,
           cap_slot_reserved_at = NULL,
           scheduled_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND company_id = $2
       RETURNING id, status`,
      [validId, companyId]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_MESSAGE_RETRIED',
      entityType: 'WHATSAPP_OUTBOX',
      entityId: validId,
      oldValues: { status: msg.status },
      newValues: { status: 'QUEUED', exceptional_retry: msg.status === 'FAILED_PERMANENT' },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return upd.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function cancelOutboxMessage(companyId, userId, messageId, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(messageId, 'messageId');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT id, status FROM whatsapp_message_outbox WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (res.rows.length === 0) {
      throw new WhatsAppAutomationError('WhatsApp outbox message not found.', 'OUTBOX_NOT_FOUND', 404);
    }
    const msg = res.rows[0];
    if (!['QUEUED', 'RETRY_SCHEDULED', 'SUPPRESSED'].includes(msg.status)) {
      throw new WhatsAppAutomationError(`Cannot cancel message in status ${msg.status}.`, 'CANCEL_NOT_ALLOWED', 409);
    }
    const upd = await client.query(
      `UPDATE whatsapp_message_outbox
       SET status = 'CANCELLED',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND company_id = $2
       RETURNING id, status`,
      [validId, companyId]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'WHATSAPP_MESSAGE_CANCELLED',
      entityType: 'WHATSAPP_OUTBOX',
      entityId: validId,
      oldValues: { status: msg.status },
      newValues: { status: 'CANCELLED' },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return upd.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  WhatsAppAutomationError,
  AUTOMATION_EVENT_TYPES,
  ALLOWED_TEMPLATE_VARIABLES,
  getSettings,
  updateSettings,
  listTemplates,
  upsertTemplate,
  syncAndVerifyTemplate,
  listRules,
  updateRule,
  previewTemplate,
  isTemplateEligibleForDispatch,
  evaluateCustomerMessagingEligibilityTx,
  issueWhatsAppAuthorizationTokenTx,
  buildWhatsAppConnectPayload,
  getPublicWhatsAppConnectAvailability,
  getCustomerWhatsAppConnectLink,
  updateQuickMessageTemplates,
  getQuickWhatsAppMessageDraft,
  openQuickWhatsAppMessage,
  enqueueWhatsappAutomationEventTx,
  revokeWhatsappAuthorizationsForCustomerTx,
  suppressPendingWhatsappForCustomerTx,
  processPendingWhatsappEnqueueRecoveries,
  runWhatsappDeliveryWorkerTick,
  runWhatsappSchedulerTick,
  startWhatsappAutomationWorkers,
  stopWhatsappAutomationWorkers,
  processWhatsappWebhookPayload,
  listOutboxMessages,
  retryOutboxMessage,
  cancelOutboxMessage
};
