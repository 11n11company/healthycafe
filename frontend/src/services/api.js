/**
 * HealthyCafe Cloud POS — Centralized API Client
 * Manages JWT tokens, standardized envelopes, idempotency keys, and domain endpoints.
 */

import { subscribeSseStream } from '../utils/realtimeSse.js';

export function resolveApiBase() {
  const configured =
    (typeof import.meta !== 'undefined' &&
      import.meta.env &&
      (import.meta.env.VITE_API_BASE_URL ||
        import.meta.env.VITE_BACKEND_URL ||
        import.meta.env.VITE_API_URL)) ||
    '';
  const trimmed = String(configured).trim().replace(/\/+$/, '');
  if (!trimmed) {
    return '/api/v1';
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('8it-cafe') || lower.includes('8itcafe')) {
    throw new Error('Unauthorized backend API configuration referencing legacy 8it-cafe domain.');
  }
  return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`;
}

const API_BASE = resolveApiBase();
const TOKEN_KEY = 'healthycafe_access_token';

/**
 * Storage key for persisting administrator-configured Backend API Base URL.
 * Non-secret, plain configuration string for Android Print Agent tablet setup.
 */
export const BACKEND_URL_STORAGE_KEY = 'healthycafe_admin_backend_url';

const BLOCKED_LEGACY_HOSTS = [
  '8it-cafe-production.up.railway.app',
  '8itcafe.up.railway.app',
  'api.8itcafe.com',
  '8itcafe.com'
];

/**
 * Validates a potential backend API base URL string.
 *
 * Requirements:
 * - Reject empty / whitespace-only values.
 * - Reject malformed URL format.
 * - Require HTTP or HTTPS protocol.
 * - Normalizes by trimming and stripping unnecessary trailing slashes.
 * - Does not silently substitute a different domain.
 *
 * @param {string} url - Candidate backend API base URL
 * @returns {{ valid: boolean, cleanUrl?: string, error?: string }}
 */
export function validateBackendUrl(url) {
  if (!url || typeof url !== 'string' || !url.trim()) {
    return { valid: false, error: 'Backend API Base URL cannot be empty.' };
  }

  const trimmed = url.trim().replace(/\/+$/, '');

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: 'Malformed URL format. Please provide a valid URL (e.g. http://192.168.1.38:5000).'
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'URL protocol must be HTTP or HTTPS (e.g. http://192.168.1.38:5000 or https://api.example.com).'
    };
  }

  if (!parsed.hostname) {
    return {
      valid: false,
      error: 'URL must contain a valid hostname or IP address.'
    };
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (BLOCKED_LEGACY_HOSTS.some((blocked) => normalizedHost === blocked || normalizedHost.endsWith(`.${blocked}`))) {
    return {
      valid: false,
      error: 'Unauthorized backend host. Original 8it-cafe production endpoints are blocked.'
    };
  }

  return { valid: true, cleanUrl: trimmed };
}

/**
 * Resolves the automatically detected backend API base URL without consulting localStorage.
 *
 * Rules:
 * 1. If an explicit environment configuration is provided (VITE_BACKEND_URL or BACKEND_URL), reuse it.
 * 2. In browser local development under Vite dev server (port 5173), dynamically point to the backend
 *    API port (port 5000 / VITE_BACKEND_PORT / process.env.PORT) preserving the current hostname.
 * 3. In production or standalone deployments, return window.location.origin.
 * 4. Never hardcode local IPs or production domains.
 */
export function getDetectedBackendBaseUrl() {
  // 1. If an absolute API_BASE URL was configured, extract its origin
  if (typeof API_BASE === 'string' && (API_BASE.startsWith('http://') || API_BASE.startsWith('https://'))) {
    try {
      return new URL(API_BASE).origin;
    } catch {
      // ignore
    }
  }

  // 2. Explicit environment variable if configured (Vite/Node)
  const envUrl =
    (typeof import.meta !== 'undefined' && import.meta.env && (import.meta.env.VITE_BACKEND_URL || import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_BACKEND_URL || process.env.BACKEND_URL)) ||
    '';
  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }

  // 3. Browser context resolution
  if (typeof window !== 'undefined' && window.location) {
    const { protocol, hostname, port, origin } = window.location;

    // During Vite local development (default port 5173), the frontend proxies to backend port 5000
    if (port === '5173') {
      const backendPort =
        (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_BACKEND_PORT) ||
        (typeof process !== 'undefined' && process.env && process.env.PORT) ||
        '5000';
      return `${protocol}//${hostname}:${backendPort}`;
    }

    // In production, when served from same host/reverse proxy
    return origin;
  }

  // 4. Default fallback
  const defaultPort = (typeof process !== 'undefined' && process.env && process.env.PORT) || '5000';
  return `http://127.0.0.1:${defaultPort}`;
}

/**
 * Resolves the backend API base URL for external clients such as the Android Print Agent.
 *
 * Priority:
 * 1. Custom URL explicitly saved by the administrator in localStorage (if valid).
 * 2. Automatically detected environment or browser URL.
 */
export function getBackendBaseUrl() {
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const saved = window.localStorage.getItem(BACKEND_URL_STORAGE_KEY);
      if (saved && typeof saved === 'string' && saved.trim()) {
        const check = validateBackendUrl(saved);
        if (check.valid) {
          return check.cleanUrl;
        }
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return getDetectedBackendBaseUrl();
}

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

export function setToken(token) {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function clearToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.clear();
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Generate cryptographically secure UUIDv4 for idempotency and unique IDs.
 */
export function generateUUID() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Core HTTP Request Wrapper
 */
/**
 * Builds a query string, dropping undefined / null / empty values
 * (URLSearchParams would otherwise send the literal string "undefined").
 */
function qs(params = {}) {
  const q = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') q.set(k, v);
  });
  return q.toString();
}

function emitNetworkStatus(status, detail = {}) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('cafe_network_status', { detail: { status, ...detail } }));
  }
}

async function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const inFlightGetRequests = new Map();
const referenceGetCache = new Map();
const REFERENCE_CACHE_TTL_MS = 15000;
const REFERENCE_CACHE_PREFIXES = ['/categories', '/brands', '/tax-rates', '/company'];

export function invalidateApiCache(prefix = null) {
  if (!prefix) {
    referenceGetCache.clear();
    return;
  }
  for (const k of Array.from(referenceGetCache.keys())) {
    if (k.includes(prefix)) referenceGetCache.delete(k);
  }
}

function isReferenceCacheableGet(endpoint, method) {
  if (method !== 'GET') return false;
  return REFERENCE_CACHE_PREFIXES.some((p) => endpoint === p || endpoint.startsWith(`${p}?`));
}

