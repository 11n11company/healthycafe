/**
 * Pure checkout reward selection, stale quote protection, and display helpers (Feature 08).
 * Never computes authoritative monetary discounts client-side — server quote is always authoritative.
 */

export function createInitialCheckoutRewardState() {
  return {
    loading: false,
    quoting: false,
    rewards: [],
    selectedRewardId: null,
    quotedCalculation: null,
    reservation: null,
    error: ''
  };
}

export function checkoutRewardReducer(state, action) {
  switch (action.type) {
    case 'RESET':
      return createInitialCheckoutRewardState();
    case 'LOAD_START':
      return {
        ...state,
        loading: true,
        error: ''
      };
    case 'LOAD_SUCCESS':
      return {
        ...state,
        loading: false,
        rewards: Array.isArray(action.rewards) ? action.rewards : [],
        error: ''
      };
    case 'LOAD_ERROR':
      return {
        ...state,
        loading: false,
        rewards: [],
        error: action.error || 'Failed to load eligible rewards.'
      };
    case 'QUOTE_START':
      return {
        ...state,
        quoting: true,
        selectedRewardId: action.rewardId || null,
        error: ''
      };
    case 'QUOTE_SUCCESS':
      return {
        ...state,
        quoting: false,
        selectedRewardId: action.rewardId || null,
        quotedCalculation: action.calculation || null,
        error: ''
      };
    case 'QUOTE_ERROR':
      return {
        ...state,
        quoting: false,
        selectedRewardId: null,
        quotedCalculation: null,
        error: action.error || 'Selected reward is not eligible for this order.'
      };
    case 'CLEAR_SELECTION':
      return {
        ...state,
        quoting: false,
        selectedRewardId: null,
        quotedCalculation: null,
        reservation: null,
        error: ''
      };
    case 'SET_RESERVATION':
      return {
        ...state,
        reservation: action.reservation || null
      };
    default:
      return state;
  }
}

export function isZeroPayableWithReward(calculation, selectedRewardId) {
  if (!calculation || !selectedRewardId) return false;
  return Number(calculation.grandTotal ?? calculation.grand_total ?? 0) === 0;
}

export function formatCheckoutRewardSummary(reward) {
  if (!reward) return '';
  if (reward.display_name) return reward.display_name;
  if (reward.reward_type === 'FREE_PRODUCT') {
    const qty = Number(reward.reward_quantity || 1);
    return `Free ${qty} × ${reward.reward_product_name || 'Item'}`;
  }
  if (reward.reward_type === 'PERCENT_DISCOUNT') {
    return `${Number(reward.reward_discount_percent || 0)}% Off`;
  }
  if (reward.reward_type === 'FIXED_DISCOUNT') {
    return `₹${Number(reward.reward_discount_amount || 0).toFixed(2)} Off`;
  }
  return 'Loyalty Reward';
}
