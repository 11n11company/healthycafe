/**
 * Pure formatting, status badge projection, and achievement-to-reward mapping
 * helpers for Customer Rewards & Admin Reward Management (Feature 07).
 */

export const REWARD_STATUS_FILTERS = [
  { value: '', label: 'All Rewards' },
  { value: 'AVAILABLE', label: 'Available' },
  { value: 'RESERVED', label: 'Reserved at Checkout' },
  { value: 'REDEEMED', label: 'Redeemed' },
  { value: 'FULFILLED', label: 'Fulfilled (Bonus Points)' },
  { value: 'BLOCKED', label: 'Blocked / Attention' },
  { value: 'EXPIRED', label: 'Expired' },
  { value: 'REVOKED', label: 'Revoked' }
];

export function formatRewardValue(reward) {
  if (!reward) return '—';
  const qty = Number(reward.reward_quantity || 1);
  switch (reward.reward_type) {
    case 'FREE_PRODUCT':
      return `${qty} × ${reward.reward_product_name || 'Free Product'}`;
    case 'PERCENT_DISCOUNT':
      return `${Number(reward.reward_discount_percent || 0).toFixed(2)}% Off`;
    case 'FIXED_DISCOUNT':
      return `₹${Number(reward.reward_discount_amount || 0).toFixed(2)} Off`;
    case 'BONUS_POINTS':
      return `${Number(reward.reward_bonus_points || 0).toLocaleString('en-IN')} Bonus Points`;
    default:
      return reward.reward_type || 'Reward';
  }
}

export function getRewardStatusBadge(reward) {
  const status = (reward?.effective_status || reward?.status || 'PENDING').toUpperCase();
  switch (status) {
    case 'AVAILABLE':
      return { label: 'Available', variant: 'success' };
    case 'RESERVED':
      return { label: 'Reserved', variant: 'warning' };
    case 'REDEEMED':
      return { label: 'Redeemed', variant: 'neutral' };
    case 'FULFILLED':
      return { label: 'Points Credited', variant: 'success' };
    case 'BLOCKED':
      return { label: 'Blocked', variant: 'warning' };
    case 'EXPIRED':
      return { label: 'Expired', variant: 'neutral' };
    case 'REVOKED':
      return { label: 'Revoked', variant: 'danger' };
    case 'PENDING':
    default:
      return { label: 'Pending Issuance', variant: 'warning' };
  }
}

export function getAchievementRewardStatusPresentation(achievement) {
  if (!achievement) return { label: 'Awaiting issuance', variant: 'neutral' };
  if (achievement.status === 'REVOKED' || achievement.reward_effective_status === 'REVOKED') {
    return { label: 'Reward revoked', variant: 'danger' };
  }
  const eff = (achievement.reward_effective_status || '').toUpperCase();
  switch (eff) {
    case 'AVAILABLE':
      return { label: 'Reward issued', variant: 'success' };
    case 'RESERVED':
      return { label: 'Reserved at checkout', variant: 'warning' };
    case 'REDEEMED':
      return { label: 'Reward redeemed', variant: 'neutral' };
    case 'FULFILLED':
      return { label: 'Points credited', variant: 'success' };
    case 'BLOCKED':
      return { label: 'Issuance requires attention', variant: 'warning' };
    case 'EXPIRED':
      return { label: 'Reward expired', variant: 'neutral' };
    default:
      return { label: 'Awaiting issuance', variant: 'neutral' };
  }
}
