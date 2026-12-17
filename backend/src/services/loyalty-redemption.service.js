/**
 * HealthyCafe Cloud POS — POS Reward Redemption Engine (Feature 08)
 *
 * Handles:
 * - Minimal checkout-safe eligible reward lookup for cashiers
 * - Server-authoritative reward validation (tenant, customer, expiry, achievement, stock)
 * - Exact integer-paise reward calculations (FREE_PRODUCT, FIXED_DISCOUNT, PERCENT_DISCOUNT)
 * - Atomic PostgreSQL row-locked reservations & idempotent release
 * - Single-consume settlement integration (cash, UPI, card, split, dine-in, parcel, partial, gateway)
 * - Refund/cancellation/void/credit-note/soft-delete/restore/achievement-revocation reconciliation
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { calculateLineTax } = require('./gst-calculation.service');
const { stringToPaise, paiseToString, roundDiv } = require('../utils/tax-decimal');
const { recordAuditEventTx } = require('./audit.service');
const { computeEffectiveRewardStatus } = require('./loyalty-rewards.service');
const { enqueueWhatsappAutomationEventTx } = require('./whatsapp-automation.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_RESERVATION_TTL_SECONDS = Math.max(
  60,
  parseInt(process.env.LOYALTY_REWARD_RESERVATION_TTL_SECONDS || '900', 10) || 900
);

class LoyaltyRedemptionError extends Error {
  constructor(message, code = 'LOYALTY_REDEMPTION_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'LoyaltyRedemptionError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new LoyaltyRedemptionError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

function buildRewardDisplayName(row) {
  if (row.reward_type === 'FREE_PRODUCT') {
    const qty = Number(row.reward_quantity || 1);
    const prod = row.product_name || row.reward_product_name_snapshot || 'Complimentary Item';
    return qty > 1 ? `Free ${qty} x ${prod}` : `Free ${prod}`;
  }
  if (row.reward_type === 'PERCENT_DISCOUNT') {
    return `${Number(row.reward_discount_percent || 0)}% Off`;
  }
  if (row.reward_type === 'FIXED_DISCOUNT') {
    return `₹${Number(row.reward_discount_amount || 0).toFixed(2)} Off`;
  }
  if (row.reward_type === 'BONUS_POINTS') {
    return `${Number(row.reward_bonus_points || 0)} Bonus Points`;
  }
  return 'Loyalty Reward';
}

async function appendRewardEventTx(client, {
  companyId,
  rewardId,
  achievementId,
  customerId,
  eventType,
  reason = null,
  actorType = 'CASHIER',
  actorUserId = null,
  metadata = {}
}) {
  await client.query(
    `INSERT INTO loyalty_reward_events (
       company_id, reward_id, achievement_id, customer_id,
       event_type, reason, actor_type, actor_user_id, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      companyId,
      rewardId,
      achievementId,
      customerId,
      eventType,
      reason ? String(reason).slice(0, 300) : null,
      actorType,
      actorUserId || null,
      JSON.stringify(metadata || {})
    ]
  );
}

/**
 * Checks whether a product has sufficient stock under existing inventory policy
 * (packaged mapping or recipe BOM when allow_negative_stock = FALSE).
 */
