/**
 * 8it Cafe Cloud POS — Shared Decimal-Safe Reporting Calculation Service
 *
 * Centralizes BigInt paise arithmetic, canonical invoice eligibility predicates,
 * payment reconciliation status evaluation, order channel mapping, GST reconciliation,
 * and historical snapshot product normalization across all business reports.
 */

const { roundDiv } = require('../utils/tax-decimal');

/**
 * Canonical SQL predicate for active, revenue-eligible invoices.
 * Excludes VOIDED, PENDING (unfinalized drafts), and soft-deleted (is_deleted = TRUE) invoices.
 *
 * @param {string} [alias='i'] SQL table alias for invoices
 * @returns {string} SQL boolean predicate
 */
function eligibleInvoicePredicate(alias = 'i') {
  const prefix = alias ? `${alias}.` : '';
  return `${prefix}payment_status NOT IN ('VOIDED', 'PENDING') AND (${prefix}is_deleted IS FALSE OR ${prefix}is_deleted IS NULL)`;
}

/**
 * Parses a numeric value, decimal string, or BigInt into exact integer paise (BigInt).
 * Supports signed amounts (negative or positive) and avoids IEEE-754 floating-point drift.
 *
 * @param {string|number|bigint|null|undefined} value
 * @returns {bigint}
 */
function toPaise(value) {
  if (typeof value === 'bigint') return value;
  if (value === null || value === undefined || value === '') return 0n;

  const str = String(value).trim().replace(/,/g, '');
  if (!str || str === 'NaN' || str === 'undefined' || str === 'null') return 0n;

  const negative = str.startsWith('-');
  const unsigned = negative ? str.slice(1) : (str.startsWith('+') ? str.slice(1) : str);
  if (!/^\d+(?:\.\d+)?$/.test(unsigned)) {
    const parsed = Number(str);
    if (!Number.isFinite(parsed)) return 0n;
    return BigInt(Math.round(parsed * 100));
  }

  const [wholePart = '0', fracRaw = ''] = unsigned.split('.');
  const padded = fracRaw.padEnd(3, '0');
  let paise = BigInt(wholePart) * 100n + BigInt(padded.slice(0, 2));

  // Round half-up on 3rd decimal digit if present
  if (padded.length > 2 && Number(padded[2]) >= 5) {
    paise += 1n;
  }

  return negative ? -paise : paise;
}

/**
 * Formats integer paise (BigInt) into a canonical 2-decimal string (e.g. '1250.50').
 *
 * @param {bigint|number|string} paiseVal
 * @returns {string}
 */