async function request(endpoint, options = {}) {
  const url = `${API_BASE}${endpoint}`;
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  const token = getToken();
  const hasAuthHeader = Object.keys(headers).some(k => k.toLowerCase() === 'authorization');
  if (token && !hasAuthHeader) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const config = {
    ...options,
    method: options.method || 'GET',
    headers
  };
  const method = String(config.method).toUpperCase();

  if (method !== 'GET' && method !== 'HEAD') {
    invalidateApiCache();
  }

  const cacheKey = `${token ? token.slice(-12) : 'anon'}:${url}`;
  if (method === 'GET' && !options.bypassCache) {
    if (isReferenceCacheableGet(endpoint, method)) {
      const cached = referenceGetCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
      }
    }
    const existingInFlight = inFlightGetRequests.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }
  }

  const isBinaryBody =
    (typeof Blob !== 'undefined' && options.body instanceof Blob) ||
    (typeof ArrayBuffer !== 'undefined' && options.body instanceof ArrayBuffer);
  if (options.body && typeof options.body === 'object' && !isBinaryBody) {
    config.body = JSON.stringify(options.body);
  }

  const hasIdempotencyKey = Object.keys(headers).some(
    (k) => k.toLowerCase() === 'x-idempotency-key' && Boolean(headers[k])
  );
  const canRetry = !options.noRetry && (method === 'GET' || method === 'HEAD' || hasIdempotencyKey);
  const retryDelays = [400, 1000];
  const maxAttempts = canRetry ? retryDelays.length + 1 : 1;

  const execPromise = (async () => {
    let response;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const fetchConfig = (!config.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
          ? { ...config, signal: AbortSignal.timeout(options.timeoutMs || 15000) }
          : config;
        response = await fetch(url, fetchConfig);
        if (canRetry && [502, 503, 504].includes(response.status) && attempt < maxAttempts) {
          emitNetworkStatus('retrying', { attempt, endpoint });
          await sleepMs(retryDelays[attempt - 1]);
          continue;
        }
        emitNetworkStatus('online', { endpoint });
        break;
      } catch (networkErr) {
        if (canRetry && attempt < maxAttempts) {
          emitNetworkStatus('retrying', { attempt, endpoint });
          await sleepMs(retryDelays[attempt - 1]);
          continue;
        }
        emitNetworkStatus('offline', { endpoint });
        const err = new Error(networkErr.message || 'Network connection failed. Please check your internet connection.');
        err.code = 'NETWORK_ERROR';
        err.statusCode = 0;
        throw err;
      }
    }

    let json = null;
    try {
      json = await response.json();
    } catch {
      // Response had no JSON body
    }

    if (!response.ok) {
      const isExplicitTokenError = response.status === 401 && (
        endpoint.includes('/auth/me') ||
        json?.error?.code === 'TOKEN_EXPIRED' ||
        json?.error?.code === 'TOKEN_REVOKED' ||
        json?.error?.code === 'INVALID_TOKEN' ||
        json?.error?.code === 'UNAUTHORIZED' ||
        json?.error?.message?.toLowerCase().includes('token') ||
        json?.error?.message?.toLowerCase().includes('authorization') ||
        json?.error?.message?.toLowerCase().includes('authentication') ||
        json?.error?.message?.toLowerCase().includes('session has been invalidated')
      );

      if (isExplicitTokenError && !endpoint.includes('/auth/login')) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('cafe_auth_expired', { detail: { endpoint } }));
        }
      }

      const errorObj = (json && json.error) ? json.error : {};
      let defaultMsg = `Request failed with status ${response.status}`;
      if (response.status === 502) {
        defaultMsg = 'Backend service connection failed (HTTP 502 Bad Gateway). Please verify backend connectivity and try again.';
      } else if (response.status === 503) {
        defaultMsg = 'Service temporarily unavailable (HTTP 503). Please try again shortly.';
      } else if (response.status === 504) {
        defaultMsg = 'Gateway timed out (HTTP 504). Please try again.';
      }
      const err = new Error(errorObj.message || defaultMsg);
      err.code = errorObj.code || 'HTTP_ERROR';
      err.statusCode = response.status;
      err.details = errorObj.details || null;
      err.meta = json?.meta || null;
      throw err;
    }

    if (isReferenceCacheableGet(endpoint, method)) {
      referenceGetCache.set(cacheKey, { data: json, expiresAt: Date.now() + REFERENCE_CACHE_TTL_MS });
    }
    return json;
  })();

  if (method === 'GET' && !options.bypassCache) {
    inFlightGetRequests.set(cacheKey, execPromise);
    try {
      return await execPromise;
    } finally {
      inFlightGetRequests.delete(cacheKey);
    }
  }
  return execPromise;
}

// ============================================================================
// DOMAIN ENDPOINT METHODS
// ============================================================================

