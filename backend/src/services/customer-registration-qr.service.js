/**
 * HealthyCafe Cloud POS — Administrator-Managed QR Customer Registration Service (Feature 09)
 *
 * Manages:
 * - Company-scoped public registration settings (disabled by default)
 * - Cryptographically secure opaque QR tokens (create, update, activate/deactivate, rotate)
 * - Local standards-compliant PNG/SVG QR generation via `qrcode`
 * - Public unauthenticated lookup & customer self-registration (no enumeration, no PII logging)
 */

const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('../config/database');
const { normalizePhoneNumber } = require('../utils/phone');
const { recordAuditEventTx } = require('./audit.service');
const { publishStaffDomainEvent } = require('./realtime-events.service');
const {
  getPublicWhatsAppConnectAvailability,
  buildWhatsAppConnectPayload,
  issueWhatsAppAuthorizationTokenTx,
  enqueueWhatsappAutomationEventTx
} = require('./whatsapp-automation.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,80}$/;

const FORBIDDEN_PUBLIC_FIELDS = new Set([
  'companyId', 'company_id',
  'customerId', 'customer_id',
  'pointsBalance', 'points_balance',
  'streakCount', 'streak_count',
  'rewardIds', 'reward_ids',
  'phoneVerificationStatus', 'phone_verification_status',
  'phoneVerifiedAt', 'phone_verified_at',
  'isVerified', 'is_verified',
  'isActive', 'is_active',
  'role', 'staffRole', 'staff_role',
  'registrationSource', 'registration_source',
  'collectionSource', 'collection_source',
  'consentTimestamp', 'consent_timestamp',
  'createdBy', 'created_by'
]);

const ALLOWED_PUBLIC_FIELDS = new Set([
  'fullName', 'full_name', 'name',
  'phone', 'mobile',
  'loyaltyConsent', 'loyalty_consent',
  'whatsappConsent', 'whatsapp_consent',
  'privacyAcknowledged', 'privacy_acknowledged',
  'consentNoticeVersion', 'consent_notice_version',
  'idempotencyKey', 'idempotency_key'
]);

const NEUTRAL_CONFIRMATION_MESSAGE =
  'Thank you for submitting your registration. Our team can assist you with your loyalty membership during your next purchase.';

class CustomerQrError extends Error {
  constructor(message, code = 'CUSTOMER_QR_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'CustomerQrError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new CustomerQrError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

function generateOpaqueToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function isPrivateOrLoopbackHost(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean === '0.0.0.0' ||
    clean === '::1' ||
    clean === '::' ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal') ||
    clean.endsWith('.localhost')
  ) {
    return true;
  }

  // Reject IPv4 loopback, link-local, CGNAT/private RFC1918 ranges
  const ipv4Match = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }

  // Reject IPv6 ULA / link-local
  if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) {
    return true;
  }

  return false;
}

/**
 * Resolves and validates the public HealthyCafe frontend origin used inside QR URLs.
 * Never trusts caller Host/Origin headers, blocks legacy 8it-cafe hosts,
 * and rejects localhost/loopback/private LAN/HTTP origins in staging & production.
 */
