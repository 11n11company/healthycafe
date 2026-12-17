const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('../config/database');
const config = require('../config/env');
const { normalizePhoneNumber, maskPhoneNumber } = require('../utils/phone');
const { getProviderReadiness, sendAuthenticationCode } = require('./otp-provider.service');
const { getCustomerLoyaltyOverview, listCustomerLoyaltyTransactions } = require('./loyalty-points.service');
const { getCustomerStreakStatus } = require('./loyalty-streak.service');
const { listCustomerRewards } = require('./loyalty-rewards.service');
const { getCustomerSummary, listCustomerPurchases, listCustomerActivity } = require('./customer-activity.service');
const {
  enqueueWhatsappAutomationEventTx,
  suppressPendingWhatsappForCustomerTx
} = require('./whatsapp-automation.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,128}$/;
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

const OTP_TTL_SECONDS = 300;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_PHONE_PER_HOUR = 5;
const OTP_MAX_COMPANY_PER_HOUR = 50;
const CURRENT_CONSENT_NOTICE_VERSION = 'v1.0';
const SESSION_IDLE_MINUTES = 30;
const SESSION_ABSOLUTE_DAYS = 7;
const IDENT_TOKEN_TTL_SECONDS = 180;
const REG_TOKEN_TTL_SECONDS = 600;

class CustomerPortalError extends Error {
  constructor(message, code = 'CUSTOMER_PORTAL_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'CustomerPortalError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const DEFAULT_SETTINGS = Object.freeze({
  portal_enabled: false,
  portal_title: 'Loyalty & Rewards',
  welcome_message: 'Check your points, streak progress, and rewards.',
  accent_color: '#065F46',
  show_points: true,
  show_streak: true,
  show_rewards: true,
  show_purchase_history: true,
  show_group_history: true,
  show_digital_menu: true,
  identification_qr_enabled: true,
  self_registration_enabled: true
});

function validateUuid(value, label = 'ID') {
  if (!value || !UUID_REGEX.test(String(value).trim())) {
    throw new CustomerPortalError(`Invalid ${label} format.`, 'INVALID_UUID', 400);
  }
  return String(value).trim();
}

function getHmacSecret() {
  const configured = (process.env.CUSTOMER_PORTAL_HMAC_SECRET || config.jwtAccessSecret || '').trim();
  if (process.env.NODE_ENV === 'production') {
    if (!configured || configured.length < 32 || configured.includes('dev-key') || configured.includes('change_this')) {
      throw new CustomerPortalError(
        'Customer portal cryptographic secret is not securely configured for production.',
        'PORTAL_SECRET_MISCONFIGURED',
        503
      );
    }
    return configured;
  }
  return configured || 'hc-customer-portal-hmac-test-only-key-not-for-prod';
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function hashPhone(companyId, phoneE164) {
  return crypto.createHmac('sha256', getHmacSecret()).update(`phone:${companyId}:${phoneE164}`).digest('hex');
}

function hashOtp(companyId, challengeId, phoneHash, purpose, code) {
  return crypto
    .createHmac('sha256', getHmacSecret())
    .update(`otp:${companyId}:${challengeId}:${phoneHash}:${purpose}:${String(code).trim()}`)
    .digest('hex');
}

function deriveSessionCsrfToken(sessionId, sessionTokenHash) {
  return crypto
    .createHmac('sha256', getHmacSecret())
    .update(`csrf:${sessionId}:${sessionTokenHash}`)
    .digest('base64url');
}

function parseStrictBoolean(value, fieldLabel, defaultVal = undefined) {
  if (value === undefined) return defaultVal;
  if (typeof value !== 'boolean') {
    throw new CustomerPortalError(`${fieldLabel} must be a strict boolean.`, 'INVALID_BOOLEAN', 400);
  }
  return value;
}

function timingSafeHexEqual(hexA, hexB) {
  const bufA = Buffer.from(String(hexA || ''), 'hex');
  const bufB = Buffer.from(String(hexB || ''), 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function mapSettingsRow(row, companyId) {
  if (!row) {
    return { company_id: companyId, ...DEFAULT_SETTINGS, updated_by: null, updated_at: null };
  }
  return {
    company_id: row.company_id,
    portal_enabled: Boolean(row.portal_enabled),
    portal_title: row.portal_title || DEFAULT_SETTINGS.portal_title,
    welcome_message: row.welcome_message || DEFAULT_SETTINGS.welcome_message,
    accent_color: row.accent_color || DEFAULT_SETTINGS.accent_color,
    show_points: Boolean(row.show_points),
    show_streak: Boolean(row.show_streak),
    show_rewards: Boolean(row.show_rewards),
    show_purchase_history: Boolean(row.show_purchase_history),
    show_group_history: Boolean(row.show_group_history),
    show_digital_menu: Boolean(row.show_digital_menu),
    identification_qr_enabled: Boolean(row.identification_qr_enabled),
    self_registration_enabled: Boolean(row.self_registration_enabled),
    updated_by: row.updated_by || null,
    updated_at: row.updated_at || null
  };
}

function mapQrRow(row) {
  return {
    id: row.id,
    company_id: row.company_id,
    public_token: row.public_token,
    display_name: row.display_name,
    placement_label: row.placement_label || null,
    is_active: Boolean(row.is_active),
    expires_at: row.expires_at || null,
    deactivated_at: row.deactivated_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at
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
// 1. ADMIN PORTAL CONFIGURATION & QR MANAGEMENT
// ============================================================================

async function getPortalSettings(companyId, dbPool = pool) {
  const res = await dbPool.query(`SELECT * FROM customer_portal_settings WHERE company_id = $1`, [companyId]);
  return {
    settings: mapSettingsRow(res.rows[0] || null, companyId),
    providerReadiness: getProviderReadiness()
  };
}

async function updatePortalSettings(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM customer_portal_settings WHERE company_id = $1 FOR UPDATE`,
      [companyId]
    );
    const current = mapSettingsRow(curRes.rows[0] || null, companyId);

    const portalTitle = payload.portal_title !== undefined
      ? String(payload.portal_title || '').trim()
      : current.portal_title;
    if (!portalTitle || portalTitle.length > 100) {
      throw new CustomerPortalError('Portal title must be between 1 and 100 characters.', 'INVALID_PORTAL_TITLE', 400);
    }

    const welcomeMessage = payload.welcome_message !== undefined
      ? String(payload.welcome_message || '').trim()
      : current.welcome_message;
    if (welcomeMessage.length > 300) {
      throw new CustomerPortalError('Welcome message cannot exceed 300 characters.', 'INVALID_WELCOME_MESSAGE', 400);
    }

    const accentColor = payload.accent_color !== undefined
      ? String(payload.accent_color || '').trim()
      : current.accent_color;
    if (!HEX_COLOR_REGEX.test(accentColor)) {
      throw new CustomerPortalError('Accent color must be a valid 6-digit hex color.', 'INVALID_COLOR', 400);
    }

    const next = {
      portal_enabled: payload.portal_enabled !== undefined ? Boolean(payload.portal_enabled) : current.portal_enabled,
      portal_title: portalTitle,
      welcome_message: welcomeMessage || DEFAULT_SETTINGS.welcome_message,
      accent_color: accentColor.toUpperCase(),
      show_points: payload.show_points !== undefined ? Boolean(payload.show_points) : current.show_points,
      show_streak: payload.show_streak !== undefined ? Boolean(payload.show_streak) : current.show_streak,
      show_rewards: payload.show_rewards !== undefined ? Boolean(payload.show_rewards) : current.show_rewards,
      show_purchase_history: payload.show_purchase_history !== undefined ? Boolean(payload.show_purchase_history) : current.show_purchase_history,
      show_group_history: payload.show_group_history !== undefined ? Boolean(payload.show_group_history) : current.show_group_history,
      show_digital_menu: payload.show_digital_menu !== undefined ? Boolean(payload.show_digital_menu) : current.show_digital_menu,
      identification_qr_enabled: payload.identification_qr_enabled !== undefined ? Boolean(payload.identification_qr_enabled) : current.identification_qr_enabled,
      self_registration_enabled: payload.self_registration_enabled !== undefined ? Boolean(payload.self_registration_enabled) : current.self_registration_enabled
    };

    const upsertRes = await client.query(
      `INSERT INTO customer_portal_settings (
         company_id, portal_enabled, portal_title, welcome_message, accent_color,
         show_points, show_streak, show_rewards, show_purchase_history, show_group_history,
         show_digital_menu, identification_qr_enabled, self_registration_enabled,
         updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, CURRENT_TIMESTAMP)
       ON CONFLICT (company_id) DO UPDATE SET
         portal_enabled = EXCLUDED.portal_enabled,
         portal_title = EXCLUDED.portal_title,
         welcome_message = EXCLUDED.welcome_message,
         accent_color = EXCLUDED.accent_color,
         show_points = EXCLUDED.show_points,
         show_streak = EXCLUDED.show_streak,
         show_rewards = EXCLUDED.show_rewards,
         show_purchase_history = EXCLUDED.show_purchase_history,
         show_group_history = EXCLUDED.show_group_history,
         show_digital_menu = EXCLUDED.show_digital_menu,
         identification_qr_enabled = EXCLUDED.identification_qr_enabled,
         self_registration_enabled = EXCLUDED.self_registration_enabled,
         updated_by = EXCLUDED.updated_by,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        companyId,
        next.portal_enabled,
        next.portal_title,
        next.welcome_message,
        next.accent_color,
        next.show_points,
        next.show_streak,
        next.show_rewards,
        next.show_purchase_history,
        next.show_group_history,
        next.show_digital_menu,
        next.identification_qr_enabled,
        next.self_registration_enabled,
        userId
      ]
    );

    const mapped = mapSettingsRow(upsertRes.rows[0], companyId);
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_PORTAL_SETTINGS_UPDATED',
      entityType: 'CUSTOMER_PORTAL_SETTINGS',
      entityId: companyId,
      oldValues: current,
      newValues: mapped,
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return {
      settings: mapped,
      providerReadiness: getProviderReadiness()
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listPortalQrCodes(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT * FROM customer_portal_qr_codes
     WHERE company_id = $1
     ORDER BY created_at DESC`,
    [companyId]
  );
  return res.rows.map(mapQrRow);
}

async function createPortalQrCode(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const displayName = String(payload.displayName ?? payload.display_name ?? '').trim();
  if (!displayName || displayName.length > 100) {
    throw new CustomerPortalError('Display name is required (max 100 characters).', 'INVALID_DISPLAY_NAME', 400);
  }
  const placementLabel = payload.placementLabel ?? payload.placement_label ?? null;
  const cleanPlacement = placementLabel ? String(placementLabel).trim().slice(0, 120) : null;
  const expiresAt = payload.expiresAt ?? payload.expires_at ?? null;
  if (expiresAt && Number.isNaN(new Date(expiresAt).getTime())) {
    throw new CustomerPortalError('Invalid expiresAt timestamp.', 'INVALID_EXPIRY', 400);
  }

  const qrId = crypto.randomUUID();
  const publicToken = crypto.randomBytes(24).toString('base64url');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO customer_portal_qr_codes (
         id, company_id, public_token, display_name, placement_label, is_active, expires_at, created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, $7)
       RETURNING *`,
      [qrId, companyId, publicToken, displayName, cleanPlacement, expiresAt || null, userId]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_PORTAL_QR_CREATED',
      entityType: 'CUSTOMER_PORTAL_QR',
      entityId: qrId,
      newValues: { display_name: displayName, placement_label: cleanPlacement },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return mapQrRow(ins.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function setPortalQrStatus(companyId, userId, qrId, isActive, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(qrId, 'QR ID');
  const nextActive = Boolean(isActive);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM customer_portal_qr_codes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new CustomerPortalError('Customer portal QR code not found.', 'QR_NOT_FOUND', 404);
    }
    const upd = await client.query(
      `UPDATE customer_portal_qr_codes
       SET is_active = $1,
           deactivated_at = CASE WHEN $1 THEN NULL ELSE CURRENT_TIMESTAMP END,
           updated_by = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [nextActive, userId, validId, companyId]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: nextActive ? 'CUSTOMER_PORTAL_QR_ACTIVATED' : 'CUSTOMER_PORTAL_QR_DEACTIVATED',
      entityType: 'CUSTOMER_PORTAL_QR',
      entityId: validId,
      newValues: { is_active: nextActive },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return mapQrRow(upd.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function rotatePortalQrToken(companyId, userId, qrId, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(qrId, 'QR ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM customer_portal_qr_codes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new CustomerPortalError('Customer portal QR code not found.', 'QR_NOT_FOUND', 404);
    }
    const newToken = crypto.randomBytes(24).toString('base64url');
    const upd = await client.query(
      `UPDATE customer_portal_qr_codes
       SET public_token = $1,
           updated_by = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [newToken, userId, validId, companyId]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_PORTAL_QR_ROTATED',
      entityType: 'CUSTOMER_PORTAL_QR',
      entityId: validId,
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return mapQrRow(upd.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function generatePortalQrAssets(companyId, qrId, originBase, dbPool = pool) {
  const validId = validateUuid(qrId, 'QR ID');
  const res = await dbPool.query(
    `SELECT * FROM customer_portal_qr_codes WHERE id = $1 AND company_id = $2`,
    [validId, companyId]
  );
  if (res.rows.length === 0) {
    throw new CustomerPortalError('Customer portal QR code not found.', 'QR_NOT_FOUND', 404);
  }
  const qr = res.rows[0];
  const base = String(originBase || 'http://localhost:5173').replace(/\/+$/, '');
  const targetUrl = `${base}/loyalty/${encodeURIComponent(qr.public_token)}`;
  const [pngDataUrl, svgString] = await Promise.all([
    QRCode.toDataURL(targetUrl, { width: 320, margin: 2 }),
    QRCode.toString(targetUrl, { type: 'svg', margin: 2 })
  ]);
  return {
    id: qr.id,
    display_name: qr.display_name,
    target_url: targetUrl,
    png_data_url: pngDataUrl,
    svg: svgString
  };
}

async function revokeCustomerPortalSessions(companyId, userId, customerId, reason = 'Revoked by staff', dbPool = pool, auditContext = {}) {
  const validCustId = validateUuid(customerId, 'customerId');
  const cleanReason = String(reason || 'Revoked by staff').trim().slice(0, 120);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const revRes = await client.query(
      `UPDATE customer_portal_sessions
       SET revoked_at = CURRENT_TIMESTAMP,
           revocation_reason = $1
       WHERE company_id = $2 AND customer_id = $3 AND revoked_at IS NULL
       RETURNING id`,
      [cleanReason, companyId, validCustId]
    );
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_PORTAL_SESSIONS_REVOKED',
      entityType: 'CUSTOMER',
      entityId: validCustId,
      newValues: { revokedCount: revRes.rows.length, reason: cleanReason },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return { customer_id: validCustId, revoked_count: revRes.rows.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function resolveIdentificationTokenForStaff(companyId, userId, rawToken, dbPool = pool, auditContext = {}) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new CustomerPortalError('Invalid customer identification token.', 'IDENT_TOKEN_INVALID', 400);
  }
  const tokenHash = hashToken(token);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `SELECT t.id AS token_id, t.company_id, t.customer_id, t.expires_at, t.revoked_at,
              c.full_name, c.phone_e164, c.is_active,
              COALESCE(la.points_balance, 0) AS points_balance
       FROM customer_identification_tokens t
       JOIN customers c ON c.id = t.customer_id AND c.company_id = t.company_id
       JOIN customer_portal_sessions s ON s.id = t.session_id AND s.company_id = t.company_id
       LEFT JOIN loyalty_accounts la ON la.customer_id = c.id AND la.company_id = c.company_id
       WHERE t.token_hash = $1
         AND t.company_id = $2
         AND s.revoked_at IS NULL
       FOR UPDATE OF t`,
      [tokenHash, companyId]
    );
    if (res.rows.length === 0) {
      throw new CustomerPortalError('Customer identification token not found or inactive.', 'IDENT_TOKEN_NOT_FOUND', 404);
    }
    const row = res.rows[0];
    if (row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new CustomerPortalError('Customer identification QR has expired. Ask customer to refresh.', 'IDENT_TOKEN_EXPIRED', 410);
    }
    if (!row.is_active) {
      throw new CustomerPortalError('Customer account is inactive.', 'CUSTOMER_INACTIVE', 403);
    }

    await client.query(
      `UPDATE customer_identification_tokens
       SET last_resolved_at = CURRENT_TIMESTAMP, last_resolved_by = $1
       WHERE id = $2`,
      [userId, row.token_id]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_IDENTIFICATION_TOKEN_RESOLVED',
      entityType: 'CUSTOMER',
      entityId: row.customer_id,
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return {
      id: row.customer_id,
      name: row.full_name,
      phone_masked: maskPhoneNumber(row.phone_e164),
      points_balance: Number(row.points_balance || 0),
      is_active: true
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 2. PUBLIC PORTAL ENTRY & MOBILE OTP AUTHENTICATION
// ============================================================================

async function resolvePublicPortalQrTx(client, rawToken) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new CustomerPortalError('This loyalty portal QR code is invalid.', 'PORTAL_QR_INVALID', 404);
  }

  const res = await client.query(
    `SELECT q.id AS qr_id, q.company_id, q.is_active AS qr_active, q.expires_at,
            c.trade_name, c.legal_name, c.is_active AS company_active,
            s.portal_enabled, s.portal_title, s.welcome_message, s.accent_color,
            s.show_points, s.show_streak, s.show_rewards, s.show_purchase_history,
            s.show_group_history, s.show_digital_menu, s.identification_qr_enabled,
            s.self_registration_enabled
     FROM customer_portal_qr_codes q
     JOIN companies c ON c.id = q.company_id
     LEFT JOIN customer_portal_settings s ON s.company_id = q.company_id
     WHERE q.public_token = $1`,
    [token]
  );

  if (res.rows.length === 0) {
    throw new CustomerPortalError('This loyalty portal QR code is invalid or no longer active.', 'PORTAL_QR_INVALID', 404);
  }

  const row = res.rows[0];
  if (!row.company_active) {
    throw new CustomerPortalError('Loyalty portal is currently unavailable.', 'COMPANY_INACTIVE', 403);
  }
  if (!row.qr_active || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) {
    throw new CustomerPortalError('This loyalty portal QR code has expired or been deactivated.', 'PORTAL_QR_INACTIVE', 410);
  }

  const settings = mapSettingsRow(row.portal_enabled === null ? null : row, row.company_id);
  if (!settings.portal_enabled) {
    throw new CustomerPortalError('Customer loyalty portal is currently disabled.', 'PORTAL_DISABLED', 403);
  }

  return {
    qrId: row.qr_id,
    companyId: row.company_id,
    companyName: row.trade_name || row.legal_name || 'HealthyCafe',
    settings
  };
}

async function getActiveGeneralMenuTokenTx(client, companyId) {
  const res = await client.query(
    `SELECT q.public_token
     FROM digital_menu_qr_codes q
     JOIN digital_menu_settings s ON s.company_id = q.company_id
     WHERE q.company_id = $1
       AND q.qr_type = 'GENERAL_MENU'
       AND q.is_active = TRUE
       AND (q.expires_at IS NULL OR q.expires_at > CURRENT_TIMESTAMP)
       AND s.digital_menu_enabled = TRUE
     ORDER BY q.created_at DESC
     LIMIT 1`,
    [companyId]
  );
  return res.rows[0]?.public_token || null;
}

async function getPublicPortalEntryByToken(rawToken, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    const ctx = await resolvePublicPortalQrTx(client, rawToken);
    const generalMenuToken = ctx.settings.show_digital_menu
      ? await getActiveGeneralMenuTokenTx(client, ctx.companyId)
      : null;

    return {
      available: true,
      company_name: ctx.companyName,
      portal_title: ctx.settings.portal_title,
      welcome_message: ctx.settings.welcome_message,
      accent_color: ctx.settings.accent_color,
      self_registration_enabled: ctx.settings.self_registration_enabled,
      general_menu_token: generalMenuToken,
      sections: {
        points: ctx.settings.show_points,
        streak: ctx.settings.show_streak,
        rewards: ctx.settings.show_rewards,
        purchase_history: ctx.settings.show_purchase_history,
        group_history: ctx.settings.show_group_history,
        digital_menu: Boolean(ctx.settings.show_digital_menu && generalMenuToken),
        identification_qr: ctx.settings.identification_qr_enabled
      }
    };
  } finally {
    client.release();
  }
}

async function requestPortalOtpChallenge(rawToken, payload = {}, dbPool = pool, auditContext = {}) {
  const rawPhone = payload.phone ?? payload.mobile ?? '';
  const norm = normalizePhoneNumber(rawPhone);
  if (!norm.valid || !norm.normalized) {
    throw new CustomerPortalError('Please enter a valid mobile number.', 'INVALID_PHONE', 400);
  }

  const channel = payload.channel ? String(payload.channel).trim().toUpperCase() : 'SMS';
  if (!['SMS', 'WHATSAPP'].includes(channel)) {
    throw new CustomerPortalError('Unsupported verification channel.', 'INVALID_CHANNEL', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ctx = await resolvePublicPortalQrTx(client, rawToken);
    const phoneHash = hashPhone(ctx.companyId, norm.normalized);

    // Lock per (company, phoneHash) to serialize concurrent OTP requests & cooldown
    const lockHash = crypto.createHash('sha256').update(`${ctx.companyId}:otp_req:${phoneHash}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockHash]);

    const cooldownRes = await client.query(
      `SELECT id, created_at
       FROM customer_auth_challenges
       WHERE company_id = $1
         AND phone_hash = $2
         AND delivery_status = 'SENT'
         AND created_at > CURRENT_TIMESTAMP - ($3 * INTERVAL '1 second')
       ORDER BY created_at DESC
       LIMIT 1`,
      [ctx.companyId, phoneHash, OTP_RESEND_COOLDOWN_SECONDS]
    );
    if (cooldownRes.rows.length > 0) {
      throw new CustomerPortalError(
        `Please wait ${OTP_RESEND_COOLDOWN_SECONDS} seconds before requesting another verification code.`,
        'OTP_RESEND_COOLDOWN',
        429
      );
    }

    // Durable rolling-window abuse limits (per normalized phone/hour and per company/hour)
    const [phoneHourlyRes, companyHourlyRes] = await Promise.all([
      client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM customer_auth_challenges
         WHERE company_id = $1 AND phone_hash = $2
           AND created_at > CURRENT_TIMESTAMP - INTERVAL '1 hour'`,
        [ctx.companyId, phoneHash]
      ),
      client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM customer_auth_challenges
         WHERE company_id = $1
           AND created_at > CURRENT_TIMESTAMP - INTERVAL '1 hour'`,
        [ctx.companyId]
      )
    ]);
    if (phoneHourlyRes.rows[0].cnt >= OTP_MAX_PHONE_PER_HOUR) {
      throw new CustomerPortalError(
        'Hourly verification limit reached for this mobile number. Please try again later.',
        'OTP_PHONE_HOURLY_LIMIT',
        429
      );
    }
    if (companyHourlyRes.rows[0].cnt >= OTP_MAX_COMPANY_PER_HOUR) {
      throw new CustomerPortalError(
        'Verification service is temporarily busy. Please try again shortly.',
        'OTP_COMPANY_HOURLY_LIMIT',
        429
      );
    }

    // Invalidate prior active unconsumed challenges for this phone
    await client.query(
      `UPDATE customer_auth_challenges
       SET invalidated_at = CURRENT_TIMESTAMP
       WHERE company_id = $1
         AND phone_hash = $2
         AND consumed_at IS NULL
         AND invalidated_at IS NULL`,
      [ctx.companyId, phoneHash]
    );

    // Look up customer silently (never reveal existence in response!)
    const custRes = await client.query(
      `SELECT id FROM customers WHERE company_id = $1 AND phone_e164 = $2 LIMIT 1`,
      [ctx.companyId, norm.normalized]
    );
    const customerId = custRes.rows[0]?.id || null;

    const challengeId = crypto.randomUUID();
    const otpCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const otpHash = hashOtp(ctx.companyId, challengeId, phoneHash, 'PORTAL_LOGIN', otpCode);
    const maskedPhone = maskPhoneNumber(norm.normalized);

    await client.query(
      `INSERT INTO customer_auth_challenges (
         id, company_id, portal_qr_id, customer_id, phone_hash, phone_masked,
         otp_hash, provider_name, channel, challenge_purpose, delivery_status,
         attempt_count, max_attempts, expires_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, 'PENDING', $8, 'PORTAL_LOGIN', 'PENDING',
         0, $9, CURRENT_TIMESTAMP + ($10 * INTERVAL '1 second')
       )`,
      [
        challengeId,
        ctx.companyId,
        ctx.qrId,
        customerId,
        phoneHash,
        maskedPhone,
        otpHash,
        channel,
        OTP_MAX_ATTEMPTS,
        OTP_TTL_SECONDS
      ]
    );

    let deliveryResult;
    try {
      deliveryResult = await sendAuthenticationCode({
        companyId: ctx.companyId,
        destination: norm.normalized,
        code: otpCode,
        expiresIn: OTP_TTL_SECONDS,
        challengeId,
        channel
      });
    } catch (provErr) {
      await client.query(
        `UPDATE customer_auth_challenges
         SET delivery_status = 'FAILED',
             failure_reason = $1
         WHERE id = $2`,
        [String(provErr.code || 'DELIVERY_FAILED').slice(0, 160), challengeId]
      );
      await recordAuditEventTx(client, {
        companyId: ctx.companyId,
        action: 'CUSTOMER_PORTAL_OTP_DELIVERY_FAILED',
        entityType: 'CUSTOMER_AUTH_CHALLENGE',
        entityId: challengeId,
        newValues: { reason: provErr.code || 'DELIVERY_FAILED' },
        ipAddress: auditContext.ipAddress || null,
        userAgent: auditContext.userAgent || null
      });
      await client.query('COMMIT');
      throw new CustomerPortalError(
        provErr.message || 'Unable to deliver verification code right now.',
        provErr.code || 'OTP_PROVIDER_UNAVAILABLE',
        provErr.statusCode || 503
      );
    }

    await client.query(
      `UPDATE customer_auth_challenges
       SET delivery_status = 'SENT',
           provider_name = $1,
           channel = $2
       WHERE id = $3`,
      [deliveryResult.providerName || 'MOCK', deliveryResult.channel || channel, challengeId]
    );

    await recordAuditEventTx(client, {
      companyId: ctx.companyId,
      action: 'CUSTOMER_PORTAL_OTP_REQUESTED',
      entityType: 'CUSTOMER_AUTH_CHALLENGE',
      entityId: challengeId,
      newValues: { channel: deliveryResult.channel || channel },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return {
      challenge_id: challengeId,
      masked_phone: maskedPhone,
      expires_in_seconds: OTP_TTL_SECONDS,
      resend_cooldown_seconds: OTP_RESEND_COOLDOWN_SECONDS,
      message: 'If this mobile number is eligible, a verification code has been sent.'
    };
  } catch (err) {
    if (err instanceof CustomerPortalError && err.statusCode === 503) {
      throw err;
    }
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function createPortalSessionTx(client, { companyId, customerId, challengeId, phoneE164 }) {
  const sessionToken = crypto.randomBytes(32).toString('base64url');
  const sessionTokenHash = hashToken(sessionToken);
  const sessionId = crypto.randomUUID();
  const csrfToken = deriveSessionCsrfToken(sessionId, sessionTokenHash);

  await client.query(
    `INSERT INTO customer_portal_sessions (
       id, company_id, customer_id, challenge_id,
       session_token_hash, csrf_token_hash, phone_e164_snapshot,
       idle_expires_at, absolute_expires_at
     ) VALUES (
       $1, $2, $3, $4,
       $5, $6, $7,
       CURRENT_TIMESTAMP + ($8 * INTERVAL '1 minute'),
       CURRENT_TIMESTAMP + ($9 * INTERVAL '1 day')
     )`,
    [
      sessionId,
      companyId,
      customerId,
      challengeId,
      sessionTokenHash,
      hashToken(csrfToken),
      phoneE164,
      SESSION_IDLE_MINUTES,
      SESSION_ABSOLUTE_DAYS
    ]
  );

  return { sessionId, sessionToken, csrfToken };
}

async function verifyPortalOtpChallenge(rawToken, payload = {}, dbPool = pool, auditContext = {}) {
  const challengeId = validateUuid(payload.challengeId ?? payload.challenge_id, 'challengeId');
  const rawCode = String(payload.code ?? payload.otp ?? '').trim();
  if (!/^\d{6}$/.test(rawCode)) {
    throw new CustomerPortalError('Please enter a valid 6-digit verification code.', 'INVALID_OTP_FORMAT', 400);
  }
  const rawPhone = payload.phone ?? payload.mobile ?? null;
  let phoneHashFilter = null;
  if (rawPhone) {
    const norm = normalizePhoneNumber(rawPhone);
    if (!norm.valid) {
      throw new CustomerPortalError('Invalid mobile number.', 'INVALID_PHONE', 400);
    }
    phoneHashFilter = norm.normalized;
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ctx = await resolvePublicPortalQrTx(client, rawToken);

    const chRes = await client.query(
      `SELECT * FROM customer_auth_challenges
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [challengeId, ctx.companyId]
    );
    if (chRes.rows.length === 0) {
      throw new CustomerPortalError('Verification challenge not found.', 'CHALLENGE_NOT_FOUND', 404);
    }
    const ch = chRes.rows[0];

    if (phoneHashFilter && hashPhone(ctx.companyId, phoneHashFilter) !== ch.phone_hash) {
      throw new CustomerPortalError('Verification challenge does not match this mobile number.', 'CHALLENGE_MISMATCH', 400);
    }
    if (ch.delivery_status !== 'SENT') {
      throw new CustomerPortalError('This verification challenge was not delivered.', 'CHALLENGE_NOT_SENT', 400);
    }
    if (ch.consumed_at) {
      throw new CustomerPortalError('This verification code has already been used.', 'CHALLENGE_CONSUMED', 409);
    }
    if (ch.invalidated_at) {
      throw new CustomerPortalError('This verification code was superseded by a newer request.', 'CHALLENGE_SUPERSEDED', 409);
    }
    if (new Date(ch.expires_at).getTime() <= Date.now()) {
      throw new CustomerPortalError('This verification code has expired. Please request a new one.', 'CHALLENGE_EXPIRED', 410);
    }
    if (ch.attempt_count >= ch.max_attempts) {
      throw new CustomerPortalError('Maximum verification attempts exceeded. Please request a new code.', 'MAX_ATTEMPTS_EXCEEDED', 429);
    }

    if (ch.challenge_purpose !== 'PORTAL_LOGIN') {
      throw new CustomerPortalError('Challenge purpose mismatch.', 'CHALLENGE_PURPOSE_MISMATCH', 400);
    }

    const expectedHash = hashOtp(ctx.companyId, challengeId, ch.phone_hash, 'PORTAL_LOGIN', rawCode);
    if (!timingSafeHexEqual(expectedHash, ch.otp_hash)) {
      const nextAttempts = ch.attempt_count + 1;
      await client.query(
        `UPDATE customer_auth_challenges
         SET attempt_count = $1,
             invalidated_at = CASE WHEN $1 >= max_attempts THEN CURRENT_TIMESTAMP ELSE invalidated_at END
         WHERE id = $2`,
        [nextAttempts, challengeId]
      );
      await recordAuditEventTx(client, {
        companyId: ctx.companyId,
        action: 'CUSTOMER_PORTAL_OTP_FAILED',
        entityType: 'CUSTOMER_AUTH_CHALLENGE',
        entityId: challengeId,
        newValues: { attempt_count: nextAttempts },
        ipAddress: auditContext.ipAddress || null,
        userAgent: auditContext.userAgent || null
      });
      // Commit attempt counter increment so failed attempts cannot be rolled back!
      await client.query('COMMIT');
      throw new CustomerPortalError('Incorrect verification code.', 'INVALID_OTP', 401, {
        attempts_remaining: Math.max(0, ch.max_attempts - nextAttempts)
      });
    }

    // Atomically consume challenge
    await client.query(
      `UPDATE customer_auth_challenges
       SET consumed_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [challengeId]
    );

    // Resolve customer by phone_hash via company customers
    const custSearch = await client.query(
      `SELECT id, full_name, phone_e164, is_active
       FROM customers
       WHERE company_id = $1`,
      [ctx.companyId]
    );
    const matchedCustomer = custSearch.rows.find((r) => hashPhone(ctx.companyId, r.phone_e164) === ch.phone_hash) || null;

    if (matchedCustomer && !matchedCustomer.is_active) {
      await recordAuditEventTx(client, {
        companyId: ctx.companyId,
        action: 'CUSTOMER_PORTAL_LOGIN_DENIED_INACTIVE',
        entityType: 'CUSTOMER',
        entityId: matchedCustomer.id,
        ipAddress: auditContext.ipAddress || null,
        userAgent: auditContext.userAgent || null
      });
      await client.query('COMMIT');
      return {
        status: 'INACTIVE_CUSTOMER',
        message: 'Your loyalty account is currently inactive. Please contact café staff for assistance.'
      };
    }

    if (matchedCustomer) {
      await client.query(
        `UPDATE customers
         SET phone_verification_status = 'VERIFIED',
             phone_verified_at = CURRENT_TIMESTAMP,
             phone_verification_method = 'OTP',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND company_id = $2`,
        [matchedCustomer.id, ctx.companyId]
      );

      const session = await createPortalSessionTx(client, {
        companyId: ctx.companyId,
        customerId: matchedCustomer.id,
        challengeId,
        phoneE164: matchedCustomer.phone_e164
      });

      await recordAuditEventTx(client, {
        companyId: ctx.companyId,
        action: 'CUSTOMER_PORTAL_LOGIN_SUCCESS',
        entityType: 'CUSTOMER',
        entityId: matchedCustomer.id,
        newValues: { sessionId: session.sessionId },
        ipAddress: auditContext.ipAddress || null,
        userAgent: auditContext.userAgent || null
      });

      await client.query('COMMIT');
      return {
        status: 'AUTHENTICATED',
        sessionToken: session.sessionToken,
        csrfToken: session.csrfToken,
        customer: {
          display_name: matchedCustomer.full_name,
          phone_masked: ch.phone_masked
        }
      };
    }

    // Unregistered mobile number after ownership verification
    if (!ctx.settings.self_registration_enabled) {
      await client.query('COMMIT');
      return {
        status: 'REGISTRATION_DISABLED',
        message: 'Self-registration is currently disabled. Please ask our staff to register your account.'
      };
    }

    const regToken = crypto.randomBytes(24).toString('base64url');
    await client.query(
      `UPDATE customer_auth_challenges
       SET challenge_purpose = 'REGISTER_COMPLETE',
           registration_token_hash = $1,
           registration_expires_at = CURRENT_TIMESTAMP + ($2 * INTERVAL '1 second')
       WHERE id = $3`,
      [hashToken(regToken), REG_TOKEN_TTL_SECONDS, challengeId]
    );
    await client.query('COMMIT');
    return {
      status: 'REGISTRATION_REQUIRED',
      challenge_id: challengeId,
      registration_token: regToken,
      phone_masked: ch.phone_masked
    };
  } catch (err) {
    if (err instanceof CustomerPortalError && err.code === 'INVALID_OTP') {
      throw err;
    }
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function completeVerifiedPortalRegistration(rawToken, payload = {}, dbPool = pool, auditContext = {}) {
  const challengeId = validateUuid(payload.challengeId ?? payload.challenge_id, 'challengeId');
  const regToken = String(payload.registrationToken ?? payload.registration_token ?? '').trim();
  const rawPhone = payload.phone ?? payload.mobile ?? '';
  const norm = normalizePhoneNumber(rawPhone);
  if (!norm.valid || !norm.normalized) {
    throw new CustomerPortalError('Valid mobile number is required.', 'INVALID_PHONE', 400);
  }
  const name = String(payload.name ?? '').trim();
  if (!name || name.length > 120) {
    throw new CustomerPortalError('Name is required (max 120 characters).', 'INVALID_NAME', 400);
  }
  if (payload.privacyAcknowledged !== true && payload.privacy_acknowledged !== true) {
    throw new CustomerPortalError('Please acknowledge the privacy notice to register.', 'PRIVACY_ACK_REQUIRED', 400);
  }

  const email = payload.email ? String(payload.email).trim().slice(0, 150) : null;
  const rawLoyalty = payload.loyaltyConsent !== undefined ? payload.loyaltyConsent : payload.loyalty_consent;
  const rawWhatsapp = payload.whatsappConsent !== undefined ? payload.whatsappConsent : payload.whatsapp_consent;
  const loyaltyConsent = parseStrictBoolean(rawLoyalty, 'loyaltyConsent', false);
  const whatsappConsent = parseStrictBoolean(rawWhatsapp, 'whatsappConsent', false);
  const noticeVersion = String(payload.noticeVersion ?? payload.notice_version ?? CURRENT_CONSENT_NOTICE_VERSION).trim();
  if (noticeVersion !== CURRENT_CONSENT_NOTICE_VERSION) {
    throw new CustomerPortalError('Privacy notice version is outdated. Please refresh and try again.', 'STALE_CONSENT_VERSION', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ctx = await resolvePublicPortalQrTx(client, rawToken);
    if (!ctx.settings.self_registration_enabled) {
      throw new CustomerPortalError('Self-registration is currently disabled.', 'REGISTRATION_DISABLED', 403);
    }

    const chRes = await client.query(
      `SELECT * FROM customer_auth_challenges WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [challengeId, ctx.companyId]
    );
    if (chRes.rows.length === 0) {
      throw new CustomerPortalError('Registration challenge not found.', 'CHALLENGE_NOT_FOUND', 404);
    }
    const ch = chRes.rows[0];
    if (
      !ch.consumed_at ||
      !ch.registration_token_hash ||
      !timingSafeHexEqual(hashToken(regToken), ch.registration_token_hash) ||
      new Date(ch.registration_expires_at).getTime() <= Date.now()
    ) {
      throw new CustomerPortalError('Registration token is invalid or expired.', 'INVALID_REGISTRATION_TOKEN', 401);
    }
    if (hashPhone(ctx.companyId, norm.normalized) !== ch.phone_hash) {
      throw new CustomerPortalError('Mobile number does not match verified challenge.', 'PHONE_MISMATCH', 400);
    }

    // Serialize concurrent customer creation by (companyId, phone)
    const lockHash = crypto.createHash('sha256').update(`${ctx.companyId}:cust_reg:${norm.normalized}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockHash]);

    const existingRes = await client.query(
      `SELECT id, full_name, is_active FROM customers WHERE company_id = $1 AND phone_e164 = $2 FOR UPDATE`,
      [ctx.companyId, norm.normalized]
    );

    let customerId;
    if (existingRes.rows.length > 0) {
      if (!existingRes.rows[0].is_active) {
        throw new CustomerPortalError('This customer account is inactive.', 'CUSTOMER_INACTIVE', 403);
      }
      customerId = existingRes.rows[0].id;
      await client.query(
        `UPDATE customers
         SET phone_verification_status = 'VERIFIED',
             phone_verified_at = CURRENT_TIMESTAMP,
             phone_verification_method = 'OTP',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND company_id = $2`,
        [customerId, ctx.companyId]
      );
    } else {
      customerId = crypto.randomUUID();
      await client.query(
        `INSERT INTO customers (
           id, company_id, full_name, phone_e164, email, registration_source,
           is_active, loyalty_consent, whatsapp_consent,
           phone_verification_status, phone_verified_at, phone_verification_method
         ) VALUES (
           $1, $2, $3, $4, $5, 'LOYALTY_PORTAL',
           TRUE, $6, $7,
           'VERIFIED', CURRENT_TIMESTAMP, 'OTP'
         )`,
        [customerId, ctx.companyId, name, norm.normalized, email, loyaltyConsent, whatsappConsent]
      );

      await client.query(
        `INSERT INTO customer_consents (
           id, company_id, customer_id, consent_type, is_granted, collection_source,
           granted_at, withdrawn_at, consent_notice_version, registration_source
         ) VALUES
           ($1, $2, $3, 'LOYALTY', $4, 'LOYALTY_PORTAL',
            CASE WHEN $4 THEN CURRENT_TIMESTAMP ELSE NULL END,
            CASE WHEN $4 THEN NULL ELSE CURRENT_TIMESTAMP END,
            $5, 'LOYALTY_PORTAL'),
           ($6, $2, $3, 'WHATSAPP_PROMOTIONAL', $7, 'LOYALTY_PORTAL',
            CASE WHEN $7 THEN CURRENT_TIMESTAMP ELSE NULL END,
            CASE WHEN $7 THEN NULL ELSE CURRENT_TIMESTAMP END,
            $5, 'LOYALTY_PORTAL')`,
        [
          crypto.randomUUID(), ctx.companyId, customerId, loyaltyConsent, noticeVersion,
          crypto.randomUUID(), whatsappConsent
        ]
      );
    }

    await client.query(
      `UPDATE customer_auth_challenges
       SET customer_id = $1,
           registration_token_hash = NULL
       WHERE id = $2`,
      [customerId, challengeId]
    );

    const session = await createPortalSessionTx(client, {
      companyId: ctx.companyId,
      customerId,
      challengeId,
      phoneE164: norm.normalized
    });

    await recordAuditEventTx(client, {
      companyId: ctx.companyId,
      action: 'CUSTOMER_PORTAL_REGISTERED',
      entityType: 'CUSTOMER',
      entityId: customerId,
      newValues: { loyaltyConsent, whatsappConsent, noticeVersion },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await enqueueWhatsappAutomationEventTx(client, {
      companyId: ctx.companyId,
      customerId,
      eventType: 'CUSTOMER_WELCOME',
      sourceEventRef: 'LOYALTY_PORTAL',
      sourceEntityId: customerId,
      idempotencyKey: `WELCOME:${customerId}`
    });

    await client.query('COMMIT');
    return {
      status: 'AUTHENTICATED',
      sessionToken: session.sessionToken,
      csrfToken: session.csrfToken,
      customer: {
        display_name: existingRes.rows[0]?.full_name || name,
        phone_masked: ch.phone_masked
      }
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 3. CUSTOMER SESSION AUTHENTICATION & PORTAL DASHBOARD
// ============================================================================

async function authenticateCustomerSession(rawSessionToken, csrfToken = null, requireCsrf = false, dbPool = pool) {
  const token = typeof rawSessionToken === 'string' ? rawSessionToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new CustomerPortalError('Customer authentication required.', 'CUSTOMER_UNAUTHORIZED', 401);
  }
  const tokenHash = hashToken(token);

  const client = await dbPool.connect();
  try {
    const res = await client.query(
      `SELECT s.*, c.full_name, c.phone_e164, c.email, c.is_active AS customer_active,
              c.phone_verification_status, comp.is_active AS company_active,
              COALESCE(ps.portal_enabled, FALSE) AS portal_enabled,
              ps.portal_title, ps.welcome_message, ps.accent_color,
              ps.show_points, ps.show_streak, ps.show_rewards,
              ps.show_purchase_history, ps.show_group_history,
              ps.show_digital_menu, ps.identification_qr_enabled
       FROM customer_portal_sessions s
       JOIN customers c ON c.id = s.customer_id AND c.company_id = s.company_id
       JOIN companies comp ON comp.id = s.company_id
       LEFT JOIN customer_portal_settings ps ON ps.company_id = s.company_id
       WHERE s.session_token_hash = $1`,
      [tokenHash]
    );
    if (res.rows.length === 0) {
      throw new CustomerPortalError('Customer session not found.', 'CUSTOMER_UNAUTHORIZED', 401);
    }
    const row = res.rows[0];
    const now = Date.now();
    if (row.revoked_at) {
      throw new CustomerPortalError('Your session has been signed out or revoked.', 'SESSION_REVOKED', 401);
    }
    if (new Date(row.idle_expires_at).getTime() <= now || new Date(row.absolute_expires_at).getTime() <= now) {
      await client.query(
        `UPDATE customer_portal_sessions SET revoked_at = CURRENT_TIMESTAMP, revocation_reason = 'EXPIRED' WHERE id = $1`,
        [row.id]
      );
      throw new CustomerPortalError('Your session has expired. Please verify your mobile number again.', 'SESSION_EXPIRED', 401);
    }
    if (!row.company_active || !row.portal_enabled) {
      throw new CustomerPortalError('Customer loyalty portal is currently disabled.', 'PORTAL_DISABLED', 403);
    }
    if (!row.customer_active) {
      await client.query(
        `UPDATE customer_portal_sessions SET revoked_at = CURRENT_TIMESTAMP, revocation_reason = 'CUSTOMER_INACTIVE' WHERE id = $1`,
        [row.id]
      );
      throw new CustomerPortalError('Your customer account is inactive.', 'CUSTOMER_INACTIVE', 403);
    }
    if (row.phone_e164 !== row.phone_e164_snapshot) {
      await client.query(
        `UPDATE customer_portal_sessions SET revoked_at = CURRENT_TIMESTAMP, revocation_reason = 'PHONE_CHANGED' WHERE id = $1`,
        [row.id]
      );
      throw new CustomerPortalError('Mobile number changed; please verify again.', 'PHONE_CHANGED', 401);
    }
    if (requireCsrf) {
      const expectedCsrf = deriveSessionCsrfToken(row.id, row.session_token_hash);
      if (!csrfToken || (!timingSafeHexEqual(hashToken(csrfToken), row.csrf_token_hash) && !timingSafeHexEqual(hashToken(csrfToken), hashToken(expectedCsrf)))) {
        throw new CustomerPortalError('Invalid CSRF token.', 'CSRF_INVALID', 403);
      }
    }

    await client.query(
      `UPDATE customer_portal_sessions
       SET last_activity_at = CURRENT_TIMESTAMP,
           idle_expires_at = CURRENT_TIMESTAMP + ($1 * INTERVAL '1 minute')
       WHERE id = $2`,
      [SESSION_IDLE_MINUTES, row.id]
    );

    const activeCsrfToken = deriveSessionCsrfToken(row.id, row.session_token_hash);

    return {
      sessionId: row.id,
      companyId: row.company_id,
      customerId: row.customer_id,
      customerName: row.full_name,
      phoneE164: row.phone_e164,
      phoneMasked: maskPhoneNumber(row.phone_e164),
      email: row.email || null,
      phoneVerificationStatus: row.phone_verification_status,
      csrfToken: activeCsrfToken,
      settings: mapSettingsRow(row, row.company_id)
    };
  } finally {
    client.release();
  }
}

async function logoutCustomerSession(sessionId, companyId, customerId, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE customer_portal_sessions
       SET revoked_at = CURRENT_TIMESTAMP,
           revocation_reason = 'CUSTOMER_LOGOUT'
       WHERE id = $1 AND company_id = $2 AND customer_id = $3 AND revoked_at IS NULL`,
      [sessionId, companyId, customerId]
    );
    await client.query(
      `UPDATE customer_identification_tokens
       SET revoked_at = CURRENT_TIMESTAMP
       WHERE session_id = $1 AND company_id = $2 AND revoked_at IS NULL`,
      [sessionId, companyId]
    );
    await recordAuditEventTx(client, {
      companyId,
      action: 'CUSTOMER_PORTAL_LOGOUT',
      entityType: 'CUSTOMER',
      entityId: customerId,
      newValues: { sessionId },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });
    await client.query('COMMIT');
    return { logged_out: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function formatCustomerRewardStatusLabel(effectiveStatus) {
  if (effectiveStatus === 'BLOCKED' || effectiveStatus === 'RECONCILIATION_REQUIRED') {
    return 'PENDING_REVIEW';
  }
  return effectiveStatus;
}

function mapRewardForCustomer(r) {
  return {
    id: r.id,
    reward_type: r.reward_type,
    title: r.reward_title || r.reward_product_name_snapshot || r.reward_type,
    product_name: r.reward_product_name_snapshot || null,
    reward_quantity: r.reward_quantity,
    discount_percent: r.discount_percent,
    discount_amount: r.discount_amount,
    bonus_points: r.bonus_points,
    effective_status: formatCustomerRewardStatusLabel(r.effective_status),
    issued_at: r.issued_at,
    expires_at: r.expires_at,
    redeemed_at: r.redeemed_at
  };
}

function sanitizePointTransactionDescription(t) {
  switch (t.transaction_type) {
    case 'EARN':
      return 'Points earned on purchase';
    case 'ADMIN_ADJUSTMENT':
    case 'MANUAL_ADJUSTMENT':
      return 'Loyalty points adjustment';
    case 'REFUND_REVERSAL':
    case 'CREDIT_NOTE_REVERSAL':
    case 'DELETE_REVERSAL':
    case 'VOID_REVERSAL':
      return 'Points reversed due to refund or adjustment';
    case 'RESTORE_CREDIT':
      return 'Points restored';
    default:
      return t.transaction_type;
  }
}

async function getCustomerPortalDashboard(authCtx, dbPool = pool) {
  const { companyId, customerId, settings } = authCtx;
  const [pointsOverview, streakStatus, rewardsResult, activitySummary, consentRes, menuToken] = await Promise.all([
    settings.show_points ? getCustomerLoyaltyOverview(companyId, customerId, dbPool) : Promise.resolve(null),
    settings.show_streak ? getCustomerStreakStatus(companyId, customerId, dbPool) : Promise.resolve(null),
    settings.show_rewards ? listCustomerRewards(companyId, customerId, { limit: 20 }, dbPool) : Promise.resolve(null),
    (settings.show_purchase_history || settings.show_group_history)
      ? getCustomerSummary(companyId, customerId, {}, dbPool)
      : Promise.resolve(null),
    dbPool.query(
      `SELECT DISTINCT ON (consent_type) consent_type, is_granted, consent_notice_version, created_at
       FROM customer_consents
       WHERE company_id = $1 AND customer_id = $2
       ORDER BY consent_type, created_at DESC`,
      [companyId, customerId]
    ),
    settings.show_digital_menu
      ? getActiveGeneralMenuTokenTx(dbPool, companyId)
      : Promise.resolve(null)
  ]);

  const consents = { LOYALTY: false, WHATSAPP_PROMOTIONAL: false };
  for (const r of consentRes.rows) {
    consents[r.consent_type] = Boolean(r.is_granted);
  }

  return {
    customer: {
      display_name: authCtx.customerName,
      phone_masked: authCtx.phoneMasked,
      email: authCtx.email,
      verification_status: authCtx.phoneVerificationStatus,
      consents
    },
    portal: {
      title: settings.portal_title,
      welcome_message: settings.welcome_message,
      accent_color: settings.accent_color,
      general_menu_token: menuToken,
      sections: {
        points: settings.show_points,
        streak: settings.show_streak,
        rewards: settings.show_rewards,
        purchase_history: settings.show_purchase_history,
        group_history: settings.show_group_history,
        digital_menu: Boolean(settings.show_digital_menu && menuToken),
        identification_qr: settings.identification_qr_enabled
      }
    },
    points: pointsOverview
      ? {
          balance: Number(pointsOverview.points_balance || 0),
          lifetime_earned: Number(pointsOverview.lifetime_points_earned || 0)
        }
      : null,
    streak: streakStatus,
    rewards: rewardsResult
      ? {
          available_count: (rewardsResult.rewards || []).filter((r) => r.effective_status === 'AVAILABLE').length,
          items: (rewardsResult.rewards || []).map(mapRewardForCustomer)
        }
      : null,
    activity_summary: activitySummary
      ? {
          total_purchases: activitySummary.total_purchases || 0,
          distinct_purchase_days: activitySummary.distinct_purchase_days || 0,
          group_participations: activitySummary.group_participations || 0
        }
      : null
  };
}

async function getCustomerPortalRewards(authCtx, query = {}, dbPool = pool) {
  if (!authCtx.settings.show_rewards) {
    throw new CustomerPortalError('Rewards section is disabled.', 'SECTION_DISABLED', 403);
  }
  const res = await listCustomerRewards(authCtx.companyId, authCtx.customerId, query, dbPool);
  return {
    available_count: (res.rewards || []).filter((r) => r.effective_status === 'AVAILABLE').length,
    rewards: (res.rewards || []).map(mapRewardForCustomer),
    pagination: res.pagination || null
  };
}

async function getCustomerPortalPointsHistory(authCtx, query = {}, dbPool = pool) {
  if (!authCtx.settings.show_points) {
    throw new CustomerPortalError('Points section is disabled.', 'SECTION_DISABLED', 403);
  }
  const [overview, res] = await Promise.all([
    getCustomerLoyaltyOverview(authCtx.companyId, authCtx.customerId, dbPool),
    listCustomerLoyaltyTransactions(authCtx.companyId, authCtx.customerId, query, dbPool)
  ]);
  const rows = res.items || res.transactions || [];
  return {
    points_balance: Number(overview?.points_balance || 0),
    pagination: res.pagination,
    transactions: rows.map((t) => ({
      id: t.id,
      transaction_type: t.transaction_type,
      points_delta: Number(t.points_delta),
      balance_after: Number(t.balance_after),
      description: sanitizePointTransactionDescription(t),
      created_at: t.created_at
    }))
  };
}

async function getCustomerPortalActivityHistory(authCtx, query = {}, dbPool = pool) {
  const mode = String(query.type || 'purchases').toLowerCase();
  if (mode === 'activity') {
    if (!authCtx.settings.show_group_history && !authCtx.settings.show_purchase_history) {
      throw new CustomerPortalError('Activity history is disabled.', 'SECTION_DISABLED', 403);
    }
    const res = await listCustomerActivity(authCtx.companyId, authCtx.customerId, query, dbPool);
    if (!authCtx.settings.show_group_history && Array.isArray(res?.activities)) {
      res.activities = res.activities.filter((a) => a.activity_type !== 'GROUP_CHECKIN');
    }
    return res;
  }
  if (!authCtx.settings.show_purchase_history) {
    throw new CustomerPortalError('Purchase history is disabled.', 'SECTION_DISABLED', 403);
  }
  return listCustomerPurchases(authCtx.companyId, authCtx.customerId, query, dbPool);
}

async function updateCustomerPortalProfile(authCtx, payload = {}, dbPool = pool, auditContext = {}) {
  const forbiddenKeys = ['id', 'customerId', 'customer_id', 'companyId', 'company_id', 'phone', 'phone_e164', 'phoneVerificationStatus', 'pointsBalance', 'isActive', 'is_active', 'registrationSource'];
  for (const key of forbiddenKeys) {
    if (payload[key] !== undefined) {
      throw new CustomerPortalError(`Field '${key}' cannot be modified from the customer portal.`, 'PRIVILEGED_FIELD_REJECTED', 400);
    }
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    if (payload.name !== undefined || payload.email !== undefined) {
      const nextName = payload.name !== undefined ? String(payload.name).trim() : authCtx.customerName;
      if (!nextName || nextName.length > 120) {
        throw new CustomerPortalError('Name must be between 1 and 120 characters.', 'INVALID_NAME', 400);
      }
      const nextEmail = payload.email !== undefined ? (payload.email ? String(payload.email).trim().slice(0, 150) : null) : authCtx.email;
      await client.query(
        `UPDATE customers SET full_name = $1, email = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 AND company_id = $4`,
        [nextName, nextEmail, authCtx.customerId, authCtx.companyId]
      );
    }

    const rawLoyalty = payload.loyaltyConsent !== undefined ? payload.loyaltyConsent : payload.loyalty_consent;
    const rawWhatsapp = payload.whatsappConsent !== undefined ? payload.whatsappConsent : payload.whatsapp_consent;
    const noticeVersion = String(payload.noticeVersion ?? payload.notice_version ?? CURRENT_CONSENT_NOTICE_VERSION).trim();
    if ((rawLoyalty !== undefined || rawWhatsapp !== undefined) && noticeVersion !== CURRENT_CONSENT_NOTICE_VERSION) {
      throw new CustomerPortalError('Consent notice version is outdated. Please refresh and try again.', 'STALE_CONSENT_VERSION', 400);
    }

    if (rawLoyalty !== undefined) {
      const granted = parseStrictBoolean(rawLoyalty, 'loyaltyConsent');
      await client.query(
        `UPDATE customers SET loyalty_consent = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND company_id = $3`,
        [granted, authCtx.customerId, authCtx.companyId]
      );
      await client.query(
        `INSERT INTO customer_consents (
           id, company_id, customer_id, consent_type, is_granted, collection_source,
           granted_at, withdrawn_at, consent_notice_version
         ) VALUES (
           $1, $2, $3, 'LOYALTY', $4, 'LOYALTY_PORTAL',
           CASE WHEN $4 THEN CURRENT_TIMESTAMP ELSE NULL END,
           CASE WHEN $4 THEN NULL ELSE CURRENT_TIMESTAMP END,
           $5
         )`,
        [crypto.randomUUID(), authCtx.companyId, authCtx.customerId, granted, noticeVersion]
      );
    }
    if (rawWhatsapp !== undefined) {
      const granted = parseStrictBoolean(rawWhatsapp, 'whatsappConsent');
      await client.query(
        `UPDATE customers SET whatsapp_consent = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND company_id = $3`,
        [granted, authCtx.customerId, authCtx.companyId]
      );
      await client.query(
        `INSERT INTO customer_consents (
           id, company_id, customer_id, consent_type, is_granted, collection_source,
           granted_at, withdrawn_at, consent_notice_version
         ) VALUES (
           $1, $2, $3, 'WHATSAPP_PROMOTIONAL', $4, 'LOYALTY_PORTAL',
           CASE WHEN $4 THEN CURRENT_TIMESTAMP ELSE NULL END,
           CASE WHEN $4 THEN NULL ELSE CURRENT_TIMESTAMP END,
           $5
         )`,
        [crypto.randomUUID(), authCtx.companyId, authCtx.customerId, granted, noticeVersion]
      );
      if (!granted) {
        await suppressPendingWhatsappForCustomerTx(client, {
          companyId: authCtx.companyId,
          customerId: authCtx.customerId,
          reason: 'PORTAL_WHATSAPP_CONSENT_WITHDRAWN'
        });
      }
    }

    await recordAuditEventTx(client, {
      companyId: authCtx.companyId,
      action: 'CUSTOMER_PORTAL_PROFILE_UPDATED',
      entityType: 'CUSTOMER',
      entityId: authCtx.customerId,
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    const updatedAuth = await authenticateCustomerSession(authCtx.rawToken || '', null, false, dbPool).catch(() => null);
    return { updated: true, customer: updatedAuth ? { display_name: updatedAuth.customerName, email: updatedAuth.email } : null };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function issueCustomerIdentificationToken(authCtx, dbPool = pool, auditContext = {}) {
  if (!authCtx.settings.identification_qr_enabled) {
    throw new CustomerPortalError('Customer identification QR is disabled.', 'IDENTIFICATION_QR_DISABLED', 403);
  }
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const tokenId = crypto.randomUUID();

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO customer_identification_tokens (
         id, company_id, customer_id, session_id, token_hash, expires_at
       ) VALUES (
         $1, $2, $3, $4, $5, CURRENT_TIMESTAMP + ($6 * INTERVAL '1 second')
       ) RETURNING expires_at`,
      [tokenId, authCtx.companyId, authCtx.customerId, authCtx.sessionId, tokenHash, IDENT_TOKEN_TTL_SECONDS]
    );
    const qrPayload = `HCID:${rawToken}`;
    const qrSvg = await QRCode.toString(qrPayload, { type: 'svg', margin: 2 });

    await recordAuditEventTx(client, {
      companyId: authCtx.companyId,
      action: 'CUSTOMER_IDENTIFICATION_TOKEN_ISSUED',
      entityType: 'CUSTOMER',
      entityId: authCtx.customerId,
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return {
      identification_token: rawToken,
      qr_payload: qrPayload,
      qr_svg: qrSvg,
      expires_at: ins.rows[0].expires_at,
      ttl_seconds: IDENT_TOKEN_TTL_SECONDS
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function pruneExpiredPortalAuthRecords(retentionDays = 30, dbPool = pool) {
  const days = Math.max(1, Math.min(365, parseInt(retentionDays, 10) || 30));
  const [chRes, tokRes] = await Promise.all([
    dbPool.query(
      `DELETE FROM customer_auth_challenges
       WHERE consumed_at IS NULL
         AND expires_at < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 day')`,
      [days]
    ),
    dbPool.query(
      `DELETE FROM customer_identification_tokens
       WHERE expires_at < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 day')`,
      [days]
    )
  ]);
  return {
    pruned_challenges: chRes.rowCount || 0,
    pruned_identification_tokens: tokRes.rowCount || 0
  };
}

module.exports = {
  CustomerPortalError,
  getPortalSettings,
  updatePortalSettings,
  listPortalQrCodes,
  createPortalQrCode,
  setPortalQrStatus,
  rotatePortalQrToken,
  generatePortalQrAssets,
  revokeCustomerPortalSessions,
  resolveIdentificationTokenForStaff,
  getPublicPortalEntryByToken,
  requestPortalOtpChallenge,
  verifyPortalOtpChallenge,
  completeVerifiedPortalRegistration,
  authenticateCustomerSession,
  logoutCustomerSession,
  getCustomerPortalDashboard,
  getCustomerPortalRewards,
  getCustomerPortalPointsHistory,
  getCustomerPortalActivityHistory,
  updateCustomerPortalProfile,
  issueCustomerIdentificationToken,
  pruneExpiredPortalAuthRecords
};
