/**
 * 8it Cafe — Shared Financial Formatting, Date & Dynamic Metadata Helpers
 * Used identically across UI summary screens, print previews, and PDF exports.
 */

export const REPORT_COLORS = {
  background: '#FFFFFF',
  surfaceLight: '#F8FAFC',
  textPrimary: '#111827',
  textSecondary: '#64748B',
  borderSubtle: '#E2E8F0',
  textMuted: '#94A3B8',
  dangerText: '#B91C1C',
  warningBg: '#FFFBEB',
  warningBorder: '#FDE68A',
  warningText: '#92400E'
};

/**
 * Strips literal "undefined", "null", "NaN", and trims strings safely.
 */
export function safeText(val, fallback = '') {
  if (val === null || val === undefined) return fallback;
  const s = String(val).trim();
  if (!s || s === 'undefined' || s === 'null' || s === 'NaN') return fallback;
  return s;
}

/**
 * Formats a numeric value or decimal string using exact Indian grouping (##,##,###.00)
 * without float rounding drift.
 */
export function formatIndianNumber(val, decimals = 2) {
  if (val === null || val === undefined || val === '' || val === 'undefined' || val === 'NaN') {
    return decimals > 0 ? `0.${'0'.repeat(decimals)}` : '0';
  }
  const raw = String(val).replace(/,/g, '').trim();
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return decimals > 0 ? `0.${'0'.repeat(decimals)}` : '0';
  }

  // Round to requested decimals consistently
  const negative = num < 0;
  const absStr = Math.abs(num).toFixed(decimals);
  const [intPart, decPart] = absStr.split('.');

  // Indian numbering system: last 3 digits, then groups of 2
  let formattedInt = intPart;
  if (intPart.length > 3) {
    const lastThree = intPart.slice(-3);
    const rest = intPart.slice(0, -3);
    formattedInt = `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${lastThree}`;
  }

  const signed = `${negative ? '-' : ''}${formattedInt}`;
  return decimals > 0 ? `${signed}.${decPart}` : signed;
}

/**
 * Formats monetary values in INR with Indian numbering and ₹ symbol.
 */
export function formatINR(val, decimals = 2) {
  const raw = String(val ?? '0').replace(/,/g, '').trim();
  const num = Number(raw);
  if (!Number.isFinite(num)) return decimals > 0 ? `₹0.${'0'.repeat(decimals)}` : '₹0';
  const negative = num < 0;
  const absFormatted = formatIndianNumber(Math.abs(num), decimals);
  return negative ? `-₹${absFormatted}` : `₹${absFormatted}`;
}

export function formatInt(val) {
  return formatIndianNumber(Math.round(Number(val || 0) || 0), 0);
}

/**
 * Returns current date in Asia/Kolkata as YYYY-MM-DD.
 */
export function getISTTodayStr() {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date());
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function formatGeneratedTimestampIST(date = new Date()) {
  try {
    const d = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }).format(date);
    return `${d} IST`;
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ');
  }
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDisplayDate(dateStr) {
  const s = safeText(dateStr);
  if (!s) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) {
    const monthIdx = parseInt(m[2], 10) - 1;
    return `${m[3]} ${SHORT_MONTHS[monthIdx] || m[2]} ${m[1]}`;
  }
  const ym = /^(\d{4})-(\d{2})$/.exec(s);
  if (ym) {
    const monthIdx = parseInt(ym[2], 10) - 1;
    return `${SHORT_MONTHS[monthIdx] || ym[2]} ${ym[1]}`;
  }
  return s;
}

export function formatPeriodDisplay(startDate, endDate, fallbackLabel = '') {
  const s = safeText(startDate);
  const e = safeText(endDate);
  if (s && e) {
    if (s === e) return formatDisplayDate(s);
    return `${formatDisplayDate(s)} to ${formatDisplayDate(e)}`;
  }
  if (s) return formatDisplayDate(s);
  return safeText(fallbackLabel, getISTTodayStr());
}

/**
 * Resolves a human-readable, un-abbreviated Report Title based on reportType & periodPreset.
 */