function resolvePublicFrontendOrigin(overrideOrigin = null) {
  const appEnv = String(process.env.APP_ENV || '').trim().toLowerCase();
  const isStrictDeployment =
    process.env.NODE_ENV === 'production' ||
    appEnv === 'production' ||
    appEnv === 'staging';

  const configuredOrigin = (
    (overrideOrigin ? String(overrideOrigin) : '') ||
    process.env.PUBLIC_FRONTEND_URL ||
    process.env.FRONTEND_PUBLIC_URL ||
    (isStrictDeployment ? '' : 'http://localhost:5173')
  ).trim().replace(/\/+$/, '');

  if (!configuredOrigin) {
    throw new CustomerQrError(
      'Public frontend origin (PUBLIC_FRONTEND_URL) is not configured for QR generation.',
      'PUBLIC_ORIGIN_NOT_CONFIGURED',
      500
    );
  }

  let parsed;
  try {
    parsed = new URL(configuredOrigin);
  } catch {
    throw new CustomerQrError('Invalid PUBLIC_FRONTEND_URL configuration.', 'INVALID_PUBLIC_ORIGIN', 500);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CustomerQrError('Public QR origin must use HTTP or HTTPS.', 'INVALID_PUBLIC_ORIGIN', 500);
  }
  if (parsed.username || parsed.password) {
    throw new CustomerQrError('Public QR origin must not contain embedded credentials.', 'INVALID_PUBLIC_ORIGIN', 500);
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (hostLower.includes('8it-cafe') || hostLower.includes('8itcafe')) {
    throw new CustomerQrError('Legacy 8it-cafe origins are prohibited for HealthyCafe QR codes.', 'FORBIDDEN_PUBLIC_ORIGIN', 500);
  }

  if (isStrictDeployment) {
    if (parsed.protocol !== 'https:') {
      throw new CustomerQrError('Staging/production QR public origin must use HTTPS.', 'INSECURE_PUBLIC_ORIGIN', 500);
    }
    if (isPrivateOrLoopbackHost(hostLower)) {
      throw new CustomerQrError(
        'Localhost, loopback, and private LAN hosts are not allowed as the staging/production QR public origin.',
        'INVALID_PUBLIC_ORIGIN',
        500
      );
    }
  }

  return `${parsed.protocol}//${parsed.host}`;
}

function buildPublicRegistrationUrl(publicToken) {
  const origin = resolvePublicFrontendOrigin();
  return `${origin}/register/${encodeURIComponent(publicToken)}`;
}

async function getOrInitSettingsTx(client, companyId) {
  await client.query(
    `INSERT INTO customer_registration_settings (company_id)
     VALUES ($1)
     ON CONFLICT (company_id) DO NOTHING`,
    [companyId]
  );
  const res = await client.query(
    `SELECT * FROM customer_registration_settings WHERE company_id = $1`,
    [companyId]
  );
  return res.rows[0];
}

async function getRegistrationSettings(companyId, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    return await getOrInitSettingsTx(client, companyId);
  } finally {
    client.release();
  }
}

