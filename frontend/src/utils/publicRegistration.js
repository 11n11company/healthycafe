/**
 * Pure validation & helper utilities for Public QR Customer Registration (Feature 09).
 */

export function parsePublicRegistrationToken(pathname) {
  if (!pathname || typeof pathname !== 'string') return null;
  const match = pathname.match(/^\/register\/([A-Za-z0-9_-]{16,80})\/?$/);
  return match ? match[1] : null;
}

export function createInitialPublicRegistrationForm() {
  return {
    fullName: '',
    phone: '',
    loyaltyConsent: false,
    whatsappConsent: false,
    privacyAcknowledged: false
  };
}

export function validatePublicRegistrationForm(form) {
  const errors = {};
  const name = typeof form?.fullName === 'string' ? form.fullName.trim() : '';
  if (name.length < 2 || name.length > 150) {
    errors.fullName = 'Please enter your full name (2 to 150 characters).';
  }

  const rawPhone = typeof form?.phone === 'string' ? form.phone.trim() : '';
  const digits = rawPhone.replace(/[^\d+]/g, '');
  const numericOnly = digits.replace(/\D/g, '');
  if (!rawPhone || numericOnly.length < 10 || numericOnly.length > 15) {
    errors.phone = 'Please enter a valid 10-digit Indian or international E.164 mobile number.';
  }

  if (form?.privacyAcknowledged !== true) {
    errors.privacyAcknowledged = 'Please acknowledge the privacy notice to submit.';
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    cleanPayload: {
      fullName: name,
      phone: rawPhone,
      loyaltyConsent: form?.loyaltyConsent === true,
      whatsappConsent: form?.whatsappConsent === true,
      privacyAcknowledged: form?.privacyAcknowledged === true
    }
  };
}
