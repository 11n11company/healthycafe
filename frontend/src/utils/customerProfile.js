/**
 * Pure formatting, validation, and projection helpers for Customer Profile
 * purchase history & activity metrics (Feature 03).
 */

export const CUSTOMER_PROFILE_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'purchases', label: 'Purchase History' },
  { id: 'activity', label: 'Activity History' },
  { id: 'consents', label: 'Consent History' }
];

export function formatINRCurrency(amount) {
  const num = Number(amount || 0);
  if (!Number.isFinite(num)) return '₹0.00';
  return '₹' + num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

export function validateProfileDateRange(startDate, endDate) {
  const cleanStart = typeof startDate === 'string' ? startDate.trim() : '';
  const cleanEnd = typeof endDate === 'string' ? endDate.trim() : '';
  const re = /^\d{4}-\d{2}-\d{2}$/;

  if (cleanStart && !re.test(cleanStart)) {
    return { valid: false, error: 'Start date must be YYYY-MM-DD.' };
  }
  if (cleanEnd && !re.test(cleanEnd)) {
    return { valid: false, error: 'End date must be YYYY-MM-DD.' };
  }
  if (cleanStart && cleanEnd && cleanStart > cleanEnd) {
    return { valid: false, error: 'Start date cannot be after end date.' };
  }
  return { valid: true, startDate: cleanStart, endDate: cleanEnd };
}

export function mapCustomerOverview(summary) {
  if (!summary || typeof summary !== 'object') {
    return {
      completedPurchases: 0,
      distinctPurchaseDays: 0,
      grossAmount: '0.00',
      refundAdjustments: '0.00',
      netSpend: '0.00',
      averageOrderValue: '0.00',
      firstPurchaseDate: null,
      lastPurchaseDate: null,
      daysSinceLastPurchase: null,
      timezone: 'Asia/Kolkata',
      excludedCounts: { refunded: 0, voided: 0, deleted: 0, pending: 0 }
    };
  }

  return {
    completedPurchases: Number(summary.total_valid_purchases || 0),
    distinctPurchaseDays: Number(summary.distinct_purchase_days || 0),
    grossAmount: String(summary.gross_purchase_amount ?? '0.00'),
    refundAdjustments: String(summary.total_refund_adjustments ?? '0.00'),
    historicalGrossAmount: String(summary.historical_gross_amount ?? summary.gross_purchase_amount ?? '0.00'),
    lifetimeRefunds: String(summary.lifetime_refund_adjustments ?? summary.total_refund_adjustments ?? '0.00'),
    netSpend: String(summary.net_lifetime_spending ?? '0.00'),
    averageOrderValue: String(summary.average_net_order_value ?? '0.00'),
    firstPurchaseDate: summary.first_purchase_date || null,
    lastPurchaseDate: summary.last_purchase_date || null,
    daysSinceLastPurchase: summary.days_since_last_purchase ?? null,
    timezone: summary.timezone || 'Asia/Kolkata',
    excludedCounts: summary.excluded_counts || { refunded: 0, voided: 0, deleted: 0, pending: 0 }
  };
}

export function getPurchaseStatusBadge(row) {
  if (!row) return { label: 'Unknown', variant: 'neutral' };
  const status = row.invoice_status || row.payment_status;
  if (status === 'DELETED' || row.is_deleted) {
    return { label: 'Deleted', variant: 'danger' };
  }
  if (status === 'VOIDED') {
    return { label: 'Voided', variant: 'neutral' };
  }
  if (status === 'PENDING') {
    return { label: 'Pending', variant: 'warning' };
  }
  if (status === 'REFUNDED') {
    return { label: 'Refunded', variant: 'danger' };
  }
  if (status === 'PAID' && Number(row.refund_adjustment || 0) > 0) {
    return { label: 'Paid (Partial Refund)', variant: 'warning' };
  }
  if (status === 'PAID') {
    return { label: 'Paid', variant: 'success' };
  }
  return { label: status || 'Unknown', variant: 'neutral' };
}

export function buildCustomerHistoryQuery({ startDate = '', endDate = '', status = 'all', page = 1, limit = 10 } = {}) {
  const params = { page, limit };
  if (startDate && startDate.trim()) params.startDate = startDate.trim();
  if (endDate && endDate.trim()) params.endDate = endDate.trim();
  if (status && status !== 'all') params.status = status;
  return params;
}
