/**
 * Pure formatting, badge projection, and validation helpers
 * for Customer Loyalty Points Balance & Ledger (Feature 05).
 */

export const POINT_TX_FILTER_OPTIONS = [
  { value: '', label: 'All Transactions' },
  { value: 'EARN', label: 'Purchase Earn' },
  { value: 'REFUND_REVERSAL', label: 'Refund Reversal' },
  { value: 'CREDIT_NOTE_REVERSAL', label: 'Credit Note Reversal' },
  { value: 'DELETE_REVERSAL', label: 'Invoice Deleted' },
  { value: 'RESTORE_CREDIT', label: 'Invoice Restored' },
  { value: 'ADMIN_ADJUSTMENT', label: 'Manual Adjustment' }
];

export function formatPointsDelta(delta) {
  const n = Number(delta || 0);
  if (!Number.isFinite(n) || n === 0) return '0';
  return n > 0 ? `+${n.toLocaleString('en-IN')}` : n.toLocaleString('en-IN');
}

export function getPointsTransactionBadge(type) {
  switch (type) {
    case 'EARN':
      return { label: 'Earned', variant: 'success' };
    case 'RESTORE_CREDIT':
      return { label: 'Restored', variant: 'success' };
    case 'REFUND_REVERSAL':
      return { label: 'Refund Reversal', variant: 'danger' };
    case 'CREDIT_NOTE_REVERSAL':
      return { label: 'Credit Note Reversal', variant: 'danger' };
    case 'DELETE_REVERSAL':
      return { label: 'Invoice Deleted', variant: 'warning' };
    case 'VOID_REVERSAL':
      return { label: 'Invoice Voided', variant: 'neutral' };
    case 'ADMIN_ADJUSTMENT':
      return { label: 'Manual Adjustment', variant: 'warning' };
    default:
      return { label: type || 'Unknown', variant: 'neutral' };
  }
}

export function mapLoyaltyAccountOverview(data) {
  if (!data || typeof data !== 'object') {
    return {
      balance: 0,
      lifetimeEarned: 0,
      lifetimeReversed: 0,
      loyaltyConsent: false,
      whatsappConsent: false,
      lastEarnedAt: null,
      lastTransactionAt: null
    };
  }
  return {
    balance: Number(data.points_balance ?? 0),
    lifetimeEarned: Number(data.lifetime_points_earned ?? 0),
    lifetimeReversed: Number(data.lifetime_points_reversed ?? 0),
    loyaltyConsent: Boolean(data.loyalty_consent),
    whatsappConsent: Boolean(data.whatsapp_consent),
    lastEarnedAt: data.last_earned_at || null,
    lastTransactionAt: data.last_transaction_at || null
  };
}

export function validateManualAdjustmentForm(form = {}) {
  const rawDelta = String(form.pointsDelta ?? '').trim();
  if (!/^-?\d+$/.test(rawDelta)) {
    return { valid: false, error: 'Enter a whole integer points amount (e.g. 25 or -10).' };
  }
  const delta = Number(rawDelta);
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000000) {
    return { valid: false, error: 'Points adjustment must be a non-zero integer within ±1,000,000.' };
  }
  const reason = typeof form.reason === 'string' ? form.reason.trim() : '';
  if (reason.length < 3 || reason.length > 300) {
    return { valid: false, error: 'Reason must be between 3 and 300 characters.' };
  }
  return { valid: true, delta, reason };
}
