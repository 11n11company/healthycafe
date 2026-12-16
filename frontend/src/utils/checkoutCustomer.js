/**
 * Pure state & validation helpers for Customer CRM association in CheckoutModal (Feature 02).
 */

export function validateCheckoutPhoneInput(rawPhone) {
  if (typeof rawPhone !== 'string' || !rawPhone.trim()) {
    return { valid: false, error: 'Enter a mobile number to search.' };
  }

  let cleaned = rawPhone.trim().replace(/[\s\-().]/g, '');
  if (!/^\+?\d+$/.test(cleaned)) {
    return { valid: false, error: 'Mobile number must contain only digits and an optional leading +.' };
  }

  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  if (cleaned.startsWith('+')) {
    if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) {
      return { valid: false, error: 'Enter a valid international E.164 number (7 to 15 digits).' };
    }
    if (cleaned.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(cleaned)) {
      return { valid: false, error: 'Indian mobile number (+91) must be 10 digits starting with 6-9.' };
    }
    return { valid: true, normalized: cleaned };
  }

  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return { valid: true, normalized: `+91${cleaned}` };
  }
  if (/^0[6-9]\d{9}$/.test(cleaned)) {
    return { valid: true, normalized: `+91${cleaned.slice(1)}` };
  }
  if (/^91[6-9]\d{9}$/.test(cleaned)) {
    return { valid: true, normalized: `+${cleaned}` };
  }

  return {
    valid: false,
    error: 'Invalid mobile number. Enter 10 digits or country code (e.g. +919876543210).'
  };
}

export function maskCheckoutPhone(rawPhone) {
  if (typeof rawPhone !== 'string' || !rawPhone.trim()) return '';
  const s = rawPhone.trim();
  if (s.includes('*')) return s;
  if (s.length <= 4) return '*'.repeat(s.length);
  const last4 = s.slice(-4);
  if (s.startsWith('+91') && s.length === 13) {
    return `+91 ******${last4}`;
  }
  const prefix = s.startsWith('+') ? s.slice(0, Math.min(3, s.length - 4)) : '';
  const maskLen = Math.max(4, s.length - prefix.length - 4);
  return `${prefix}${'*'.repeat(maskLen)}${last4}`;
}

export function buildCheckoutCustomerFields(selectedCustomer, fallbackCustomerName) {
  if (selectedCustomer && selectedCustomer.id) {
    return {
      customerId: selectedCustomer.id,
      customerName: selectedCustomer.full_name || null
    };
  }
  const cleanName = typeof fallbackCustomerName === 'string' && fallbackCustomerName.trim().length > 0
    ? fallbackCustomerName.trim().slice(0, 150)
    : null;
  return {
    customerId: null,
    customerName: cleanName
  };
}

export const INITIAL_CUSTOMER_CHECKOUT_STATE = {
  phoneInput: '',
  status: 'idle', // 'idle' | 'invalid_phone' | 'loading' | 'selected' | 'inactive' | 'not_found' | 'registering' | 'duplicate_conflict' | 'error'
  lookupSeq: 0,
  selectedCustomer: null,
  inactiveCustomer: null,
  statusMessage: null,
  registerName: '',
  registerLoyaltyConsent: false,
  registerWhatsappConsent: false,
  isRegistering: false,
  registerError: null
};

export function createInitialCustomerCheckoutState() {
  return { ...INITIAL_CUSTOMER_CHECKOUT_STATE };
}

export function checkoutCustomerReducer(state, action) {
  switch (action.type) {
    case 'RESET':
      return createInitialCustomerCheckoutState();

    case 'SET_PHONE_INPUT':
      return {
        ...state,
        phoneInput: action.phoneInput,
        status: state.status === 'invalid_phone' || state.status === 'not_found' || state.status === 'error' || state.status === 'inactive' || state.status === 'duplicate_conflict'
          ? 'idle'
          : state.status,
        statusMessage: state.status === 'selected' ? state.statusMessage : null,
        inactiveCustomer: null,
        registerError: null
      };

    case 'SET_INVALID_PHONE':
      return {
        ...state,
        status: 'invalid_phone',
        lookupSeq: state.lookupSeq + 1,
        selectedCustomer: null,
        inactiveCustomer: null,
        statusMessage: action.message || 'Invalid mobile number.'
      };

    case 'LOOKUP_START':
      return {
        ...state,
        status: 'loading',
        lookupSeq: action.seq,
        inactiveCustomer: null,
        statusMessage: null,
        registerError: null
      };

    case 'LOOKUP_FOUND_ACTIVE':
      if (action.seq !== state.lookupSeq) return state;
      return {
        ...state,
        status: 'selected',
        selectedCustomer: action.customer,
        inactiveCustomer: null,
        statusMessage: null,
        isRegistering: false,
        registerError: null
      };

    case 'LOOKUP_FOUND_INACTIVE':
      if (action.seq !== state.lookupSeq) return state;
      return {
        ...state,
        status: 'inactive',
        selectedCustomer: null,
        inactiveCustomer: action.customer,
        statusMessage: `${action.customer?.full_name || 'Customer'} is inactive and cannot be associated with an invoice.`
      };

    case 'LOOKUP_NOT_FOUND':
      if (action.seq !== state.lookupSeq) return state;
      return {
        ...state,
        status: 'not_found',
        selectedCustomer: null,
        inactiveCustomer: null,
        statusMessage: 'No customer found for this mobile number.'
      };

    case 'LOOKUP_ERROR':
      if (action.seq !== state.lookupSeq) return state;
      return {
        ...state,
        status: 'error',
        selectedCustomer: null,
        inactiveCustomer: null,
        statusMessage: action.message || 'Unable to reach Customer CRM right now. Clear to continue anonymous checkout.'
      };

    case 'OPEN_REGISTER':
      return {
        ...state,
        status: 'registering',
        registerName: action.initialName !== undefined ? action.initialName : state.registerName,
        registerLoyaltyConsent: false,
        registerWhatsappConsent: false,
        isRegistering: false,
        registerError: null,
        statusMessage: null
      };

    case 'UPDATE_REGISTER_FIELD':
      return {
        ...state,
        [action.field]: action.value,
        registerError: null
      };

    case 'REGISTER_START':
      return {
        ...state,
        isRegistering: true,
        registerError: null
      };

    case 'REGISTER_SUCCESS':
      return {
        ...state,
        status: 'selected',
        lookupSeq: state.lookupSeq + 1,
        selectedCustomer: action.customer,
        inactiveCustomer: null,
        statusMessage: null,
        registerName: '',
        registerLoyaltyConsent: false,
        registerWhatsappConsent: false,
        isRegistering: false,
        registerError: null
      };

    case 'REGISTER_DUPLICATE':
      return {
        ...state,
        status: 'duplicate_conflict',
        isRegistering: false,
        registerError: action.message || 'A customer with this mobile number already exists.'
      };

    case 'REGISTER_ERROR':
      return {
        ...state,
        status: 'registering',
        isRegistering: false,
        registerError: action.message || 'Failed to register customer.'
      };

    case 'CLEAR_CUSTOMER':
      return {
        ...createInitialCustomerCheckoutState(),
        lookupSeq: state.lookupSeq + 1
      };

    default:
      return state;
  }
}
