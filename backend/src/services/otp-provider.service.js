/**
 * HealthyCafe Cloud POS — Provider-Independent OTP Authentication Delivery Service (Feature 13)
 *
 * Security invariants:
 * - Mock provider is strictly prohibited when NODE_ENV === 'production'.
 * - Never silently falls back to mock in production.
 * - Never logs OTP codes in application logs.
 * - If no production SMS/WhatsApp provider is configured, fails closed with 503 OTP_PROVIDER_UNAVAILABLE.
 */

class OtpProviderError extends Error {
  constructor(message, code = 'OTP_PROVIDER_UNAVAILABLE', statusCode = 503) {
    super(message);
    this.name = 'OtpProviderError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const mockDeliveries = [];
const MAX_MOCK_DELIVERIES = 100;

function isProductionEnv() {
  return process.env.NODE_ENV === 'production';
}

function isMockProviderEnabled() {
  if (isProductionEnv()) return false;
  return process.env.OTP_MOCK_PROVIDER_ENABLED === 'true' || process.env.NODE_ENV === 'test';
}

function getProviderReadiness() {
  if (isProductionEnv()) {
    const smsConfigured = Boolean((process.env.OTP_SMS_PROVIDER_URL || '').trim());
    const waConfigured = Boolean((process.env.OTP_WHATSAPP_PROVIDER_URL || '').trim());
    return {
      ready: smsConfigured || waConfigured,
      mode: smsConfigured || waConfigured ? 'PRODUCTION' : 'UNCONFIGURED',
      provider: smsConfigured ? 'SMS_ADAPTER' : waConfigured ? 'WHATSAPP_ADAPTER' : 'NONE'
    };
  }
  if (isMockProviderEnabled()) {
    return {
      ready: true,
      mode: 'ISOLATED_MOCK',
      provider: 'MOCK'
    };
  }
  return {
    ready: false,
    mode: 'UNCONFIGURED',
    provider: 'NONE'
  };
}

let customTestAdapter = null;
function setOtpTestAdapter(adapterFn) {
  if (isProductionEnv()) {
    throw new OtpProviderError('Test OTP adapter cannot be registered in production.', 'FORBIDDEN_IN_PRODUCTION', 403);
  }
  customTestAdapter = typeof adapterFn === 'function' ? adapterFn : null;
}

function getMockDeliveredChallengesForTest() {
  if (process.env.NODE_ENV !== 'test') {
    throw new OtpProviderError('Mock OTP inspection is restricted to test environments.', 'FORBIDDEN', 403);
  }
  return [...mockDeliveries];
}

function clearMockDeliveredChallengesForTest() {
  mockDeliveries.length = 0;
}

/**
 * Provider-independent OTP delivery contract.
 * @param {{ companyId: string, destination: string, code: string, expiresIn: number, challengeId: string, channel?: string }} params
 */
async function sendAuthenticationCode({
  companyId,
  destination,
  code,
  expiresIn,
  challengeId,
  channel = 'SMS'
}) {
  if (!companyId || !destination || !code || !challengeId) {
    throw new OtpProviderError('Invalid OTP delivery parameters.', 'INVALID_DELIVERY_PARAMS', 400);
  }

  if (!isProductionEnv() && customTestAdapter) {
    return customTestAdapter({ companyId, destination, code, expiresIn, challengeId, channel });
  }

  if (isProductionEnv()) {
    const smsUrl = (process.env.OTP_SMS_PROVIDER_URL || '').trim();
    const waUrl = (process.env.OTP_WHATSAPP_PROVIDER_URL || '').trim();
    if ((channel === 'SMS' && !smsUrl) || (channel === 'WHATSAPP' && !waUrl) || (!smsUrl && !waUrl)) {
      throw new OtpProviderError(
        'Mobile verification service is not configured for production.',
        'OTP_PROVIDER_UNAVAILABLE',
        503
      );
    }
    throw new OtpProviderError(
      'External SMS/WhatsApp provider adapter must be provisioned before production use.',
      'OTP_PROVIDER_UNAVAILABLE',
      503
    );
  }

  if (!isMockProviderEnabled()) {
    throw new OtpProviderError(
      'Mobile verification provider is not enabled.',
      'OTP_PROVIDER_UNAVAILABLE',
      503
    );
  }

  mockDeliveries.push({
    companyId,
    destination,
    code,
    expiresIn,
    challengeId,
    channel: 'MOCK',
    deliveredAt: new Date().toISOString()
  });
  if (mockDeliveries.length > MAX_MOCK_DELIVERIES) {
    mockDeliveries.shift();
  }

  return {
    accepted: true,
    providerName: 'MOCK',
    channel: 'MOCK'
  };
}

module.exports = {
  OtpProviderError,
  getProviderReadiness,
  sendAuthenticationCode,
  setOtpTestAdapter,
  getMockDeliveredChallengesForTest,
  clearMockDeliveredChallengesForTest
};