function fromPaise(paiseVal) {
  const p = typeof paiseVal === 'bigint' ? paiseVal : toPaise(paiseVal);
  const negative = p < 0n;
  const abs = negative ? -p : p;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/**
 * Sums an array of monetary values cleanly using BigInt paise.
 *
 * @param {Array<string|number|bigint>} values
 * @returns {bigint}
 */
function sumPaise(values = []) {
  let acc = 0n;
  for (const v of values) {
    acc += toPaise(v);
  }
  return acc;
}

/**
 * Computes Average Order Value (AOV) in decimal-safe paise string using half-up division.
 *
 * @param {bigint|string|number} totalPaise
 * @param {number} count
 * @returns {string}
 */
function computeAverageBillValue(totalPaise, count) {
  const n = Number(count || 0);
  if (!Number.isFinite(n) || n <= 0) return '0.00';
  const total = typeof totalPaise === 'bigint' ? totalPaise : toPaise(totalPaise);
  if (total === 0n) return '0.00';
  const negative = total < 0n;
  const absTotal = negative ? -total : total;
  const avg = roundDiv(absTotal, BigInt(n));
  return fromPaise(negative ? -avg : avg);
}

/**
 * Computes percentage share rounded to 2 decimal places safely.
 *
 * @param {bigint|string|number} partVal
 * @param {bigint|string|number} totalVal
 * @returns {number}
 */
function computePercentageShare(partVal, totalVal) {
  const part = typeof partVal === 'bigint' ? partVal : toPaise(partVal);
  const total = typeof totalVal === 'bigint' ? totalVal : toPaise(totalVal);
  if (total <= 0n || part <= 0n) return 0;
  // Scale by 10000 to preserve 2 decimal places of percentage (e.g. 50.25% -> 5025n)
  const basisPoints = roundDiv(part * 10000n, total);
  return Number(basisPoints) / 100;
}

/**
 * Normalizes a product snapshot name safely, ensuring undefined/null/blank never leaks to UI or PDF.
 *
 * @param {unknown} rawName
 * @param {unknown} fallbackName
 * @returns {string}
 */
function safeProductName(rawName, fallbackName = null) {
  const candidates = [rawName, fallbackName];
  for (const cand of candidates) {
    if (cand !== null && cand !== undefined) {
      const s = String(cand).trim();
      if (s && s.toLowerCase() !== 'undefined' && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'nan') {
        return s;
      }
    }
  }
  return 'Unnamed Item';
}

/**
 * Normalizes product rows from SQL queries into a single consistent DTO format
 * supporting both historical snapshots and ranking by quantity sold descending.
 *
 * @param {Array<Object>} rows
 * @returns {Array<Object>}
 */
function normalizeProductRows(rows = []) {
  return (rows || [])
    .map((r) => {
      const name = safeProductName(r.product_name ?? r.name ?? r.productName ?? r.item_name_snapshot);
      const brandName = safeProductName(r.brand_name ?? r.brandName ?? r.brand_name_snapshot, 'Outlet');
      const sku = r.sku ?? r.sku_snapshot ?? r.itemCode ?? null;
      const cleanSku = sku && String(sku).trim() && String(sku).trim().toLowerCase() !== 'undefined'
        ? String(sku).trim()
        : null;
      const qtyRaw = Number(r.total_quantity ?? r.quantity_sold ?? r.totalQuantity ?? r.quantitySold ?? 0);
      const qty = Number.isFinite(qtyRaw) ? Math.max(0, Math.round(qtyRaw)) : 0;

      const revenuePaise = toPaise(r.total_revenue ?? r.total_sales ?? r.net_sales ?? r.totalRevenue ?? r.totalSales ?? r.salesAmount ?? 0);
      const grossPaise = toPaise(r.gross_sales ?? r.grossSales ?? revenuePaise);
      const discountPaise = toPaise(r.discounts ?? r.discount_amount ?? 0);
      const taxablePaise = toPaise(r.taxable_amount ?? r.taxableAmount ?? 0);
      const taxPaise = toPaise(r.total_tax ?? r.totalTax ?? 0);

      const salesStr = fromPaise(revenuePaise);

      return {
        productId: r.product_id ?? r.productId ?? null,
        sku: cleanSku,
        itemCode: cleanSku,
        name,
        productName: name,
        brandName,
        hsnSacCode: r.hsn_sac_code ?? r.hsnSacCode ?? null,
        isKitchenItem: Boolean(r.is_kitchen_item ?? r.isKitchenItem),
        totalQuantity: qty,
        quantitySold: qty,
        grossSales: fromPaise(grossPaise),
        discounts: fromPaise(discountPaise),
        taxableAmount: fromPaise(taxablePaise),
        totalTax: fromPaise(taxPaise),
        totalRevenue: salesStr,
        totalSales: salesStr,
        salesAmount: salesStr
      };
    })
    .sort((a, b) => {
      if (b.quantitySold !== a.quantitySold) return b.quantitySold - a.quantitySold;
      return Number(toPaise(b.salesAmount) - toPaise(a.salesAmount));
    });
}

/**
 * Maps raw order type codes to clean business labels and normalized structure.
 *
 * @param {Array<Object>} rows Rows containing { order_type, invoice_count, net_sales, taxable_amount, total_tax }
 * @returns {Object} Normalized channel breakdown and channels array + reconciled total
 */
function normalizeOrderTypeChannels(rows = []) {
  const dineIn = { invoiceCount: 0, netSalesPaise: 0n, taxablePaise: 0n, taxPaise: 0n };
  const parcel = { invoiceCount: 0, netSalesPaise: 0n, taxablePaise: 0n, taxPaise: 0n };
  const otherMap = new Map();

  for (const row of rows || []) {
    const rawType = String(row.order_type || 'PARCEL').trim().toUpperCase();
    const invCount = Number(row.invoice_count || 0) || 0;
    const netPaise = toPaise(row.net_sales);
    const taxablePaise = toPaise(row.taxable_amount);
    const taxPaise = toPaise(row.total_tax);

    if (rawType === 'DINE_IN') {
      dineIn.invoiceCount += invCount;
      dineIn.netSalesPaise += netPaise;
      dineIn.taxablePaise += taxablePaise;
      dineIn.taxPaise += taxPaise;
    } else if (rawType === 'PARCEL' || rawType === 'TAKEAWAY') {
      parcel.invoiceCount += invCount;
      parcel.netSalesPaise += netPaise;
      parcel.taxablePaise += taxablePaise;
      parcel.taxPaise += taxPaise;
    } else {
      const existing = otherMap.get(rawType) || { invoiceCount: 0, netSalesPaise: 0n, taxablePaise: 0n, taxPaise: 0n };
      existing.invoiceCount += invCount;
      existing.netSalesPaise += netPaise;
      existing.taxablePaise += taxablePaise;
      existing.taxPaise += taxPaise;
      otherMap.set(rawType, existing);
    }
  }

  const formatBucket = (b) => ({
    invoiceCount: b.invoiceCount,
    netSales: fromPaise(b.netSalesPaise),
    taxableAmount: fromPaise(b.taxablePaise),
    totalTax: fromPaise(b.taxPaise)
  });

  const channels = [
    { key: 'DINE_IN', label: 'Dine-in', bills: dineIn.invoiceCount, sales: fromPaise(dineIn.netSalesPaise) },
    { key: 'PARCEL_TAKEAWAY', label: 'Parcel / Takeaway', bills: parcel.invoiceCount, sales: fromPaise(parcel.netSalesPaise) }
  ];

  let totalBills = dineIn.invoiceCount + parcel.invoiceCount;
  let totalSalesPaise = dineIn.netSalesPaise + parcel.netSalesPaise;
  let totalTaxablePaise = dineIn.taxablePaise + parcel.taxablePaise;
  let totalTaxPaise = dineIn.taxPaise + parcel.taxPaise;

  const others = [];
  for (const [key, b] of otherMap.entries()) {
    const label = key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    channels.push({ key, label, bills: b.invoiceCount, sales: fromPaise(b.netSalesPaise) });
    others.push({ key, label, ...formatBucket(b) });
    totalBills += b.invoiceCount;
    totalSalesPaise += b.netSalesPaise;
    totalTaxablePaise += b.taxablePaise;
    totalTaxPaise += b.taxPaise;
  }

  return {
    dineIn: formatBucket(dineIn),
    parcel: formatBucket(parcel),
    others,
    channels,
    total: {
      invoiceCount: totalBills,
      bills: totalBills,
      netSales: fromPaise(totalSalesPaise),
      sales: fromPaise(totalSalesPaise),
      taxableAmount: fromPaise(totalTaxablePaise),
      totalTax: fromPaise(totalTaxPaise)
    }
  };
}

/**
 * Reconciles payment collections, split tenders, outstanding balances, refunds,
 * and distinguishes genuine zero collections from missing payment records.
 *
 * @param {Object} params
 * @returns {Object} Normalized payments block for dashboard and summary reports
 */
function buildReconciledPaymentSummary({
  paymentRows = [],
  totalBilledPaise = 0n,
  invoiceCount = 0,
  outstandingPaise = 0n,
  outstandingInvoiceCount = 0,
  refundsPaise = 0n,
  refundCount = 0,
  unrecordedPaidCount = 0,
  unrecordedPaidPaise = 0n
}) {
  const byMethodPaise = new Map();
  const byMethodCounts = new Map();
  let totalCollectedPaise = 0n;
  let totalTxCount = 0;

  for (const row of paymentRows || []) {
    const method = String(row.payment_method || row.paymentMethod || 'OTHER').trim().toUpperCase();
    const amtPaise = toPaise(row.total ?? row.total_collected ?? row.totalCollected ?? 0);
    const cnt = Number(row.count ?? row.transaction_count ?? row.transactionCount ?? 0) || 0;

    byMethodPaise.set(method, (byMethodPaise.get(method) || 0n) + amtPaise);
    byMethodCounts.set(method, (byMethodCounts.get(method) || 0) + cnt);
    totalCollectedPaise += amtPaise;
    totalTxCount += cnt;
  }

  const totalBilled = typeof totalBilledPaise === 'bigint' ? totalBilledPaise : toPaise(totalBilledPaise);
  const outstanding = typeof outstandingPaise === 'bigint' ? outstandingPaise : toPaise(outstandingPaise);
  const refunds = typeof refundsPaise === 'bigint' ? refundsPaise : toPaise(refundsPaise);
  const unrecordedPaid = typeof unrecordedPaidPaise === 'bigint' ? unrecordedPaidPaise : toPaise(unrecordedPaidPaise);

  // Determine whether payment records are complete, partially missing, or completely missing
  let paymentDataStatus = 'AVAILABLE';
  let statusMessage = null;
  if (invoiceCount > 0 && totalBilled > 0n && totalTxCount === 0 && outstanding === 0n) {
    paymentDataStatus = 'MISSING_RECORDS';
    statusMessage = `Payment records unavailable for ${invoiceCount} billed invoice(s).`;
  } else if (unrecordedPaidCount > 0 && unrecordedPaid > 0n) {
    paymentDataStatus = 'PARTIAL_RECORDS';
    statusMessage = `Payment records unavailable for ${unrecordedPaidCount} settled invoice(s) totaling ₹${fromPaise(unrecordedPaid)}.`;
  }

  // Standard methods map (backward compatible strings + structured methods list)
  const byMethod = {
    CASH: fromPaise(byMethodPaise.get('CASH') || 0n),
    UPI: fromPaise(byMethodPaise.get('UPI') || 0n),
    CARD: fromPaise(byMethodPaise.get('CARD') || 0n),
    OTHER: fromPaise(byMethodPaise.get('OTHER') || 0n)
  };

  const methodOrder = ['CASH', 'UPI', 'CARD', 'OTHER'];
  for (const key of byMethodPaise.keys()) {
    if (!methodOrder.includes(key)) {
      methodOrder.push(key);
      byMethod[key] = fromPaise(byMethodPaise.get(key) || 0n);
    }
  }

  const labelMap = {
    CASH: 'Cash',
    UPI: 'UPI',
    CARD: 'Card',
    OTHER: 'Other'
  };

  const methods = [];
  for (const m of methodOrder) {
    const amt = byMethodPaise.get(m) || 0n;
    const cnt = byMethodCounts.get(m) || 0;
    // Include CASH/UPI/CARD whenever payment records are available, or any method with non-zero/txns
    if (m === 'CASH' || m === 'UPI' || m === 'CARD' || amt > 0n || cnt > 0) {
      methods.push({
        paymentMethod: m,
        label: labelMap[m] || m.charAt(0) + m.slice(1).toLowerCase(),
        transactionCount: cnt,
        totalCollected: fromPaise(amt),
        percentageShare: computePercentageShare(amt, totalCollectedPaise)
      });
    }
  }

  const netCollectedPaise = totalCollectedPaise - refunds;

  return {
    totalSuccessfulAmount: fromPaise(totalCollectedPaise),
    totalCollected: fromPaise(totalCollectedPaise),
    totalSuccessfulCount: totalTxCount,
    totalTransactions: totalTxCount,
    outstandingAmount: fromPaise(outstanding),
    outstandingInvoiceCount: Number(outstandingInvoiceCount || 0),
    refundsAmount: fromPaise(refunds),
    refundCount: Number(refundCount || 0),
    netCollectedAmount: fromPaise(netCollectedPaise),
    unrecordedPaymentCount: Number(unrecordedPaidCount || 0),
    unrecordedPaymentAmount: fromPaise(unrecordedPaid),
    paymentDataStatus,
    paymentDataAvailable: paymentDataStatus === 'AVAILABLE',
    statusMessage,
    byMethod,
    byMethodDetails: {
      CASH: { count: byMethodCounts.get('CASH') || 0, amount: byMethod.CASH },
      UPI: { count: byMethodCounts.get('UPI') || 0, amount: byMethod.UPI },
      CARD: { count: byMethodCounts.get('CARD') || 0, amount: byMethod.CARD },
      OTHER: { count: byMethodCounts.get('OTHER') || 0, amount: byMethod.OTHER }
    },
    methods
  };
}

module.exports = {
  eligibleInvoicePredicate,
  toPaise,
  fromPaise,
  sumPaise,
  computeAverageBillValue,
  computePercentageShare,
  safeProductName,
  normalizeProductRows,
  normalizeOrderTypeChannels,
  buildReconciledPaymentSummary
};