async function updateRegistrationSettings(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const current = await getOrInitSettingsTx(client, companyId);

    const enabled = payload.publicRegistrationEnabled ?? payload.public_registration_enabled;
    const nextEnabled = enabled !== undefined ? Boolean(enabled) : Boolean(current.public_registration_enabled);

    const rawHeading = payload.defaultHeading ?? payload.default_heading ?? current.default_heading;
    const nextHeading = typeof rawHeading === 'string' ? rawHeading.trim() : '';
    if (nextHeading.length < 2 || nextHeading.length > 150) {
      throw new CustomerQrError('Default heading must be between 2 and 150 characters.', 'INVALID_SETTINGS', 400);
    }

    const rawWelcome = payload.defaultWelcomeMessage ?? payload.default_welcome_message ?? current.default_welcome_message;
    const nextWelcome = typeof rawWelcome === 'string' ? rawWelcome.trim() : '';
    if (nextWelcome.length < 2 || nextWelcome.length > 500) {
      throw new CustomerQrError('Default welcome message must be between 2 and 500 characters.', 'INVALID_SETTINGS', 400);
    }

    const rawPrivacy = payload.privacyNotice ?? payload.privacy_notice ?? current.privacy_notice;
    const nextPrivacy = typeof rawPrivacy === 'string' ? rawPrivacy.trim() : '';
    if (nextPrivacy.length < 10 || nextPrivacy.length > 2000) {
      throw new CustomerQrError('Privacy notice must be between 10 and 2000 characters.', 'INVALID_SETTINGS', 400);
    }

    const rawVersion = payload.privacyNoticeVersion ?? payload.privacy_notice_version ?? current.privacy_notice_version;
    const nextVersion = typeof rawVersion === 'string' && rawVersion.trim().length > 0
      ? rawVersion.trim().slice(0, 40)
      : current.privacy_notice_version;

    const upd = await client.query(
      `UPDATE customer_registration_settings
       SET public_registration_enabled = $1,
           default_heading = $2,
           default_welcome_message = $3,
           privacy_notice = $4,
           privacy_notice_version = $5,
           updated_by = $6,
           updated_at = clock_timestamp()
       WHERE company_id = $7
       RETURNING *`,
      [nextEnabled, nextHeading, nextWelcome, nextPrivacy, nextVersion, userId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_REGISTRATION_SETTINGS_UPDATED',
      entityType: 'CUSTOMER_REGISTRATION_SETTINGS',
      entityId: companyId,
      oldValues: { public_registration_enabled: current.public_registration_enabled },
      newValues: { public_registration_enabled: nextEnabled, privacy_notice_version: nextVersion },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'customer', 'REGISTRATION_QR_SETTINGS_UPDATED');
    return upd.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function mapQrRow(row) {
  let registrationUrl = null;
  try {
    registrationUrl = buildPublicRegistrationUrl(row.public_token);
  } catch {
    registrationUrl = `/register/${encodeURIComponent(row.public_token)}`;
  }

  return {
    id: row.id,
    company_id: row.company_id,
    public_token: row.public_token,
    registration_url: registrationUrl,
    name: row.name,
    placement_label: row.placement_label || null,
    heading: row.heading,
    welcome_message: row.welcome_message,
    is_active: Boolean(row.is_active),
    expires_at: row.expires_at || null,
    deactivated_at: row.deactivated_at || null,
    successful_registrations: Number(row.successful_registrations || 0),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function listRegistrationQrCodes(companyId, dbPool = pool) {
  const settings = await getRegistrationSettings(companyId, dbPool);

  const qrRes = await dbPool.query(
    `SELECT q.*,
            COUNT(a.id)::int AS successful_registrations
     FROM customer_registration_qr_codes q
     LEFT JOIN customer_qr_attributions a
       ON a.qr_code_id = q.id AND a.company_id = q.company_id
     WHERE q.company_id = $1
     GROUP BY q.id
     ORDER BY q.created_at DESC, q.id DESC`,
    [companyId]
  );

  const metricsRes = await dbPool.query(
    `SELECT
       COUNT(*)::int AS total_qr_customers,
       MIN(registered_at) AS first_registration_at,
       MAX(registered_at) AS last_registration_at
     FROM customer_qr_attributions
     WHERE company_id = $1`,
    [companyId]
  );

  const items = qrRes.rows.map(mapQrRow);
  const m = metricsRes.rows[0] || {};

  return {
    settings,
    metrics: {
      total_qr_codes: items.length,
      active_qr_codes: items.filter((q) => q.is_active && (!q.expires_at || new Date(q.expires_at) > new Date())).length,
      total_qr_customers: Number(m.total_qr_customers || 0),
      first_registration_at: m.first_registration_at || null,
      last_registration_at: m.last_registration_at || null
    },
    items
  };
}

function validateQrFields(payload = {}, defaults = {}) {
  const rawName = payload.name ?? defaults.name;
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name.length < 2 || name.length > 120) {
    throw new CustomerQrError('QR name must be between 2 and 120 characters.', 'INVALID_QR_NAME', 400);
  }

  const rawPlacement = payload.placementLabel !== undefined ? payload.placementLabel : (payload.placement_label !== undefined ? payload.placement_label : defaults.placement_label);
  const placementLabel = typeof rawPlacement === 'string' && rawPlacement.trim().length > 0
    ? rawPlacement.trim().slice(0, 120)
    : null;

  const rawHeading = payload.heading ?? defaults.heading ?? 'Join HealthyCafe Rewards';
  const heading = typeof rawHeading === 'string' ? rawHeading.trim() : '';
  if (heading.length < 2 || heading.length > 150) {
    throw new CustomerQrError('Customer-facing heading must be between 2 and 150 characters.', 'INVALID_QR_HEADING', 400);
  }

  const rawWelcome = payload.welcomeMessage ?? payload.welcome_message ?? defaults.welcome_message ?? 'Register with your mobile number to stay updated on rewards and offers.';
  const welcomeMessage = typeof rawWelcome === 'string' ? rawWelcome.trim() : '';
  if (welcomeMessage.length < 2 || welcomeMessage.length > 500) {
    throw new CustomerQrError('Welcome message must be between 2 and 500 characters.', 'INVALID_QR_WELCOME', 400);
  }

  const rawExp = payload.expiresAt !== undefined ? payload.expiresAt : (payload.expires_at !== undefined ? payload.expires_at : defaults.expires_at);
  let expiresAt = null;
  if (rawExp !== null && rawExp !== undefined && rawExp !== '') {
    const d = new Date(rawExp);
    if (Number.isNaN(d.getTime())) {
      throw new CustomerQrError('Invalid expiration timestamp.', 'INVALID_EXPIRY', 400);
    }
    expiresAt = d.toISOString();
  }

  return { name, placementLabel, heading, welcomeMessage, expiresAt };
}

async function createRegistrationQrCode(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const settings = await getOrInitSettingsTx(client, companyId);
    const fields = validateQrFields(payload, {
      heading: settings.default_heading,
      welcome_message: settings.default_welcome_message
    });
    const token = generateOpaqueToken();

    const ins = await client.query(
      `INSERT INTO customer_registration_qr_codes (
         company_id, public_token, name, placement_label, heading, welcome_message,
         is_active, expires_at, created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $8, $8)
       RETURNING *, 0::int AS successful_registrations`,
      [companyId, token, fields.name, fields.placementLabel, fields.heading, fields.welcomeMessage, fields.expiresAt, userId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_REGISTRATION_QR_CREATED',
      entityType: 'CUSTOMER_REGISTRATION_QR',
      entityId: ins.rows[0].id,
      newValues: { name: fields.name, placement_label: fields.placementLabel, expires_at: fields.expiresAt },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'customer', 'REGISTRATION_QR_CREATED', { qrId: ins.rows[0].id });
    return mapQrRow(ins.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateRegistrationQrCode(companyId, userId, qrId, payload = {}, dbPool = pool, auditContext = {}) {
  const validQrId = validateUuid(qrId, 'QR ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM customer_registration_qr_codes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validQrId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new CustomerQrError('Registration QR code not found.', 'QR_NOT_FOUND', 404);
    }
    const cur = curRes.rows[0];
    const fields = validateQrFields(payload, cur);

    const upd = await client.query(
      `UPDATE customer_registration_qr_codes
       SET name = $1,
           placement_label = $2,
           heading = $3,
           welcome_message = $4,
           expires_at = $5,
           updated_by = $6,
           updated_at = clock_timestamp()
       WHERE id = $7 AND company_id = $8
       RETURNING *`,
      [fields.name, fields.placementLabel, fields.heading, fields.welcomeMessage, fields.expiresAt, userId, validQrId, companyId]
    );

    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM customer_qr_attributions WHERE qr_code_id = $1 AND company_id = $2`,
      [validQrId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_REGISTRATION_QR_UPDATED',
      entityType: 'CUSTOMER_REGISTRATION_QR',
      entityId: validQrId,
      newValues: { name: fields.name, placement_label: fields.placementLabel, expires_at: fields.expiresAt },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'customer', 'REGISTRATION_QR_UPDATED', { qrId: validQrId });
    return mapQrRow({ ...upd.rows[0], successful_registrations: cntRes.rows[0]?.cnt || 0 });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function setRegistrationQrStatus(companyId, userId, qrId, isActive, dbPool = pool, auditContext = {}) {
  const validQrId = validateUuid(qrId, 'QR ID');
  const nextActive = Boolean(isActive);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM customer_registration_qr_codes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validQrId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new CustomerQrError('Registration QR code not found.', 'QR_NOT_FOUND', 404);
    }

    const upd = await client.query(
      `UPDATE customer_registration_qr_codes
       SET is_active = $1,
           deactivated_at = CASE WHEN $1 THEN NULL ELSE clock_timestamp() END,
           updated_by = $2,
           updated_at = clock_timestamp()
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [nextActive, userId, validQrId, companyId]
    );

    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM customer_qr_attributions WHERE qr_code_id = $1 AND company_id = $2`,
      [validQrId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: nextActive ? 'CUSTOMER_REGISTRATION_QR_ACTIVATED' : 'CUSTOMER_REGISTRATION_QR_DEACTIVATED',
      entityType: 'CUSTOMER_REGISTRATION_QR',
      entityId: validQrId,
      newValues: { is_active: nextActive },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'customer', 'REGISTRATION_QR_STATUS_UPDATED', { qrId: validQrId, isActive: nextActive });
    return mapQrRow({ ...upd.rows[0], successful_registrations: cntRes.rows[0]?.cnt || 0 });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function rotateRegistrationQrToken(companyId, userId, qrId, dbPool = pool, auditContext = {}) {
  const validQrId = validateUuid(qrId, 'QR ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM customer_registration_qr_codes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validQrId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new CustomerQrError('Registration QR code not found.', 'QR_NOT_FOUND', 404);
    }
    const newToken = generateOpaqueToken();

    const upd = await client.query(
      `UPDATE customer_registration_qr_codes
       SET public_token = $1,
           updated_by = $2,
           updated_at = clock_timestamp()
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [newToken, userId, validQrId, companyId]
    );

    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM customer_qr_attributions WHERE qr_code_id = $1 AND company_id = $2`,
      [validQrId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'CUSTOMER_REGISTRATION_QR_ROTATED',
      entityType: 'CUSTOMER_REGISTRATION_QR',
      entityId: validQrId,
      newValues: { rotated: true },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'customer', 'REGISTRATION_QR_ROTATED', { qrId: validQrId });
    return mapQrRow({ ...upd.rows[0], successful_registrations: cntRes.rows[0]?.cnt || 0 });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Generates real scannable PNG data URL & SVG string locally (never uses external QR services).
 */
async function generateQrCodeAssets(companyId, qrId, dbPool = pool) {
  const validQrId = validateUuid(qrId, 'QR ID');
  const res = await dbPool.query(
    `SELECT q.*, c.trade_name, c.legal_name, NULL::text AS logo_url
     FROM customer_registration_qr_codes q
     JOIN companies c ON c.id = q.company_id
     WHERE q.id = $1 AND q.company_id = $2
     LIMIT 1`,
    [validQrId, companyId]
  );
  if (res.rows.length === 0) {
    throw new CustomerQrError('Registration QR code not found.', 'QR_NOT_FOUND', 404);
  }
  const row = res.rows[0];
  const url = buildPublicRegistrationUrl(row.public_token);

  const [pngDataUrl, svgString] = await Promise.all([
    QRCode.toDataURL(url, {
      errorCorrectionLevel: 'M',
      margin: 4,
      width: 512,
      color: { dark: '#000000', light: '#FFFFFF' }
    }),
    QRCode.toString(url, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 4,
      color: { dark: '#000000', light: '#FFFFFF' }
    })
  ]);

  return {
    id: row.id,
    name: row.name,
    placement_label: row.placement_label || null,
    heading: row.heading,
    welcome_message: row.welcome_message,
    company_name: row.trade_name || row.legal_name || 'HealthyCafe',
    company_logo_url: row.logo_url || null,
    registration_url: url,
    png_data_url: pngDataUrl,
    svg: svgString
  };
}

/**
 * Public unauthenticated lookup for a QR token.
 * Never exposes internal IDs, customer lists, or staff details.
 */
async function getPublicRegistrationConfig(rawToken, dbPool = pool) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    return {
      available: false,
      reason_code: 'QR_INVALID',
      message: 'This registration QR code is invalid or no longer active.'
    };
  }

  const res = await dbPool.query(
    `SELECT q.id AS qr_id, q.company_id, q.heading, q.welcome_message, q.is_active AS qr_active, q.expires_at,
            c.trade_name, c.legal_name, NULL::text AS logo_url, c.is_active AS company_active,
            COALESCE(s.public_registration_enabled, FALSE) AS public_registration_enabled,
            COALESCE(s.privacy_notice, 'Your name and mobile number are used to register your HealthyCafe loyalty account. Promotional WhatsApp updates are optional.') AS privacy_notice,
            COALESCE(s.privacy_notice_version, 'v1.0') AS privacy_notice_version
     FROM customer_registration_qr_codes q
     JOIN companies c ON c.id = q.company_id
     LEFT JOIN customer_registration_settings s ON s.company_id = q.company_id
     WHERE q.public_token = $1
     LIMIT 1`,
    [token]
  );

  if (res.rows.length === 0 || !res.rows[0].company_active) {
    return {
      available: false,
      reason_code: 'QR_INVALID',
      message: 'This registration QR code is invalid or no longer active.'
    };
  }

  const row = res.rows[0];
  const companyName = row.trade_name || row.legal_name || 'HealthyCafe';

  if (!row.public_registration_enabled) {
    return {
      available: false,
      reason_code: 'REGISTRATION_DISABLED',
      company_name: companyName,
      company_logo_url: row.logo_url || null,
      message: 'Customer self-registration is currently unavailable. Please ask our staff for assistance.'
    };
  }

  if (!row.qr_active) {
    return {
      available: false,
      reason_code: 'QR_DISABLED',
      company_name: companyName,
      company_logo_url: row.logo_url || null,
      message: 'This registration QR code has been deactivated.'
    };
  }

  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    return {
      available: false,
      reason_code: 'QR_EXPIRED',
      company_name: companyName,
      company_logo_url: row.logo_url || null,
      message: 'This registration QR code has expired.'
    };
  }

  const whatsappConnect = await getPublicWhatsAppConnectAvailability(row.company_id, dbPool).catch(() => ({
    available: false,
    reason: 'WHATSAPP_AUTOMATION_DISABLED'
  }));

  return {
    available: true,
    company_name: companyName,
    company_logo_url: row.logo_url || null,
    heading: row.heading,
    welcome_message: row.welcome_message,
    privacy_notice: row.privacy_notice,
    privacy_notice_version: row.privacy_notice_version,
    loyalty_consent_text: 'I agree to participate in the HealthyCafe loyalty & rewards program.',
    whatsapp_consent_text: 'I agree to receive promotional offers and updates on WhatsApp (optional).',
    whatsapp_connect: whatsappConnect
  };
}

/**
 * Public unauthenticated customer self-registration.
 * - Rejects unexpected privileged fields
 * - Never exposes whether a mobile number already exists (neutral response)
 * - Never overwrites existing customer data, consents, or active status
 * - Never creates invoices, purchases, points, streaks, rewards, or WhatsApp messages
 */
async function submitPublicCustomerRegistration(rawToken, payload = {}, dbPool = pool) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new CustomerQrError('Invalid request payload.', 'INVALID_PAYLOAD', 400);
  }

  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_PUBLIC_FIELDS.has(key) || !ALLOWED_PUBLIC_FIELDS.has(key)) {
      throw new CustomerQrError(`Unsupported or privileged field "${key}" is not allowed.`, 'UNEXPECTED_FIELDS', 400);
    }
  }

  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new CustomerQrError('This registration QR code is invalid.', 'QR_INVALID', 404);
  }

  const rawName = payload.fullName ?? payload.full_name ?? payload.name;
  const fullName = typeof rawName === 'string' ? rawName.trim() : '';
  if (fullName.length < 2 || fullName.length > 150) {
    throw new CustomerQrError('Full name must be between 2 and 150 characters.', 'INVALID_CUSTOMER_NAME', 400);
  }

  const phoneCheck = normalizePhoneNumber(payload.phone ?? payload.mobile);
  if (!phoneCheck.valid) {
    throw new CustomerQrError(phoneCheck.error, 'INVALID_PHONE', 400);
  }
  const phoneE164 = phoneCheck.normalized;

  const rawLoyaltyConsent = payload.loyaltyConsent !== undefined ? payload.loyaltyConsent : payload.loyalty_consent;
  if (rawLoyaltyConsent !== undefined && typeof rawLoyaltyConsent !== 'boolean') {
    throw new CustomerQrError('loyaltyConsent must be a boolean.', 'INVALID_CONSENT_VALUE', 400);
  }
  const loyaltyConsent = rawLoyaltyConsent === true;

  const rawWhatsappConsent = payload.whatsappConsent !== undefined ? payload.whatsappConsent : payload.whatsapp_consent;
  if (rawWhatsappConsent !== undefined && typeof rawWhatsappConsent !== 'boolean') {
    throw new CustomerQrError('whatsappConsent must be a boolean.', 'INVALID_CONSENT_VALUE', 400);
  }
  const whatsappConsent = rawWhatsappConsent === true;

  const rawPrivacyAck = payload.privacyAcknowledged !== undefined ? payload.privacyAcknowledged : payload.privacy_acknowledged;
  if (rawPrivacyAck !== undefined && typeof rawPrivacyAck !== 'boolean') {
    throw new CustomerQrError('privacyAcknowledged must be a boolean.', 'INVALID_CONSENT_VALUE', 400);
  }
  const privacyAcknowledged = rawPrivacyAck === true;

  if (!privacyAcknowledged) {
    throw new CustomerQrError('Please acknowledge the privacy notice to continue.', 'PRIVACY_ACKNOWLEDGEMENT_REQUIRED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const qrRes = await client.query(
      `SELECT q.id AS qr_id, q.company_id, q.is_active AS qr_active, q.expires_at,
              c.is_active AS company_active,
              COALESCE(s.public_registration_enabled, FALSE) AS public_registration_enabled,
              COALESCE(s.privacy_notice_version, 'v1.0') AS privacy_notice_version
       FROM customer_registration_qr_codes q
       JOIN companies c ON c.id = q.company_id
       LEFT JOIN customer_registration_settings s ON s.company_id = q.company_id
       WHERE q.public_token = $1
       LIMIT 1`,
      [token]
    );

    if (qrRes.rows.length === 0 || !qrRes.rows[0].company_active) {
      throw new CustomerQrError('This registration QR code is invalid or no longer active.', 'QR_INVALID', 404);
    }

    const qr = qrRes.rows[0];
    if (!qr.public_registration_enabled) {
      throw new CustomerQrError('Customer self-registration is currently disabled.', 'REGISTRATION_DISABLED', 403);
    }
    if (!qr.qr_active) {
      throw new CustomerQrError('This registration QR code has been deactivated.', 'QR_DISABLED', 403);
    }
    if (qr.expires_at && new Date(qr.expires_at).getTime() <= Date.now()) {
      throw new CustomerQrError('This registration QR code has expired.', 'QR_EXPIRED', 410);
    }

    const suppliedNoticeVersion = payload.consentNoticeVersion ?? payload.consent_notice_version;
    if (suppliedNoticeVersion !== undefined && suppliedNoticeVersion !== null && suppliedNoticeVersion !== '') {
      if (typeof suppliedNoticeVersion !== 'string' || suppliedNoticeVersion.trim() !== qr.privacy_notice_version) {
        throw new CustomerQrError(
          'Privacy notice version is outdated or invalid. Please reload the page and review the current notice.',
          'STALE_NOTICE_VERSION',
          409
        );
      }
    }
    const noticeVersion = qr.privacy_notice_version;

    // Serialize concurrent submissions for the same (company_id, phone_e164)
    const lockKey = crypto.createHash('sha256').update(`qr_reg:${qr.company_id}:${phoneE164}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

    const existingCust = await client.query(
      `SELECT id, is_active FROM customers WHERE company_id = $1 AND phone_e164 = $2 LIMIT 1 FOR UPDATE`,
      [qr.company_id, phoneE164]
    );

    let targetCustomerId = existingCust.rows[0]?.id || null;
    let targetCustomerActive = existingCust.rows[0]?.is_active === true;

    if (existingCust.rows.length === 0) {
      const custIns = await client.query(
        `INSERT INTO customers (
           company_id, full_name, phone_e164, registration_source,
           is_active, loyalty_consent, whatsapp_consent,
           phone_verification_status, phone_verified_at, phone_verification_method
         ) VALUES (
           $1, $2, $3, 'QR_REGISTRATION',
           TRUE, $4, $5,
           'UNVERIFIED', NULL, NULL
         ) RETURNING id`,
        [qr.company_id, fullName, phoneE164, loyaltyConsent, whatsappConsent]
      );
      const newCustomerId = custIns.rows[0].id;
      targetCustomerId = newCustomerId;
      targetCustomerActive = true;

      await client.query(
        `INSERT INTO customer_consents (
           company_id, customer_id, consent_type, is_granted, collection_source,
           consent_notice_version, registration_source, granted_at, withdrawn_at
         ) VALUES
           ($1, $2, 'LOYALTY', $3, 'QR_REGISTRATION', $5, 'QR_REGISTRATION', CASE WHEN $3 THEN clock_timestamp() ELSE NULL END, CASE WHEN $3 THEN NULL ELSE clock_timestamp() END),
           ($1, $2, 'WHATSAPP_PROMOTIONAL', $4, 'QR_REGISTRATION', $5, 'QR_REGISTRATION', CASE WHEN $4 THEN clock_timestamp() ELSE NULL END, CASE WHEN $4 THEN NULL ELSE clock_timestamp() END)`,
        [qr.company_id, newCustomerId, loyaltyConsent, whatsappConsent, noticeVersion]
      );

      await client.query(
        `INSERT INTO customer_qr_attributions (
           company_id, customer_id, qr_code_id, registration_source
         ) VALUES ($1, $2, $3, 'QR_REGISTRATION')
         ON CONFLICT (company_id, customer_id) DO NOTHING`,
        [qr.company_id, newCustomerId, qr.qr_id]
      );

      await recordAuditEventTx(client, {
        companyId: qr.company_id,
        userId: null,
        action: 'CUSTOMER_QR_REGISTERED',
        entityType: 'CUSTOMER',
        entityId: newCustomerId,
        newValues: {
          registration_source: 'QR_REGISTRATION',
          qr_code_id: qr.qr_id,
          loyalty_consent: loyaltyConsent,
          whatsapp_consent: whatsappConsent,
          phone_verification_status: 'UNVERIFIED'
        }
      });

      await enqueueWhatsappAutomationEventTx(client, {
        companyId: qr.company_id,
        customerId: newCustomerId,
        eventType: 'CUSTOMER_WELCOME',
        sourceEventRef: 'QR_REGISTRATION',
        sourceEntityId: newCustomerId,
        idempotencyKey: `WELCOME:${newCustomerId}`
      });
    }

    // Optional OTP-free Connect WhatsApp correlation token (non-enumerating: identical payload shape for any submission)
    let whatsappConnect = { available: false, reason: 'WHATSAPP_AUTOMATION_DISABLED' };
    try {
      const [waSetRes, compRes] = await Promise.all([
        client.query(`SELECT * FROM whatsapp_automation_settings WHERE company_id = $1`, [qr.company_id]),
        client.query(`SELECT trade_name, legal_name FROM companies WHERE id = $1`, [qr.company_id])
      ]);
      const waSettings = waSetRes.rows[0] || null;
      const cafeName = compRes.rows[0]?.trade_name || compRes.rows[0]?.legal_name || 'HealthyCafe';
      const baseCheck = buildWhatsAppConnectPayload(waSettings, cafeName, null, null);
      if (baseCheck.available) {
        if (targetCustomerId && targetCustomerActive) {
          const issued = await issueWhatsAppAuthorizationTokenTx(client, {
            companyId: qr.company_id,
            customerId: targetCustomerId,
            phoneE164,
            sourceContext: 'QR_REGISTRATION'
          });
          whatsappConnect = buildWhatsAppConnectPayload(waSettings, cafeName, issued.rawToken, issued.expiresAt);
        } else {
          // Neutral opaque URL for inactive numbers so public response never leaks account status
          const decoyToken = `wa_${crypto.randomBytes(18).toString('base64url')}`;
          whatsappConnect = buildWhatsAppConnectPayload(waSettings, cafeName, decoyToken, new Date(Date.now() + 30 * 60000));
        }
      } else {
        whatsappConnect = baseCheck;
      }
    } catch {
      whatsappConnect = { available: false, reason: 'WHATSAPP_CONNECT_UNAVAILABLE' };
    }

    await client.query('COMMIT');
    publishStaffDomainEvent(qr.company_id, 'customer', 'CUSTOMER_REGISTERED_VIA_QR', { qrId: qr.qr_id });
    return {
      accepted: true,
      message: NEUTRAL_CONFIRMATION_MESSAGE,
      whatsapp_connect: whatsappConnect
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  CustomerQrError,
  NEUTRAL_CONFIRMATION_MESSAGE,
  resolvePublicFrontendOrigin,
  buildPublicRegistrationUrl,
  getRegistrationSettings,
  updateRegistrationSettings,
  listRegistrationQrCodes,
  createRegistrationQrCode,
  updateRegistrationQrCode,
  setRegistrationQrStatus,
  rotateRegistrationQrToken,
  generateQrCodeAssets,
  getPublicRegistrationConfig,
  submitPublicCustomerRegistration
};
