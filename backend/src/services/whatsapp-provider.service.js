/**
 * HealthyCafe Cloud POS — Meta WhatsApp Cloud API & Mock Provider Service (Feature 14)
 *
 * Verified Meta Cloud API Contract:
 * - Endpoint: POST https://graph.facebook.com/{WHATSAPP_GRAPH_API_VERSION}/{WHATSAPP_PHONE_NUMBER_ID}/messages
 * - Headers: Authorization: Bearer {WHATSAPP_ACCESS_TOKEN}, Content-Type: application/json
 * - Webhook Signature: X-Hub-Signature-256: sha256=<HMAC-SHA256(rawBody, WHATSAPP_APP_SECRET)>
 * - Error Codes: 130429 (rate limit / transient), 131050 (user stopped marketing / opt-out), 132000 (param mismatch / permanent)
 *
 * Security invariants:
 * - Production NEVER falls back to mock provider.
 * - Never logs access tokens, app secrets, webhook verify tokens, or full recipient numbers.
 */

const crypto = require('crypto');

class WhatsAppProviderError extends Error {
  constructor(message, code = 'WHATSAPP_PROVIDER_ERROR', statusCode = 503) {
    super(message);
    this.name = 'WhatsAppProviderError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const mockSentMessages = [];
const MAX_MOCK_MESSAGES = 200;
let customTestProvider = null;
let customTemplateVerifier = null;

const SUPPORTED_GRAPH_API_VERSIONS = new Set(['v21.0', 'v22.0', 'v23.0', 'v24.0', 'v25.0', 'v26.0', 'v27.0']);

function isSupportedGraphApiVersion(ver) {
  return SUPPORTED_GRAPH_API_VERSIONS.has(String(ver || '').trim());
}

function isProductionEnv() {
  return process.env.NODE_ENV === 'production';
}

function getProviderMode() {
  const configured = String(process.env.WHATSAPP_PROVIDER || '').trim().toLowerCase();
  if (isProductionEnv()) {
    return configured === 'meta' ? 'META_CLOUD_API' : 'UNCONFIGURED';
  }
  if (configured === 'meta') return 'META_CLOUD_API';
  if (configured === 'mock' || process.env.NODE_ENV === 'test') return 'MOCK';
  return 'UNCONFIGURED';
}

function getWhatsAppProviderReadiness() {
  const mode = getProviderMode();
  const graphApiVersion = String(process.env.WHATSAPP_GRAPH_API_VERSION || 'v22.0').trim();

  if (mode === 'MOCK') {
    if (isProductionEnv()) {
      return { ready: false, mode: 'PROHIBITED', graphApiVersion, hasWebhookSecret: false, hasVerifyToken: false };
    }
    return {
      ready: true,
      mode: 'ISOLATED_MOCK',
      graphApiVersion,
      hasWebhookSecret: Boolean((process.env.WHATSAPP_APP_SECRET || '').trim()),
      hasVerifyToken: Boolean((process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim())
    };
  }

  if (mode === 'META_CLOUD_API') {
    const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
    const wabaId = (process.env.WHATSAPP_WABA_ID || '').trim();
    const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
    const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
    const verifyToken = (process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();
    const versionSupported = isSupportedGraphApiVersion(graphApiVersion);
    const ready = Boolean(phoneNumberId && wabaId && accessToken && appSecret && verifyToken && versionSupported);
    return {
      ready,
      mode: ready ? 'META_CLOUD_API' : 'MISCONFIGURED',
      graphApiVersion,
      versionSupported,
      phoneNumberIdConfigured: Boolean(phoneNumberId),
      wabaIdConfigured: Boolean(wabaId),
      hasWebhookSecret: Boolean(appSecret),
      hasVerifyToken: Boolean(verifyToken)
    };
  }

  return {
    ready: false,
    mode: 'UNCONFIGURED',
    graphApiVersion,
    hasWebhookSecret: false,
    hasVerifyToken: false
  };
}

function setWhatsAppTestAdapter(fn) {
  if (isProductionEnv()) {
    throw new WhatsAppProviderError('Test WhatsApp adapter cannot be registered in production.', 'FORBIDDEN_IN_PRODUCTION', 403);
  }
  customTestProvider = typeof fn === 'function' ? fn : null;
}

function setWhatsAppTemplateVerifierForTest(fn) {
  if (isProductionEnv()) {
    throw new WhatsAppProviderError('Test WhatsApp template verifier cannot be registered in production.', 'FORBIDDEN_IN_PRODUCTION', 403);
  }
  customTemplateVerifier = typeof fn === 'function' ? fn : null;
}

function getMockWhatsAppSendsForTest() {
  if (process.env.NODE_ENV !== 'test') {
    throw new WhatsAppProviderError('Mock inspection restricted to test environment.', 'FORBIDDEN', 403);
  }
  return [...mockSentMessages];
}

function clearMockWhatsAppSendsForTest() {
  mockSentMessages.length = 0;
}

function verifyMetaWebhookSignature(rawBody, signatureHeader) {
  const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
  if (!appSecret || !Buffer.isBuffer(rawBody) || typeof signatureHeader !== 'string') {
    return false;
  }
  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith('sha256=')) {
    return false;
  }
  const providedHex = trimmed.slice(7);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }
  const expectedHex = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

function classifyMetaError(httpStatus, metaErr = {}, templateCategory = 'MARKETING') {
  const code = Number(metaErr?.code || 0);
  if (code === 130429 || httpStatus === 429) {
    return { outcome: 'RATE_LIMITED', safeErrorCode: `META_${code || 429}_RATE_LIMIT`, retryable: true };
  }
  if (code === 131049) {
    return { outcome: 'PERMANENT_FAILURE', safeErrorCode: 'META_131049_ENGAGEMENT_LIMIT', retryable: false, userOptOut: false };
  }
  if (code === 131050) {
    return {
      outcome: 'PERMANENT_FAILURE',
      safeErrorCode: 'META_131050_USER_OPT_OUT',
      retryable: false,
      userOptOut: templateCategory === 'MARKETING'
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return { outcome: 'PERMANENT_FAILURE', safeErrorCode: `META_${httpStatus}_AUTH_CONFIG`, retryable: false };
  }
  if (code === 132000 || code === 132001 || code === 131026 || (httpStatus >= 400 && httpStatus < 500)) {
    return { outcome: 'PERMANENT_FAILURE', safeErrorCode: `META_${code || httpStatus}_REJECTED`, retryable: false };
  }
  return { outcome: 'TRANSIENT_FAILURE', safeErrorCode: `META_${httpStatus || 'ERR'}_TRANSIENT`, retryable: true };
}

/**
 * Provider-independent template message send contract.
 */
async function sendTemplateMessage({
  companyId,
  recipient,
  templateName,
  languageCode = 'en_US',
  templateCategory = 'MARKETING',
  components = [],
  logicalMessageId,
  phoneNumberId = null,
  timeoutMs = 10000
}) {
  if (!companyId || !recipient || !templateName || !logicalMessageId) {
    return { outcome: 'PERMANENT_FAILURE', safeErrorCode: 'INVALID_SEND_ARGS', retryable: false };
  }

  if (!isProductionEnv() && customTestProvider) {
    return customTestProvider({ companyId, recipient, templateName, languageCode, components, logicalMessageId });
  }

  const mode = getProviderMode();
  if (mode === 'UNCONFIGURED' || (isProductionEnv() && mode === 'MOCK')) {
    throw new WhatsAppProviderError('WhatsApp Cloud API provider is not configured.', 'WHATSAPP_PROVIDER_UNAVAILABLE', 503);
  }

  if (mode === 'MOCK') {
    const providerMessageId = `wamid.mock_${crypto.randomBytes(10).toString('hex')}`;
    mockSentMessages.push({
      companyId,
      recipient,
      templateName,
      languageCode,
      components,
      logicalMessageId,
      providerMessageId,
      sentAt: new Date().toISOString()
    });
    if (mockSentMessages.length > MAX_MOCK_MESSAGES) mockSentMessages.shift();
    return {
      outcome: 'ACCEPTED',
      providerMessageId,
      safeErrorCode: null,
      retryable: false
    };
  }

  // Official Meta WhatsApp Cloud API HTTP request
  const graphVersion = String(process.env.WHATSAPP_GRAPH_API_VERSION || 'v22.0').trim();
  if (!isSupportedGraphApiVersion(graphVersion)) {
    throw new WhatsAppProviderError(`Unsupported WhatsApp Graph API version: ${graphVersion}`, 'META_UNSUPPORTED_GRAPH_VERSION', 503);
  }
  const targetPhoneNumberId = (phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!targetPhoneNumberId || !accessToken) {
    throw new WhatsAppProviderError('Meta Cloud API credentials missing.', 'WHATSAPP_PROVIDER_UNAVAILABLE', 503);
  }

  const endpoint = `https://graph.facebook.com/${encodeURIComponent(graphVersion)}/${encodeURIComponent(targetPhoneNumberId)}/messages`;
  const cleanRecipient = String(recipient).replace(/^\+/, '');
  const body = {
    messaging_product: 'whatsapp',
    to: cleanRecipient,
    type: 'template',
    ...(logicalMessageId ? { biz_opaque_callback_data: String(logicalMessageId).slice(0, 128) } : {}),
    template: {
      name: templateName,
      language: { code: languageCode || 'en_US' },
      ...(Array.isArray(components) && components.length > 0 ? { components } : {})
    }
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json?.messages?.[0]?.id) {
      return {
        outcome: 'ACCEPTED',
        providerMessageId: json.messages[0].id,
        safeErrorCode: null,
        retryable: false
      };
    }
    return classifyMetaError(res.status, json?.error || {}, templateCategory);
  } catch (err) {
    if (err?.name === 'AbortError') {
      return {
        outcome: 'AMBIGUOUS_TIMEOUT',
        safeErrorCode: 'META_NETWORK_TIMEOUT_AMBIGUOUS',
        retryable: false
      };
    }
    return {
      outcome: 'TRANSIENT_FAILURE',
      safeErrorCode: 'META_NETWORK_ERROR',
      retryable: true
    };
  } finally {
    clearTimeout(timer);
  }
}

function countBodyPlaceholders(text) {
  const matches = new Set();
  const re = /\{\{(\d+)\}\}/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    matches.add(Number(m[1]));
  }
  return matches.size;
}

/**
 * Verifies a Meta WhatsApp message template directly against the configured WABA
 * via GET /{graphVersion}/{WABA_ID}/message_templates in production, or isolated
 * mock verifier in non-production.
 */
async function verifyTemplateWithProvider({
  metaTemplateName,
  languageCode,
  expectedCategory = null,
  expectedParamCount = 0,
  expectedButtonLinkType = null,
  timeoutMs = 10000
}) {
  const mode = getProviderMode();
  if (mode === 'UNCONFIGURED') {
    throw new WhatsAppProviderError('WhatsApp provider is not configured.', 'WHATSAPP_PROVIDER_UNAVAILABLE', 503);
  }

  if (mode === 'MOCK') {
    if (isProductionEnv()) {
      throw new WhatsAppProviderError('Mock template verifier is prohibited in production.', 'FORBIDDEN_IN_PRODUCTION', 403);
    }
    if (customTemplateVerifier) {
      return customTemplateVerifier({ metaTemplateName, languageCode, expectedCategory, expectedParamCount, expectedButtonLinkType });
    }
    return {
      verificationSource: 'MOCK_VERIFIED',
      providerApprovalStatus: 'APPROVED',
      providerTemplateId: `mock_tpl_${metaTemplateName}_${languageCode}`,
      matchedCategory: expectedCategory || 'MARKETING',
      bodyParamCount: expectedParamCount,
      compatible: true,
      safeErrorCode: null
    };
  }

  const graphVersion = String(process.env.WHATSAPP_GRAPH_API_VERSION || 'v22.0').trim();
  if (!isSupportedGraphApiVersion(graphVersion)) {
    throw new WhatsAppProviderError(`Unsupported WhatsApp Graph API version: ${graphVersion}`, 'META_UNSUPPORTED_GRAPH_VERSION', 503);
  }
  const wabaId = (process.env.WHATSAPP_WABA_ID || '').trim();
  const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!wabaId || !accessToken) {
    throw new WhatsAppProviderError('Meta WABA credentials are missing.', 'WHATSAPP_PROVIDER_UNAVAILABLE', 503);
  }

  const url = `https://graph.facebook.com/${encodeURIComponent(graphVersion)}/${encodeURIComponent(wabaId)}/message_templates?name=${encodeURIComponent(metaTemplateName)}&language=${encodeURIComponent(languageCode)}&fields=id,name,language,status,category,components`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        verificationSource: 'ADMIN_DECLARED',
        providerApprovalStatus: 'UNVERIFIED',
        compatible: false,
        safeErrorCode: `META_SYNC_${res.status}_FAILED`
      };
    }
    const items = Array.isArray(json?.data) ? json.data : [];
    const exact = items.find((t) => String(t.name) === metaTemplateName && String(t.language) === languageCode);
    if (!exact) {
      return {
        verificationSource: 'META_API_VERIFIED',
        providerApprovalStatus: 'REJECTED',
        compatible: false,
        safeErrorCode: 'META_TEMPLATE_NOT_FOUND'
      };
    }
    const components = Array.isArray(exact.components) ? exact.components : [];
    const bodyComp = components.find((c) => c.type === 'BODY');
    const bodyCount = countBodyPlaceholders(bodyComp?.text || '');
    const hasUrlButtons = components.some((c) => c.type === 'BUTTONS' && Array.isArray(c.buttons) && c.buttons.some((b) => b.type === 'URL'));
    const categoryMatches = !expectedCategory || String(exact.category || '').toUpperCase() === String(expectedCategory).toUpperCase();
    const paramsMatch = bodyCount === Number(expectedParamCount || 0);
    const buttonMatch = !expectedButtonLinkType || hasUrlButtons;
    const compatible = categoryMatches && paramsMatch && buttonMatch;
    const status = String(exact.status || 'PENDING').toUpperCase();

    return {
      verificationSource: 'META_API_VERIFIED',
      providerApprovalStatus: ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED'].includes(status) ? status : 'UNVERIFIED',
      providerTemplateId: exact.id ? String(exact.id) : null,
      matchedCategory: String(exact.category || '').toUpperCase(),
      bodyParamCount: bodyCount,
      compatible,
      safeErrorCode: !compatible
        ? (!categoryMatches ? 'TEMPLATE_CATEGORY_MISMATCH' : !paramsMatch ? 'TEMPLATE_PARAM_COUNT_MISMATCH' : 'TEMPLATE_BUTTON_MISMATCH')
        : null
    };
  } catch {
    return {
      verificationSource: 'ADMIN_DECLARED',
      providerApprovalStatus: 'UNVERIFIED',
      compatible: false,
      safeErrorCode: 'META_SYNC_NETWORK_ERROR'
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  WhatsAppProviderError,
  SUPPORTED_GRAPH_API_VERSIONS,
  isSupportedGraphApiVersion,
  getWhatsAppProviderReadiness,
  verifyMetaWebhookSignature,
  sendTemplateMessage,
  verifyTemplateWithProvider,
  setWhatsAppTestAdapter,
  setWhatsAppTemplateVerifierForTest,
  getMockWhatsAppSendsForTest,
  clearMockWhatsAppSendsForTest
};