export const api = {
  getBackendBaseUrl,

  // Authentication & Staff PIN
  auth: {
    login: (username, password, companyId) => {
      const body = { username, password };
      if (companyId) {
        body.companyId = companyId;
      }
      return request('/auth/login', { method: 'POST', body });
    },
    getMe: () =>
      request('/auth/me'),
    logout: () =>
      request('/auth/logout', { method: 'POST' }),
    switchCashier: (targetUserId, pin) =>
      request('/auth/switch-cashier', { method: 'POST', body: { targetUserId, pin } }),
    setupPin: (pin) =>
      request('/auth/pin/setup', { method: 'POST', body: { pin } }),
    changePin: (currentPin, newPin) =>
      request('/auth/pin/change', { method: 'POST', body: { currentPin, newPin } })
  },

  // Company Profile
  company: {
    get: () => request('/company'),
    update: (data) => request('/company', { method: 'PATCH', body: data })
  },

  // Brands Management
  brands: {
    list: (params = {}) => {
      const inc = typeof params === 'boolean' ? params : (params?.includeInactive || params?.include_inactive);
      return request(`/brands${inc ? '?includeInactive=true' : ''}`);
    },
    create: (data) => request('/brands', { method: 'POST', body: data }),
    update: (id, data) => request(`/brands/${id}`, { method: 'PATCH', body: data }),
    toggleStatus: (id, isActive) =>
      request(`/brands/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      })
  },

  // Categories Management
  categories: {
    list: (brandIdOrParams = '') => {
      let brandId = '';
      let includeInactive = false;
      if (typeof brandIdOrParams === 'string') {
        brandId = brandIdOrParams;
      } else if (brandIdOrParams && typeof brandIdOrParams === 'object') {
        brandId = brandIdOrParams.brandId || brandIdOrParams.brand_id || '';
        includeInactive = Boolean(brandIdOrParams.includeInactive || brandIdOrParams.include_inactive);
      }
      const q = new URLSearchParams();
      if (brandId) q.set('brand_id', brandId);
      if (includeInactive) q.set('include_inactive', 'true');
      const qs = q.toString();
      return request(`/categories${qs ? `?${qs}` : ''}`);
    },
    create: (data) => {
      const brandId = data.brandId || data.brand_id;
      const displayOrder = data.displayOrder !== undefined ? data.displayOrder : (data.display_order !== undefined ? Number(data.display_order) : 0);
      return request('/categories', {
        method: 'POST',
        body: {
          ...data,
          brandId,
          brand_id: brandId,
          displayOrder,
          display_order: displayOrder
        }
      });
    },
    update: (id, data) => {
      const displayOrder = data.displayOrder !== undefined ? data.displayOrder : (data.display_order !== undefined ? Number(data.display_order) : undefined);
      return request(`/categories/${id}`, {
        method: 'PATCH',
        body: {
          ...data,
          ...(displayOrder !== undefined ? { displayOrder, display_order: displayOrder } : {})
        }
      });
    },
    toggleStatus: (id, isActive) =>
      request(`/categories/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      }),
    delete: (id) =>
      request(`/categories/${id}`, {
        method: 'DELETE'
      })
  },

  // Products Management
  products: {
    list: (params = {}) => {
      const q = new URLSearchParams();
      if (params.brand_id || params.brandId) q.set('brand_id', params.brand_id || params.brandId);
      if (params.category_id || params.categoryId) q.set('category_id', params.category_id || params.categoryId);
      if (params.search) q.set('search', params.search);
      if (params.page) q.set('page', params.page);
      if (params.limit) q.set('limit', params.limit);
      if (params.is_active !== undefined) q.set('is_active', params.is_active);
      if (params.includeInactive || params.include_inactive) q.set('include_inactive', 'true');
      return request(`/products?${q.toString()}`);
    },
    get: (id) => request(`/products/${id}`),
    create: (data) => {
      const brandId = data.brandId || data.brand_id;
      const categoryId = data.categoryId || data.category_id;
      const taxRateId = data.taxRateId || data.tax_rate_id;
      const basePrice = data.basePrice !== undefined ? data.basePrice : (data.selling_price !== undefined ? data.selling_price : data.price);
      const hsnSacCode = data.hsnSacCode || data.hsn_code || '996331';
      const isKitchenItem = data.isKitchenItem !== undefined ? Boolean(data.isKitchenItem) : (data.is_kitchen_item !== undefined ? Boolean(data.is_kitchen_item) : false);
      const imageUrl = data.imageUrl !== undefined ? data.imageUrl : (data.image_url !== undefined ? data.image_url : null);
      const itemCode = data.item_code !== undefined ? data.item_code : (data.itemCode !== undefined ? data.itemCode : data.sku);
      return request('/products', {
        method: 'POST',
        body: {
          ...data,
          brandId,
          brand_id: brandId,
          categoryId,
          category_id: categoryId,
          taxRateId,
          tax_rate_id: taxRateId,
          basePrice,
          selling_price: basePrice,
          hsnSacCode,
          hsn_code: hsnSacCode,
          isKitchenItem,
          is_kitchen_item: isKitchenItem,
          imageUrl,
          image_url: imageUrl,
          ...(itemCode !== undefined ? { item_code: itemCode, itemCode } : {})
        }
      });
    },
    update: (id, data) => {
      const categoryId = data.categoryId || data.category_id;
      const taxRateId = data.taxRateId || data.tax_rate_id;
      const basePrice = data.basePrice !== undefined ? data.basePrice : (data.selling_price !== undefined ? data.selling_price : data.price);
      const hsnSacCode = data.hsnSacCode !== undefined ? data.hsnSacCode : data.hsn_code;
      const isKitchenItem = data.isKitchenItem !== undefined ? Boolean(data.isKitchenItem) : (data.is_kitchen_item !== undefined ? Boolean(data.is_kitchen_item) : undefined);
      const imageUrl = data.imageUrl !== undefined ? data.imageUrl : data.image_url;
      const itemCode = data.item_code !== undefined ? data.item_code : (data.itemCode !== undefined ? data.itemCode : undefined);
      return request(`/products/${id}`, {
        method: 'PATCH',
        body: {
          ...data,
          ...(categoryId ? { categoryId, category_id: categoryId } : {}),
          ...(taxRateId ? { taxRateId, tax_rate_id: taxRateId } : {}),
          ...(basePrice !== undefined ? { basePrice, selling_price: basePrice } : {}),
          ...(hsnSacCode !== undefined ? { hsnSacCode, hsn_code: hsnSacCode } : {}),
          ...(isKitchenItem !== undefined ? { isKitchenItem, is_kitchen_item: isKitchenItem } : {}),
          ...(imageUrl !== undefined ? { imageUrl, image_url: imageUrl } : {}),
          ...(itemCode !== undefined ? { item_code: itemCode, itemCode } : {})
        }
      });
    },
    toggleStatus: (id, isActive) =>
      request(`/products/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      }),
    delete: (id) =>
      request(`/products/${id}`, {
        method: 'DELETE'
      })
  },

  // Tax Rates & GST
  taxRates: {
    list: (params = {}) => {
      const inc = typeof params === 'boolean' ? params : (params?.includeInactive || params?.include_inactive);
      return request(`/tax-rates${inc ? '?includeInactive=true' : ''}`);
    },
    create: (data) => request('/tax-rates', { method: 'POST', body: data }),
    preview: (data) => request('/tax-rates/calculate-preview', { method: 'POST', body: data }),
    update: (id, data) => request(`/tax-rates/${id}`, { method: 'PATCH', body: data }),
    toggleStatus: (id, isActive) =>
      request(`/tax-rates/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      })
  },

  // Billing, Invoicing & Checkout
  billing: {
    // Live Server-Authoritative Cart Calculation Preview (supports optional customerId + rewardId)
    calculateCartPreview: (items, placeOfSupplyState = null, extras = {}) =>
      request('/billing/calculate', {
        method: 'POST',
        body: { items, placeOfSupplyState, ...(extras || {}) }
      }),
    reserveReward: (data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/billing/rewards/reserve', { method: 'POST', headers, body: data });
    },
    releaseReward: (data) =>
      request('/billing/rewards/release', { method: 'POST', body: data }),

    // Create Draft or Immediate-Settled Invoice
    createInvoice: (data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/billing/invoices', { method: 'POST', headers, body: data });
    },

    // List Invoices with Search & Filters
    listInvoices: (params = {}) => {
      const q = new URLSearchParams();
      if (params.search) q.set('search', params.search);
      if (params.status) q.set('status', params.status);
      if (params.payment_status) q.set('payment_status', params.payment_status);
      if (params.startDate) q.set('startDate', params.startDate);
      if (params.endDate) q.set('endDate', params.endDate);
      if (params.limit) q.set('limit', params.limit);
      if (params.offset) q.set('offset', params.offset);
      if (params.includeItems) q.set('includeItems', 'true');
      return request(`/billing/invoices?${q.toString()}`);
    },

    // Retrieve Single Invoice with Snapshots
    getInvoice: (id) => request(`/billing/invoices/${id}`),

    // Trigger / Reprint Receipt on COUNTER_RECEIPT Thermal Printer
    printReceipt: (id, data = {}) =>
      request(`/billing/invoices/${id}/print-receipt`, {
        method: 'POST',
        body: data
      }),

    // Atomic Checkout & Settlement
    checkoutInvoice: (id, tendersOrPayload, idempotencyKey) => {
      const headers = { 'X-Idempotency-Key': idempotencyKey || generateUUID() };
      const body = Array.isArray(tendersOrPayload)
        ? { tenders: tendersOrPayload }
        : (tendersOrPayload && tendersOrPayload.tenders ? tendersOrPayload : { tenders: [tendersOrPayload] });
      return request(`/billing/invoices/${id}/checkout`, {
        method: 'POST',
        headers,
        body
      });
    },

    // Void Invoice (Admin / Manager)
    voidInvoice: (id, reason) =>
      request(`/billing/invoices/${id}/void`, { method: 'POST', body: { reason } }),

    // Admin-Only Invoice Editing (Strictly ADMIN only)
    updateInvoice: (id, data) =>
      request(`/billing/invoices/${id}`, { method: 'PATCH', body: data }),

    // Soft-Delete Invoice (Admin Only - Preserves Financial & Audit Records)
    deleteInvoice: (id, reason) =>
      request(`/billing/invoices/${id}/delete`, { method: 'POST', body: { reason } }),

    // Restore Soft-Deleted Invoice (Admin Recovery Path)
    restoreInvoice: (id, reason) =>
      request(`/billing/invoices/${id}/restore`, { method: 'POST', body: { reason } }),

    // Refund Invoice (Admin / Manager)
    refundInvoice: (id, refundData) =>
      request(`/billing/invoices/${id}/refund`, { method: 'POST', body: refundData }),

    // Change Payment Mode (Cashier, Store Manager, Admin - Cash Invoices Only)
    changePaymentMode: (id, data) =>
      request(`/billing/invoices/${id}/change-payment-mode`, {
        method: 'PATCH',
        body: data
      }),

    // Partial Interim Payment
    recordPartialPayment: (id, paymentData, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/billing/invoices/${id}/payments`, {
        method: 'POST',
        headers,
        body: paymentData
      });
    },

    // Cashier Register Daily Summary
    getCashierSummary: (cashierId = null, date = null) => {
      const q = new URLSearchParams();
      if (cashierId) q.set('cashierId', cashierId);
      if (date) q.set('date', date);
      const queryStr = q.toString();
      return request(`/billing/cashier/summary${queryStr ? `?${queryStr}` : ''}`);
    },

    // Open Cashier Shift with Opening Float
    openCashierShift: (openingFloat = '0.00', notes = null) =>
      request('/billing/cashier/shift/open', {
        method: 'POST',
        body: { openingFloat, notes }
      }),

    // Close Cashier Shift & Reconcile Counted Cash
    closeCashierShift: (actualCash, shiftId = null, notes = null) =>
      request('/billing/cashier/shift/close', {
        method: 'POST',
        body: { actualCash, shiftId, notes }
      }),

    // List Cashier Shift Reconciliations (Admin / Manager)
    getCashierReconciliations: (params = {}) => {
      const q = new URLSearchParams();
      if (params.limit) q.set('limit', params.limit);
      if (params.offset) q.set('offset', params.offset);
      const queryStr = q.toString();
      return request(`/billing/cashier/reconciliations${queryStr ? `?${queryStr}` : ''}`);
    }
  },

  // Kitchen Order Ticket (KOT)
  media: {
    // Uploads a product image (Blob/File). Returns { url } to store in product image_url.
    uploadProductImage: (blob) =>
      request('/media/product-images', {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'image/jpeg' },
        body: blob
      })
  },
  kot: {
    list: (params = {}) => request(`/kot?${qs(params)}`),
    sendParcelKot: (payload, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/kot/parcel', {
        method: 'POST',
        headers,
        body: payload
      });
    },
    verifyParcelDispatch: (payload) =>
      request('/kot/parcel/verify-dispatch', {
        method: 'POST',
        body: payload
      }),
    printKot: (invoiceId, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/kot/invoices/${invoiceId}/print-kot`, {
        method: 'POST',
        headers
      });
    },
    reprint: (kotId, reason = 'Kitchen requested reprint') =>
      request(`/kot/tickets/${kotId}/reprint`, {
        method: 'POST',
        body: { reason }
      }),
    getForInvoice: (invoiceId) => request(`/kot/invoices/${invoiceId}`),
    listCancellations: (params = {}) => request(`/kot/cancellations?${qs(params)}`)
  },

  // Parcel Order History & Reopening
  parcelOrders: {
    list: (params = {}) => request(`/parcel-orders?${qs(params)}`),
    get: (id) => request(`/parcel-orders/${id}`),
    reopen: (id, reason = '', idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/parcel-orders/${id}/reopen`, {
        method: 'POST',
        headers,
        body: { reason }
      });
    },
    update: (id, payload, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/parcel-orders/${id}/update`, {
        method: 'POST',
        headers,
        body: payload
      });
    },
    cancel: (id, payload, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/parcel-orders/${id}/cancel`, {
        method: 'POST',
        headers,
        body: payload
      });
    }
  },

  // Restaurant Tables & Floor Management
  tables: {
    list: () => request('/tables'),
    create: (data = {}) => request('/tables', { method: 'POST', body: data }),
    remove: (id) => request(`/tables/${id}`, { method: 'DELETE' }),
    get: (id) => request(`/tables/${id}`),
    open: (id, data = {}) => request(`/tables/${id}/open`, { method: 'POST', body: data }),
    updateItems: (sessionId, items) =>
      request(`/tables/sessions/${sessionId}/items`, { method: 'POST', body: { items } }),
    removeItem: (sessionId, itemId) =>
      request(`/tables/sessions/${sessionId}/items/${itemId}`, { method: 'DELETE' }),
    sendKot: (sessionId, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/tables/sessions/${sessionId}/send-kot`, { method: 'POST', headers });
    },
    requestBill: (sessionId) =>
      request(`/tables/sessions/${sessionId}/request-bill`, { method: 'POST' }),
    release: (sessionId) =>
      request(`/tables/sessions/${sessionId}/release`, { method: 'POST' }),
    reopen: (sessionId) =>
      request(`/tables/sessions/${sessionId}/reopen`, { method: 'POST' }),
    checkout: (sessionId, checkoutData = {}, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/tables/sessions/${sessionId}/checkout`, {
        method: 'POST',
        headers,
        body: checkoutData
      });
    },
    cancel: (sessionId, payload = {}, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/tables/sessions/${sessionId}/cancel`, {
        method: 'POST',
        headers,
        body: payload
      });
    },
    listKots: (sessionId) => request(`/tables/sessions/${sessionId}/kots`),
    listBillingGroups: (tableId) => request(`/tables/${tableId}/billing-groups`),
    createBillingGroup: (tableId, data = {}) => request(`/tables/${tableId}/billing-groups`, { method: 'POST', body: data }),
    openBillingGroupSession: (tableId, groupId, data = {}) =>
      request(`/tables/${tableId}/billing-groups/${groupId}/open`, { method: 'POST', body: data }),
    transferSession: (sessionId, data) =>
      request(`/tables/sessions/${sessionId}/transfer`, { method: 'POST', body: data }),
    mergeSessions: (sessionId, data) =>
      request(`/tables/sessions/${sessionId}/merge`, { method: 'POST', body: data }),
    combinedCheckout: (sessionIds, checkoutData = {}, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/tables/sessions/combined-checkout', {
        method: 'POST',
        headers,
        body: { sessionIds, ...checkoutData }
      });
    }
  },

  // Staff Users & Roles
  users: {
    list: (params = {}) => {
      const q = new URLSearchParams();
      if (params.includeInactive !== undefined) q.set('includeInactive', params.includeInactive);
      const queryStr = q.toString();
      return request(`/users${queryStr ? `?${queryStr}` : ''}`);
    },
    create: (data) =>
      request('/users', {
        method: 'POST',
        body: {
          username: data.username,
          password: data.password,
          fullName: data.fullName || data.full_name,
          roleId: data.roleId || data.role_id,
          email: data.email || null,
          phone: data.phone || null
        }
      }),
    update: (id, data) =>
      request(`/users/${id}`, {
        method: 'PATCH',
        body: {
          fullName: data.fullName !== undefined ? data.fullName : data.full_name,
          email: data.email,
          phone: data.phone
        }
      }),
    updateRole: (id, roleId) =>
      request(`/users/${id}/role`, {
        method: 'PATCH',
        body: { roleId, role_id: roleId }
      }),
    toggleStatus: (id, isActive) =>
      request(`/users/${id}/status`, {
        method: 'PATCH',
        body: { isActive, is_active: isActive }
      }),
    resetPassword: (id, newPassword) =>
      request(`/users/${id}/reset-password`, {
        method: 'POST',
        body: { newPassword, new_password: newPassword }
      }),
    resetPin: (id, newPin) =>
      request(`/users/${id}/reset-pin`, {
        method: 'POST',
        body: { newPin, new_pin: newPin }
      })
  },

  // Roles
  roles: {
    list: () => request('/roles')
  },

  // Printers & Android Print Agents
  printers: {
    getBackendUrl: getBackendBaseUrl,
    getDetectedBackendUrl: getDetectedBackendBaseUrl,
    validateBackendUrl: validateBackendUrl,
    saveBackendUrl: (url) => {
      const res = validateBackendUrl(url);
      if (!res.valid) return res;
      try {
        localStorage.setItem(BACKEND_URL_STORAGE_KEY, res.cleanUrl);
      } catch (err) {
        return { valid: false, error: 'Storage access error: ' + err.message };
      }
      return { valid: true, cleanUrl: res.cleanUrl };
    },
    resetBackendUrl: () => {
      try {
        localStorage.removeItem(BACKEND_URL_STORAGE_KEY);
      } catch {}
      return getDetectedBackendBaseUrl();
    },
    storageKey: BACKEND_URL_STORAGE_KEY,
    list: () => request('/printers'),
    create: (data) => request('/printers', { method: 'POST', body: data }),
    update: (id, data) => request(`/printers/${id}`, { method: 'PUT', body: data }),
    testPrint: (id) => request(`/printers/${id}/test-print`, { method: 'POST' }),
    testConnection: (id) => request(`/printers/${id}/test-connection`, { method: 'POST' }),
    getMonitoring: () => request('/printers/monitoring'),
    getAlerts: () => request('/printers/alerts'),
    retryJob: (jobId) => request(`/printers/jobs/${jobId}/retry`, { method: 'POST' }),
    listAgents: () => request('/printers/agents'),
    registerAgent: (data) =>
      request('/printers/agents/register', {
        method: 'POST',
        body: {
          agentCode: data.agentCode || data.agent_code,
          agentName: data.agentName || data.agent_name,
          deviceType: data.deviceType || data.device_type || 'CASHIER_TABLET'
        }
      }),
    rotateAgentCredential: (agentId) =>
      request(`/printers/agents/${agentId}/rotate-credential`, { method: 'POST' }),
    revokeAgent: (agentId) =>
      request(`/printers/agents/${agentId}/revoke`, { method: 'POST' }),
    deleteAgent: (agentId) =>
      request(`/printers/agents/${agentId}`, { method: 'DELETE' })
  },

  // Inventory & Recipes
  inventory: {
    getOverview: () => request('/inventory/reports/current-stock'),
    listItems: (params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/items?${q.toString()}`);
    },
    getItem: (id) => request(`/inventory/items/${id}`),
    createItem: (data) =>
      request('/inventory/items', {
        method: 'POST',
        body: {
          sku: data.sku,
          name: data.name,
          description: data.description || null,
          uomId: data.uomId || data.uom_id,
          purchaseUomId: data.purchaseUomId || data.purchase_uom_id || null,
          recipeUomId: data.recipeUomId || data.recipe_uom_id || null,
          defaultLocationId: data.defaultLocationId || data.default_location_id || null,
          itemType: data.itemType || data.item_type || 'RAW_MATERIAL',
          categoryId: data.categoryId || data.category_id || null,
          brandId: data.brandId || data.brand_id || null,
          currentCost: data.currentCost !== undefined ? data.currentCost : (data.cost_price || '0.00'),
          minimumStock: data.minimumStock !== undefined ? data.minimumStock : (data.minimum_stock_level || '0'),
          reorderLevel: data.reorderLevel !== undefined ? data.reorderLevel : (data.reorder_level || '0'),
          reorderQuantity: data.reorderQuantity !== undefined ? data.reorderQuantity : (data.reorder_quantity || '0'),
          trackExpiry: Boolean(data.trackExpiry ?? data.track_expiry),
          allowNegativeStock: Boolean(data.allowNegativeStock ?? data.allow_negative_stock)
        }
      }),
    updateItem: (id, data) => request(`/inventory/items/${id}`, { method: 'PATCH', body: data }),
    toggleItemActive: (id, isActive) =>
      request(`/inventory/items/${id}/active`, { method: 'PATCH', body: { isActive } }),
    listLocations: () => request('/inventory/locations'),
    createLocation: (data) => request('/inventory/locations', { method: 'POST', body: data }),
    listUoms: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/uom${s ? `?${s}` : ''}`);
    },
    createUom: (data) => request('/inventory/uom', { method: 'POST', body: data }),
    updateUom: (id, data) => request(`/inventory/uom/${id}`, { method: 'PATCH', body: data }),
    deleteUom: (id) => request(`/inventory/uom/${id}`, { method: 'DELETE' }),
    seedStarterUoms: () => request('/inventory/uom/seed-starter', { method: 'POST' }),
    listCategories: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/categories${s ? `?${s}` : ''}`);
    },
    createCategory: (data) => request('/inventory/categories', { method: 'POST', body: data }),
    updateCategory: (id, data) => request(`/inventory/categories/${id}`, { method: 'PATCH', body: data }),
    deleteCategory: (id) => request(`/inventory/categories/${id}`, { method: 'DELETE' }),
    seedStarterCategories: () => request('/inventory/categories/seed-starter', { method: 'POST' }),
    getSetupStatus: () => request('/inventory/setup-status'),
    activateTracking: (enabled = true) =>
      request('/inventory/setup-activate', { method: 'POST', body: { enabled } }),
    listConversions: (itemId) => request(`/inventory/items/${itemId}/conversions`),
    createConversion: (itemId, data) =>
      request(`/inventory/items/${itemId}/conversions`, { method: 'POST', body: data }),
    updateConversion: (conversionId, data) =>
      request(`/inventory/conversions/${conversionId}`, { method: 'PATCH', body: data }),
    deleteConversion: (conversionId) =>
      request(`/inventory/conversions/${conversionId}`, { method: 'DELETE' }),
    previewConversion: (itemId, data) =>
      request(`/inventory/items/${itemId}/conversions/preview`, { method: 'POST', body: data }),
    getDashboard: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/dashboard${s ? `?${s}` : ''}`);
    },
    getCashierContext: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/cashier/context${s ? `?${s}` : ''}`);
    },
    initializeOpeningStock: (data) =>
      request('/inventory/opening-stock/initialize', { method: 'POST', body: data }),
    listSuppliers: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/suppliers${s ? `?${s}` : ''}`);
    },
    getSupplier: (id) => request(`/inventory/suppliers/${id}`),
    createSupplier: (data) => request('/inventory/suppliers', { method: 'POST', body: data }),
    updateSupplier: (id, data) => request(`/inventory/suppliers/${id}`, { method: 'PATCH', body: data }),
    linkSupplierIngredient: (id, data) => request(`/inventory/suppliers/${id}/ingredients`, { method: 'POST', body: data }),
    recordSupplierPayment: (id, data) => request(`/inventory/suppliers/${id}/payments`, { method: 'POST', body: data }),
    listPurchases: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/purchases${s ? `?${s}` : ''}`);
    },
    getPurchase: (id) => request(`/inventory/purchases/${id}`),
    createPurchase: (data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/inventory/purchases', { method: 'POST', headers, body: data });
    },
    receivePurchase: (id, data = {}) => request(`/inventory/purchases/${id}/receive`, { method: 'POST', body: data }),
    completePurchaseCosting: (id, items) => request(`/inventory/purchases/${id}/complete-costing`, { method: 'POST', body: { items } }),
    listStockCounts: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/stock-counts${s ? `?${s}` : ''}`);
    },
    submitStockCount: (data) => request('/inventory/stock-counts', { method: 'POST', body: data }),
    reviewStockCount: (id, data) => request(`/inventory/stock-counts/${id}/review`, { method: 'POST', body: data }),
    listWastageAdjustments: (params = {}) => {
      const q = new URLSearchParams(params);
      const s = q.toString();
      return request(`/inventory/wastage-adjustments${s ? `?${s}` : ''}`);
    },
    submitWastageAdjustment: (data) => request('/inventory/wastage-adjustments', { method: 'POST', body: data }),
    reviewWastageAdjustment: (id, data) => request(`/inventory/wastage-adjustments/${id}/review`, { method: 'POST', body: data }),
    getRecipeDashboard: (params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/recipes/dashboard?${q.toString()}`);
    },
    getRecipeCosting: (productId, params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/recipes/${productId}/costing?${q.toString()}`);
    },
    listRecipeVersions: (productId) => request(`/inventory/recipes/${productId}/versions`),
    saveRecipe: (data) => request('/inventory/recipes/save', { method: 'POST', body: data }),
    activateRecipeVersion: (recipeId) => request(`/inventory/recipes/${recipeId}/activate`, { method: 'POST', body: {} }),
    duplicateRecipe: (recipeId, targetProductId = null) =>
      request(`/inventory/recipes/${recipeId}/duplicate`, { method: 'POST', body: { targetProductId } }),
    resolveRecipeRequirements: (productId, data) =>
      request(`/inventory/recipes/${productId}/resolve`, { method: 'POST', body: data || {} }),
    listAlerts: (params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/alerts?${q.toString()}`);
    },
    listReservations: (params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/reservations?${q.toString()}`);
    },
    listBatchProductions: () => request('/inventory/batch-productions'),
    recordBatchProduction: (data) => request('/inventory/batch-productions', { method: 'POST', body: data }),
    updateShortagePolicy: (data) => request('/inventory/shortage-policy', { method: 'PATCH', body: data }),
    listAlerts: () => request('/inventory/reports/low-stock'),
    listHistory: (params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/movements?${q.toString()}`);
    },
    recordAdjustment: (data) => {
      const items = (data.items || []).map(it => ({
        inventoryItemId: it.inventoryItemId || it.item_id || it.inventory_item_id,
        quantity: it.quantity,
        unitCost: it.unitCost !== undefined ? it.unitCost : it.unit_cost,
        notes: it.notes || null
      }));
      return request('/inventory/adjustments', {
        method: 'POST',
        body: {
          locationId: data.locationId || data.location_id || null,
          adjustmentType: data.adjustmentType || data.adjustment_type || 'INCREASE',
          reason: data.reason,
          items,
          notes: data.notes || null
        }
      });
    },
    recordWastage: (data) => {
      const items = (data.items || []).map(it => ({
        inventoryItemId: it.inventoryItemId || it.item_id || it.inventory_item_id,
        quantity: it.quantity,
        unitCost: it.unitCost !== undefined ? it.unitCost : it.unit_cost,
        notes: it.notes || null
      }));
      return request('/inventory/adjustments', {
        method: 'POST',
        body: {
          locationId: data.locationId || data.location_id || null,
          adjustmentType: 'WASTAGE',
          reason: data.reason,
          items,
          notes: data.notes || null
        }
      });
    },
    recordCount: (data) => request('/inventory/counts', { method: 'POST', body: data }),
    getRecipe: (productId, version = null) =>
      request(`/inventory/recipes/${productId}${version ? `?version=${version}` : ''}`),
    listRecipes: (productId = '') =>
      productId ? request(`/inventory/recipes/${productId}`) : Promise.resolve({ data: [] }),
    createRecipe: (data) => {
      const components = (data.components || data.ingredients || []).map(c => ({
        inventoryItemId: c.inventoryItemId || c.item_id || c.inventory_item_id,
        quantity: c.quantity,
        uomId: c.uomId || c.uom_id || null
      }));
      return request('/inventory/recipes', {
        method: 'POST',
        body: {
          productId: data.productId || data.product_id,
          yieldQuantity: data.yieldQuantity || data.yield_quantity || '1',
          yieldUnit: data.yieldUnit || data.yield_unit || 'portion',
          instructions: data.instructions || null,
          components
        }
      });
    },
    getMapping: (productId) => request(`/inventory/mappings/${productId}`),
    listMappings: (productId = '') =>
      productId ? request(`/inventory/mappings/${productId}`) : Promise.resolve({ data: [] }),
    createMapping: (data) =>
      request('/inventory/mappings', {
        method: 'POST',
        body: {
          productId: data.productId || data.product_id,
          inventoryItemId: data.inventoryItemId || data.inventory_item_id || data.item_id,
          quantityMultiplier: data.quantityMultiplier || data.quantity_multiplier || data.conversion_ratio || '1.0'
        }
      })
  },

  // Business Analytics & Reports
  reports: {
    getDashboard: (params = {}) => {
      return request(`/reports/dashboard?${qs(params)}`);
    },
    getDaily: (dateOrParams, brandId) => {
      if (dateOrParams && typeof dateOrParams === 'object') {
        return request(`/reports/sales/daily?${qs(dateOrParams)}`);
      }
      const q = new URLSearchParams({ date: dateOrParams || '' });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/daily?${q.toString()}`);
    },
    getWeekly: (dateOrParams, brandId) => {
      if (dateOrParams && typeof dateOrParams === 'object') {
        return request(`/reports/sales/weekly?${qs(dateOrParams)}`);
      }
      const q = new URLSearchParams({ date: dateOrParams || '' });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/weekly?${q.toString()}`);
    },
    getMonthly: (yearOrParams, month, brandId) => {
      if (yearOrParams && typeof yearOrParams === 'object') {
        return request(`/reports/sales/monthly?${qs(yearOrParams)}`);
      }
      const q = new URLSearchParams({ year: yearOrParams, month });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/monthly?${q.toString()}`);
    },
    getFinancialYear: (yearOrParams, brandId) => {
      if (yearOrParams && typeof yearOrParams === 'object') {
        return request(`/reports/sales/financial-year?${qs(yearOrParams)}`);
      }
      const q = new URLSearchParams({ financialYear: yearOrParams });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/financial-year?${q.toString()}`);
    },
    getBrandWise: (params = {}) => request(`/reports/sales/brand-wise?${qs(params)}`),
    getProductWise: (params = {}) => request(`/reports/sales/product-wise?${qs(params)}`),
    getCategoryWise: (params = {}) => request(`/reports/sales/category-wise?${qs(params)}`),
    getHourly: (dateOrParams, brandId) => {
      if (dateOrParams && typeof dateOrParams === 'object') {
        return request(`/reports/sales/hourly?${qs(dateOrParams)}`);
      }
      const q = new URLSearchParams({ date: dateOrParams || '' });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/hourly?${q.toString()}`);
    },
    getCashierWise: (params = {}) => request(`/reports/cashier-wise?${qs(params)}`),
    getCashierWiseDetail: (cashierId, params = {}) => request(`/reports/cashier-wise/${encodeURIComponent(cashierId)}?${qs(params)}`),
    getPaymentMethods: (params = {}) => request(`/reports/payments?${qs(params)}`),
    getPayments: (params = {}) => request(`/reports/payments?${qs(params)}`),
    getCashierReconciliation: (params = {}) => request(`/reports/cashier-reconciliation?${qs(params)}`),
    getRefunds: (params = {}) => request(`/reports/refunds?${qs(params)}`),
    getTaxSummary: (params = {}) => request(`/reports/tax-summary?${qs(params)}`),
    getInventory: (locationId = '') => request(`/reports/inventory${locationId ? `?locationId=${locationId}` : ''}`),
    getWastage: (params = {}) => request(`/reports/wastage?${qs(params)}`),
    getProfitability: (params = {}) => request(`/reports/profitability${qs(params) ? `?${qs(params)}` : ''}`),
    getProductProfitability: (params = {}) => request(`/reports/product-profitability${qs(params) ? `?${qs(params)}` : ''}`),
    getProductSalesDrilldown: (productId, params = {}) =>
      request(`/reports/product-profitability/${encodeURIComponent(productId)}/sales${qs(params) ? `?${qs(params)}` : ''}`),
    getLoyaltyPerformance: (params = {}) => request(`/reports/loyalty-performance${qs(params) ? `?${qs(params)}` : ''}`),
    getSupplierFinancial: (params = {}) => request(`/reports/suppliers${qs(params) ? `?${qs(params)}` : ''}`),
    getInventoryFinancial: (params = {}) => request(`/reports/inventory-financial${qs(params) ? `?${qs(params)}` : ''}`),
    getCashMovements: (params = {}) => request(`/reports/cash-movements${qs(params) ? `?${qs(params)}` : ''}`)
  },

  // Audit Logs (Phase 13)
  audit: {
    list: (params = {}) => request(`/audit-logs?${qs(params)}`)
  },

  // Database Backup & Disaster Recovery (Phase 13)
  backup: {
    list: () => request('/backups'),
    create: () => request('/backups/create', { method: 'POST' }),
    verify: (filename) => request(`/backups/verify/${encodeURIComponent(filename)}`, { method: 'POST' }),
    testRestore: (filename) => request('/backups/restore-test', { method: 'POST', body: { filename } }),
    getDownloadUrl: (filename) => `${API_BASE}/backups/download/${encodeURIComponent(filename)}`
  },

  // Customer CRM Foundation (Feature 01 & Feature 03)
  customers: {
    list: (params = {}) => request(`/customers?${qs(params)}`),
    reconciliationAudit: () => request('/customers/reconciliation-audit'),
    lookup: (phone) => request(`/customers/lookup?phone=${encodeURIComponent(phone || '')}`),
    getById: (id) => request(`/customers/${encodeURIComponent(id)}`),
    getWhatsAppConnectLink: (id, sourceContext = 'ADMIN_CRM') =>
      request(`/customers/${encodeURIComponent(id)}/whatsapp-connect-link`, { method: 'POST', body: { sourceContext } }),
    getWhatsAppQuickDraft: (id) =>
      request(`/customers/${encodeURIComponent(id)}/whatsapp-quick-draft`),
    openWhatsAppQuickMessage: (id, payload) =>
      request(`/customers/${encodeURIComponent(id)}/whatsapp-quick-open`, { method: 'POST', body: payload }),
    getSummary: (id, params = {}) => {
      const q = qs(params);
      return request(`/customers/${encodeURIComponent(id)}/summary${q ? `?${q}` : ''}`);
    },
    getPurchases: (id, params = {}) => {
      const q = qs(params);
      return request(`/customers/${encodeURIComponent(id)}/purchases${q ? `?${q}` : ''}`);
    },
    getActivity: (id, params = {}) => {
      const q = qs(params);
      return request(`/customers/${encodeURIComponent(id)}/activity${q ? `?${q}` : ''}`);
    },
    getLoyalty: (id) => request(`/customers/${encodeURIComponent(id)}/loyalty`),
    getLoyaltyStreak: (id) => request(`/customers/${encodeURIComponent(id)}/loyalty/streak`),
    getLoyaltyRewards: (id, params = {}) => {
      const q = qs(params);
      return request(`/customers/${encodeURIComponent(id)}/loyalty/rewards${q ? `?${q}` : ''}`);
    },
    getCheckoutRewards: (id) =>
      request(`/customers/${encodeURIComponent(id)}/loyalty/checkout-rewards`),
    getLoyaltyRewardDetail: (id, rewardId) =>
      request(`/customers/${encodeURIComponent(id)}/loyalty/rewards/${encodeURIComponent(rewardId)}`),
    getLoyaltyTransactions: (id, params = {}) => {
      const q = qs(params);
      return request(`/customers/${encodeURIComponent(id)}/loyalty/transactions${q ? `?${q}` : ''}`);
    },
    registrationQr: {
      getSettings: () => request('/customers/registration-qr/settings'),
      updateSettings: (payload) => request('/customers/registration-qr/settings', { method: 'PATCH', body: payload }),
      list: () => request('/customers/registration-qr'),
      create: (payload) => request('/customers/registration-qr', { method: 'POST', body: payload }),
      update: (qrId, payload) => request(`/customers/registration-qr/${encodeURIComponent(qrId)}`, { method: 'PATCH', body: payload }),
      toggleStatus: (qrId, isActive) => request(`/customers/registration-qr/${encodeURIComponent(qrId)}/status`, { method: 'PATCH', body: { isActive } }),
      rotate: (qrId) => request(`/customers/registration-qr/${encodeURIComponent(qrId)}/rotate`, { method: 'POST' }),
      download: (qrId) => request(`/customers/registration-qr/${encodeURIComponent(qrId)}/download`)
    },
    adjustLoyaltyPoints: (id, payload, idempotencyKey) =>
      request(`/customers/${encodeURIComponent(id)}/loyalty/adjust`, {
        method: 'POST',
        body: payload,
        ...(idempotencyKey ? { headers: { 'X-Idempotency-Key': idempotencyKey } } : {})
      }),
    create: (payload) => request('/customers', { method: 'POST', body: payload }),
    update: (id, payload) => request(`/customers/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
    updateStatus: (id, isActive) =>
      request(`/customers/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { isActive } }),
    recordConsent: (id, payload) =>
      request(`/customers/${encodeURIComponent(id)}/consents`, { method: 'POST', body: payload })
  },

  // Admin Loyalty Program Customization (Feature 04)
  loyalty: {
    getSettings: () => request('/loyalty/settings'),
    updateSettings: (payload) => request('/loyalty/settings', { method: 'PATCH', body: payload }),
    listPrograms: () => request('/loyalty/programs'),
    getProgram: (id) => request(`/loyalty/programs/${encodeURIComponent(id)}`),
    createProgram: (payload) => request('/loyalty/programs', { method: 'POST', body: payload }),
    saveDraft: (id, payload) => request(`/loyalty/programs/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
    publishProgram: (id, payload = {}) =>
      request(`/loyalty/programs/${encodeURIComponent(id)}/publish`, { method: 'POST', body: payload }),
    listVersions: (id) => request(`/loyalty/programs/${encodeURIComponent(id)}/versions`),
    listRewards: (params = {}) => {
      const q = qs(params);
      return request(`/loyalty/rewards${q ? `?${q}` : ''}`);
    },
    retryReward: (rewardId) =>
      request(`/loyalty/rewards/${encodeURIComponent(rewardId)}/retry`, { method: 'POST' }),
    retryRewardQueue: (queueId) =>
      request(`/loyalty/rewards/queue/${encodeURIComponent(queueId)}/retry`, { method: 'POST' }),
    resolveRedemptionReconciliation: (redemptionId, payload) =>
      request(`/loyalty/rewards/redemptions/${encodeURIComponent(redemptionId)}/resolve`, { method: 'POST', body: payload }),
    processRecoveries: () => request('/loyalty/recoveries/process', { method: 'POST' })
  },
  publicRegistration: {
    getConfig: (token) => request(`/public/customer-registration/${encodeURIComponent(token)}`),
    submit: (token, payload) => request(`/public/customer-registration/${encodeURIComponent(token)}`, { method: 'POST', body: payload })
  },
  groupCheckin: {
    getSettings: () => request('/group-checkins/settings'),
    updateSettings: (payload) => request('/group-checkins/settings', { method: 'PATCH', body: payload }),
    listAdminSessions: (params = {}) => {
      const q = qs(params);
      return request(`/group-checkins/admin/sessions${q ? `?${q}` : ''}`);
    },
    retryLoyalty: (participantId) =>
      request(`/group-checkins/participants/${encodeURIComponent(participantId)}/retry-loyalty`, { method: 'POST' }),
    getInvoiceDetails: (invoiceId) => request(`/group-checkins/invoices/${encodeURIComponent(invoiceId)}`),
    createSession: (invoiceId, payload = {}) =>
      request(`/group-checkins/invoices/${encodeURIComponent(invoiceId)}/session`, { method: 'POST', body: payload }),
    addParticipant: (invoiceId, payload) =>
      request(`/group-checkins/invoices/${encodeURIComponent(invoiceId)}/participants`, { method: 'POST', body: payload }),
    rotateSession: (sessionId) =>
      request(`/group-checkins/sessions/${encodeURIComponent(sessionId)}/rotate`, { method: 'POST' }),
    closeSession: (sessionId) =>
      request(`/group-checkins/sessions/${encodeURIComponent(sessionId)}/close`, { method: 'POST' }),
    getSessionQr: (sessionId) =>
      request(`/group-checkins/sessions/${encodeURIComponent(sessionId)}/qr`),
    approveClaim: (claimId) =>
      request(`/group-checkins/claims/${encodeURIComponent(claimId)}/approve`, { method: 'POST' }),
    rejectClaim: (claimId, reason) =>
      request(`/group-checkins/claims/${encodeURIComponent(claimId)}/reject`, { method: 'POST', body: { reason } })
  },
  publicGroupCheckin: {
    _fetch: async (path, { method = 'GET', body = undefined, csrfToken = '' } = {}) => {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (csrfToken) headers['X-Customer-CSRF'] = csrfToken;
      const res = await fetch(`${API_BASE}/public/group-checkins${path}`, {
        method,
        credentials: 'include',
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw Object.assign(new Error(json?.error?.message || 'Bill check-in request failed.'), {
          status: res.status,
          code: json?.error?.code,
          details: json?.error?.details
        });
      }
      return json;
    },
    getConfig: (token) => api.publicGroupCheckin._fetch(`/${encodeURIComponent(token)}`),
    getSessionSummary: (token) => api.publicGroupCheckin._fetch(`/${encodeURIComponent(token)}/session-summary`),
    submitAuthenticatedClaim: (token, payload, csrfToken) =>
      api.publicGroupCheckin._fetch(`/${encodeURIComponent(token)}/authenticated-claim`, {
        method: 'POST',
        body: payload,
        csrfToken
      }),
    requestMobileOtp: (token, payload) =>
      api.publicGroupCheckin._fetch(`/${encodeURIComponent(token)}/mobile-otp/request`, {
        method: 'POST',
        body: payload
      }),
    verifyMobileOtp: (token, payload) =>
      api.publicGroupCheckin._fetch(`/${encodeURIComponent(token)}/mobile-otp/verify`, {
        method: 'POST',
        body: payload
      }),
    completeVerifiedRegistrationAndClaim: (token, payload) =>
      api.publicGroupCheckin._fetch(`/${encodeURIComponent(token)}/mobile-otp/complete-and-claim`, {
        method: 'POST',
        body: payload
      }),
    submitClaim: (token, payload) =>
      api.publicGroupCheckin._fetch(`/${encodeURIComponent(token)}/claims`, { method: 'POST', body: payload })
  },
  digitalMenu: {
    getSettings: () => request('/digital-menu/settings'),
    updateSettings: (payload) => request('/digital-menu/settings', { method: 'PATCH', body: payload }),
    getCatalog: () => request('/digital-menu/catalog'),
    saveCatalog: (payload) => request('/digital-menu/catalog', { method: 'PUT', body: payload }),
    getPreview: () => request('/digital-menu/preview'),
    listQrCodes: () => request('/digital-menu/qr-codes'),
    createQr: (payload) => request('/digital-menu/qr-codes', { method: 'POST', body: payload }),
    toggleQrStatus: (id, isActive) =>
      request(`/digital-menu/qr-codes/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { isActive } }),
    rotateQr: (id) =>
      request(`/digital-menu/qr-codes/${encodeURIComponent(id)}/rotate`, { method: 'POST' }),
    downloadQr: (id) =>
      request(`/digital-menu/qr-codes/${encodeURIComponent(id)}/download`)
  },
  publicDigitalMenu: {
    getMenu: (token) => request(`/public/digital-menu/${encodeURIComponent(token)}`),
    subscribeMenuStream: (token, { onEvent, onStatusChange } = {}) =>
      subscribeSseStream({
        url: `${API_BASE}/public/digital-menu/${encodeURIComponent(token)}/stream`,
        onEvent,
        onStatusChange
      })
  },
  publicQrOrdering: {
    getSession: (token) =>
      request(`/public/qr-orders/${encodeURIComponent(token)}/session`, { credentials: 'include' }),
    saveDraftCart: (token, items) =>
      request(`/public/qr-orders/${encodeURIComponent(token)}/cart`, {
        method: 'PUT',
        credentials: 'include',
        body: { items }
      }),
    subscribeEvents: (token, { trackingToken = '', onEvent, onStatusChange } = {}) => {
      const qs = trackingToken ? `?trackingToken=${encodeURIComponent(trackingToken)}` : '';
      return subscribeSseStream({
        url: `${API_BASE}/public/qr-orders/${encodeURIComponent(token)}/events${qs}`,
        credentials: 'include',
        onEvent,
        onStatusChange
      });
    },
    previewOrder: (token, payload) =>
      request(`/public/qr-orders/${encodeURIComponent(token)}/preview`, {
        method: 'POST',
        credentials: 'include',
        body: payload
      }),
    submitOrder: (token, payload) =>
      request(`/public/qr-orders/${encodeURIComponent(token)}/orders`, {
        method: 'POST',
        credentials: 'include',
        body: payload
      }),
    trackOrder: (trackingToken) =>
      request(`/public/qr-orders/track/${encodeURIComponent(trackingToken)}`, {
        credentials: 'include'
      })
  },
  realtime: {
    subscribeCashierStream: ({ onEvent, onStatusChange } = {}) =>
      subscribeSseStream({
        url: `${API_BASE}/realtime/cashier/stream`,
        getHeaders: () => {
          const t = getToken();
          return t ? { Authorization: `Bearer ${t}` } : {};
        },
        onEvent,
        onStatusChange
      })
  },
  qrOrdering: {
    getSettings: () => request('/qr-ordering/settings'),
    updateSettings: (payload) => request('/qr-ordering/settings', { method: 'PUT', body: payload }),
    listOrders: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.status) qs.set('status', params.status);
      if (params.limit) qs.set('limit', String(params.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request(`/qr-ordering/orders${suffix}`);
    },
    acceptOrder: (orderId) =>
      request(`/qr-ordering/orders/${encodeURIComponent(orderId)}/accept`, { method: 'POST' }),
    rejectOrder: (orderId, reason) =>
      request(`/qr-ordering/orders/${encodeURIComponent(orderId)}/reject`, { method: 'POST', body: { reason } }),
    updateStatus: (orderId, status) =>
      request(`/qr-ordering/orders/${encodeURIComponent(orderId)}/status`, { method: 'PATCH', body: { status } }),
    cancelOrder: (orderId, reason) =>
      request(`/qr-ordering/orders/${encodeURIComponent(orderId)}/cancel`, { method: 'POST', body: { reason } })
  },
  publicCustomerPortal: {
    getEntry: (publicToken) =>
      fetch(`${API_BASE}/public/customer-portal/${encodeURIComponent(publicToken)}`, {
        method: 'GET',
        credentials: 'include'
      }).then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error(json?.error?.message || 'Portal unavailable'), { status: r.status, code: json?.error?.code, details: json?.error?.details });
        return json;
      }),
    requestOtp: (publicToken, payload) =>
      fetch(`${API_BASE}/public/customer-portal/${encodeURIComponent(publicToken)}/auth/request`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error(json?.error?.message || 'OTP request failed'), { status: r.status, code: json?.error?.code, details: json?.error?.details });
        return json;
      }),
    verifyOtp: (publicToken, payload) =>
      fetch(`${API_BASE}/public/customer-portal/${encodeURIComponent(publicToken)}/auth/verify`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error(json?.error?.message || 'Verification failed'), { status: r.status, code: json?.error?.code, details: json?.error?.details });
        return json;
      }),
    completeRegistration: (publicToken, payload) =>
      fetch(`${API_BASE}/public/customer-portal/${encodeURIComponent(publicToken)}/auth/register`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error(json?.error?.message || 'Registration failed'), { status: r.status, code: json?.error?.code, details: json?.error?.details });
        return json;
      })
  },
  customerPortal: {
    subscribeStream: ({ onEvent, onStatusChange } = {}) =>
      subscribeSseStream({
        url: `${API_BASE}/customer-portal/me/stream`,
        credentials: 'include',
        onEvent,
        onStatusChange
      }),
    _request: async (path, { method = 'GET', body = undefined, csrfToken = '' } = {}) => {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (csrfToken) headers['X-Customer-CSRF'] = csrfToken;
      const res = await fetch(`${API_BASE}/customer-portal${path}`, {
        method,
        credentials: 'include',
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(json?.error?.message || 'Portal request failed'), { status: res.status, code: json?.error?.code });
      return json;
    },
    restoreSession: () => api.customerPortal._request('/me/session'),
    getDashboard: () => api.customerPortal._request('/me/dashboard'),
    getRewards: (params = {}) => api.customerPortal._request(`/me/rewards${qs(params) ? `?${qs(params)}` : ''}`),
    getPoints: (params = {}) => api.customerPortal._request(`/me/points${qs(params) ? `?${qs(params)}` : ''}`),
    getActivity: (params = {}) => api.customerPortal._request(`/me/activity${qs(params) ? `?${qs(params)}` : ''}`),
    updateProfile: (payload, csrfToken) => api.customerPortal._request('/me/profile', { method: 'PATCH', body: payload, csrfToken }),
    issueIdentificationToken: (csrfToken) => api.customerPortal._request('/me/identification-token', { method: 'POST', body: {}, csrfToken }),
    logout: (csrfToken) => api.customerPortal._request('/me/logout', { method: 'POST', body: {}, csrfToken })
  },
  customerPortalAdmin: {
    getSettings: () => request('/admin/customer-portal/settings'),
    updateSettings: (payload) => request('/admin/customer-portal/settings', { method: 'PUT', body: payload }),
    listQrCodes: () => request('/admin/customer-portal/qr-codes'),
    createQr: (payload) => request('/admin/customer-portal/qr-codes', { method: 'POST', body: payload }),
    toggleQrStatus: (qrId, isActive) =>
      request(`/admin/customer-portal/qr-codes/${encodeURIComponent(qrId)}/status`, { method: 'PATCH', body: { isActive } }),
    rotateQr: (qrId) =>
      request(`/admin/customer-portal/qr-codes/${encodeURIComponent(qrId)}/rotate`, { method: 'POST' }),
    downloadQr: (qrId) =>
      request(`/admin/customer-portal/qr-codes/${encodeURIComponent(qrId)}/download`),
    revokeCustomerSessions: (customerId, reason) =>
      request(`/admin/customer-portal/customers/${encodeURIComponent(customerId)}/revoke-sessions`, { method: 'POST', body: { reason } }),
    identifyCustomer: (token) =>
      request('/admin/customer-portal/identify', { method: 'POST', body: { token } })
  },
  whatsappAutomation: {
    getSettings: () => request('/whatsapp-automation/settings'),
    updateSettings: (payload) => request('/whatsapp-automation/settings', { method: 'PUT', body: payload }),
    saveQuickTemplates: (payload) => request('/whatsapp-automation/quick-templates', { method: 'PUT', body: payload }),
    listTemplates: () => request('/whatsapp-automation/templates'),
    saveTemplate: (payload) => request('/whatsapp-automation/templates', { method: 'POST', body: payload }),
    verifyTemplate: (templateId) =>
      request(`/whatsapp-automation/templates/${encodeURIComponent(templateId)}/verify`, { method: 'POST', body: {} }),
    previewTemplate: (templateId) =>
      request(`/whatsapp-automation/templates/${encodeURIComponent(templateId)}/preview`, { method: 'POST', body: {} }),
    listRules: () => request('/whatsapp-automation/rules'),
    updateRule: (eventType, payload) =>
      request(`/whatsapp-automation/rules/${encodeURIComponent(eventType)}`, { method: 'PUT', body: payload }),
    listOutbox: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.page) qs.set('page', String(params.page));
      if (params.limit) qs.set('limit', String(params.limit));
      if (params.status && params.status !== 'ALL') qs.set('status', params.status);
      if (params.event_type && params.event_type !== 'ALL') qs.set('eventType', params.event_type);
      const qStr = qs.toString();
      return request(`/whatsapp-automation/outbox${qStr ? `?${qStr}` : ''}`);
    },
    retryOutbox: (messageId, confirmRetry = false) =>
      request(`/whatsapp-automation/outbox/${encodeURIComponent(messageId)}/retry`, {
        method: 'POST',
        body: { confirm_retry: Boolean(confirmRetry) }
      }),
    cancelOutbox: (messageId) =>
      request(`/whatsapp-automation/outbox/${encodeURIComponent(messageId)}/cancel`, { method: 'POST', body: {} })
  },
  expenses: {
    listCategories: (params = {}) => request(`/expenses/categories${qs(params) ? `?${qs(params)}` : ''}`),
    createCategory: (data) => request('/expenses/categories', { method: 'POST', body: data }),
    updateCategory: (id, data) => request(`/expenses/categories/${encodeURIComponent(id)}`, { method: 'PATCH', body: data }),
    seedStarterCategories: () => request('/expenses/categories/seed-starter', { method: 'POST' }),
    getDashboard: (params = {}, reqOpts = {}) =>
      request(`/expenses/dashboard${qs(params) ? `?${qs(params)}` : ''}`, reqOpts),
    getDetail: (id) => request(`/expenses/${encodeURIComponent(id)}`),
    listRecurring: () => request('/expenses/recurring'),
    createRecurring: (data) => request('/expenses/recurring', { method: 'POST', body: data }),
    updateRecurring: (id, data) => request(`/expenses/recurring/${encodeURIComponent(id)}`, { method: 'PATCH', body: data }),
    generateDueRecurring: () => request('/expenses/recurring/generate-due', { method: 'POST' }),
    create: (data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/expenses', { method: 'POST', headers, body: data });
    },
    review: (id, data) => request(`/expenses/${encodeURIComponent(id)}/review`, { method: 'POST', body: data }),
    correct: (id, data) => request(`/expenses/${encodeURIComponent(id)}`, { method: 'PATCH', body: data }),
    recordPayment: (id, data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/expenses/${encodeURIComponent(id)}/payments`, { method: 'POST', headers, body: data });
    },
    reversePayment: (paymentId, data) =>
      request(`/expenses/payments/${encodeURIComponent(paymentId)}/reverse`, { method: 'POST', body: data }),
    uploadTempAttachment: (file) => {
      const fd = new FormData();
      fd.append('file', file);
      return request('/expenses/attachments/upload', { method: 'POST', body: fd });
    },
    uploadAttachment: (id, file) => {
      const fd = new FormData();
      fd.append('file', file);
      return request(`/expenses/${encodeURIComponent(id)}/attachment`, { method: 'POST', body: fd });
    },
    downloadAttachment: async (id) => {
      const token = getToken();
      const res = await fetch(`${API_BASE}/expenses/${encodeURIComponent(id)}/attachment`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (!res.ok) throw new Error('Failed to download attachment');
      return res.blob();
    }
  }
};