export function resolveReportTitle({ reportType = 'summary', preset = 'today', isConsolidated = false }) {
  switch (reportType) {
    case 'payments':
      return 'Payment Summary';
    case 'gst':
      return 'GST Summary';
    case 'products':
      return 'Product Sales Summary';
    case 'daily_breakdown':
      return 'Daily Sales Summary';
    case 'weekly_breakdown':
      return 'Weekly Sales Summary';
    case 'monthly_breakdown':
      return 'Monthly Sales Summary';
    case 'yearly_breakdown':
      return 'Yearly Sales Summary';
    case 'consolidated':
      return 'Consolidated Sales Summary';
    case 'summary':
    default: {
      if (preset === 'today' || preset === 'yesterday' || preset === 'daily') {
        return 'Daily Sales Summary';
      }
      if (preset === 'this_week' || preset === 'last_week' || preset === 'weekly') {
        return 'Weekly Sales Summary';
      }
      if (preset === 'this_month' || preset === 'last_month' || preset === 'monthly') {
        return 'Monthly Sales Summary';
      }
      if (
        preset === 'this_year' ||
        preset === 'last_year' ||
        preset === 'this_financial_year' ||
        preset === 'last_financial_year' ||
        preset === 'yearly' ||
        preset === 'fy'
      ) {
        return 'Yearly Sales Summary';
      }
      if (preset === 'custom') {
        return 'Custom Period Sales Summary';
      }
      return isConsolidated ? 'Consolidated Sales Summary' : 'Sales Summary';
    }
  }
}

/**
 * Normalizes company DTO (camelCase or snake_case) without hardcoding names.
 */
export function resolveCompanyMeta(company) {
  const c = company || {};
  const businessName =
    safeText(c.tradeName) ||
    safeText(c.trade_name) ||
    safeText(c.legalName) ||
    safeText(c.legal_name) ||
    'HealthyCafe';
  const legalName = safeText(c.legalName) || safeText(c.legal_name) || businessName;
  const gstin = safeText(c.gstin);
  const addressParts = [
    safeText(c.addressLine1 || c.address_line1),
    safeText(c.addressLine2 || c.address_line2),
    safeText(c.city),
    safeText(c.stateName || c.state_name),
    safeText(c.pincode)
  ].filter(Boolean);
  const phone = safeText(c.phone);
  const logoUrl = safeText(c.logoUrl || c.logo_url) || '/icons/icon-192x192.png';

  return {
    businessName,
    legalName,
    gstin,
    address: addressParts.join(', '),
    phone,
    logoUrl
  };
}

/**
 * Resolves outlet selection text dynamically from the brands list.
 */
export function resolveOutletMeta(brands = [], selectedBrandId = '') {
  const list = Array.isArray(brands) ? brands : [];
  if (!selectedBrandId) {
    const names = list.map((b) => safeText(b.name || b.brandName || b.brand_name)).filter(Boolean);
    return {
      isConsolidated: true,
      outletLabel: 'Consolidated (All Outlets)',
      outletNamesText: names.length > 0 ? names.join(', ') : 'All Outlets',
      outletCount: names.length
    };
  }
  const match = list.find((b) => String(b.id) === String(selectedBrandId));
  const name = safeText(match?.name || match?.brandName || match?.brand_name, 'Selected Outlet');
  return {
    isConsolidated: false,
    outletLabel: name,
    outletNamesText: name,
    outletCount: 1
  };
}

/**
 * Builds meaningful, filesystem-safe PDF filenames dynamically.
 */
export function buildReportFilename({ reportType = 'summary', preset = 'today', startDate, endDate, outletLabel = 'consolidated' }) {
  const slugify = (str) =>
    String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'report';

  const titleSlug = slugify(resolveReportTitle({ reportType, preset }));
  const outletSlug = slugify(outletLabel.replace(/consolidated \(all outlets\)/i, 'consolidated'));
  const s = safeText(startDate, getISTTodayStr());
  const e = safeText(endDate, s);
  const datePart = s === e ? s : `${s}-to-${e}`;

  return `healthycafe-${titleSlug}-${outletSlug}-${datePart}.pdf`;
}
