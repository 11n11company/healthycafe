/**
 * HealthyCafe Cloud POS — Multiple Customers per Bill & Secure Group Check-In Service (Feature 10)
 *
 * Enforces core invariants:
 * - One invoice = one financial transaction = one primary purchase owner (invoices.customer_id).
 * - Additional approved participants receive zero purchase spending & zero purchase points.
 * - Additional participants may receive qualifying streak credit only when explicitly configured
 *   in both group_checkin_settings and the versioned loyalty program (rule_metadata.allowQrCheckinExtension).
 * - Public bill-QR claims always start PENDING and never create CRM records until staff approval.
 * - Capacity (including primary customer when present) is enforced transactionally with row locks.
 */

const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('../config/database');
const { resolveIndependentHmacSecret } = require('../utils/secret-config');
const logger = require('../utils/logger');
const { normalizePhoneNumber } = require('../utils/phone');
const { recordAuditEventTx } = require('./audit.service');
const { toPaise, fromPaise } = require('./report-calculations');
const { getStoreTimezone } = require('./customer-activity.service');
const { resolvePublicFrontendOrigin } = require('./customer-registration-qr.service');
const {
  recordGroupStreakForParticipantTx,
  resolveActiveStreakVersionTx
} = require('./loyalty-streak.service');
const { enqueueWhatsappAutomationEventTx } = require('./whatsapp-automation.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,80}$/;

const FORBIDDEN_PUBLIC_FIELDS = new Set([
  'companyId', 'company_id',
  'invoiceId', 'invoice_id',
  'sessionId', 'session_id',
  'customerId', 'customer_id',
  'participantRole', 'participant_role',
  'approvalStatus', 'approval_status',
  'staffId', 'staff_id', 'approvedBy', 'approved_by',
  'points', 'pointsBalance', 'points_balance',
  'streakDays', 'streak_days', 'streakCount', 'streak_count',
  'rewardId', 'reward_id', 'rewardIds', 'reward_ids',
  'phoneVerificationStatus', 'phone_verification_status',
  'phoneVerifiedAt', 'phone_verified_at',
  'isVerified', 'is_verified',
  'isActive', 'is_active',
  'role', 'staffRole', 'staff_role'
]);

const ALLOWED_PUBLIC_FIELDS = new Set([
  'fullName', 'full_name', 'name',
  'phone', 'mobile',
  'otp', 'joinOtp', 'join_otp',
  'loyaltyConsent', 'loyalty_consent',
  'whatsappConsent', 'whatsapp_consent',
  'privacyAcknowledged', 'privacy_acknowledged',
  'consentNoticeVersion', 'consent_notice_version'
]);

const OTP_MAX_FAILED_ATTEMPTS = 5;

function getGroupOtpSecret() {
  return resolveIndependentHmacSecret({
    env: process.env,
    testFallback: 'hc-group-checkin-otp-test-only-key-not-for-prod',
    createError: (reason) => new GroupCheckinError(
      `Server OTP secret is not securely configured (${reason})`,
      'OTP_SECRET_MISCONFIGURED',
      503
    )
  });
}

function generateBillJoinOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function hashSessionOtp(companyId, sessionId, invoiceId, otpCode) {
  return crypto
    .createHmac('sha256', getGroupOtpSecret())
    .update(`grp_otp:${companyId}:${sessionId}:${invoiceId}:${String(otpCode || '').trim()}`)
    .digest('hex');
}

function timingSafeHexEqual(hexA, hexB) {
  const bufA = Buffer.from(String(hexA || ''), 'hex');
  const bufB = Buffer.from(String(hexB || ''), 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function deriveReceiptOtpKey() {
  return crypto.createHash('sha256').update(`${getGroupOtpSecret()}:receipt_print`).digest();
}

function encryptEphemeralReceiptOtp(plainOtp) {
  if (!/^\d{6}$/.test(String(plainOtp || '').trim())) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveReceiptOtpKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plainOtp).trim(), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptEphemeralReceiptOtp(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const [ivB64, tagB64, dataB64] = parts;
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveReceiptOtpKey(), Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
    return /^\d{6}$/.test(plain) ? plain : null;
  } catch {
    return null;
  }
}

const NEUTRAL_CLAIM_MESSAGE =
  'Your check-in request has been submitted. Please ask the cashier to confirm your participation.';

class GroupCheckinError extends Error {
  constructor(message, code = 'GROUP_CHECKIN_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'GroupCheckinError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new GroupCheckinError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

function generateOpaqueToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function maskPhoneForStaff(phoneE164) {
  const s = String(phoneE164 || '');
  if (s.length <= 6) return s;
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function buildGroupCheckinUrl(publicToken) {
  const origin = resolvePublicFrontendOrigin();
  return `${origin}/check-in/${encodeURIComponent(publicToken)}`;
}

async function getOrInitGroupSettingsTx(client, companyId) {
  await client.query(
    `INSERT INTO group_checkin_settings (company_id)
     VALUES ($1)
     ON CONFLICT (company_id) DO NOTHING`,
    [companyId]
  );
  const res = await client.query(
    `SELECT * FROM group_checkin_settings WHERE company_id = $1`,
    [companyId]
  );
  return res.rows[0];
}

async function getGroupCheckinSettings(companyId, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    return await getOrInitGroupSettingsTx(client, companyId);
  } finally {
    client.release();
  }
}

async function getGroupCheckinSettingsIfConfigured(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT * FROM group_checkin_settings WHERE company_id = $1 LIMIT 1`,
    [companyId]
  );
  return res.rows[0] || null;
}

async function updateGroupCheckinSettings(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const cur = await getOrInitGroupSettingsTx(client, companyId);

    const enabledRaw = payload.groupCheckinEnabled ?? payload.group_checkin_enabled;
    if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
      throw new GroupCheckinError('groupCheckinEnabled must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextEnabled = enabledRaw !== undefined ? enabledRaw : Boolean(cur.group_checkin_enabled);

    const maxRaw = payload.maxParticipantsPerInvoice ?? payload.max_participants_per_invoice;
    const nextMax = maxRaw !== undefined ? Number(maxRaw) : Number(cur.max_participants_per_invoice);
    if (!Number.isInteger(nextMax) || nextMax < 2 || nextMax > 20) {
      throw new GroupCheckinError('maxParticipantsPerInvoice must be an integer between 2 and 20.', 'INVALID_PARTICIPANT_LIMIT', 400);
    }

    const valRaw = payload.qrValidityMinutes ?? payload.qr_validity_minutes;
    const nextValidity = valRaw !== undefined ? Number(valRaw) : Number(cur.qr_validity_minutes);
    if (!Number.isInteger(nextValidity) || nextValidity < 1 || nextValidity > 120) {
      throw new GroupCheckinError('qrValidityMinutes must be an integer between 1 and 120.', 'INVALID_QR_VALIDITY', 400);
    }

    const minRaw = payload.minQualifyingBillAmount ?? payload.min_qualifying_bill_amount;
    let nextMinAmount = cur.min_qualifying_bill_amount;
    if (minRaw !== undefined) {
      const n = Number(minRaw);
      if (!Number.isFinite(n) || n < 0 || n > 10000000) {
        throw new GroupCheckinError('minQualifyingBillAmount must be a non-negative monetary amount.', 'INVALID_MIN_BILL_AMOUNT', 400);
      }
      nextMinAmount = fromPaise(toPaise(n));
    }

    const guestStreakRaw = payload.guestStreakEligible ?? payload.guest_streak_eligible;
    if (guestStreakRaw !== undefined && typeof guestStreakRaw !== 'boolean') {
      throw new GroupCheckinError('guestStreakEligible must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextGuestStreak = guestStreakRaw !== undefined ? guestStreakRaw : Boolean(cur.guest_streak_eligible);

    const allowNewRaw = payload.allowNewCustomerRegistration ?? payload.allow_new_customer_registration;
    if (allowNewRaw !== undefined && typeof allowNewRaw !== 'boolean') {
      throw new GroupCheckinError('allowNewCustomerRegistration must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextAllowNew = allowNewRaw !== undefined ? allowNewRaw : Boolean(cur.allow_new_customer_registration);

    const allowManualRaw = payload.allowCashierManualAdd ?? payload.allow_cashier_manual_add;
    if (allowManualRaw !== undefined && typeof allowManualRaw !== 'boolean') {
      throw new GroupCheckinError('allowCashierManualAdd must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextAllowManual = allowManualRaw !== undefined ? allowManualRaw : Boolean(cur.allow_cashier_manual_add);

    const autoQrRaw = payload.autoGenerateBillQr ?? payload.auto_generate_bill_qr;
    if (autoQrRaw !== undefined && typeof autoQrRaw !== 'boolean') {
      throw new GroupCheckinError('autoGenerateBillQr must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextAutoGenerateBillQr = autoQrRaw !== undefined
      ? autoQrRaw
      : (cur.auto_generate_bill_qr !== undefined ? Boolean(cur.auto_generate_bill_qr) : true);

    const requireOtpRaw = payload.requireBillOtp ?? payload.require_bill_otp;
    if (requireOtpRaw !== undefined && typeof requireOtpRaw !== 'boolean') {
      throw new GroupCheckinError('requireBillOtp must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextRequireBillOtp = requireOtpRaw !== undefined ? requireOtpRaw : Boolean(cur.require_bill_otp);

    const includeReceiptRaw = payload.includeOtpOnThermalReceipt ?? payload.include_otp_on_thermal_receipt;
    if (includeReceiptRaw !== undefined && typeof includeReceiptRaw !== 'boolean') {
      throw new GroupCheckinError('includeOtpOnThermalReceipt must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextIncludeOtpOnReceipt = includeReceiptRaw !== undefined
      ? includeReceiptRaw
      : (cur.include_otp_on_thermal_receipt !== undefined ? Boolean(cur.include_otp_on_thermal_receipt) : true);

    const rawApprovalMode = payload.approvalMode ?? payload.approval_mode;
    const reqApprovalRaw = payload.requireCashierApproval ?? payload.require_cashier_approval;
    if (rawApprovalMode === undefined && reqApprovalRaw === false) {
      throw new GroupCheckinError(
        'Cashier approval cannot be disabled without explicitly setting approvalMode to AUTOMATIC_APPROVAL.',
        'APPROVAL_MANDATORY',
        400
      );
    }
    let nextApprovalMode = cur.approval_mode || (cur.require_cashier_approval === false ? 'AUTOMATIC_APPROVAL' : 'MANUAL_APPROVAL');
    if (rawApprovalMode !== undefined) {
      const normalizedMode = String(rawApprovalMode).trim().toUpperCase();
      if (!['MANUAL_APPROVAL', 'AUTOMATIC_APPROVAL'].includes(normalizedMode)) {
        throw new GroupCheckinError('approvalMode must be MANUAL_APPROVAL or AUTOMATIC_APPROVAL.', 'INVALID_SETTINGS', 400);
      }
      nextApprovalMode = normalizedMode;
    } else if (reqApprovalRaw === true) {
      nextApprovalMode = 'MANUAL_APPROVAL';
    }
    const nextRequireCashierApproval = nextApprovalMode === 'MANUAL_APPROVAL';

    const rawInstr = payload.checkinInstructions ?? payload.checkin_instructions ?? cur.checkin_instructions;
    const nextInstr = typeof rawInstr === 'string' ? rawInstr.trim() : '';
    if (nextInstr.length < 2 || nextInstr.length > 500) {
      throw new GroupCheckinError('checkinInstructions must be between 2 and 500 characters.', 'INVALID_SETTINGS', 400);
    }

    const rawPrivacy = payload.privacyNotice ?? payload.privacy_notice ?? cur.privacy_notice;
    const nextPrivacy = typeof rawPrivacy === 'string' ? rawPrivacy.trim() : '';
    if (nextPrivacy.length < 10 || nextPrivacy.length > 2000) {
      throw new GroupCheckinError('privacyNotice must be between 10 and 2000 characters.', 'INVALID_SETTINGS', 400);
    }

    const rawVer = payload.privacyNoticeVersion ?? payload.privacy_notice_version ?? cur.privacy_notice_version;
    const nextVer = typeof rawVer === 'string' && rawVer.trim().length > 0
      ? rawVer.trim().slice(0, 40)
      : cur.privacy_notice_version;

    const upd = await client.query(
      `UPDATE group_checkin_settings
       SET group_checkin_enabled = $1,
           max_participants_per_invoice = $2,
           qr_validity_minutes = $3,
           min_qualifying_bill_amount = $4,
           guest_streak_eligible = $5,
           allow_new_customer_registration = $6,
           allow_cashier_manual_add = $7,
           require_bill_otp = $8,
           approval_mode = $9,
           require_cashier_approval = $10,
           include_otp_on_thermal_receipt = $11,
           auto_generate_bill_qr = $12,
           checkin_instructions = $13,
           privacy_notice = $14,
           privacy_notice_version = $15,
           updated_by = $16,
           updated_at = clock_timestamp()
       WHERE company_id = $17
       RETURNING *`,
      [
        nextEnabled, nextMax, nextValidity, nextMinAmount,
        nextGuestStreak, nextAllowNew, nextAllowManual, nextRequireBillOtp,
        nextApprovalMode, nextRequireCashierApproval, nextIncludeOtpOnReceipt,
        nextAutoGenerateBillQr, nextInstr, nextPrivacy, nextVer, userId, companyId
      ]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'GROUP_CHECKIN_SETTINGS_UPDATED',
      entityType: 'GROUP_CHECKIN_SETTINGS',
      entityId: companyId,
      oldValues: {
        group_checkin_enabled: cur.group_checkin_enabled,
        max_participants_per_invoice: cur.max_participants_per_invoice,
        guest_streak_eligible: cur.guest_streak_eligible,
        approval_mode: cur.approval_mode || 'MANUAL_APPROVAL',
        include_otp_on_thermal_receipt: cur.include_otp_on_thermal_receipt,
        auto_generate_bill_qr: cur.auto_generate_bill_qr !== false
      },
      newValues: {
        group_checkin_enabled: nextEnabled,
        max_participants_per_invoice: nextMax,
        qr_validity_minutes: nextValidity,
        min_qualifying_bill_amount: nextMinAmount,
        guest_streak_eligible: nextGuestStreak,
        allow_new_customer_registration: nextAllowNew,
        allow_cashier_manual_add: nextAllowManual,
        require_bill_otp: nextRequireBillOtp,
        approval_mode: nextApprovalMode,
        include_otp_on_thermal_receipt: nextIncludeOtpOnReceipt,
        auto_generate_bill_qr: nextAutoGenerateBillQr
      },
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

/**
 * Authoritative net qualifying bill amount for an invoice.
 * Excludes pending, partially paid, voided, deleted, fully refunded, or zero-payable invoices.
 */
async function computeInvoiceNetQualifyingAmountTx(client, companyId, invoiceId) {
  const storeTimezone = getStoreTimezone();
  const res = await client.query(
    `SELECT
       i.id,
       i.invoice_number,
       i.customer_id,
       i.payment_status,
       COALESCE(i.is_active, TRUE) AS is_active,
       COALESCE(i.is_deleted, FALSE) AS is_deleted,
       i.settled_at,
       i.created_at,
       (COALESCE(i.settled_at, i.created_at) AT TIME ZONE $3)::date::text AS business_date,
       i.grand_total::numeric(14,2) AS grand_total,
       EXISTS (
         SELECT 1 FROM payments px WHERE px.invoice_id = i.id AND px.company_id = $1
       ) AS has_payment_rows,
       COALESCE((
         SELECT SUM(p.amount)::numeric(14,2)
         FROM payments p
         WHERE p.invoice_id = i.id AND p.company_id = $1 AND p.status = 'SUCCESS'
       ), 0.00) AS successful_payment_total,
       COALESCE((
         SELECT SUM(rv.amount)::numeric(14,2)
         FROM refund_vouchers rv
         WHERE rv.invoice_id = i.id AND rv.company_id = $1 AND rv.status = 'COMPLETED'
       ), 0.00) AS rv_total,
       COALESCE((
         SELECT SUM(cn_excess.excess_amt)::numeric(14,2)
         FROM (
           SELECT GREATEST(
             0.00::numeric(14,2),
             SUM(cn.grand_total)::numeric(14,2) - COALESCE(MAX(linked_rv.amount), 0.00)::numeric(14,2)
           ) AS excess_amt
           FROM gst_credit_notes cn
           LEFT JOIN refund_vouchers linked_rv
             ON linked_rv.id = cn.refund_voucher_id
            AND linked_rv.company_id = $1
            AND linked_rv.status = 'COMPLETED'
           WHERE cn.invoice_id = i.id AND cn.company_id = $1 AND cn.status = 'ISSUED'
           GROUP BY COALESCE(cn.refund_voucher_id, cn.id)
         ) cn_excess
       ), 0.00) AS excess_cn_total
     FROM invoices i
     WHERE i.id = $2 AND i.company_id = $1
     FOR UPDATE`,
    [companyId, invoiceId, storeTimezone]
  );

  if (res.rows.length === 0) {
    throw new GroupCheckinError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
  }
  const inv = res.rows[0];
  const grandPaise = toPaise(inv.grand_total);
  const rvPaise = toPaise(inv.rv_total);
  const cnPaise = toPaise(inv.excess_cn_total);
  const netPaise = grandPaise > (rvPaise + cnPaise) ? (grandPaise - rvPaise - cnPaise) : 0n;
  const paidEnough = !inv.has_payment_rows || toPaise(inv.successful_payment_total) >= grandPaise;
  const isSettledValid = (
    inv.payment_status === 'PAID' &&
    inv.is_active === true &&
    inv.is_deleted === false &&
    paidEnough &&
    netPaise > 0n
  );

  return {
    invoice: inv,
    grandPaise,
    netPaise,
    netAmount: fromPaise(netPaise),
    isSettledValid
  };
}

/**
 * Ensures the invoice's primary customer (if any) is recorded as PRIMARY participant
 * so capacity calculations always count the primary customer.
 */
async function syncPrimaryParticipantTx(client, { companyId, invoiceId, customerId, businessDate, userId }) {
  if (!customerId) return;
  await client.query(
    `INSERT INTO invoice_customer_participants (
       company_id, invoice_id, customer_id, participant_role, submission_source,
       approval_status, approved_at, approved_by, is_streak_eligible, eligibility_status,
       settlement_business_date, loyalty_processing_status
     ) VALUES (
       $1, $2, $3, 'PRIMARY', 'POS_CHECKOUT',
       'APPROVED', clock_timestamp(), $4, FALSE, 'ELIGIBLE',
       $5::date, 'NOT_APPLICABLE'
     )
     ON CONFLICT (company_id, invoice_id, customer_id) DO NOTHING`,
    [companyId, invoiceId, customerId, userId || null, businessDate]
  );
}

async function countApprovedParticipantsTx(client, companyId, invoiceId) {
  const res = await client.query(
    `SELECT COUNT(*)::int AS cnt
     FROM invoice_customer_participants
     WHERE company_id = $1 AND invoice_id = $2 AND approval_status = 'APPROVED'`,
    [companyId, invoiceId]
  );
  return Number(res.rows[0]?.cnt || 0);
}

async function countInvoiceGroupUsageTx(client, companyId, invoiceId, hasPrimaryCustomer = false) {
  const [partRes, claimRes] = await Promise.all([
    client.query(
      `SELECT
         COUNT(*) FILTER (WHERE approval_status = 'APPROVED')::int AS approved_total,
         COUNT(*) FILTER (WHERE approval_status = 'APPROVED' AND participant_role != 'PRIMARY')::int AS approved_guests,
         COUNT(*) FILTER (WHERE approval_status = 'APPROVED' AND participant_role = 'PRIMARY')::int AS approved_primary
       FROM invoice_customer_participants
       WHERE company_id = $1 AND invoice_id = $2`,
      [companyId, invoiceId]
    ),
    client.query(
      `SELECT
         COUNT(*)::int AS pending_claims,
         COUNT(*) FILTER (WHERE otp_verified = TRUE)::int AS pending_otp_claims
       FROM invoice_group_checkin_claims
       WHERE company_id = $1 AND invoice_id = $2 AND status = 'PENDING'`,
      [companyId, invoiceId]
    )
  ]);
  const approvedPrimary = Number(partRes.rows[0]?.approved_primary || 0);
  const primaryCount = hasPrimaryCustomer ? Math.max(1, approvedPrimary) : approvedPrimary;
  const approvedGuestCount = Number(partRes.rows[0]?.approved_guests || 0);
  const approvedTotal = Number(partRes.rows[0]?.approved_total || 0);
  const pendingClaimsCount = Number(claimRes.rows[0]?.pending_claims || 0);
  const pendingOtpClaimsCount = Number(claimRes.rows[0]?.pending_otp_claims || 0);
  return {
    primaryCount,
    approvedGuestCount,
    approvedTotal,
    pendingClaimsCount,
    pendingOtpClaimsCount
  };
}

function mapSessionRow(row, extra = {}) {
  if (!row) return null;
  let checkinUrl = null;
  try {
    checkinUrl = buildGroupCheckinUrl(row.public_token);
  } catch {
    checkinUrl = `/check-in/${encodeURIComponent(row.public_token)}`;
  }
  const otpRequired = Boolean(row.otp_required);
  const otpMax = row.otp_max_redemptions !== null && row.otp_max_redemptions !== undefined
    ? Number(row.otp_max_redemptions)
    : null;
  const otpUsed = Number(row.otp_redemptions_count || 0);
  const otpExhausted = Boolean(row.otp_exhausted_at) || (otpRequired && otpMax !== null && otpUsed >= otpMax);
  const otpLocked = Boolean(row.otp_locked_at) || Number(row.otp_failed_attempts || 0) >= OTP_MAX_FAILED_ATTEMPTS;
  const isExpired = row.status === 'OPEN' && (
    row.is_db_expired !== undefined
      ? Boolean(row.is_db_expired)
      : (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())
  );
  const maxAdditionalGuests = row.max_additional_guests_snapshot !== null && row.max_additional_guests_snapshot !== undefined
    ? Number(row.max_additional_guests_snapshot)
    : otpMax;
  return {
    id: row.id,
    company_id: row.company_id,
    invoice_id: row.invoice_id,
    public_token: row.public_token,
    checkin_url: checkinUrl,
    status: otpExhausted && row.status === 'OPEN' ? 'CLOSED' : (isExpired ? 'EXPIRED' : row.status),
    max_participants: Number(row.max_participants_snapshot),
    max_additional_guests: maxAdditionalGuests,
    min_qualifying_bill_amount: fromPaise(toPaise(row.min_qualifying_bill_snapshot)),
    guest_streak_eligible: Boolean(row.guest_streak_eligible_snapshot),
    allow_new_registration: Boolean(row.allow_new_registration_snapshot),
    approval_mode: row.approval_mode_snapshot || 'MANUAL_APPROVAL',
    checkin_instructions: row.checkin_instructions_snapshot,
    otp_required: otpRequired,
    otp_max_redemptions: otpMax,
    otp_redemptions_count: otpUsed,
    otp_remaining_uses: otpMax !== null ? Math.max(0, otpMax - otpUsed) : null,
    otp_failed_attempts: Number(row.otp_failed_attempts || 0),
    otp_locked: otpLocked,
    otp_exhausted: otpExhausted,
    validity_minutes: Number(row.validity_minutes_snapshot || 5),
    expires_at: row.expires_at,
    closed_at: row.closed_at || null,
    revoked_at: row.revoked_at || null,
    created_at: row.created_at,
    ...(extra.joinOtp ? { join_otp: extra.joinOtp } : {})
  };
}

/**
 * Creates (or returns existing OPEN) bill-linked group check-in session for an eligible settled invoice.
 * Lock order: invoices (FOR UPDATE) -> invoice_group_checkin_sessions (FOR UPDATE).
 */
async function createOrGetGroupCheckinSession(companyId, userId, invoiceId, payload = {}, dbPool = pool, auditContext = {}) {
  const validInvoiceId = validateUuid(invoiceId, 'Invoice ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const settings = await getOrInitGroupSettingsTx(client, companyId);
    if (!settings.group_checkin_enabled) {
      throw new GroupCheckinError('Group check-in is currently disabled for this company.', 'GROUP_CHECKIN_DISABLED', 403);
    }

    const { invoice, netPaise, netAmount, isSettledValid } = await computeInvoiceNetQualifyingAmountTx(client, companyId, validInvoiceId);
    if (!isSettledValid) {
      throw new GroupCheckinError(
        'Group check-in sessions can only be created for settled, non-voided, positive-value invoices.',
        'INVOICE_NOT_ELIGIBLE',
        400
      );
    }

    const minBillPaise = toPaise(settings.min_qualifying_bill_amount);
    if (netPaise < minBillPaise) {
      throw new GroupCheckinError(
        `Invoice net amount (₹${netAmount}) is below the configured minimum qualifying bill amount (₹${fromPaise(minBillPaise)}).`,
        'BELOW_MIN_QUALIFYING_BILL',
        400
      );
    }

    await syncPrimaryParticipantTx(client, {
      companyId,
      invoiceId: validInvoiceId,
      customerId: invoice.customer_id,
      businessDate: invoice.business_date,
      userId
    });

    // Expire any stale OPEN session first using database time
    await client.query(
      `UPDATE invoice_group_checkin_sessions
       SET status = 'EXPIRED', updated_at = clock_timestamp()
       WHERE company_id = $1 AND invoice_id = $2 AND status = 'OPEN' AND expires_at <= clock_timestamp()`,
      [companyId, validInvoiceId]
    );

    const existingOpen = await client.query(
      `SELECT s.*, (s.expires_at <= clock_timestamp()) AS is_db_expired
       FROM invoice_group_checkin_sessions s
       WHERE s.company_id = $1 AND s.invoice_id = $2 AND s.status = 'OPEN'
       LIMIT 1
       FOR UPDATE OF s`,
      [companyId, validInvoiceId]
    );

    // Check historical failed attempt / lockout / prior session state across existing sessions on this invoice
    const latestPrevRes = await client.query(
      `SELECT *, (expires_at <= clock_timestamp()) AS is_db_expired
       FROM invoice_group_checkin_sessions
       WHERE company_id = $1 AND invoice_id = $2
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [companyId, validInvoiceId]
    );
    const prevSess = latestPrevRes.rows[0] || null;

    if (!payload.forceRegenerate && (existingOpen.rows.length > 0 || prevSess)) {
      const reusable = existingOpen.rows[0] || prevSess;
      await client.query('COMMIT');
      return mapSessionRow(reusable);
    }

    if (prevSess && (prevSess.otp_locked_at || Number(prevSess.otp_failed_attempts || 0) >= OTP_MAX_FAILED_ATTEMPTS)) {
      throw new GroupCheckinError(
        'Group check-in OTP for this bill is locked due to excessive failed attempts.',
        'OTP_LOCKED',
        429
      );
    }

    if (existingOpen.rows.length > 0 && payload.forceRegenerate) {
      await client.query(
        `UPDATE invoice_group_checkin_sessions
         SET status = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'REGENERATED', updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [existingOpen.rows[0].id, companyId]
      );
    }

    const usage = await countInvoiceGroupUsageTx(client, companyId, validInvoiceId, Boolean(invoice.customer_id));
    const maxConfigured = Number(settings.max_participants_per_invoice);
    const rawTotalGroup = payload.totalGroupSize ?? payload.total_group_size;
    const rawGuests = payload.guestsCount ?? payload.guests_count ?? payload.partySize ?? payload.party_size ?? payload.otpMaxRedemptions;

    let additionalGuestSlotsTotal = null;
    let totalPeopleCap = maxConfigured;

    if (rawTotalGroup !== undefined && rawTotalGroup !== null && rawTotalGroup !== '') {
      const parsedTotal = Number(rawTotalGroup);
      const minAllowedTotal = usage.primaryCount + 1;
      if (!Number.isInteger(parsedTotal) || parsedTotal < minAllowedTotal || parsedTotal > maxConfigured) {
        throw new GroupCheckinError(
          `Total people in group must be between ${minAllowedTotal} and ${maxConfigured}.`,
          'INVALID_PARTICIPANT_LIMIT',
          400
        );
      }
      totalPeopleCap = parsedTotal;
      additionalGuestSlotsTotal = parsedTotal - usage.primaryCount;
    } else if (rawGuests !== undefined && rawGuests !== null && rawGuests !== '') {
      const parsedGuests = Number(rawGuests);
      const maxAllowedGuests = Math.max(1, maxConfigured - usage.primaryCount);
      if (!Number.isInteger(parsedGuests) || parsedGuests < 1 || parsedGuests > maxAllowedGuests) {
        throw new GroupCheckinError(
          `Additional guest slots must be between 1 and ${maxAllowedGuests} (total group limit ${maxConfigured}).`,
          'INVALID_GUEST_COUNT',
          400
        );
      }
      additionalGuestSlotsTotal = parsedGuests;
      totalPeopleCap = Math.min(20, Math.max(2, usage.primaryCount + parsedGuests));
    } else {
      additionalGuestSlotsTotal = Math.max(1, maxConfigured - usage.primaryCount);
      totalPeopleCap = maxConfigured;
    }

    // Enforce existing approved guests + pending claims across the entire invoice (cannot reset capacity via recreation)
    const alreadyCommittedGuests = usage.approvedGuestCount + usage.pendingClaimsCount;
    const remainingGuestSlots = additionalGuestSlotsTotal - alreadyCommittedGuests;
    if (remainingGuestSlots <= 0) {
      throw new GroupCheckinError(
        'Invoice group capacity has already been filled or reserved by approved guests and pending claims.',
        'CAPACITY_EXCEEDED',
        409
      );
    }

    const rawValidity = payload.validityMinutes ?? payload.validity_minutes ?? payload.qrValidityMinutes;
    let validityMinutes = Number(settings.qr_validity_minutes || 5);
    if (rawValidity !== undefined && rawValidity !== null && rawValidity !== '') {
      const parsedVal = Number(rawValidity);
      if (!Number.isInteger(parsedVal) || parsedVal < 1 || parsedVal > 120) {
        throw new GroupCheckinError('Time limit must be between 1 and 120 minutes.', 'INVALID_VALIDITY_MINUTES', 400);
      }
      validityMinutes = parsedVal;
    }

    const requireOtpRaw = payload.requireOtp ?? payload.require_otp;
    const requireOtp = requireOtpRaw !== undefined
      ? Boolean(requireOtpRaw)
      : (Boolean(settings.require_bill_otp) || rawGuests !== undefined || rawTotalGroup !== undefined);

    const otpMaxRedemptions = requireOtp ? remainingGuestSlots : null;
    const carriedFailedAttempts = prevSess ? Number(prevSess.otp_failed_attempts || 0) : 0;
    const approvalModeSnapshot = settings.approval_mode || (settings.require_cashier_approval === false ? 'AUTOMATIC_APPROVAL' : 'MANUAL_APPROVAL');

    const sessionId = crypto.randomUUID();
    const token = generateOpaqueToken();
    const plainOtp = requireOtp ? generateBillJoinOtp() : null;
    const otpHash = requireOtp ? hashSessionOtp(companyId, sessionId, validInvoiceId, plainOtp) : null;

    const ins = await client.query(
      `INSERT INTO invoice_group_checkin_sessions (
         id, company_id, invoice_id, public_token, status,
         max_participants_snapshot, max_additional_guests_snapshot, min_qualifying_bill_snapshot,
         guest_streak_eligible_snapshot, allow_new_registration_snapshot, approval_mode_snapshot,
         checkin_instructions_snapshot,
         otp_required, otp_hash, otp_max_redemptions, otp_redemptions_count, otp_failed_attempts, validity_minutes_snapshot,
         expires_at, created_by
       ) VALUES (
         $1, $2, $3, $4, 'OPEN',
         $5, $6, $7,
         $8, $9, $10,
         $11,
         $12, $13, $14, 0, $15, $16,
         clock_timestamp() + ($17 || ' minutes')::interval, $18
       ) RETURNING *, (expires_at <= clock_timestamp()) AS is_db_expired`,
      [
        sessionId,
        companyId,
        validInvoiceId,
        token,
        Math.min(20, Math.max(2, totalPeopleCap)),
        additionalGuestSlotsTotal,
        settings.min_qualifying_bill_amount,
        Boolean(settings.guest_streak_eligible),
        Boolean(settings.allow_new_customer_registration),
        approvalModeSnapshot,
        settings.checkin_instructions,
        requireOtp,
        otpHash,
        otpMaxRedemptions,
        carriedFailedAttempts,
        validityMinutes,
        String(validityMinutes),
        userId
      ]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'GROUP_CHECKIN_SESSION_CREATED',
      entityType: 'GROUP_CHECKIN_SESSION',
      entityId: ins.rows[0].id,
      newValues: {
        invoice_id: validInvoiceId,
        max_participants: Math.min(20, Math.max(2, totalPeopleCap)),
        max_additional_guests: additionalGuestSlotsTotal,
        remaining_guest_slots: remainingGuestSlots,
        approval_mode: approvalModeSnapshot,
        otp_required: requireOtp,
        otp_max_redemptions: otpMaxRedemptions,
        validity_minutes: validityMinutes
      },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return mapSessionRow(ins.rows[0], { joinOtp: plainOtp });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function rotateGroupCheckinSessionToken(companyId, userId, sessionId, dbPool = pool, auditContext = {}) {
  const validSessionId = validateUuid(sessionId, 'Session ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const lookupRes = await client.query(
      `SELECT id, invoice_id FROM invoice_group_checkin_sessions
       WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [validSessionId, companyId]
    );
    if (lookupRes.rows.length === 0) {
      throw new GroupCheckinError('Group check-in session not found.', 'SESSION_NOT_FOUND', 404);
    }

    // Consistent lock order: invoice first, then session
    const { invoice, isSettledValid } = await computeInvoiceNetQualifyingAmountTx(client, companyId, lookupRes.rows[0].invoice_id);
    if (!isSettledValid) {
      throw new GroupCheckinError('Invoice is no longer eligible for group check-in.', 'INVOICE_NOT_ELIGIBLE', 400);
    }

    const curRes = await client.query(
      `SELECT s.*, (s.expires_at <= clock_timestamp()) AS is_db_expired
       FROM invoice_group_checkin_sessions s
       WHERE s.id = $1 AND s.company_id = $2
       FOR UPDATE OF s`,
      [validSessionId, companyId]
    );
    const cur = curRes.rows[0];
    if (cur.status !== 'OPEN' || cur.is_db_expired) {
      throw new GroupCheckinError('Only active OPEN sessions can be rotated.', 'SESSION_NOT_OPEN', 400);
    }
    if (cur.otp_required && (cur.otp_locked_at || Number(cur.otp_failed_attempts || 0) >= OTP_MAX_FAILED_ATTEMPTS)) {
      throw new GroupCheckinError('Locked bill OTPs cannot be rotated.', 'OTP_LOCKED', 429);
    }

    const usage = await countInvoiceGroupUsageTx(client, companyId, cur.invoice_id, Boolean(invoice.customer_id));
    const maxAdditionalTotal = cur.max_additional_guests_snapshot !== null && cur.max_additional_guests_snapshot !== undefined
      ? Number(cur.max_additional_guests_snapshot)
      : Math.max(1, Number(cur.max_participants_snapshot) - usage.primaryCount);
    const remainingGuestSlots = maxAdditionalTotal - (usage.approvedGuestCount + usage.pendingClaimsCount);
    if (remainingGuestSlots <= 0) {
      throw new GroupCheckinError('All group slots for this invoice are already filled or pending review.', 'CAPACITY_EXCEEDED', 409);
    }

    const newToken = generateOpaqueToken();
    const newOtp = cur.otp_required ? generateBillJoinOtp() : null;
    const newOtpHash = cur.otp_required ? hashSessionOtp(companyId, cur.id, cur.invoice_id, newOtp) : cur.otp_hash;
    // Preserve failed-attempt budget and cap otp_max_redemptions to actual remaining invoice guest slots
    const upd = await client.query(
      `UPDATE invoice_group_checkin_sessions
       SET public_token = $1,
           otp_hash = $2,
           otp_max_redemptions = CASE WHEN otp_required THEN $3 ELSE otp_max_redemptions END,
           otp_redemptions_count = CASE WHEN otp_required THEN 0 ELSE otp_redemptions_count END,
           updated_at = clock_timestamp()
       WHERE id = $4 AND company_id = $5
       RETURNING *, (expires_at <= clock_timestamp()) AS is_db_expired`,
      [newToken, newOtpHash, remainingGuestSlots, validSessionId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'GROUP_CHECKIN_SESSION_ROTATED',
      entityType: 'GROUP_CHECKIN_SESSION',
      entityId: validSessionId,
      newValues: { rotated: true, otp_rotated: Boolean(cur.otp_required), remaining_guest_slots: remainingGuestSlots },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return mapSessionRow(upd.rows[0], { joinOtp: newOtp });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function closeGroupCheckinSession(companyId, userId, sessionId, dbPool = pool, auditContext = {}) {
  const validSessionId = validateUuid(sessionId, 'Session ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM invoice_group_checkin_sessions
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [validSessionId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new GroupCheckinError('Group check-in session not found.', 'SESSION_NOT_FOUND', 404);
    }

    const upd = await client.query(
      `UPDATE invoice_group_checkin_sessions
       SET status = 'CLOSED', closed_at = clock_timestamp(), closed_by = $1, updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3
       RETURNING *`,
      [userId, validSessionId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'GROUP_CHECKIN_SESSION_CLOSED',
      entityType: 'GROUP_CHECKIN_SESSION',
      entityId: validSessionId,
      newValues: { status: 'CLOSED' },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return mapSessionRow(upd.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function generateGroupCheckinQrAssets(companyId, sessionId, dbPool = pool) {
  const validSessionId = validateUuid(sessionId, 'Session ID');
  const res = await dbPool.query(
    `SELECT s.*, i.invoice_number, c.trade_name, c.legal_name
     FROM invoice_group_checkin_sessions s
     JOIN invoices i ON i.id = s.invoice_id AND i.company_id = s.company_id
     JOIN companies c ON c.id = s.company_id
     WHERE s.id = $1 AND s.company_id = $2
     LIMIT 1`,
    [validSessionId, companyId]
  );
  if (res.rows.length === 0) {
    throw new GroupCheckinError('Group check-in session not found.', 'SESSION_NOT_FOUND', 404);
  }
  const row = res.rows[0];
  const url = buildGroupCheckinUrl(row.public_token);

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
    session_id: row.id,
    invoice_id: row.invoice_id,
    invoice_number: row.invoice_number,
    company_name: row.trade_name || row.legal_name || 'HealthyCafe',
    checkin_url: url,
    expires_at: row.expires_at,
    png_data_url: pngDataUrl,
    svg: svgString
  };
}

async function getInvoiceGroupCheckinDetails(companyId, invoiceId, dbPool = pool) {
  const validInvoiceId = validateUuid(invoiceId, 'Invoice ID');
  const settings = await getGroupCheckinSettings(companyId, dbPool);

  const invRes = await dbPool.query(
    `SELECT id, invoice_number, customer_id, payment_status, is_deleted
     FROM invoices WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [validInvoiceId, companyId]
  );
  if (invRes.rows.length === 0) {
    throw new GroupCheckinError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
  }

  const sessRes = await dbPool.query(
    `SELECT s.*, (s.expires_at <= clock_timestamp()) AS is_db_expired
     FROM invoice_group_checkin_sessions s
     WHERE s.company_id = $1 AND s.invoice_id = $2
     ORDER BY s.created_at DESC
     LIMIT 1`,
    [companyId, validInvoiceId]
  );
  const session = mapSessionRow(sessRes.rows[0] || null);

  const partRes = await dbPool.query(
    `SELECT p.*, c.full_name, c.phone_e164, c.phone_verification_status
     FROM invoice_customer_participants p
     JOIN customers c ON c.id = p.customer_id AND c.company_id = p.company_id
     WHERE p.company_id = $1 AND p.invoice_id = $2
     ORDER BY (p.participant_role = 'PRIMARY') DESC, p.submitted_at ASC`,
    [companyId, validInvoiceId]
  );

  const claimsRes = await dbPool.query(
    `SELECT * FROM invoice_group_checkin_claims
     WHERE company_id = $1 AND invoice_id = $2
     ORDER BY submitted_at ASC`,
    [companyId, validInvoiceId]
  );

  const participants = partRes.rows.map((p) => ({
    id: p.id,
    customer_id: p.customer_id,
    full_name: p.full_name,
    masked_phone: maskPhoneForStaff(p.phone_e164),
    phone_verification_status: p.phone_verification_status,
    participant_role: p.participant_role,
    submission_source: p.submission_source,
    approval_status: p.approval_status,
    is_streak_eligible: Boolean(p.is_streak_eligible),
    eligibility_status: p.eligibility_status,
    loyalty_processing_status: p.loyalty_processing_status,
    loyalty_last_error: p.loyalty_last_error || null,
    submitted_at: p.submitted_at,
    approved_at: p.approved_at
  }));

  const pendingClaims = claimsRes.rows
    .filter((c) => c.status === 'PENDING')
    .map((c) => ({
      id: c.id,
      session_id: c.session_id,
      submitted_name: c.submitted_name,
      masked_phone: maskPhoneForStaff(c.phone_e164),
      is_existing_customer: Boolean(c.existing_customer_id),
      loyalty_consent: Boolean(c.loyalty_consent),
      whatsapp_consent: Boolean(c.whatsapp_consent),
      status: c.status,
      submitted_at: c.submitted_at
    }));

  const approvedCount = participants.filter((p) => p.approval_status === 'APPROVED').length;
  const primaryCount = invRes.rows[0].customer_id ? 1 : 0;
  const approvedGuestCount = participants.filter((p) => p.approval_status === 'APPROVED' && p.participant_role !== 'PRIMARY').length;
  const pendingCount = pendingClaims.length;
  const maxCap = session ? session.max_participants : Number(settings.max_participants_per_invoice);
  const additionalGuestSlotsTotal = session
    ? (session.max_additional_guests ?? Math.max(0, maxCap - primaryCount))
    : Math.max(0, maxCap - primaryCount);
  const remainingGuestSlots = Math.max(0, additionalGuestSlotsTotal - approvedGuestCount - pendingCount);

  return {
    settings,
    invoice: invRes.rows[0],
    session,
    capacity: {
      total_group_size: Math.max(maxCap, primaryCount + additionalGuestSlotsTotal),
      max_participants: maxCap,
      primary_customer_count: primaryCount,
      additional_guest_slots_total: additionalGuestSlotsTotal,
      approved_count: approvedCount,
      approved_guest_count: approvedGuestCount,
      pending_claims_count: pendingCount,
      remaining_guest_slots: remainingGuestSlots,
      remaining_slots: remainingGuestSlots
    },
    participants,
    pending_claims: pendingClaims
  };
}

/**
 * Unauthenticated public lookup for a bill-linked group check-in token.
 * Exposes ONLY safe public metadata (no invoice IDs, primary customer, or participant lists).
 */
async function getPublicGroupCheckinConfig(rawToken, dbPool = pool) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    return {
      available: false,
      reason_code: 'SESSION_INVALID',
      message: 'This group check-in QR code is invalid or no longer active.'
    };
  }

  const res = await dbPool.query(
    `SELECT s.*,
            (s.expires_at <= clock_timestamp()) AS is_db_expired,
            c.trade_name, c.legal_name, c.is_active AS company_active,
            COALESCE(gs.group_checkin_enabled, FALSE) AS group_checkin_enabled,
            COALESCE(gs.privacy_notice, 'Your name and mobile number are used to record your participation on this HealthyCafe bill.') AS privacy_notice,
            COALESCE(gs.privacy_notice_version, 'v1.0-dev') AS privacy_notice_version,
            i.customer_id AS primary_customer_id,
            i.payment_status, COALESCE(i.is_deleted, FALSE) AS is_deleted, COALESCE(i.is_active, TRUE) AS invoice_active,
            (SELECT COUNT(*)::int FROM invoice_customer_participants p
             WHERE p.company_id = s.company_id AND p.invoice_id = s.invoice_id AND p.approval_status = 'APPROVED' AND p.participant_role != 'PRIMARY') AS approved_guest_count,
            (SELECT COUNT(*)::int FROM invoice_group_checkin_claims cl
             WHERE cl.company_id = s.company_id AND cl.invoice_id = s.invoice_id AND cl.status = 'PENDING') AS pending_claim_count
     FROM invoice_group_checkin_sessions s
     JOIN companies c ON c.id = s.company_id
     JOIN invoices i ON i.id = s.invoice_id AND i.company_id = s.company_id
     LEFT JOIN group_checkin_settings gs ON gs.company_id = s.company_id
     WHERE s.public_token = $1
     LIMIT 1`,
    [token]
  );

  if (res.rows.length === 0 || !res.rows[0].company_active) {
    return {
      available: false,
      reason_code: 'SESSION_INVALID',
      message: 'This group check-in QR code is invalid or no longer active.'
    };
  }

  const row = res.rows[0];
  const companyName = row.trade_name || row.legal_name || 'HealthyCafe';

  if (!row.group_checkin_enabled) {
    return {
      available: false,
      reason_code: 'GROUP_CHECKIN_DISABLED',
      company_name: companyName,
      message: 'Group check-in is currently unavailable. Please ask our cashier for assistance.'
    };
  }

  const primaryCount = row.primary_customer_id ? 1 : 0;
  const maxAdditionalTotal = row.max_additional_guests_snapshot !== null && row.max_additional_guests_snapshot !== undefined
    ? Number(row.max_additional_guests_snapshot)
    : Math.max(1, Number(row.max_participants_snapshot) - primaryCount);
  const committedGuests = Number(row.approved_guest_count || 0) + Number(row.pending_claim_count || 0);

  if (
    (row.otp_required && (row.otp_exhausted_at || (row.otp_max_redemptions !== null && Number(row.otp_redemptions_count || 0) >= Number(row.otp_max_redemptions)))) ||
    (row.otp_required && committedGuests >= maxAdditionalTotal)
  ) {
    return {
      available: false,
      reason_code: 'OTP_LIMIT_REACHED',
      company_name: companyName,
      message: 'This bill OTP has already been used by the maximum number of guests.'
    };
  }

  if (row.status === 'CLOSED') {
    return {
      available: false,
      reason_code: 'SESSION_CLOSED',
      company_name: companyName,
      message: 'This group check-in session has been closed.'
    };
  }

  if (row.status === 'REVOKED' || row.payment_status !== 'PAID' || row.is_deleted || !row.invoice_active) {
    return {
      available: false,
      reason_code: 'SESSION_REVOKED',
      company_name: companyName,
      message: 'This group check-in session is no longer active.'
    };
  }

  if (row.otp_required && (row.otp_locked_at || Number(row.otp_failed_attempts || 0) >= OTP_MAX_FAILED_ATTEMPTS)) {
    return {
      available: false,
      reason_code: 'OTP_LOCKED',
      company_name: companyName,
      message: 'This bill OTP has been locked due to too many invalid attempts. Ask the cashier for a new OTP.'
    };
  }

  if (row.status === 'EXPIRED' || Boolean(row.is_db_expired)) {
    return {
      available: false,
      reason_code: 'SESSION_EXPIRED',
      company_name: companyName,
      message: 'This group check-in QR code has expired. Please ask the cashier for a new QR.'
    };
  }

  if (Number(row.approved_guest_count || 0) >= maxAdditionalTotal) {
    return {
      available: false,
      reason_code: 'SESSION_FULL',
      company_name: companyName,
      message: 'This bill has reached its maximum group participant limit.'
    };
  }

  return {
    available: true,
    company_name: companyName,
    company_logo_url: null,
    checkin_instructions: row.checkin_instructions_snapshot,
    allow_new_registration: Boolean(row.allow_new_registration_snapshot),
    approval_mode: row.approval_mode_snapshot || 'MANUAL_APPROVAL',
    otp_required: Boolean(row.otp_required),
    validity_minutes: Number(row.validity_minutes_snapshot || 5),
    expires_at: row.expires_at,
    privacy_notice: row.privacy_notice,
    privacy_notice_version: row.privacy_notice_version,
    loyalty_consent_text: 'I agree to participate in the HealthyCafe loyalty & rewards program.',
    whatsapp_consent_text: 'I agree to receive promotional offers and updates on WhatsApp (optional).'
  };
}

/**
 * Resolves, locks, validates and checks Bill OTP on a public bill check-in session.
 * Commits failed Bill OTP attempt counters before throwing INVALID_BILL_OTP / OTP_LOCKED.
 */
async function validateAndLockPublicSessionTx(client, token, providedBillOtp = null, { verifyOtp = false } = {}) {
  const tokLookup = await client.query(
    `SELECT id, company_id, invoice_id FROM invoice_group_checkin_sessions
     WHERE public_token = $1 LIMIT 1`,
    [token]
  );
  if (tokLookup.rows.length === 0) {
    throw new GroupCheckinError('This group check-in QR code is invalid or no longer active.', 'SESSION_INVALID', 404);
  }

  const { invoice, netPaise, isSettledValid } = await computeInvoiceNetQualifyingAmountTx(
    client,
    tokLookup.rows[0].company_id,
    tokLookup.rows[0].invoice_id
  );

  const sessRes = await client.query(
    `SELECT s.*,
            (s.expires_at <= clock_timestamp()) AS is_db_expired,
            c.is_active AS company_active,
            COALESCE(gs.group_checkin_enabled, FALSE) AS group_checkin_enabled,
            COALESCE(gs.privacy_notice_version, 'v1.0-dev') AS privacy_notice_version
     FROM invoice_group_checkin_sessions s
     JOIN companies c ON c.id = s.company_id
     LEFT JOIN group_checkin_settings gs ON gs.company_id = s.company_id
     WHERE s.id = $1 AND s.company_id = $2
     FOR UPDATE OF s`,
    [tokLookup.rows[0].id, tokLookup.rows[0].company_id]
  );

  if (sessRes.rows.length === 0 || !sessRes.rows[0].company_active) {
    throw new GroupCheckinError('This group check-in QR code is invalid or no longer active.', 'SESSION_INVALID', 404);
  }

  const sess = sessRes.rows[0];
  if (!sess.group_checkin_enabled) {
    throw new GroupCheckinError('Group check-in is currently disabled.', 'GROUP_CHECKIN_DISABLED', 403);
  }
  if (sess.otp_required && (sess.otp_exhausted_at || (sess.otp_max_redemptions !== null && Number(sess.otp_redemptions_count || 0) >= Number(sess.otp_max_redemptions)))) {
    throw new GroupCheckinError(
      'This bill OTP has already been used by the maximum number of guests and is no longer valid.',
      'OTP_LIMIT_REACHED',
      409
    );
  }
  if (sess.status === 'CLOSED') {
    throw new GroupCheckinError('This group check-in session has been closed.', 'SESSION_CLOSED', 403);
  }
  if (sess.status === 'REVOKED' || !isSettledValid) {
    throw new GroupCheckinError('This group check-in session has been revoked.', 'SESSION_REVOKED', 403);
  }
  if (sess.otp_required && (sess.otp_locked_at || Number(sess.otp_failed_attempts || 0) >= OTP_MAX_FAILED_ATTEMPTS)) {
    throw new GroupCheckinError(
      'This bill OTP has been locked due to too many invalid attempts. Please ask the cashier for a new OTP.',
      'OTP_LOCKED',
      429
    );
  }
  if (sess.status === 'EXPIRED' || Boolean(sess.is_db_expired)) {
    throw new GroupCheckinError('This group check-in OTP / QR code has expired.', 'SESSION_EXPIRED', 410);
  }

  if (verifyOtp && sess.otp_required) {
    const suppliedOtp = String(providedBillOtp ?? '').trim();
    if (!/^\d{6}$/.test(suppliedOtp)) {
      throw new GroupCheckinError('Please enter the 6-digit bill OTP shown by the cashier.', 'BILL_OTP_REQUIRED', 400);
    }
    const candidateHash = hashSessionOtp(sess.company_id, sess.id, sess.invoice_id, suppliedOtp);
    if (!timingSafeHexEqual(candidateHash, sess.otp_hash)) {
      const nextFailed = Number(sess.otp_failed_attempts || 0) + 1;
      const shouldLock = nextFailed >= OTP_MAX_FAILED_ATTEMPTS;
      await client.query(
        `UPDATE invoice_group_checkin_sessions
         SET otp_failed_attempts = $1,
             otp_locked_at = CASE WHEN $2 THEN clock_timestamp() ELSE otp_locked_at END,
             updated_at = clock_timestamp()
         WHERE id = $3 AND company_id = $4`,
        [nextFailed, shouldLock, sess.id, sess.company_id]
      );
      await client.query('COMMIT');
      if (shouldLock) {
        throw new GroupCheckinError(
          'Too many invalid OTP attempts. This bill OTP has been locked.',
          'OTP_LOCKED',
          429
        );
      }
      throw new GroupCheckinError('Invalid bill OTP. Please check the 6-digit OTP and try again.', 'INVALID_BILL_OTP', 401);
    }
  }

  return { sess, invoice, netPaise };
}

/**
 * Shared claim/participant recording inside an already-locked session transaction.
 */
async function recordBillQrClaimTx(client, {
  sess,
  invoice,
  netPaise,
  fullName,
  phoneE164,
  existingCustomer = null,
  loyaltyConsent = false,
  whatsappConsent = false,
  auditContext = {}
}) {
  const lockKey = crypto.createHash('sha256').update(`grp_claim:${sess.company_id}:${sess.invoice_id}:${phoneE164}`).digest().readInt32BE(0);
  await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

  let matchedCust = existingCustomer;
  if (!matchedCust) {
    const custRes = await client.query(
      `SELECT id, is_active FROM customers WHERE company_id = $1 AND phone_e164 = $2 LIMIT 1`,
      [sess.company_id, phoneE164]
    );
    matchedCust = custRes.rows[0] || null;
  }

  if (!matchedCust && !sess.allow_new_registration_snapshot) {
    throw new GroupCheckinError('New customer registration through group check-in is disabled.', 'NEW_REGISTRATION_DISABLED', 403);
  }

  let alreadyApproved = false;
  if (matchedCust) {
    const partCheck = await client.query(
      `SELECT 1 FROM invoice_customer_participants
       WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3 AND approval_status = 'APPROVED'
       LIMIT 1`,
      [sess.company_id, sess.invoice_id, matchedCust.id]
    );
    alreadyApproved = partCheck.rows.length > 0;
  }
  const existingPendingRes = await client.query(
    `SELECT id FROM invoice_group_checkin_claims
     WHERE company_id = $1 AND invoice_id = $2 AND phone_e164 = $3 AND status = 'PENDING'
     LIMIT 1`,
    [sess.company_id, sess.invoice_id, phoneE164]
  );
  const alreadyPending = existingPendingRes.rows.length > 0;

  let finalResponseStatus = 'PENDING_CASHIER_APPROVAL';

  if (!alreadyApproved && !alreadyPending) {
    await syncPrimaryParticipantTx(client, {
      companyId: sess.company_id,
      invoiceId: sess.invoice_id,
      customerId: invoice.customer_id,
      businessDate: invoice.business_date,
      userId: sess.created_by || null
    });

    const approvalMode = sess.approval_mode_snapshot || 'MANUAL_APPROVAL';
    const usage = await countInvoiceGroupUsageTx(client, sess.company_id, sess.invoice_id, Boolean(invoice.customer_id));
    const maxAdditional = sess.max_additional_guests_snapshot !== null && sess.max_additional_guests_snapshot !== undefined
      ? Number(sess.max_additional_guests_snapshot)
      : Math.max(1, Number(sess.max_participants_snapshot) - usage.primaryCount);
    const committedGuests = (sess.otp_required || approvalMode === 'AUTOMATIC_APPROVAL')
      ? (usage.approvedGuestCount + usage.pendingClaimsCount)
      : usage.approvedGuestCount;

    if (committedGuests >= maxAdditional) {
      if (sess.otp_required) {
        throw new GroupCheckinError(
          'This bill OTP has already been used by the maximum number of guests and is no longer valid.',
          'OTP_LIMIT_REACHED',
          409
        );
      }
      throw new GroupCheckinError('This bill has reached its maximum group participant limit.', 'SESSION_FULL', 409);
    }

    if (approvalMode === 'MANUAL_APPROVAL') {
      const maxPending = Math.min(30, Number(sess.max_participants_snapshot) * 3);
      if (usage.pendingClaimsCount >= maxPending) {
        throw new GroupCheckinError('Too many pending check-in claims on this bill. Please ask the cashier.', 'PENDING_CLAIMS_LIMIT', 429);
      }
    }

    const insClaimRes = await client.query(
      `INSERT INTO invoice_group_checkin_claims (
         company_id, invoice_id, session_id, existing_customer_id,
         submitted_name, phone_e164, loyalty_consent, whatsapp_consent,
         privacy_acknowledged, consent_notice_version, status,
         otp_verified, otp_verified_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, 'PENDING',
         $10, CASE WHEN $10 THEN clock_timestamp() ELSE NULL END
       )
       ON CONFLICT (company_id, invoice_id, phone_e164) WHERE status = 'PENDING' DO NOTHING
       RETURNING *`,
      [
        sess.company_id,
        sess.invoice_id,
        sess.id,
        matchedCust ? matchedCust.id : null,
        fullName,
        phoneE164,
        loyaltyConsent,
        whatsappConsent,
        sess.privacy_notice_version,
        Boolean(sess.otp_required)
      ]
    );

    if (insClaimRes.rows.length > 0) {
      const newCommittedGuests = committedGuests + 1;
      const reachedInvoiceGuestCap = newCommittedGuests >= maxAdditional;

      if (sess.otp_required) {
        const nextRedemptions = Number(sess.otp_redemptions_count || 0) + 1;
        const maxRedemptions = Number(sess.otp_max_redemptions || 1);
        const exhausted = nextRedemptions >= maxRedemptions || reachedInvoiceGuestCap;
        await client.query(
          `UPDATE invoice_group_checkin_sessions
           SET otp_redemptions_count = $1,
               otp_exhausted_at = CASE WHEN $2 THEN clock_timestamp() ELSE otp_exhausted_at END,
               status = CASE WHEN $2 THEN 'CLOSED' ELSE status END,
               closed_at = CASE WHEN $2 THEN clock_timestamp() ELSE closed_at END,
               updated_at = clock_timestamp()
           WHERE id = $3 AND company_id = $4`,
          [nextRedemptions, exhausted, sess.id, sess.company_id]
        );
      }

      if (approvalMode === 'AUTOMATIC_APPROVAL') {
        await approveParticipantClaimTx(client, {
          companyId: sess.company_id,
          userId: sess.created_by || null,
          sess,
          invoice,
          netPaise,
          claim: insClaimRes.rows[0],
          approvalMode: 'AUTOMATIC_APPROVAL',
          auditContext
        });
        finalResponseStatus = 'AUTOMATICALLY_APPROVED';
      }
    }
  } else if ((sess.approval_mode_snapshot || 'MANUAL_APPROVAL') === 'AUTOMATIC_APPROVAL' && alreadyApproved) {
    finalResponseStatus = 'AUTOMATICALLY_APPROVED';
  }

  return {
    accepted: true,
    already_claimed: alreadyApproved || alreadyPending,
    status: finalResponseStatus,
    message: finalResponseStatus === 'AUTOMATICALLY_APPROVED'
      ? 'Your group loyalty check-in for this bill has been recorded.'
      : NEUTRAL_CLAIM_MESSAGE
  };
}

/**
 * Unauthenticated public group check-in claim submission (preserved for API/integration compatibility).
 */
async function submitPublicGroupCheckinClaim(rawToken, payload = {}, dbPool = pool) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new GroupCheckinError('Invalid request payload.', 'INVALID_PAYLOAD', 400);
  }

  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_PUBLIC_FIELDS.has(key) || !ALLOWED_PUBLIC_FIELDS.has(key)) {
      throw new GroupCheckinError(`Unsupported or privileged field "${key}" is not allowed.`, 'UNEXPECTED_FIELDS', 400);
    }
  }

  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new GroupCheckinError('This group check-in QR code is invalid.', 'SESSION_INVALID', 404);
  }

  const rawName = payload.fullName ?? payload.full_name ?? payload.name;
  const fullName = typeof rawName === 'string' ? rawName.trim() : '';
  if (fullName.length < 2 || fullName.length > 150) {
    throw new GroupCheckinError('Full name must be between 2 and 150 characters.', 'INVALID_CUSTOMER_NAME', 400);
  }

  const phoneCheck = normalizePhoneNumber(payload.phone ?? payload.mobile);
  if (!phoneCheck.valid) {
    throw new GroupCheckinError(phoneCheck.error, 'INVALID_PHONE', 400);
  }
  const phoneE164 = phoneCheck.normalized;

  const rawLoyalty = payload.loyaltyConsent !== undefined ? payload.loyaltyConsent : payload.loyalty_consent;
  if (rawLoyalty !== undefined && typeof rawLoyalty !== 'boolean') {
    throw new GroupCheckinError('loyaltyConsent must be a boolean.', 'INVALID_CONSENT_VALUE', 400);
  }
  const loyaltyConsent = rawLoyalty === true;

  const rawWhatsapp = payload.whatsappConsent !== undefined ? payload.whatsappConsent : payload.whatsapp_consent;
  if (rawWhatsapp !== undefined && typeof rawWhatsapp !== 'boolean') {
    throw new GroupCheckinError('whatsappConsent must be a boolean.', 'INVALID_CONSENT_VALUE', 400);
  }
  const whatsappConsent = rawWhatsapp === true;

  const rawPrivacy = payload.privacyAcknowledged !== undefined ? payload.privacyAcknowledged : payload.privacy_acknowledged;
  if (rawPrivacy !== undefined && typeof rawPrivacy !== 'boolean') {
    throw new GroupCheckinError('privacyAcknowledged must be a boolean.', 'INVALID_CONSENT_VALUE', 400);
  }
  if (rawPrivacy !== true) {
    throw new GroupCheckinError('Please acknowledge the privacy notice to continue.', 'PRIVACY_ACKNOWLEDGEMENT_REQUIRED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const { sess, invoice, netPaise } = await validateAndLockPublicSessionTx(
      client,
      token,
      payload.otp ?? payload.joinOtp ?? payload.join_otp,
      { verifyOtp: true }
    );

    const suppliedVer = payload.consentNoticeVersion ?? payload.consent_notice_version;
    if (suppliedVer !== undefined && suppliedVer !== null && suppliedVer !== '') {
      if (typeof suppliedVer !== 'string' || suppliedVer.trim() !== sess.privacy_notice_version) {
        throw new GroupCheckinError('Privacy notice version is outdated. Please reload and try again.', 'STALE_NOTICE_VERSION', 409);
      }
    }

    const result = await recordBillQrClaimTx(client, {
      sess,
      invoice,
      netPaise,
      fullName,
      phoneE164,
      loyaltyConsent,
      whatsappConsent
    });

    await client.query('COMMIT');
    return {
      accepted: result.accepted,
      status: result.status,
      message: result.message
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function getInvoiceClaimStateForCustomer(dbPool, companyId, invoiceId, customerId, phoneE164) {
  const [partRes, pendingRes] = await Promise.all([
    dbPool.query(
      `SELECT approval_status FROM invoice_customer_participants
       WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3 AND approval_status = 'APPROVED'
       LIMIT 1`,
      [companyId, invoiceId, customerId]
    ),
    dbPool.query(
      `SELECT status FROM invoice_group_checkin_claims
       WHERE company_id = $1 AND invoice_id = $2 AND phone_e164 = $3 AND status = 'PENDING'
       LIMIT 1`,
      [companyId, invoiceId, phoneE164]
    )
  ]);
  if (partRes.rows.length > 0) return { has_claimed: true, claim_status: 'APPROVED' };
  if (pendingRes.rows.length > 0) return { has_claimed: true, claim_status: 'PENDING_CASHIER_APPROVAL' };
  return { has_claimed: false, claim_status: null };
}

/**
 * Checks whether an incoming hc_cust_session cookie matches the bill QR's company
 * and returns safe returning-customer loyalty summary (name, points, streak, rewards, claim state).
 */
async function getBillQrAuthenticatedSessionSummary(rawToken, rawSessionToken, dbPool = pool) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token) || !rawSessionToken) {
    return { authenticated: false };
  }

  const sessLookup = await dbPool.query(
    `SELECT company_id, invoice_id FROM invoice_group_checkin_sessions WHERE public_token = $1 LIMIT 1`,
    [token]
  );
  if (sessLookup.rows.length === 0) {
    return { authenticated: false };
  }
  const billMeta = sessLookup.rows[0];

  const {
    authenticateCustomerSession,
    getCustomerPortalLoyaltySnapshot
  } = require('./customer-portal.service');

  let authCtx;
  try {
    authCtx = await authenticateCustomerSession(rawSessionToken, null, false, dbPool, { allowPortalDisabled: true });
  } catch {
    return { authenticated: false };
  }

  if (authCtx.companyId !== billMeta.company_id) {
    return { authenticated: false };
  }

  const [snapshot, claimState] = await Promise.all([
    getCustomerPortalLoyaltySnapshot(authCtx.companyId, authCtx.customerId, dbPool),
    getInvoiceClaimStateForCustomer(dbPool, authCtx.companyId, billMeta.invoice_id, authCtx.customerId, authCtx.phoneE164)
  ]);

  return {
    authenticated: true,
    csrfToken: authCtx.csrfToken,
    customer: {
      display_name: authCtx.customerName,
      phone_masked: authCtx.phoneMasked,
      verification_status: authCtx.phoneVerificationStatus
    },
    points: snapshot.points,
    streak: snapshot.streak,
    rewards: snapshot.rewards,
    has_claimed: claimState.has_claimed,
    claim_status: claimState.claim_status
  };
}

/**
 * One-tap claim for an authenticated returning customer holding hc_cust_session + valid CSRF token.
 */
async function submitAuthenticatedBillQrClaim(rawToken, rawSessionToken, csrfToken, payload = {}, dbPool = pool, auditContext = {}) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new GroupCheckinError('This group check-in QR code is invalid.', 'SESSION_INVALID', 404);
  }

  const {
    authenticateCustomerSession,
    getCustomerPortalLoyaltySnapshot
  } = require('./customer-portal.service');

  const authCtx = await authenticateCustomerSession(rawSessionToken, csrfToken, true, dbPool, { allowPortalDisabled: true });

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const { sess, invoice, netPaise } = await validateAndLockPublicSessionTx(
      client,
      token,
      payload?.otp ?? payload?.joinOtp ?? payload?.join_otp,
      { verifyOtp: true }
    );

    if (authCtx.companyId !== sess.company_id) {
      throw new GroupCheckinError('Your customer session belongs to a different outlet.', 'TENANT_MISMATCH', 403);
    }

    const custRes = await client.query(
      `SELECT id, full_name, phone_e164, loyalty_consent, whatsapp_consent, is_active
       FROM customers
       WHERE id = $1 AND company_id = $2
       LIMIT 1`,
      [authCtx.customerId, authCtx.companyId]
    );
    if (custRes.rows.length === 0 || !custRes.rows[0].is_active) {
      throw new GroupCheckinError('Your customer account is inactive.', 'CUSTOMER_INACTIVE', 403);
    }
    const cust = custRes.rows[0];

    const result = await recordBillQrClaimTx(client, {
      sess,
      invoice,
      netPaise,
      fullName: cust.full_name,
      phoneE164: cust.phone_e164,
      existingCustomer: cust,
      loyaltyConsent: Boolean(cust.loyalty_consent),
      whatsappConsent: Boolean(cust.whatsapp_consent),
      auditContext
    });

    await client.query('COMMIT');

    const snapshot = await getCustomerPortalLoyaltySnapshot(authCtx.companyId, authCtx.customerId, dbPool).catch(() => null);
    return {
      ...result,
      ...(snapshot ? { loyalty: snapshot } : {})
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Requests a separate Mobile Ownership Verification OTP bound to the bill QR session's company.
 */
async function requestBillQrMobileOtp(rawToken, payload = {}, dbPool = pool, auditContext = {}) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new GroupCheckinError('This group check-in QR code is invalid.', 'SESSION_INVALID', 404);
  }

  const { issueCompanyMobileOtpChallengeTx } = require('./customer-portal.service');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const { sess } = await validateAndLockPublicSessionTx(client, token, null, { verifyOtp: false });
    const otpRes = await issueCompanyMobileOtpChallengeTx(client, {
      companyId: sess.company_id,
      portalQrId: null,
      rawPhone: payload.phone ?? payload.mobile ?? '',
      channel: payload.channel || 'SMS',
      auditActionPrefix: 'GROUP_CHECKIN_MOBILE',
      auditContext
    });
    await client.query('COMMIT');
    return otpRes;
  } catch (err) {
    if (err && err.statusCode === 503) {
      throw err;
    }
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Verifies Mobile Ownership OTP for a bill QR scanner:
 * - Recognizes returning customers, establishes hc_cust_session, and returns loyalty snapshot
 * - Returns REGISTRATION_REQUIRED + single-use registration_token for new mobile numbers
 */
async function verifyBillQrMobileOtp(rawToken, payload = {}, dbPool = pool, auditContext = {}) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new GroupCheckinError('This group check-in QR code is invalid.', 'SESSION_INVALID', 404);
  }

  const {
    verifyCompanyMobileOtpChallengeTx,
    getCustomerPortalLoyaltySnapshot
  } = require('./customer-portal.service');

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const { sess } = await validateAndLockPublicSessionTx(client, token, null, { verifyOtp: false });

    const verifyRes = await verifyCompanyMobileOtpChallengeTx(client, {
      companyId: sess.company_id,
      payload,
      allowRegistration: Boolean(sess.allow_new_registration_snapshot),
      auditActionPrefix: 'GROUP_CHECKIN_MOBILE',
      auditContext
    });

    await client.query('COMMIT');

    if (verifyRes.status === 'AUTHENTICATED' && verifyRes.customerId) {
      const custRow = (await dbPool.query(
        `SELECT phone_e164 FROM customers WHERE id = $1 AND company_id = $2`,
        [verifyRes.customerId, sess.company_id]
      )).rows[0];
      const [snapshot, claimState] = await Promise.all([
        getCustomerPortalLoyaltySnapshot(sess.company_id, verifyRes.customerId, dbPool),
        getInvoiceClaimStateForCustomer(dbPool, sess.company_id, sess.invoice_id, verifyRes.customerId, custRow?.phone_e164 || '')
      ]);
      return {
        ...verifyRes,
        points: snapshot.points,
        streak: snapshot.streak,
        rewards: snapshot.rewards,
        has_claimed: claimState.has_claimed,
        claim_status: claimState.claim_status
      };
    }

    return verifyRes;
  } catch (err) {
    if (err && err.code === 'INVALID_OTP') {
      throw err;
    }
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Completes verified new-customer registration (with separate consents), establishes hc_cust_session,
 * validates Bill OTP (if required), and records/approves the bill visit claim atomically.
 */
async function completeBillQrVerifiedRegistrationAndClaim(rawToken, payload = {}, dbPool = pool, auditContext = {}) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    throw new GroupCheckinError('This group check-in QR code is invalid.', 'SESSION_INVALID', 404);
  }

  const {
    completeCompanyVerifiedRegistrationTx,
    getCustomerPortalLoyaltySnapshot
  } = require('./customer-portal.service');

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const { sess, invoice, netPaise } = await validateAndLockPublicSessionTx(
      client,
      token,
      payload.otp ?? payload.joinOtp ?? payload.join_otp,
      { verifyOtp: true }
    );

    if (!sess.allow_new_registration_snapshot) {
      throw new GroupCheckinError('New customer registration through bill check-in is disabled.', 'NEW_REGISTRATION_DISABLED', 403);
    }

    const regRes = await completeCompanyVerifiedRegistrationTx(client, {
      companyId: sess.company_id,
      payload,
      registrationSource: 'GROUP_CHECKIN',
      expectedNoticeVersion: sess.privacy_notice_version,
      auditAction: 'GROUP_CHECKIN_VERIFIED_REGISTERED',
      auditContext
    });

    const claimRes = await recordBillQrClaimTx(client, {
      sess,
      invoice,
      netPaise,
      fullName: regRes.fullName,
      phoneE164: regRes.phoneE164,
      existingCustomer: { id: regRes.customerId, is_active: true },
      loyaltyConsent: regRes.loyaltyConsent,
      whatsappConsent: regRes.whatsappConsent,
      auditContext
    });

    await client.query('COMMIT');

    const snapshot = await getCustomerPortalLoyaltySnapshot(sess.company_id, regRes.customerId, dbPool).catch(() => null);
    return {
      accepted: claimRes.accepted,
      status: claimRes.status,
      message: claimRes.message,
      sessionToken: regRes.sessionToken,
      csrfToken: regRes.csrfToken,
      customer: regRes.customer,
      ...(snapshot ? { loyalty: snapshot } : {})
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Evaluates and applies group streak progression for an approved GROUP_PARTICIPANT
 * inside a SAVEPOINT so transient loyalty failures never roll back staff approval.
 */
async function processParticipantStreakWithSavepointTx(client, {
  companyId,
  invoiceId,
  customerId,
  participantId,
  businessDate,
  settledAt,
  guestStreakEligibleSnapshot,
  minQualifyingBillSnapshot,
  netPaise,
  userId
}) {
  if (!guestStreakEligibleSnapshot) {
    await client.query(
      `UPDATE invoice_customer_participants
       SET is_streak_eligible = FALSE, eligibility_status = 'INELIGIBLE', loyalty_processing_status = 'NOT_APPLICABLE',
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2`,
      [participantId, companyId]
    );
    return { streakEligible: false, reason: 'GUEST_STREAK_DISABLED' };
  }

  if (netPaise < toPaise(minQualifyingBillSnapshot)) {
    await client.query(
      `UPDATE invoice_customer_participants
       SET is_streak_eligible = FALSE, eligibility_status = 'INELIGIBLE', loyalty_processing_status = 'NOT_APPLICABLE',
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2`,
      [participantId, companyId]
    );
    return { streakEligible: false, reason: 'BELOW_MIN_BILL' };
  }

  // Resolve loyalty version at original invoice settlement time
  const activeVersion = await resolveActiveStreakVersionTx(client, companyId, settledAt || null);
  const allowQrExtension = Boolean(activeVersion?.rule_metadata?.allowQrCheckinExtension);

  if (!activeVersion || !allowQrExtension) {
    await client.query(
      `UPDATE invoice_customer_participants
       SET is_streak_eligible = FALSE, eligibility_status = 'INELIGIBLE', loyalty_processing_status = 'NOT_APPLICABLE',
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2`,
      [participantId, companyId]
    );
    return { streakEligible: false, reason: !activeVersion ? 'LOYALTY_STREAK_INACTIVE' : 'QR_EXTENSION_DISABLED_IN_PROGRAM' };
  }

  await client.query(
    `UPDATE invoice_customer_participants
     SET is_streak_eligible = TRUE,
         eligibility_status = 'ELIGIBLE',
         settlement_business_date = $3::date,
         program_id = $4,
         program_version_id = $5,
         loyalty_processing_status = 'PENDING',
         updated_at = clock_timestamp()
     WHERE id = $1 AND company_id = $2`,
    [participantId, companyId, businessDate, activeVersion.program_id, activeVersion.id]
  );

  await client.query('SAVEPOINT sp_group_streak');
  try {
    const streakRes = await recordGroupStreakForParticipantTx(client, {
      companyId,
      invoiceId,
      customerId,
      businessDate,
      forcedVersionId: activeVersion.id,
      userId
    });
    await client.query('RELEASE SAVEPOINT sp_group_streak');
    await client.query(
      `UPDATE invoice_customer_participants
       SET loyalty_processing_status = 'COMPLETED',
           loyalty_last_error = NULL,
           loyalty_next_retry_at = NULL,
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2`,
      [participantId, companyId]
    );
    return { streakEligible: true, streakResult: streakRes };
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT sp_group_streak').catch(() => {});
    await client.query(
      `UPDATE invoice_customer_participants
       SET loyalty_processing_status = 'FAILED_RETRYABLE',
           loyalty_attempt_count = loyalty_attempt_count + 1,
           loyalty_next_retry_at = clock_timestamp() + interval '5 minutes',
           loyalty_last_error = $3,
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2`,
      [participantId, companyId, String(err.message || 'Group streak processing failed').slice(0, 500)]
    );
    logger.warn('Group check-in streak processing deferred for durable recovery', {
      companyId,
      invoiceId,
      participantId,
      error: err.message
    });
    return { streakEligible: true, deferredRecovery: true };
  }
}

/**
 * Authoritative transactional claim approval shared by BOTH manual cashier review
 * (`approveGroupCheckinClaim`) and AUTOMATIC_APPROVAL mode inside `submitPublicGroupCheckinClaim`.
 * Never marks customer phone VERIFIED from a bill OTP and never auto-grants WhatsApp promotional consent.
 */
async function approveParticipantClaimTx(client, {
  companyId,
  userId,
  sess,
  invoice,
  netPaise,
  claim,
  approvalMode = 'MANUAL_APPROVAL',
  auditContext = {}
}) {
  await syncPrimaryParticipantTx(client, {
    companyId,
    invoiceId: sess.invoice_id,
    customerId: invoice.customer_id,
    businessDate: invoice.business_date,
    userId
  });

  const approvedCount = await countApprovedParticipantsTx(client, companyId, sess.invoice_id);
  const maxParticipantsCap = Math.max(
    Number(sess.max_participants_snapshot),
    (invoice.customer_id ? 1 : 0) + Number(sess.max_additional_guests_snapshot || 0)
  );
  if (approvedCount >= maxParticipantsCap) {
    throw new GroupCheckinError('Maximum participant capacity for this bill has been reached.', 'CAPACITY_EXCEEDED', 409);
  }

  let customerId = claim.existing_customer_id;
  let custRow = null;
  if (!customerId) {
    const byPhone = await client.query(
      `SELECT * FROM customers WHERE company_id = $1 AND phone_e164 = $2 FOR UPDATE`,
      [companyId, claim.phone_e164]
    );
    custRow = byPhone.rows[0] || null;
    customerId = custRow?.id || null;
  } else {
    const byId = await client.query(
      `SELECT * FROM customers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [customerId, companyId]
    );
    custRow = byId.rows[0] || null;
  }

  if (custRow) {
    if (!custRow.is_active) {
      throw new GroupCheckinError('Cannot approve claim for an inactive customer.', 'CUSTOMER_INACTIVE', 409);
    }
  } else {
    if (!sess.allow_new_registration_snapshot) {
      throw new GroupCheckinError('New customer registration through group check-in is disabled.', 'NEW_REGISTRATION_DISABLED', 403);
    }
    const newCust = await client.query(
      `INSERT INTO customers (
         company_id, full_name, phone_e164, registration_source,
         is_active, loyalty_consent, whatsapp_consent,
         phone_verification_status, phone_verified_at, phone_verification_method,
         created_by, updated_by
       ) VALUES (
         $1, $2, $3, 'GROUP_CHECKIN',
         TRUE, $4, $5,
         'UNVERIFIED', NULL, NULL,
         $6, $6
       ) RETURNING *`,
      [companyId, claim.submitted_name, claim.phone_e164, claim.loyalty_consent, claim.whatsapp_consent, userId || null]
    );
    custRow = newCust.rows[0];
    customerId = custRow.id;

    await client.query(
      `INSERT INTO customer_consents (
         company_id, customer_id, consent_type, is_granted, collection_source,
         consent_notice_version, registration_source, granted_at, withdrawn_at, recorded_by
       ) VALUES
         ($1, $2, 'LOYALTY', $3, 'GROUP_CHECKIN', $5, 'GROUP_CHECKIN', CASE WHEN $3 THEN clock_timestamp() ELSE NULL END, CASE WHEN $3 THEN NULL ELSE clock_timestamp() END, $6),
         ($1, $2, 'WHATSAPP_PROMOTIONAL', $4, 'GROUP_CHECKIN', $5, 'GROUP_CHECKIN', CASE WHEN $4 THEN clock_timestamp() ELSE NULL END, CASE WHEN $4 THEN NULL ELSE clock_timestamp() END, $6)`,
      [companyId, customerId, claim.loyalty_consent, claim.whatsapp_consent, claim.consent_notice_version, userId || null]
    );

    await enqueueWhatsappAutomationEventTx(client, {
      companyId,
      customerId,
      eventType: 'CUSTOMER_WELCOME',
      sourceEventRef: 'GROUP_CHECKIN',
      sourceEntityId: customerId,
      idempotencyKey: `WELCOME:${customerId}`
    });
  }

  const dupPart = await client.query(
    `SELECT id FROM invoice_customer_participants
     WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3 AND approval_status = 'APPROVED'
     LIMIT 1`,
    [companyId, sess.invoice_id, customerId]
  );
  if (dupPart.rows.length > 0) {
    throw new GroupCheckinError('This customer is already an approved participant on this invoice.', 'DUPLICATE_PARTICIPANT', 409);
  }

  const partIns = await client.query(
    `INSERT INTO invoice_customer_participants (
       company_id, invoice_id, customer_id, session_id, claim_id,
       participant_role, submission_source, approval_status,
       submitted_at, approved_at, approved_by, settlement_business_date
     ) VALUES (
       $1, $2, $3, $4, $5,
       'GROUP_PARTICIPANT', 'BILL_QR', 'APPROVED',
       $6, clock_timestamp(), $7, $8::date
     ) RETURNING *`,
    [companyId, sess.invoice_id, customerId, sess.id, claim.id, claim.submitted_at, userId || null, invoice.business_date]
  );

  await client.query(
    `UPDATE invoice_group_checkin_claims
     SET status = 'APPROVED', existing_customer_id = $1, reviewed_at = clock_timestamp(), reviewed_by = $2
     WHERE id = $3 AND company_id = $4`,
    [customerId, userId || null, claim.id, companyId]
  );

  const streakOutcome = await processParticipantStreakWithSavepointTx(client, {
    companyId,
    invoiceId: sess.invoice_id,
    customerId,
    participantId: partIns.rows[0].id,
    businessDate: invoice.business_date,
    settledAt: invoice.settled_at || invoice.created_at,
    guestStreakEligibleSnapshot: sess.guest_streak_eligible_snapshot,
    minQualifyingBillSnapshot: sess.min_qualifying_bill_snapshot,
    netPaise,
    userId
  });

  await recordAuditEventTx(client, {
    companyId,
    userId: userId || null,
    action: approvalMode === 'AUTOMATIC_APPROVAL' ? 'GROUP_CHECKIN_CLAIM_AUTO_APPROVED' : 'GROUP_CHECKIN_CLAIM_APPROVED',
    entityType: 'INVOICE_CUSTOMER_PARTICIPANT',
    entityId: partIns.rows[0].id,
    newValues: {
      invoice_id: sess.invoice_id,
      customer_id: customerId,
      claim_id: claim.id,
      approval_mode: approvalMode,
      streak_outcome: streakOutcome
    },
    ipAddress: auditContext.ipAddress || null,
    userAgent: auditContext.userAgent || null
  });

  return {
    participant_id: partIns.rows[0].id,
    customer_id: customerId,
    invoice_id: sess.invoice_id,
    approval_status: 'APPROVED',
    ...streakOutcome
  };
}

/**
 * Staff approval of a PENDING public group check-in claim.
 * Enforces lock ordering (invoice -> session -> claim -> customer) and capacity.
 * Continues working even after OTP session exhaustion so pending claims can still be reviewed.
 */
async function approveGroupCheckinClaim(companyId, userId, claimId, dbPool = pool, auditContext = {}) {
  const validClaimId = validateUuid(claimId, 'Claim ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const claimLookup = await client.query(
      `SELECT id, invoice_id, session_id FROM invoice_group_checkin_claims
       WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [validClaimId, companyId]
    );
    if (claimLookup.rows.length === 0) {
      throw new GroupCheckinError('Group check-in claim not found.', 'CLAIM_NOT_FOUND', 404);
    }

    // Lock invoice first, then session, then claim
    const { invoice, netPaise, isSettledValid } = await computeInvoiceNetQualifyingAmountTx(client, companyId, claimLookup.rows[0].invoice_id);
    if (!isSettledValid) {
      throw new GroupCheckinError('Invoice is no longer eligible for group participation.', 'INVOICE_NOT_ELIGIBLE', 400);
    }

    const sessRes = await client.query(
      `SELECT * FROM invoice_group_checkin_sessions
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [claimLookup.rows[0].session_id, companyId]
    );
    const sess = sessRes.rows[0];
    if (!sess) {
      throw new GroupCheckinError('Group check-in session not found.', 'SESSION_NOT_FOUND', 404);
    }

    const claimRes = await client.query(
      `SELECT * FROM invoice_group_checkin_claims
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [validClaimId, companyId]
    );
    const claim = claimRes.rows[0];
    if (claim.status !== 'PENDING') {
      throw new GroupCheckinError(`Claim has already been ${claim.status.toLowerCase()}.`, 'CLAIM_ALREADY_PROCESSED', 409);
    }

    const outcome = await approveParticipantClaimTx(client, {
      companyId,
      userId,
      sess,
      invoice,
      netPaise,
      claim,
      approvalMode: 'MANUAL_APPROVAL',
      auditContext
    });

    await client.query('COMMIT');
    return outcome;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function rejectGroupCheckinClaim(companyId, userId, claimId, reason = null, dbPool = pool, auditContext = {}) {
  const validClaimId = validateUuid(claimId, 'Claim ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const claimRes = await client.query(
      `SELECT * FROM invoice_group_checkin_claims WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validClaimId, companyId]
    );
    if (claimRes.rows.length === 0) {
      throw new GroupCheckinError('Group check-in claim not found.', 'CLAIM_NOT_FOUND', 404);
    }
    if (claimRes.rows[0].status !== 'PENDING') {
      throw new GroupCheckinError('Claim has already been processed.', 'CLAIM_ALREADY_PROCESSED', 409);
    }

    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : 'Rejected by cashier';
    const upd = await client.query(
      `UPDATE invoice_group_checkin_claims
       SET status = 'REJECTED', reviewed_at = clock_timestamp(), reviewed_by = $1, rejection_reason = $2
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [userId, cleanReason, validClaimId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'GROUP_CHECKIN_CLAIM_REJECTED',
      entityType: 'GROUP_CHECKIN_CLAIM',
      entityId: validClaimId,
      newValues: { invoice_id: upd.rows[0].invoice_id, reason: cleanReason },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    return { id: upd.rows[0].id, status: 'REJECTED' };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cashier-assisted manual addition of an existing (or new, when permitted) participant to a settled invoice.
 */
async function addManualGroupParticipant(companyId, userId, invoiceId, payload = {}, dbPool = pool, auditContext = {}) {
  const validInvoiceId = validateUuid(invoiceId, 'Invoice ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const settings = await getOrInitGroupSettingsTx(client, companyId);
    if (!settings.group_checkin_enabled) {
      throw new GroupCheckinError('Group check-in is currently disabled.', 'GROUP_CHECKIN_DISABLED', 403);
    }
    if (!settings.allow_cashier_manual_add) {
      throw new GroupCheckinError('Cashier-assisted participant addition is disabled.', 'MANUAL_ADD_DISABLED', 403);
    }

    const { invoice, netPaise, isSettledValid } = await computeInvoiceNetQualifyingAmountTx(client, companyId, validInvoiceId);
    if (!isSettledValid) {
      throw new GroupCheckinError('Invoice is not eligible for group participation.', 'INVOICE_NOT_ELIGIBLE', 400);
    }
    if (netPaise < toPaise(settings.min_qualifying_bill_amount)) {
      throw new GroupCheckinError('Invoice is below minimum qualifying bill amount.', 'BELOW_MIN_QUALIFYING_BILL', 400);
    }

    await syncPrimaryParticipantTx(client, {
      companyId,
      invoiceId: validInvoiceId,
      customerId: invoice.customer_id,
      businessDate: invoice.business_date,
      userId
    });

    // Lock active session if one exists to prevent concurrent capacity races
    const sessRes = await client.query(
      `SELECT * FROM invoice_group_checkin_sessions
       WHERE company_id = $1 AND invoice_id = $2
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [companyId, validInvoiceId]
    );
    const session = sessRes.rows[0] || null;
    const usage = await countInvoiceGroupUsageTx(client, companyId, validInvoiceId, Boolean(invoice.customer_id));
    const maxCap = session ? Number(session.max_participants_snapshot) : Number(settings.max_participants_per_invoice);
    const maxAdditional = session && session.max_additional_guests_snapshot !== null && session.max_additional_guests_snapshot !== undefined
      ? Number(session.max_additional_guests_snapshot)
      : Math.max(1, maxCap - usage.primaryCount);
    const effectiveCommitted = session?.otp_required
      ? (usage.approvedGuestCount + usage.pendingClaimsCount)
      : (usage.approvedGuestCount + usage.pendingOtpClaimsCount);

    if (effectiveCommitted >= maxAdditional) {
      throw new GroupCheckinError('Maximum participant capacity (approved + pending OTP claims) for this bill has been reached.', 'CAPACITY_EXCEEDED', 409);
    }

    let custRow = null;
    if (payload.customerId || payload.customer_id) {
      const validCustId = validateUuid(payload.customerId || payload.customer_id, 'Customer ID');
      const cRes = await client.query(
        `SELECT * FROM customers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [validCustId, companyId]
      );
      if (cRes.rows.length === 0) {
        throw new GroupCheckinError('Customer not found.', 'CUSTOMER_NOT_FOUND', 404);
      }
      custRow = cRes.rows[0];
    } else {
      const phoneCheck = normalizePhoneNumber(payload.phone ?? payload.mobile);
      if (!phoneCheck.valid) {
        throw new GroupCheckinError(phoneCheck.error, 'INVALID_PHONE', 400);
      }
      const cRes = await client.query(
        `SELECT * FROM customers WHERE company_id = $1 AND phone_e164 = $2 FOR UPDATE`,
        [companyId, phoneCheck.normalized]
      );
      if (cRes.rows.length > 0) {
        custRow = cRes.rows[0];
      } else {
        if (!settings.allow_new_customer_registration) {
          throw new GroupCheckinError('New customer registration is disabled.', 'NEW_REGISTRATION_DISABLED', 403);
        }
        const fullName = typeof (payload.fullName ?? payload.full_name ?? payload.name) === 'string'
          ? (payload.fullName ?? payload.full_name ?? payload.name).trim()
          : '';
        if (fullName.length < 2 || fullName.length > 150) {
          throw new GroupCheckinError('Full name must be between 2 and 150 characters.', 'INVALID_CUSTOMER_NAME', 400);
        }
        const loyaltyConsent = (payload.loyaltyConsent ?? payload.loyalty_consent) === true;
        const whatsappConsent = (payload.whatsappConsent ?? payload.whatsapp_consent) === true;
        const insCust = await client.query(
          `INSERT INTO customers (
             company_id, full_name, phone_e164, registration_source,
             is_active, loyalty_consent, whatsapp_consent,
             phone_verification_status, created_by, updated_by
           ) VALUES ($1, $2, $3, 'CASHIER', TRUE, $4, $5, 'UNVERIFIED', $6, $6)
           RETURNING *`,
          [companyId, fullName, phoneCheck.normalized, loyaltyConsent, whatsappConsent, userId]
        );
        custRow = insCust.rows[0];
        await enqueueWhatsappAutomationEventTx(client, {
          companyId,
          customerId: custRow.id,
          eventType: 'CUSTOMER_WELCOME',
          sourceEventRef: 'CASHIER',
          sourceEntityId: custRow.id,
          idempotencyKey: `WELCOME:${custRow.id}`
        });
      }
    }

    if (!custRow.is_active) {
      throw new GroupCheckinError('Cannot add an inactive customer.', 'CUSTOMER_INACTIVE', 409);
    }

    const dupCheck = await client.query(
      `SELECT id FROM invoice_customer_participants
       WHERE company_id = $1 AND invoice_id = $2 AND customer_id = $3 AND approval_status = 'APPROVED'
       LIMIT 1`,
      [companyId, validInvoiceId, custRow.id]
    );
    if (dupCheck.rows.length > 0) {
      throw new GroupCheckinError('Customer is already participating on this invoice.', 'DUPLICATE_PARTICIPANT', 409);
    }

    const partIns = await client.query(
      `INSERT INTO invoice_customer_participants (
         company_id, invoice_id, customer_id, session_id,
         participant_role, submission_source, approval_status,
         approved_at, approved_by, settlement_business_date
       ) VALUES (
         $1, $2, $3, $4,
         'GROUP_PARTICIPANT', 'CASHIER_MANUAL', 'APPROVED',
         clock_timestamp(), $5, $6::date
       ) RETURNING *`,
      [companyId, validInvoiceId, custRow.id, session ? session.id : null, userId, invoice.business_date]
    );

    const streakOutcome = await processParticipantStreakWithSavepointTx(client, {
      companyId,
      invoiceId: validInvoiceId,
      customerId: custRow.id,
      participantId: partIns.rows[0].id,
      businessDate: invoice.business_date,
      settledAt: invoice.settled_at || invoice.created_at,
      guestStreakEligibleSnapshot: session ? session.guest_streak_eligible_snapshot : settings.guest_streak_eligible,
      minQualifyingBillSnapshot: session ? session.min_qualifying_bill_snapshot : settings.min_qualifying_bill_amount,
      netPaise,
      userId
    });

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'GROUP_CHECKIN_MANUAL_PARTICIPANT_ADDED',
      entityType: 'INVOICE_CUSTOMER_PARTICIPANT',
      entityId: partIns.rows[0].id,
      newValues: { invoice_id: validInvoiceId, customer_id: custRow.id, streak_outcome: streakOutcome },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    // Keep open OTP session synchronized with manual additions on the same invoice:
    // if manual add exhausts remaining guest slots, close & exhaust any active OTP session immediately.
    if (session && session.status === 'OPEN') {
      const remainingAfter = maxAdditional - (usage.approvedGuestCount + usage.pendingClaimsCount + 1);
      if (remainingAfter <= 0) {
        await client.query(
          `UPDATE invoice_group_checkin_sessions
           SET status = 'CLOSED',
               closed_at = COALESCE(closed_at, clock_timestamp()),
               otp_exhausted_at = CASE WHEN otp_required THEN COALESCE(otp_exhausted_at, clock_timestamp()) ELSE otp_exhausted_at END,
               updated_at = clock_timestamp()
           WHERE id = $1 AND company_id = $2`,
          [session.id, companyId]
        );
      } else if (session.otp_required && session.otp_max_redemptions !== null) {
        const cappedMax = Math.min(Number(session.otp_max_redemptions), Number(session.otp_redemptions_count || 0) + remainingAfter);
        await client.query(
          `UPDATE invoice_group_checkin_sessions
           SET otp_max_redemptions = $1, updated_at = clock_timestamp()
           WHERE id = $2 AND company_id = $3`,
          [cappedMax, session.id, companyId]
        );
      }
    }

    await client.query('COMMIT');
    return {
      participant_id: partIns.rows[0].id,
      customer_id: custRow.id,
      invoice_id: validInvoiceId,
      approval_status: 'APPROVED',
      ...streakOutcome
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listAdminGroupCheckinSessions(companyId, query = {}, dbPool = pool) {
  const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
  const sessRes = await dbPool.query(
    `SELECT s.*, i.invoice_number, i.grand_total,
            COUNT(p.id) FILTER (WHERE p.approval_status = 'APPROVED')::int AS approved_count,
            COUNT(c.id) FILTER (WHERE c.status = 'PENDING')::int AS pending_count
     FROM invoice_group_checkin_sessions s
     JOIN invoices i ON i.id = s.invoice_id AND i.company_id = s.company_id
     LEFT JOIN invoice_customer_participants p ON p.invoice_id = s.invoice_id AND p.company_id = s.company_id
     LEFT JOIN invoice_group_checkin_claims c ON c.session_id = s.id AND c.company_id = s.company_id
     WHERE s.company_id = $1
     GROUP BY s.id, i.invoice_number, i.grand_total
     ORDER BY s.created_at DESC
     LIMIT $2`,
    [companyId, limit]
  );

  const failedRes = await dbPool.query(
    `SELECT p.id, p.invoice_id, i.invoice_number, p.customer_id, c.full_name,
            p.loyalty_processing_status, p.loyalty_attempt_count, p.loyalty_last_error, p.updated_at
     FROM invoice_customer_participants p
     JOIN invoices i ON i.id = p.invoice_id AND i.company_id = p.company_id
     JOIN customers c ON c.id = p.customer_id AND c.company_id = p.company_id
     WHERE p.company_id = $1
       AND p.loyalty_processing_status IN ('PENDING', 'FAILED_RETRYABLE', 'FAILED_PERMANENT')
     ORDER BY p.updated_at DESC
     LIMIT 30`,
    [companyId]
  );

  const pendingClaimsRes = await dbPool.query(
    `SELECT c.id, c.session_id, c.invoice_id, i.invoice_number, i.grand_total,
            c.submitted_name, c.phone_e164, c.existing_customer_id,
            c.loyalty_consent, c.whatsapp_consent, c.otp_verified, c.submitted_at,
            s.status AS session_status, s.expires_at
     FROM invoice_group_checkin_claims c
     JOIN invoice_group_checkin_sessions s ON s.id = c.session_id AND s.company_id = c.company_id
     JOIN invoices i ON i.id = c.invoice_id AND i.company_id = c.company_id
     WHERE c.company_id = $1
       AND c.status = 'PENDING'
       AND COALESCE(i.is_deleted, FALSE) = FALSE
       AND i.payment_status = 'PAID'
     ORDER BY c.submitted_at DESC
     LIMIT 50`,
    [companyId]
  );

  return {
    items: sessRes.rows.map((r) => ({
      ...mapSessionRow(r),
      invoice_number: r.invoice_number,
      grand_total: fromPaise(toPaise(r.grand_total)),
      approved_count: Number(r.approved_count || 0),
      pending_count: Number(r.pending_count || 0)
    })),
    pending_claims: pendingClaimsRes.rows.map((c) => ({
      id: c.id,
      session_id: c.session_id,
      invoice_id: c.invoice_id,
      invoice_number: c.invoice_number,
      grand_total: fromPaise(toPaise(c.grand_total)),
      submitted_name: c.submitted_name,
      masked_phone: maskPhoneForStaff(c.phone_e164),
      is_existing_customer: Boolean(c.existing_customer_id),
      loyalty_consent: Boolean(c.loyalty_consent),
      whatsapp_consent: Boolean(c.whatsapp_consent),
      otp_verified: Boolean(c.otp_verified),
      submitted_at: c.submitted_at,
      session_status: c.session_status,
      expires_at: c.expires_at
    })),
    failed_recoveries: failedRes.rows
  };
}

/**
 * Durable recovery processor for group check-in participant streak progression.
 * Enforces consistent lock ordering (invoice -> participant -> customer) and rechecks
 * invoice validity, net qualifying bill amount, and participant eligibility before granting streak credit.
 */
async function processPendingGroupCheckinRecoveries(companyId = null, dbPool = pool, { ignoreBackoff = true } = {}) {
  const client = await dbPool.connect();
  const processed = [];
  try {
    await client.query('BEGIN');
    const params = [];
    let compFilter = '';
    if (companyId) {
      params.push(companyId);
      compFilter = `AND p.company_id = $${params.length}`;
    }
    const backoffClause = ignoreBackoff ? '' : `AND (p.loyalty_next_retry_at IS NULL OR p.loyalty_next_retry_at <= clock_timestamp())`;

    const dueIdsRes = await client.query(
      `SELECT p.id, p.company_id, p.invoice_id
       FROM invoice_customer_participants p
       WHERE p.participant_role = 'GROUP_PARTICIPANT'
         AND p.approval_status = 'APPROVED'
         AND p.is_streak_eligible = TRUE
         AND p.eligibility_status = 'ELIGIBLE'
         AND p.loyalty_processing_status IN ('PENDING', 'FAILED_RETRYABLE')
         ${compFilter}
         ${backoffClause}
       ORDER BY p.updated_at ASC
       LIMIT 25`,
      params
    );

    for (const candidate of dueIdsRes.rows) {
      await client.query('SAVEPOINT sp_grp_rec');
      try {
        // 1. Lock invoice first (matches approveGroupCheckinClaim & reconcileStreakForInvoiceTx lock order)
        const { netPaise, isSettledValid } = await computeInvoiceNetQualifyingAmountTx(
          client,
          candidate.company_id,
          candidate.invoice_id
        );

        // 2. Lock participant row with SKIP LOCKED
        const partRes = await client.query(
          `SELECT p.*, p.settlement_business_date::text AS settlement_business_date_str,
                  s.min_qualifying_bill_snapshot, gs.min_qualifying_bill_amount
           FROM invoice_customer_participants p
           LEFT JOIN invoice_group_checkin_sessions s ON s.id = p.session_id AND s.company_id = p.company_id
           LEFT JOIN group_checkin_settings gs ON gs.company_id = p.company_id
           WHERE p.id = $1
             AND p.company_id = $2
             AND p.approval_status = 'APPROVED'
             AND p.is_streak_eligible = TRUE
             AND p.eligibility_status = 'ELIGIBLE'
             AND p.loyalty_processing_status IN ('PENDING', 'FAILED_RETRYABLE')
           FOR UPDATE OF p SKIP LOCKED`,
          [candidate.id, candidate.company_id]
        );
        if (partRes.rows.length === 0) {
          await client.query('RELEASE SAVEPOINT sp_grp_rec');
          continue;
        }
        const row = partRes.rows[0];
        const minBillPaise = toPaise(row.min_qualifying_bill_snapshot ?? row.min_qualifying_bill_amount ?? 0);

        // 3. Recheck invoice validity & threshold before granting streak credit
        if (!isSettledValid || netPaise < minBillPaise) {
          await client.query(
            `UPDATE invoice_customer_participants
             SET eligibility_status = 'REVOKED',
                 loyalty_processing_status = 'NOT_APPLICABLE',
                 revoked_at = COALESCE(revoked_at, clock_timestamp()),
                 revoked_reason = 'INVOICE_INELIGIBLE_AT_RECOVERY',
                 updated_at = clock_timestamp()
             WHERE id = $1`,
            [row.id]
          );
          await client.query('RELEASE SAVEPOINT sp_grp_rec');
          processed.push({ id: row.id, status: 'SKIPPED_INELIGIBLE' });
          continue;
        }

        const streakRes = await recordGroupStreakForParticipantTx(client, {
          companyId: row.company_id,
          invoiceId: row.invoice_id,
          customerId: row.customer_id,
          businessDate: row.settlement_business_date_str,
          forcedVersionId: row.program_version_id,
          userId: null
        });
        await client.query('RELEASE SAVEPOINT sp_grp_rec');
        await client.query(
          `UPDATE invoice_customer_participants
           SET loyalty_processing_status = $2, loyalty_last_error = NULL, loyalty_next_retry_at = NULL, updated_at = clock_timestamp()
           WHERE id = $1`,
          [row.id, streakRes ? 'COMPLETED' : 'NOT_APPLICABLE']
        );
        processed.push({ id: row.id, status: streakRes ? 'COMPLETED' : 'SKIPPED_INELIGIBLE' });
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT sp_grp_rec').catch(() => {});
        const nextAttempts = Number((await client.query(`SELECT loyalty_attempt_count FROM invoice_customer_participants WHERE id = $1`, [candidate.id])).rows[0]?.loyalty_attempt_count || 0) + 1;
        const nextStatus = nextAttempts >= 5 ? 'FAILED_PERMANENT' : 'FAILED_RETRYABLE';
        await client.query(
          `UPDATE invoice_customer_participants
           SET loyalty_processing_status = $2,
               loyalty_attempt_count = $3,
               loyalty_next_retry_at = clock_timestamp() + interval '5 minutes',
               loyalty_last_error = $4,
               updated_at = clock_timestamp()
           WHERE id = $1`,
          [candidate.id, nextStatus, nextAttempts, String(err.message || 'Recovery failed').slice(0, 500)]
        );
        processed.push({ id: candidate.id, status: nextStatus, error: err.message });
      }
    }

    await client.query('COMMIT');
    return processed;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function retryGroupCheckinParticipantLoyalty(companyId, userId, participantId, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(participantId, 'Participant ID');
  await dbPool.query(
    `UPDATE invoice_customer_participants
     SET loyalty_processing_status = 'FAILED_RETRYABLE', loyalty_next_retry_at = NULL
     WHERE id = $1 AND company_id = $2 AND loyalty_processing_status IN ('FAILED_RETRYABLE', 'FAILED_PERMANENT', 'PENDING')`,
    [validId, companyId]
  );
  const results = await processPendingGroupCheckinRecoveries(companyId, dbPool, { ignoreBackoff: true });
  return { retried: results.length, results };
}

module.exports = {
  GroupCheckinError,
  NEUTRAL_CLAIM_MESSAGE,
  encryptEphemeralReceiptOtp,
  decryptEphemeralReceiptOtp,
  getGroupCheckinSettings,
  getGroupCheckinSettingsIfConfigured,
  updateGroupCheckinSettings,
  computeInvoiceNetQualifyingAmountTx,
  countInvoiceGroupUsageTx,
  createOrGetGroupCheckinSession,
  rotateGroupCheckinSessionToken,
  closeGroupCheckinSession,
  generateGroupCheckinQrAssets,
  getInvoiceGroupCheckinDetails,
  getPublicGroupCheckinConfig,
  submitPublicGroupCheckinClaim,
  getBillQrAuthenticatedSessionSummary,
  submitAuthenticatedBillQrClaim,
  requestBillQrMobileOtp,
  verifyBillQrMobileOtp,
  completeBillQrVerifiedRegistrationAndClaim,
  approveGroupCheckinClaim,
  rejectGroupCheckinClaim,
  addManualGroupParticipant,
  listAdminGroupCheckinSessions,
  processPendingGroupCheckinRecoveries,
  retryGroupCheckinParticipantLoyalty
};
