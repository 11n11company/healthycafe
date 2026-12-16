/**
 * HealthyCafe Cloud POS — Mobile Number Normalization Utility
 *
 * Normalizes Indian (10-digit / 0-prefixed / +91) and international phone numbers
 * to strict E.164 format (e.g. +919876543210).
 */

/**
 * Normalizes a raw phone string into E.164 format.
 * @param {string} rawPhone
 * @param {string} [defaultCountryCode='91']
 * @returns {{ valid: boolean, normalized?: string, error?: string }}
 */
function normalizePhoneNumber(rawPhone, defaultCountryCode = '91') {
  if (typeof rawPhone !== 'string' || !rawPhone.trim()) {
    return { valid: false, error: 'Mobile number is required.' };
  }

  // Strip spaces, hyphens, parentheses, and dots
  let cleaned = rawPhone.trim().replace(/[\s\-().]/g, '');

  // Reject any unexpected characters before parsing
  if (!/^\+?\d+$/.test(cleaned)) {
    return { valid: false, error: 'Mobile number must contain only digits and an optional leading +.' };
  }

  // Convert 00 international prefix to +
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  if (cleaned.startsWith('+')) {
    // Strict E.164: + followed by country code (non-zero) and subscriber number, total 7..15 digits
    if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) {
      return { valid: false, error: 'International mobile number must be valid E.164 format (7 to 15 digits).' };
    }
    // Additional check for +91 Indian mobile numbers (10-digit subscriber starting with 6-9)
    if (cleaned.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(cleaned)) {
      return { valid: false, error: 'Indian mobile number (+91) must be 10 digits starting with 6, 7, 8, or 9.' };
    }
    return { valid: true, normalized: cleaned };
  }

  // Local Indian 10-digit mobile: 6-9 followed by 9 digits
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return { valid: true, normalized: `+${defaultCountryCode}${cleaned}` };
  }

  // Local Indian 11-digit with leading 0: 0 followed by 6-9 and 9 digits
  if (/^0[6-9]\d{9}$/.test(cleaned)) {
    return { valid: true, normalized: `+${defaultCountryCode}${cleaned.slice(1)}` };
  }

  // 12-digit Indian number missing leading + (91 + 10 digits starting 6-9)
  if (/^91[6-9]\d{9}$/.test(cleaned)) {
    return { valid: true, normalized: `+${cleaned}` };
  }

  return {
    valid: false,
    error: 'Invalid mobile number. Enter a 10-digit Indian mobile number or an international number with country code (e.g. +919876543210).'
  };
}

module.exports = {
  normalizePhoneNumber
};
