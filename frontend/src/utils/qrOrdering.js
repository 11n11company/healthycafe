export const QR_ORDER_STATUS_LABELS = {
  PENDING: 'Awaiting Staff Confirmation',
  ACCEPTED: 'Confirmed by Staff',
  PREPARING: 'Preparing',
  SERVED: 'Served',
  REJECTED: 'Declined',
  EXPIRED: 'Expired',
  CANCELLED: 'Cancelled',
  BILLED: 'Billed'
};

export const TERMINAL_QR_ORDER_STATUSES = ['REJECTED', 'EXPIRED', 'CANCELLED', 'BILLED'];

export function generateIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `qro-${crypto.randomUUID()}`;
  }
  return `qro-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function computeCartTotals(cartItems = []) {
  let totalUnits = 0;
  let estimatedDisplayTotal = 0;
  for (const item of cartItems) {
    const qty = Number(item.quantity || 0);
    const price = Number(item.display_price || 0);
    totalUnits += qty;
    estimatedDisplayTotal += qty * price;
  }
  return {
    distinctItems: cartItems.length,
    totalUnits,
    estimatedDisplayTotal: Number(estimatedDisplayTotal.toFixed(2))
  };
}

export function upsertCartItem(cartItems = [], product, delta, maxQtyPerItem = 10) {
  const existingIdx = cartItems.findIndex((i) => i.productId === product.id);
  if (existingIdx === -1) {
    if (delta <= 0) return cartItems;
    const qty = Math.min(maxQtyPerItem, delta);
    return [
      ...cartItems,
      {
        productId: product.id,
        name: product.name,
        display_price: product.display_price,
        tax_label: product.tax_label,
        quantity: qty,
        preparationInstructions: ''
      }
    ];
  }

  const nextQty = cartItems[existingIdx].quantity + delta;
  if (nextQty <= 0) {
    return cartItems.filter((_, idx) => idx !== existingIdx);
  }
  const clampedQty = Math.min(maxQtyPerItem, nextQty);
  return cartItems.map((item, idx) => (idx === existingIdx ? { ...item, quantity: clampedQty } : item));
}

export function updateCartItemInstructions(cartItems = [], productId, instructions) {
  const clean = String(instructions || '').slice(0, 200);
  return cartItems.map((item) =>
    item.productId === productId ? { ...item, preparationInstructions: clean } : item
  );
}

export function validateQrOrderingSettingsPayload(settings = {}) {
  if (settings.require_staff_approval === false) {
    return 'Staff approval is mandatory and cannot be disabled.';
  }
  if (!['CASHIER_ONLY', 'CASHIER_KOT'].includes(settings.fulfillment_mode)) {
    return 'Fulfillment mode must be Cashier Only or Cashier + KOT.';
  }
  const checks = [
    ['max_qty_per_item', 1, 50, 'Max quantity per item'],
    ['max_distinct_items_per_order', 1, 50, 'Max distinct items per order'],
    ['max_total_units_per_order', 1, 200, 'Max total units per order'],
    ['max_pending_orders_per_table', 1, 20, 'Max pending orders per table'],
    ['pending_expiry_minutes', 1, 120, 'Pending expiry minutes']
  ];
  for (const [key, min, max, label] of checks) {
    const num = Number(settings[key]);
    if (!Number.isInteger(num) || num < min || num > max) {
      return `${label} must be an integer between ${min} and ${max}.`;
    }
  }
  return null;
}

export function shouldNotifyNewPendingOrders(previousPendingIds = new Set(), incomingOrders = []) {
  const newIds = [];
  for (const order of incomingOrders) {
    if (order.status === 'PENDING' && !previousPendingIds.has(order.id)) {
      newIds.push(order.id);
    }
  }
  return newIds;
}