async function checkFreeProductStockTx(client, companyId, productId, requiredUnits, extraPaidUnits = 0) {
  const totalNeeded = Number(requiredUnits || 1) + Number(extraPaidUnits || 0);
  if (totalNeeded <= 0) return { ok: true };

  // Check default stock location
  const locRes = await client.query(
    `SELECT id FROM stock_locations
     WHERE company_id = $1 AND is_active = TRUE
     ORDER BY is_default DESC, created_at ASC
     LIMIT 1`,
    [companyId]
  );
  if (locRes.rows.length === 0) return { ok: true };
  const locationId = locRes.rows[0].id;

  // 1. Direct packaged mapping
  const mapRes = await client.query(
    `SELECT m.inventory_item_id, m.quantity_multiplier, i.name, i.allow_negative_stock,
            COALESCE(b.quantity_on_hand, 0) AS on_hand
     FROM product_inventory_mappings m
     JOIN inventory_items i ON i.id = m.inventory_item_id
     LEFT JOIN stock_balances b
       ON b.inventory_item_id = m.inventory_item_id AND b.location_id = $3 AND b.company_id = $2
     WHERE m.product_id = $1 AND m.company_id = $2 AND m.is_active = TRUE`,
    [productId, companyId, locationId]
  );
  if (mapRes.rows.length > 0) {
    for (const row of mapRes.rows) {
      if (row.allow_negative_stock === false) {
        const needed = totalNeeded * Number(row.quantity_multiplier || 1);
        const onHand = Number(row.on_hand || 0);
        if (onHand < needed) {
          return {
            ok: false,
            reason: `Insufficient stock for "${row.name}" (available: ${onHand}, required: ${needed}).`
          };
        }
      }
    }
    return { ok: true };
  }

  // 2. Recipe BOM
  const recRes = await client.query(
    `SELECT r.yield_quantity, rc.quantity AS component_quantity,
            i.name, i.allow_negative_stock,
            COALESCE(b.quantity_on_hand, 0) AS on_hand
     FROM product_recipes r
     JOIN recipe_components rc ON rc.recipe_id = r.id
     JOIN inventory_items i ON i.id = rc.inventory_item_id
     LEFT JOIN stock_balances b
       ON b.inventory_item_id = rc.inventory_item_id AND b.location_id = $3 AND b.company_id = $2
     WHERE r.product_id = $1 AND r.company_id = $2 AND r.is_active = TRUE`,
    [productId, companyId, locationId]
  );
  for (const row of recRes.rows) {
    if (row.allow_negative_stock === false) {
      const yieldQty = Math.max(0.0001, Number(row.yield_quantity || 1));
      const needed = (totalNeeded / yieldQty) * Number(row.component_quantity || 0);
      const onHand = Number(row.on_hand || 0);
      if (onHand < needed) {
        return {
          ok: false,
          reason: `Insufficient ingredient stock for "${row.name}".`
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Releases an expired reservation ONLY when it is not linked to an active PENDING/PARTIALLY_PAID invoice.
 */
async function releaseStaleReservationIfSafeTx(client, companyId, rewardRow) {
  const activeRes = await client.query(
    `SELECT r.id, r.invoice_id, r.reservation_expires_at, i.payment_status AS invoice_payment_status, i.is_deleted
     FROM loyalty_reward_redemptions r
     LEFT JOIN invoices i ON i.id = r.invoice_id AND i.company_id = r.company_id
     WHERE r.company_id = $1 AND r.reward_id = $2 AND r.status = 'RESERVED'
     FOR UPDATE OF r`,
    [companyId, rewardRow.id]
  );
  if (activeRes.rows.length === 0) return null;

  const resRow = activeRes.rows[0];
  const isExpired = resRow.reservation_expires_at && new Date(resRow.reservation_expires_at).getTime() <= Date.now();
  const hasActivePendingInvoice = Boolean(
    resRow.invoice_id &&
    !resRow.is_deleted &&
    (resRow.invoice_payment_status === 'PENDING' || resRow.invoice_payment_status === 'PARTIALLY_PAID')
  );

  // Gateway / pending-invoice reservations must never expire prematurely while settlement is possible
  if (!isExpired || hasActivePendingInvoice) {
    return resRow;
  }

  await client.query(
    `UPDATE loyalty_reward_redemptions
     SET status = 'RELEASED', released_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE id = $1 AND company_id = $2`,
    [resRow.id, companyId]
  );

  await client.query(
    `UPDATE loyalty_customer_rewards
     SET status = 'AVAILABLE', updated_at = clock_timestamp()
     WHERE id = $1 AND company_id = $2 AND status = 'RESERVED'`,
    [rewardRow.id, companyId]
  );

  await appendRewardEventTx(client, {
    companyId,
    rewardId: rewardRow.id,
    achievementId: rewardRow.achievement_id,
    customerId: rewardRow.customer_id,
    eventType: 'RESERVATION_RELEASED',
    reason: 'Expired checkout reservation released automatically',
    actorType: 'SYSTEM',
    metadata: { redemptionId: resRow.id }
  });

  return null;
}

/**
 * Checkout-specific minimal reward lookup for cashiers.
 * Does NOT expose points ledger, admin queues, or full CRM history.
 */
async function listCheckoutEligibleRewards(companyId, customerId, dbPool = pool) {
  const validCustomerId = validateUuid(customerId, 'Customer ID');

  const custRes = await dbPool.query(
    `SELECT id, is_active FROM customers WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [validCustomerId, companyId]
  );
  if (custRes.rows.length === 0) {
    throw new LoyaltyRedemptionError('Customer not found in this company.', 'CUSTOMER_NOT_FOUND', 404);
  }
  if (!custRes.rows[0].is_active) {
    throw new LoyaltyRedemptionError('Customer profile is inactive.', 'CUSTOMER_INACTIVE', 400);
  }

  const res = await dbPool.query(
    `SELECT r.id, r.reward_type, r.reward_product_id, r.reward_product_name_snapshot,
            r.reward_quantity, r.reward_discount_percent, r.reward_discount_amount,
            r.reward_bonus_points, r.expires_at, r.status,
            v.program_name, v.version_number,
            a.status AS achievement_status,
            p.name AS product_name, p.is_active AS product_is_active, p.company_id AS product_company_id,
            p.base_price AS product_price,
            red.id AS active_redemption_id, red.reservation_expires_at, red.invoice_id AS reserved_invoice_id
     FROM loyalty_customer_rewards r
     JOIN loyalty_program_versions v ON v.id = r.program_version_id AND v.company_id = r.company_id
     JOIN loyalty_streak_achievements a ON a.id = r.achievement_id AND a.company_id = r.company_id
     LEFT JOIN products p ON p.id = r.reward_product_id AND p.company_id = r.company_id
     LEFT JOIN loyalty_reward_redemptions red
       ON red.reward_id = r.id AND red.company_id = r.company_id AND red.status = 'RESERVED'
     WHERE r.company_id = $1 AND r.customer_id = $2
     ORDER BY (r.status = 'AVAILABLE') DESC, r.expires_at ASC NULLS LAST, r.created_at DESC`,
    [companyId, validCustomerId]
  );

  const nowMs = Date.now();
  const items = res.rows.map((row) => {
    const effective = computeEffectiveRewardStatus(row, nowMs);
    let isRedeemable = false;
    let rejectionCode = null;
    let rejectionReason = null;

    if (row.reward_type === 'BONUS_POINTS') {
      rejectionCode = 'REWARD_NOT_ELIGIBLE';
      rejectionReason = 'Bonus points rewards are credited automatically and cannot be redeemed at checkout.';
    } else if (row.achievement_status !== 'RECORDED' || row.status === 'REVOKED') {
      rejectionCode = 'REWARD_REVOKED';
      rejectionReason = 'Reward has been revoked.';
    } else if (row.status === 'REDEEMED') {
      rejectionCode = 'REWARD_ALREADY_REDEEMED';
      rejectionReason = 'Reward has already been redeemed.';
    } else if (row.status === 'BLOCKED') {
      rejectionCode = 'REWARD_NOT_ELIGIBLE';
      rejectionReason = 'Reward issuance is blocked.';
    } else if (effective === 'EXPIRED') {
      rejectionCode = 'REWARD_EXPIRED';
      rejectionReason = 'Reward has expired.';
    } else if (row.status === 'RESERVED') {
      const resExpMs = row.reservation_expires_at ? new Date(row.reservation_expires_at).getTime() : 0;
      if (!row.reserved_invoice_id && resExpMs > 0 && resExpMs <= nowMs) {
        isRedeemable = true;
      } else {
        rejectionCode = 'REWARD_RESERVED';
        rejectionReason = 'Reward is currently reserved in another checkout.';
      }
    } else if (row.status === 'AVAILABLE') {
      if (row.reward_type === 'FREE_PRODUCT' && (!row.product_company_id || !row.product_is_active)) {
        rejectionCode = 'REWARD_PRODUCT_INACTIVE';
        rejectionReason = 'Reward product is currently inactive.';
      } else {
        isRedeemable = true;
      }
    }

    return {
      id: row.id,
      reward_type: row.reward_type,
      display_name: buildRewardDisplayName(row),
      program_name: row.program_name,
      reward_product_id: row.reward_product_id || null,
      reward_product_name: row.product_name || row.reward_product_name_snapshot || null,
      reward_quantity: Number(row.reward_quantity || 1),
      reward_discount_percent: row.reward_discount_percent !== null && row.reward_discount_percent !== undefined
        ? String(row.reward_discount_percent)
        : null,
      reward_discount_amount: row.reward_discount_amount !== null && row.reward_discount_amount !== undefined
        ? String(row.reward_discount_amount)
        : null,
      expires_at: row.expires_at,
      effective_availability: effective,
      is_redeemable: isRedeemable,
      rejection_code: rejectionCode,
      rejection_reason: rejectionReason
    };
  });

  return {
    customer_id: validCustomerId,
    available_count: items.filter((i) => i.is_redeemable).length,
    items
  };
}

/**
 * Validates and locks a reward row for checkout/reservation/quote.
 */
async function validateRewardForCheckoutTx(client, {
  companyId,
  customerId,
  rewardId,
  paidItems = [],
  excludeRedemptionId = null,
  skipStockCheck = false
}) {
  const validRewardId = validateUuid(rewardId, 'Reward ID');
  const validCustomerId = validateUuid(customerId, 'Customer ID');

  const res = await client.query(
    `SELECT r.*, a.status AS achievement_status, v.program_name, v.version_number,
            p.id AS prod_id, p.company_id AS prod_company_id, p.brand_id AS prod_brand_id,
            p.name AS product_name, p.sku AS prod_sku, p.base_price AS prod_price,
            p.is_tax_inclusive AS prod_is_tax_inclusive, p.hsn_sac_code AS prod_hsn_sac_code,
            p.is_kitchen_item AS prod_is_kitchen_item, p.is_active AS prod_is_active,
            p.tax_rate_id AS prod_tax_rate_id,
            b.name AS prod_brand_name, b.code AS prod_brand_code,
            t.rate_percentage AS prod_rate_percentage, t.cess_rate AS prod_cess_rate,
            t.is_active AS prod_tax_rate_active
     FROM loyalty_customer_rewards r
     JOIN loyalty_streak_achievements a ON a.id = r.achievement_id AND a.company_id = r.company_id
     JOIN loyalty_program_versions v ON v.id = r.program_version_id AND v.company_id = r.company_id
     LEFT JOIN products p ON p.id = r.reward_product_id AND p.company_id = r.company_id
     LEFT JOIN brands b ON b.id = p.brand_id
     LEFT JOIN tax_rates t ON t.id = p.tax_rate_id
     WHERE r.id = $1 AND r.company_id = $2
     FOR UPDATE OF r`,
    [validRewardId, companyId]
  );

  if (res.rows.length === 0) {
    throw new LoyaltyRedemptionError('Loyalty reward not found in this company.', 'REWARD_NOT_ELIGIBLE', 404);
  }
  const reward = res.rows[0];

  if (reward.customer_id !== validCustomerId) {
    throw new LoyaltyRedemptionError('Reward does not belong to the selected customer.', 'REWARD_CUSTOMER_MISMATCH', 400);
  }
  if (reward.reward_type === 'BONUS_POINTS') {
    throw new LoyaltyRedemptionError('Bonus points rewards are already fulfilled and cannot be redeemed at checkout.', 'REWARD_NOT_ELIGIBLE', 400);
  }
  if (reward.achievement_status !== 'RECORDED' || reward.status === 'REVOKED') {
    throw new LoyaltyRedemptionError('Loyalty reward has been revoked.', 'REWARD_REVOKED', 409);
  }
  if (reward.status === 'REDEEMED') {
    throw new LoyaltyRedemptionError('Loyalty reward has already been redeemed.', 'REWARD_ALREADY_REDEEMED', 409);
  }
  if (reward.status === 'BLOCKED' || reward.status === 'PENDING' || reward.status === 'FULFILLED') {
    throw new LoyaltyRedemptionError('Loyalty reward is not eligible for checkout redemption.', 'REWARD_NOT_ELIGIBLE', 409);
  }
  if (reward.expires_at && new Date(reward.expires_at).getTime() <= Date.now()) {
    throw new LoyaltyRedemptionError('Loyalty reward has expired.', 'REWARD_EXPIRED', 409);
  }

  if (reward.status === 'RESERVED') {
    const activeRes = await releaseStaleReservationIfSafeTx(client, companyId, reward);
    if (activeRes && activeRes.id !== excludeRedemptionId) {
      throw new LoyaltyRedemptionError(
        'Loyalty reward is currently reserved by another checkout session.',
        'REWARD_RESERVED',
        409
      );
    }
  }

  if (reward.reward_type === 'FREE_PRODUCT') {
    if (!reward.prod_id || reward.prod_company_id !== companyId || !reward.prod_is_active) {
      throw new LoyaltyRedemptionError('Configured reward product is inactive or unavailable.', 'REWARD_PRODUCT_INACTIVE', 409);
    }
    if (!reward.prod_tax_rate_active) {
      throw new LoyaltyRedemptionError('Tax rate for reward product is inactive.', 'TAX_RATE_INACTIVE', 400);
    }

    if (!skipStockCheck) {
      const paidUnitsForProduct = paidItems
        .filter((it) => (it.productId || it.product_id) === reward.reward_product_id)
        .reduce((sum, it) => sum + Number(it.quantity || 0), 0);
      const stockCheck = await checkFreeProductStockTx(
        client,
        companyId,
        reward.reward_product_id,
        Number(reward.reward_quantity || 1),
        paidUnitsForProduct
      );
      if (!stockCheck.ok) {
        throw new LoyaltyRedemptionError(stockCheck.reason, 'REWARD_INSUFFICIENT_STOCK', 409);
      }
    }
  }

  return reward;
}

/**
 * Recomputes a single paid item's GST breakdown after applying a post-discount line total or discount.
 * Uses exact BigInt paise arithmetic.
 */
function recomputePaidItemAfterDiscount(item, discountPaise, isInterstate) {
  const origGrossPaise = stringToPaise(item.grossAmount);
  const origLineTotalPaise = stringToPaise(item.lineTotal);
  const clampedDiscountPaise = discountPaise > origLineTotalPaise ? origLineTotalPaise : discountPaise;
  const newLineTotalPaise = origLineTotalPaise - clampedDiscountPaise;

  if (newLineTotalPaise === 0n) {
    return {
      ...item,
      discountAmount: paiseToString(stringToPaise(item.discountAmount || '0.00') + clampedDiscountPaise),
      loyaltyDiscountAmount: paiseToString(clampedDiscountPaise),
      taxableValue: '0.00',
      cgstAmount: '0.00',
      sgstAmount: '0.00',
      igstAmount: '0.00',
      cessAmount: '0.00',
      roundingResidual: '0.00',
      lineTotal: '0.00'
    };
  }

  const taxRateHundredths = BigInt(Math.round(parseFloat(item.taxRatePercentage || '0') * 100));
  const cessRateHundredths = BigInt(Math.round(parseFloat(item.cessRate || '0') * 100));

  // Treat discounted line total as tax-inclusive consideration to extract exact post-discount GST
  // (satisfies Section 15(3) CGST pre-supply discount & preserves sum of taxable + taxes = newLineTotalPaise)
  const extracted = calculateLineTax({
    unitPricePaise: newLineTotalPaise,
    quantity: 1n,
    isTaxInclusive: true,
    taxRateHundredths,
    cessRateHundredths,
    isInterstate
  });

  return {
    ...item,
    grossAmount: paiseToString(origGrossPaise),
    discountAmount: paiseToString(stringToPaise(item.discountAmount || '0.00') + clampedDiscountPaise),
    loyaltyDiscountAmount: paiseToString(clampedDiscountPaise),
    taxableValue: paiseToString(extracted.taxableValuePaise),
    cgstAmount: paiseToString(extracted.cgstAmountPaise),
    sgstAmount: paiseToString(extracted.sgstAmountPaise),
    igstAmount: paiseToString(extracted.igstAmountPaise),
    cessAmount: paiseToString(extracted.cessAmountPaise),
    roundingResidual: paiseToString(extracted.roundingResidualPaise),
    lineTotal: paiseToString(extracted.lineTotalPaise)
  };
}

/**
 * Applies a validated loyalty reward to an already-computed cart preview (pure BigInt paise math).
 * Never mutates paid item catalog prices or mixes paid & complimentary units.
 */
function applyRewardToCalculation(calculation, reward) {
  const paidItems = calculation.items.map((it) => ({
    ...it,
    isLoyaltyReward: false,
    loyaltyRewardId: null,
    loyaltyDiscountAmount: '0.00',
    catalogUnitPriceSnapshot: it.unitPrice
  }));

  let resultingItems = [...paidItems];
  let appliedBenefitPaise = 0n;
  let rewardDiscountTotalPaise = 0n;

  if (reward.reward_type === 'FREE_PRODUCT') {
    const qty = Number(reward.reward_quantity || 1);
    const unitPricePaise = stringToPaise(reward.prod_price);
    const taxRateHundredths = BigInt(Math.round(parseFloat(reward.prod_rate_percentage || '0') * 100));
    const cessRateHundredths = BigInt(Math.round(parseFloat(reward.prod_cess_rate || '0') * 100));

    const catalogCalc = calculateLineTax({
      unitPricePaise,
      quantity: BigInt(qty),
      isTaxInclusive: Boolean(reward.prod_is_tax_inclusive),
      taxRateHundredths,
      cessRateHundredths,
      isInterstate: calculation.isInterstate
    });

    appliedBenefitPaise = catalogCalc.lineTotalPaise;

    resultingItems.push({
      productId: reward.prod_id,
      brandId: reward.prod_brand_id,
      brandName: reward.prod_brand_name,
      brandCode: reward.prod_brand_code,
      itemName: `${reward.product_name} (Loyalty Reward)`,
      sku: reward.prod_sku,
      hsnSacCode: reward.prod_hsn_sac_code || null,
      isKitchenItem: Boolean(reward.prod_is_kitchen_item),
      quantity: qty,
      unitPrice: reward.prod_price,
      catalogUnitPriceSnapshot: reward.prod_price,
      grossAmount: paiseToString(catalogCalc.grossAmountPaise),
      discountAmount: paiseToString(catalogCalc.lineTotalPaise),
      loyaltyDiscountAmount: paiseToString(catalogCalc.lineTotalPaise),
      taxableValue: '0.00',
      taxRatePercentage: reward.prod_rate_percentage,
      cgstRate: calculation.isInterstate ? '0.00' : paiseToString(taxRateHundredths / 2n),
      cgstAmount: '0.00',
      sgstRate: calculation.isInterstate ? '0.00' : paiseToString(taxRateHundredths / 2n),
      sgstAmount: '0.00',
      igstRate: calculation.isInterstate ? reward.prod_rate_percentage : '0.00',
      igstAmount: '0.00',
      cessRate: reward.prod_cess_rate || '0.00',
      cessAmount: '0.00',
      roundingResidual: '0.00',
      lineTotal: '0.00',
      isLoyaltyReward: true,
      loyaltyRewardId: reward.id,
      notes: `Complimentary Loyalty Reward (${reward.program_name})`
    });
  } else if (reward.reward_type === 'FIXED_DISCOUNT' || reward.reward_type === 'PERCENT_DISCOUNT') {
    const eligibleTotalPaise = paidItems.reduce((acc, it) => acc + stringToPaise(it.lineTotal), 0n);

    if (eligibleTotalPaise > 0n) {
      let targetDiscountPaise = 0n;
      if (reward.reward_type === 'FIXED_DISCOUNT') {
        const configuredPaise = stringToPaise(reward.reward_discount_amount);
        targetDiscountPaise = configuredPaise > eligibleTotalPaise ? eligibleTotalPaise : configuredPaise;
      } else {
        const pctHundredths = BigInt(Math.round(parseFloat(reward.reward_discount_percent || '0') * 100));
        if (pctHundredths >= 10000n) {
          targetDiscountPaise = eligibleTotalPaise;
        } else {
          targetDiscountPaise = roundDiv(eligibleTotalPaise * pctHundredths, 10000n);
          if (targetDiscountPaise > eligibleTotalPaise) targetDiscountPaise = eligibleTotalPaise;
        }
      }

      if (targetDiscountPaise > 0n) {
        let allocatedSoFar = 0n;
        resultingItems = paidItems.map((it, idx) => {
          const linePaise = stringToPaise(it.lineTotal);
          let lineDisc = 0n;
          if (idx === paidItems.length - 1) {
            lineDisc = targetDiscountPaise - allocatedSoFar;
          } else {
            lineDisc = roundDiv(targetDiscountPaise * linePaise, eligibleTotalPaise);
          }
          if (lineDisc > linePaise) lineDisc = linePaise;
          allocatedSoFar += lineDisc;
          return recomputePaidItemAfterDiscount(it, lineDisc, calculation.isInterstate);
        });
        appliedBenefitPaise = allocatedSoFar;
        rewardDiscountTotalPaise = allocatedSoFar;
      }
    }
  }

  // Re-aggregate invoice totals and brand breakdown from resultingItems
  let totalGrossPaise = 0n;
  let totalDiscountPaise = 0n;
  let totalTaxablePaise = 0n;
  let totalCgstPaise = 0n;
  let totalSgstPaise = 0n;
  let totalIgstPaise = 0n;
  let totalCessPaise = 0n;
  let totalResidualPaise = 0n;
  let grandTotalPaise = 0n;
  const brandBreakdown = {};

  for (const it of resultingItems) {
    const gross = stringToPaise(it.grossAmount);
    const disc = stringToPaise(it.discountAmount);
    const taxable = stringToPaise(it.taxableValue);
    const cgst = stringToPaise(it.cgstAmount);
    const sgst = stringToPaise(it.sgstAmount);
    const igst = stringToPaise(it.igstAmount);
    const cess = stringToPaise(it.cessAmount);
    const residual = stringToPaise(it.roundingResidual);
    const lineTotal = stringToPaise(it.lineTotal);

    totalGrossPaise += gross;
    totalDiscountPaise += disc;
    totalTaxablePaise += taxable;
    totalCgstPaise += cgst;
    totalSgstPaise += sgst;
    totalIgstPaise += igst;
    totalCessPaise += cess;
    totalResidualPaise += residual;
    grandTotalPaise += lineTotal;

    const bName = it.brandName;
    if (!brandBreakdown[bName]) {
      brandBreakdown[bName] = {
        brandId: it.brandId,
        taxable: 0n,
        cgst: 0n,
        sgst: 0n,
        igst: 0n,
        cess: 0n,
        total: 0n
      };
    }
    brandBreakdown[bName].taxable += taxable;
    brandBreakdown[bName].cgst += cgst;
    brandBreakdown[bName].sgst += sgst;
    brandBreakdown[bName].igst += igst;
    brandBreakdown[bName].cess += cess;
    brandBreakdown[bName].total += lineTotal;
  }

  const formattedBrandBreakdown = {};
  for (const [bName, val] of Object.entries(brandBreakdown)) {
    formattedBrandBreakdown[bName] = {
      brandId: val.brandId,
      taxable: paiseToString(val.taxable),
      cgst: paiseToString(val.cgst),
      sgst: paiseToString(val.sgst),
      igst: paiseToString(val.igst),
      cess: paiseToString(val.cess),
      total: paiseToString(val.total)
    };
  }

  return {
    ...calculation,
    subtotalGross: paiseToString(totalGrossPaise),
    totalDiscountAmount: paiseToString(totalDiscountPaise),
    totalTaxableAmount: paiseToString(totalTaxablePaise),
    totalCgstAmount: paiseToString(totalCgstPaise),
    totalSgstAmount: paiseToString(totalSgstPaise),
    totalIgstAmount: paiseToString(totalIgstPaise),
    totalCessAmount: paiseToString(totalCessPaise),
    roundingAdjustment: paiseToString(totalResidualPaise),
    grandTotal: paiseToString(grandTotalPaise),
    items: resultingItems,
    brandBreakdown: formattedBrandBreakdown,
    appliedReward: {
      rewardId: reward.id,
      rewardType: reward.reward_type,
      displayName: buildRewardDisplayName(reward),
      programName: reward.program_name,
      rewardProductId: reward.reward_product_id || null,
      rewardProductName: reward.product_name || reward.reward_product_name_snapshot || null,
      rewardQuantity: Number(reward.reward_quantity || 1),
      configuredDiscountPercent: reward.reward_discount_percent !== null && reward.reward_discount_percent !== undefined
        ? String(reward.reward_discount_percent)
        : null,
      configuredDiscountAmount: reward.reward_discount_amount !== null && reward.reward_discount_amount !== undefined
        ? String(reward.reward_discount_amount)
        : null,
      appliedBenefitAmount: paiseToString(appliedBenefitPaise),
      rewardDiscountAmount: paiseToString(rewardDiscountTotalPaise),
      expiresAt: reward.expires_at
    }
  };
}

/**
 * Reserves a reward atomically inside a transaction (or reuses an existing idempotent reservation).
 */
async function reserveRewardTx(client, {
  companyId,
  customerId,
  rewardId,
  userId = null,
  invoiceId = null,
  tableSessionId = null,
  parcelOrderNumber = null,
  appliedBenefitAmount = '0.00',
  idempotencyKey = null,
  actorType = 'CASHIER'
}) {
  if (idempotencyKey) {
    const existingIdem = await client.query(
      `SELECT * FROM loyalty_reward_redemptions
       WHERE company_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [companyId, idempotencyKey]
    );
    if (existingIdem.rows.length > 0) {
      return existingIdem.rows[0];
    }
  }

  const reward = await validateRewardForCheckoutTx(client, {
    companyId,
    customerId,
    rewardId
  });

  const insRes = await client.query(
    `INSERT INTO loyalty_reward_redemptions (
       company_id, reward_id, customer_id, invoice_id, table_session_id, parcel_order_number,
       reward_type, reward_product_id, reward_product_name_snapshot, reward_quantity,
       configured_discount_percent, configured_discount_amount, applied_benefit_amount,
       currency_code, status, reservation_expires_at, idempotency_key, created_by
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, $12, $13,
       'INR', 'RESERVED', clock_timestamp() + make_interval(secs => $14), $15, $16
     ) RETURNING *`,
    [
      companyId,
      reward.id,
      customerId,
      invoiceId || null,
      tableSessionId || null,
      parcelOrderNumber || null,
      reward.reward_type,
      reward.reward_product_id || null,
      reward.product_name || reward.reward_product_name_snapshot || null,
      Number(reward.reward_quantity || 1),
      reward.reward_discount_percent ?? null,
      reward.reward_discount_amount ?? null,
      appliedBenefitAmount,
      DEFAULT_RESERVATION_TTL_SECONDS,
      idempotencyKey || null,
      userId || null
    ]
  );

  await client.query(
    `UPDATE loyalty_customer_rewards
     SET status = 'RESERVED', updated_at = clock_timestamp()
     WHERE id = $1 AND company_id = $2`,
    [reward.id, companyId]
  );

  await appendRewardEventTx(client, {
    companyId,
    rewardId: reward.id,
    achievementId: reward.achievement_id,
    customerId,
    eventType: 'RESERVED',
    reason: invoiceId ? `Reserved for invoice` : 'Reserved at POS checkout',
    actorType,
    actorUserId: userId,
    metadata: {
      redemptionId: insRes.rows[0].id,
      invoiceId: invoiceId || null
    }
  });

  return insRes.rows[0];
}

/**
 * Releases an active reservation back to AVAILABLE (e.g. customer change, cart cancel, or payment failure).
 */
async function releaseRewardReservation(companyId, redemptionId, userId = null, reason = 'Reservation released', dbPool = pool, actorRole = null) {
  const validRedemptionId = validateUuid(redemptionId, 'Redemption ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const ownerRes = await client.query(
      `SELECT id, created_by, status FROM loyalty_reward_redemptions WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validRedemptionId, companyId]
    );
    if (ownerRes.rows.length === 0) {
      throw new LoyaltyRedemptionError('Reward reservation not found.', 'REDEMPTION_NOT_FOUND', 404);
    }
    const row = ownerRes.rows[0];
    const isAdminOrManager = actorRole === 'ADMIN' || actorRole === 'STORE_MANAGER';
    if (!isAdminOrManager && row.created_by && userId && row.created_by !== userId) {
      throw new LoyaltyRedemptionError('You cannot release another cashier’s active reward reservation.', 'FORBIDDEN_RESERVATION_RELEASE', 403);
    }
    const res = await releaseRewardReservationTx(client, {
      companyId,
      redemptionId: validRedemptionId,
      userId,
      reason
    });
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function releaseRewardReservationTx(client, {
  companyId,
  redemptionId = null,
  rewardId = null,
  invoiceId = null,
  userId = null,
  reason = 'Reservation released',
  actorType = 'CASHIER'
}) {
  let whereSql = '';
  const params = [companyId];
  if (redemptionId) {
    params.push(redemptionId);
    whereSql = 'id = $2';
  } else if (invoiceId) {
    params.push(invoiceId);
    whereSql = 'invoice_id = $2';
  } else if (rewardId) {
    params.push(rewardId);
    whereSql = 'reward_id = $2';
  } else {
    return null;
  }

  const redRes = await client.query(
    `SELECT * FROM loyalty_reward_redemptions
     WHERE company_id = $1 AND ${whereSql} AND status = 'RESERVED'
     FOR UPDATE`,
    params
  );
  if (redRes.rows.length === 0) return null;
  const red = redRes.rows[0];

  const rewRes = await client.query(
    `SELECT id, achievement_id, customer_id, status FROM loyalty_customer_rewards
     WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [red.reward_id, companyId]
  );
  const rew = rewRes.rows[0];

  await client.query(
    `UPDATE loyalty_reward_redemptions
     SET status = 'RELEASED', released_at = clock_timestamp(), reversal_reason = $1, updated_at = clock_timestamp()
     WHERE id = $2 AND company_id = $3`,
    [String(reason).slice(0, 300), red.id, companyId]
  );

  if (rew && rew.status === 'RESERVED') {
    await client.query(
      `UPDATE loyalty_customer_rewards
       SET status = 'AVAILABLE', updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2`,
      [rew.id, companyId]
    );
  }

  if (rew) {
    await appendRewardEventTx(client, {
      companyId,
      rewardId: rew.id,
      achievementId: rew.achievement_id,
      customerId: rew.customer_id,
      eventType: 'RESERVATION_RELEASED',
      reason,
      actorType,
      actorUserId: userId,
      metadata: { redemptionId: red.id, invoiceId: red.invoice_id || null }
    });
  }

  return { redemptionId: red.id, rewardId: red.reward_id, status: 'RELEASED' };
}

/**
 * Consumes an invoice's reserved reward atomically when the invoice transitions to PAID.
 * For external gateway captures: if the reward became invalid post-capture, records
 * RECONCILIATION_REQUIRED instead of rolling back the captured payment.
 */
async function consumeRewardOnInvoiceSettlementTx(client, {
  companyId,
  invoiceId,
  userId = null,
  actorType = 'CASHIER',
  allowReconciliationFallback = false
}) {
  const invRes = await client.query(
    `SELECT id, customer_id, loyalty_reward_id, loyalty_redemption_id
     FROM invoices
     WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) return null;
  const inv = invRes.rows[0];
  if (!inv.loyalty_reward_id || !inv.loyalty_redemption_id) return null;

  const redRes = await client.query(
    `SELECT * FROM loyalty_reward_redemptions
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [inv.loyalty_redemption_id, companyId]
  );
  if (redRes.rows.length === 0) return null;
  const red = redRes.rows[0];

  if (red.status === 'REDEEMED') {
    return { idempotentHit: true, redemptionId: red.id, rewardId: red.reward_id, status: 'REDEEMED' };
  }

  const rewRes = await client.query(
    `SELECT r.*, a.status AS achievement_status
     FROM loyalty_customer_rewards r
     JOIN loyalty_streak_achievements a ON a.id = r.achievement_id AND a.company_id = r.company_id
     WHERE r.id = $1 AND r.company_id = $2
     FOR UPDATE OF r`,
    [red.reward_id, companyId]
  );
  const rew = rewRes.rows[0];

  const isInvalidForConsumption = !rew ||
    rew.achievement_status !== 'RECORDED' ||
    rew.status === 'REVOKED' ||
    rew.status === 'REDEEMED' ||
    (rew.expires_at && new Date(rew.expires_at).getTime() <= Date.now());

  if (isInvalidForConsumption) {
    if (allowReconciliationFallback) {
      await client.query(
        `UPDATE loyalty_reward_redemptions
         SET status = 'RECONCILIATION_REQUIRED',
             reconciliation_reason = 'Reward became invalid before external gateway settlement completed',
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [red.id, companyId]
      );
      if (rew) {
        await appendRewardEventTx(client, {
          companyId,
          rewardId: rew.id,
          achievementId: rew.achievement_id,
          customerId: rew.customer_id,
          eventType: 'REDEMPTION_RECONCILIATION_REQUIRED',
          reason: 'Gateway settlement completed after reward state changed',
          actorType,
          actorUserId: userId,
          metadata: { redemptionId: red.id, invoiceId }
        });
      }
      return { reconciliationRequired: true, redemptionId: red.id, rewardId: red.reward_id };
    }
    throw new LoyaltyRedemptionError(
      'Reserved reward is no longer valid for settlement.',
      rew?.status === 'REVOKED' ? 'REWARD_REVOKED' : 'REWARD_NOT_ELIGIBLE',
      409
    );
  }

  await client.query(
    `UPDATE loyalty_reward_redemptions
     SET status = 'REDEEMED', settled_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE id = $1 AND company_id = $2`,
    [red.id, companyId]
  );

  await client.query(
    `UPDATE loyalty_customer_rewards
     SET status = 'REDEEMED',
         redeemed_at = clock_timestamp(),
         redeemed_invoice_id = $3,
         updated_at = clock_timestamp()
     WHERE id = $1 AND company_id = $2`,
    [rew.id, companyId, invoiceId]
  );

  await appendRewardEventTx(client, {
    companyId,
    rewardId: rew.id,
    achievementId: rew.achievement_id,
    customerId: rew.customer_id,
    eventType: 'REDEEMED',
    reason: `Redeemed on invoice settlement`,
    actorType,
    actorUserId: userId,
    metadata: {
      redemptionId: red.id,
      invoiceId,
      appliedBenefitAmount: red.applied_benefit_amount
    }
  });

  await recordAuditEventTx(client, {
    companyId,
    userId,
    action: 'LOYALTY_REWARD_REDEEMED',
    entityType: 'LOYALTY_REWARD',
    entityId: rew.id,
    newValues: {
      redemption_id: red.id,
      invoice_id: invoiceId,
      customer_id: rew.customer_id,
      reward_type: rew.reward_type,
      applied_benefit_amount: red.applied_benefit_amount
    }
  });

  await enqueueWhatsappAutomationEventTx(client, {
    companyId,
    customerId: rew.customer_id,
    eventType: 'REWARD_REDEEMED',
    sourceEventRef: invoiceId,
    sourceEntityId: red.id,
    idempotencyKey: `REWARD_REDEEMED:${red.id}`,
    variables: {
      reward_name: buildRewardDisplayName(rew)
    }
  });

  return {
    redeemed: true,
    redemptionId: red.id,
    rewardId: rew.id,
    status: 'REDEEMED'
  };
}

/**
 * Reconciles reward reservation/redemption when an invoice is voided, deleted, refunded,
 * credit-noted, cancelled, or restored.
 */
async function reconcileRewardForInvoiceLifecycleTx(client, {
  companyId,
  invoiceId,
  actionType, // 'VOID' | 'DELETE' | 'FULL_REFUND' | 'PARTIAL_REFUND' | 'CREDIT_NOTE' | 'PARCEL_CANCEL' | 'RESTORE'
  userId = null,
  reason = null
}) {
  const invRes = await client.query(
    `SELECT id, loyalty_reward_id, loyalty_redemption_id, payment_status, is_deleted
     FROM invoices
     WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) return null;
  const inv = invRes.rows[0];
  if (!inv.loyalty_reward_id || !inv.loyalty_redemption_id) return null;

  const redRes = await client.query(
    `SELECT * FROM loyalty_reward_redemptions
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [inv.loyalty_redemption_id, companyId]
  );
  if (redRes.rows.length === 0) return null;
  const red = redRes.rows[0];

  const rewRes = await client.query(
    `SELECT r.*, a.status AS achievement_status
     FROM loyalty_customer_rewards r
     JOIN loyalty_streak_achievements a ON a.id = r.achievement_id AND a.company_id = r.company_id
     WHERE r.id = $1 AND r.company_id = $2
     FOR UPDATE OF r`,
    [red.reward_id, companyId]
  );
  if (rewRes.rows.length === 0) return null;
  const rew = rewRes.rows[0];

  // Partial refunds / partial credit notes never return the reward
  if (actionType === 'PARTIAL_REFUND' || actionType === 'CREDIT_NOTE') {
    return { action: 'REWARD_RETAINED_ON_PARTIAL_ADJUSTMENT', rewardId: rew.id };
  }

  // If still RESERVED and invoice is voided/deleted before settlement -> release reservation safely
  if (red.status === 'RESERVED' && (actionType === 'VOID' || actionType === 'DELETE')) {
    return releaseRewardReservationTx(client, {
      companyId,
      redemptionId: red.id,
      userId,
      reason: reason || `Invoice ${actionType.toLowerCase()} before settlement`,
      actorType: 'ADMIN'
    });
  }

  // Administrative soft deletion of a settled PAID invoice does NOT restore the reward to AVAILABLE
  // (soft delete is not proof of refund or benefit return; prevents double-consumption on Invoice B).
  if (red.status === 'REDEEMED' && actionType === 'DELETE') {
    await client.query(
      `UPDATE loyalty_reward_redemptions
       SET reconciliation_reason = $1,
           updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3`,
      [
        `Settled invoice soft-deleted (${String(reason || 'Admin delete').slice(0, 200)}); reward retained as REDEEMED`,
        red.id,
        companyId
      ]
    );
    await appendRewardEventTx(client, {
      companyId,
      rewardId: rew.id,
      achievementId: rew.achievement_id,
      customerId: rew.customer_id,
      eventType: 'REDEMPTION_RECONCILIATION_REQUIRED',
      reason: 'Settled invoice soft-deleted; reward retained as REDEEMED until financial refund/restore',
      actorType: 'ADMIN',
      actorUserId: userId,
      metadata: { redemptionId: red.id, invoiceId }
    });
    return { action: 'REWARD_RETAINED_ON_SOFT_DELETE', rewardId: rew.id };
  }

  // If REDEEMED and invoice is fully refunded / voided / parcel-cancelled:
  if (red.status === 'REDEEMED' && ['FULL_REFUND', 'VOID', 'PARCEL_CANCEL'].includes(actionType)) {
    // Do NOT automatically restore FREE_PRODUCT if customer may have already retained/consumed the item
    // unless it was never settled/retained, OR restore economic discount when achievement is valid & unexpired.
    const isPhysicalProduct = red.reward_type === 'FREE_PRODUCT';
    const isAchievementValid = rew.achievement_status === 'RECORDED' && rew.status !== 'REVOKED';
    const isUnexpired = !rew.expires_at || new Date(rew.expires_at).getTime() > Date.now();
    const canAutoRestore = !isPhysicalProduct && isAchievementValid && isUnexpired;

    if (isPhysicalProduct) {
      // Flag reconciliation required on the redemption rather than silently granting another free product
      await client.query(
        `UPDATE loyalty_reward_redemptions
         SET status = 'RECONCILIATION_REQUIRED',
             reconciliation_reason = $1,
             updated_at = clock_timestamp()
         WHERE id = $2 AND company_id = $3`,
        [
          `Physical complimentary item (${red.reward_product_name_snapshot || 'Free Item'}) on ${actionType}; verify return before manual adjustment.`,
          red.id,
          companyId
        ]
      );
      await appendRewardEventTx(client, {
        companyId,
        rewardId: rew.id,
        achievementId: rew.achievement_id,
        customerId: rew.customer_id,
        eventType: 'REDEMPTION_RECONCILIATION_REQUIRED',
        reason: `Invoice ${actionType} on redeemed FREE_PRODUCT reward`,
        actorType: 'ADMIN',
        actorUserId: userId,
        metadata: { redemptionId: red.id, invoiceId }
      });
      return { action: 'RECONCILIATION_REQUIRED', rewardId: rew.id };
    }

    // Economic discount (FIXED_DISCOUNT / PERCENT_DISCOUNT) reversal
    await client.query(
      `UPDATE loyalty_reward_redemptions
       SET status = 'REVERSED',
           reversed_at = clock_timestamp(),
           reversal_reason = $1,
           updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3`,
      [String(reason || `Invoice ${actionType}`).slice(0, 300), red.id, companyId]
    );

    await appendRewardEventTx(client, {
      companyId,
      rewardId: rew.id,
      achievementId: rew.achievement_id,
      customerId: rew.customer_id,
      eventType: 'REDEMPTION_REVERSED',
      reason: reason || `Invoice ${actionType}`,
      actorType: 'ADMIN',
      actorUserId: userId,
      metadata: { redemptionId: red.id, invoiceId }
    });

    if (canAutoRestore) {
      await client.query(
        `UPDATE loyalty_customer_rewards
         SET status = 'AVAILABLE',
             redeemed_at = NULL,
             redeemed_invoice_id = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [rew.id, companyId]
      );
      await appendRewardEventTx(client, {
        companyId,
        rewardId: rew.id,
        achievementId: rew.achievement_id,
        customerId: rew.customer_id,
        eventType: 'REDEMPTION_RESTORED',
        reason: `Restored discount reward after invoice ${actionType} (original expiry preserved)`,
        actorType: 'ADMIN',
        actorUserId: userId,
        metadata: { redemptionId: red.id, invoiceId, expiresAt: rew.expires_at }
      });
      return { action: 'REVERSED_AND_RESTORED', rewardId: rew.id };
    }

    return { action: 'REVERSED_WITHOUT_RESTORE', rewardId: rew.id };
  }

  // Invoice restored from soft-delete: prevent two invoices from ever becoming financially effective on the same reward
  if (actionType === 'RESTORE') {
    if (red.status === 'REVERSED' || red.status === 'RELEASED') {
      const otherActive = await client.query(
        `SELECT id FROM loyalty_reward_redemptions
         WHERE company_id = $1 AND reward_id = $2 AND id <> $3 AND status IN ('RESERVED', 'REDEEMED', 'RECONCILIATION_REQUIRED')`,
        [companyId, rew.id, red.id]
      );
      if (otherActive.rows.length > 0 || rew.status === 'REDEEMED') {
        throw new LoyaltyRedemptionError(
          'Cannot restore invoice because its loyalty reward has already been redeemed or reserved elsewhere.',
          'REWARD_ALREADY_REDEEMED',
          409
        );
      }
      await client.query(
        `UPDATE loyalty_reward_redemptions
         SET status = 'REDEEMED', reversed_at = NULL, reversal_reason = NULL, reconciliation_reason = NULL, updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [red.id, companyId]
      );
      await client.query(
        `UPDATE loyalty_customer_rewards
         SET status = 'REDEEMED', redeemed_at = COALESCE(redeemed_at, clock_timestamp()), redeemed_invoice_id = $3, updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [rew.id, companyId, invoiceId]
      );
      return { action: 'RESTORED_REDEMPTION', rewardId: rew.id };
    }
    if (red.status === 'REDEEMED') {
      await client.query(
        `UPDATE loyalty_reward_redemptions SET reconciliation_reason = NULL, updated_at = clock_timestamp() WHERE id = $1 AND company_id = $2`,
        [red.id, companyId]
      );
      return { action: 'RESTORED_REDEMPTION', rewardId: rew.id };
    }
  }

  return null;
}

async function reserveReward(companyId, userId, payload = {}, idempotencyKey = null, dbPool = pool) {
  const customerId = validateUuid(payload.customerId || payload.customer_id, 'Customer ID');
  const rewardId = validateUuid(payload.rewardId || payload.reward_id, 'Reward ID');
  const invoiceId = payload.invoiceId || payload.invoice_id
    ? validateUuid(payload.invoiceId || payload.invoice_id, 'Invoice ID')
    : null;

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const reservation = await reserveRewardTx(client, {
      companyId,
      customerId,
      rewardId,
      userId,
      invoiceId,
      tableSessionId: payload.tableSessionId || payload.table_session_id || null,
      parcelOrderNumber: payload.parcelOrderNumber || payload.parcel_order_number || null,
      appliedBenefitAmount: payload.appliedBenefitAmount || '0.00',
      idempotencyKey
    });
    await client.query('COMMIT');
    return reservation;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Authorized administrator resolution for RECONCILIATION_REQUIRED redemptions
 * (e.g., gateway capture after reward invalidation, physical item return verification, or post-redemption revocation).
 */
async function resolveRedemptionReconciliation(companyId, redemptionId, userId, { resolution, reason } = {}, dbPool = pool) {
  const validRedemptionId = validateUuid(redemptionId, 'Redemption ID');
  const cleanResolution = String(resolution || '').trim().toUpperCase();
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';

  if (!['CONFIRM_REDEEMED', 'RESTORE_AVAILABLE'].includes(cleanResolution)) {
    throw new LoyaltyRedemptionError('resolution must be CONFIRM_REDEEMED or RESTORE_AVAILABLE.', 'INVALID_RESOLUTION', 400);
  }
  if (cleanReason.length < 3) {
    throw new LoyaltyRedemptionError('A meaningful reconciliation reason (min 3 chars) is required.', 'REASON_REQUIRED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const redRes = await client.query(
      `SELECT r.*, i.payment_status AS invoice_payment_status, i.is_deleted AS invoice_is_deleted
       FROM loyalty_reward_redemptions r
       LEFT JOIN invoices i ON i.id = r.invoice_id AND i.company_id = r.company_id
       WHERE r.id = $1 AND r.company_id = $2
       FOR UPDATE OF r`,
      [validRedemptionId, companyId]
    );
    if (redRes.rows.length === 0) {
      throw new LoyaltyRedemptionError('Redemption record not found.', 'REDEMPTION_NOT_FOUND', 404);
    }
    const red = redRes.rows[0];
    if (red.status !== 'RECONCILIATION_REQUIRED') {
      throw new LoyaltyRedemptionError('Only RECONCILIATION_REQUIRED redemptions can be resolved.', 'INVALID_REDEMPTION_STATUS', 409);
    }

    const rewRes = await client.query(
      `SELECT r.*, a.status AS achievement_status
       FROM loyalty_customer_rewards r
       JOIN loyalty_streak_achievements a ON a.id = r.achievement_id AND a.company_id = r.company_id
       WHERE r.id = $1 AND r.company_id = $2
       FOR UPDATE OF r`,
      [red.reward_id, companyId]
    );
    const rew = rewRes.rows[0];

    if (cleanResolution === 'CONFIRM_REDEEMED') {
      await client.query(
        `UPDATE loyalty_reward_redemptions
         SET status = 'REDEEMED',
             settled_at = COALESCE(settled_at, clock_timestamp()),
             reconciliation_reason = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [red.id, companyId]
      );
      await client.query(
        `UPDATE loyalty_customer_rewards
         SET status = 'REDEEMED',
             redeemed_at = COALESCE(redeemed_at, clock_timestamp()),
             redeemed_invoice_id = COALESCE(redeemed_invoice_id, $3),
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [rew.id, companyId, red.invoice_id || null]
      );
      await appendRewardEventTx(client, {
        companyId,
        rewardId: rew.id,
        achievementId: rew.achievement_id,
        customerId: rew.customer_id,
        eventType: 'REDEEMED',
        reason: `Reconciliation confirmed REDEEMED: ${cleanReason}`,
        actorType: 'ADMIN',
        actorUserId: userId,
        metadata: { redemptionId: red.id, invoiceId: red.invoice_id || null }
      });
    } else {
      if (rew.achievement_status !== 'RECORDED' || rew.status === 'REVOKED') {
        throw new LoyaltyRedemptionError('Cannot restore reward whose underlying achievement is revoked.', 'REWARD_REVOKED', 409);
      }
      if (rew.expires_at && new Date(rew.expires_at).getTime() <= Date.now()) {
        throw new LoyaltyRedemptionError('Cannot restore an expired reward to AVAILABLE.', 'REWARD_EXPIRED', 409);
      }
      if (red.invoice_id && red.invoice_payment_status === 'PAID' && !red.invoice_is_deleted) {
        throw new LoyaltyRedemptionError('Cannot restore reward while its linked invoice remains PAID and unrefunded.', 'INVOICE_STILL_PAID', 409);
      }

      await client.query(
        `UPDATE loyalty_reward_redemptions
         SET status = 'REVERSED',
             reversed_at = clock_timestamp(),
             reversal_reason = $1,
             reconciliation_reason = NULL,
             updated_at = clock_timestamp()
         WHERE id = $2 AND company_id = $3`,
        [cleanReason.slice(0, 300), red.id, companyId]
      );
      await client.query(
        `UPDATE loyalty_customer_rewards
         SET status = 'AVAILABLE',
             redeemed_at = NULL,
             redeemed_invoice_id = NULL,
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [rew.id, companyId]
      );
      await appendRewardEventTx(client, {
        companyId,
        rewardId: rew.id,
        achievementId: rew.achievement_id,
        customerId: rew.customer_id,
        eventType: 'REDEMPTION_RESTORED',
        reason: `Admin reconciliation restored reward: ${cleanReason}`,
        actorType: 'ADMIN',
        actorUserId: userId,
        metadata: { redemptionId: red.id, invoiceId: red.invoice_id || null }
      });
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'LOYALTY_REDEMPTION_RECONCILED',
      entityType: 'LOYALTY_REWARD_REDEMPTION',
      entityId: red.id,
      newValues: {
        resolution: cleanResolution,
        reason: cleanReason,
        reward_id: rew.id,
        invoice_id: red.invoice_id || null
      }
    });

    await client.query('COMMIT');
    return { redemptionId: red.id, rewardId: rew.id, resolution: cleanResolution };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  LoyaltyRedemptionError,
  DEFAULT_RESERVATION_TTL_SECONDS,
  buildRewardDisplayName,
  listCheckoutEligibleRewards,
  validateRewardForCheckoutTx,
  applyRewardToCalculation,
  reserveReward,
  reserveRewardTx,
  releaseRewardReservation,
  releaseRewardReservationTx,
  consumeRewardOnInvoiceSettlementTx,
  reconcileRewardForInvoiceLifecycleTx,
  resolveRedemptionReconciliation
};
