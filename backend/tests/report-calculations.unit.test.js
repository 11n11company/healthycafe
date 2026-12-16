const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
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
} = require('../src/services/report-calculations');

const { resolveDateRange } = require('../src/services/reports.service');

describe('Report Calculations Service — Decimal-Safe Precision & Accuracy', () => {
  it('converts strings, floats, and large amounts to exact BigInt paise without IEEE-754 drift', () => {
    assert.equal(toPaise('0.1') + toPaise('0.2'), 30n);
    assert.equal(fromPaise(toPaise('0.1') + toPaise('0.2')), '0.30');

    // Classic float trap: 19.99 * 100 = 1998.9999999999998
    assert.equal(toPaise(19.99), 1999n);
    assert.equal(toPaise('9760.00'), 976000n);
    assert.equal(toPaise('1,24,56,789.555'), 1245678956n);
    assert.equal(fromPaise(1245678956n), '12456789.56');
    assert.equal(fromPaise(-5000n), '-50.00');
  });

  it('safely sums mixed monetary values using sumPaise', () => {
    const total = sumPaise(['464.72', '8.10', 0, null, undefined, '100.005']);
    // 46472 + 810 + 10001 = 57283
    assert.equal(total, 57283n);
    assert.equal(fromPaise(total), '572.83');
  });

  it('computes half-up Average Bill Value and returns 0.00 for zero bills', () => {
    assert.equal(computeAverageBillValue(976000n, 33), '295.76');
    assert.equal(computeAverageBillValue(1000n, 0), '0.00');
    assert.equal(computeAverageBillValue(0n, 10), '0.00');
  });

  it('computes percentage shares accurately', () => {
    assert.equal(computePercentageShare(5000n, 10000n), 50);
    assert.equal(computePercentageShare(3333n, 10000n), 33.33);
    assert.equal(computePercentageShare(100n, 0n), 0);
  });
});

describe('Invoice Eligibility & IST Timezone Range Resolution', () => {
  it('excludes VOIDED, PENDING, and soft-deleted invoices consistently', () => {
    const predI = eligibleInvoicePredicate('i');
    assert.match(predI, /i\.payment_status NOT IN \('VOIDED', 'PENDING'\)/);
    assert.match(predI, /i\.is_deleted IS FALSE OR i\.is_deleted IS NULL/);

    const predNoAlias = eligibleInvoicePredicate('');
    assert.match(predNoAlias, /^payment_status NOT IN \('VOIDED', 'PENDING'\)/);
  });

  it('resolves all reporting presets with explicit +05:30 IST boundaries', () => {
    for (const preset of ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'this_year', 'last_year', 'this_financial_year', 'last_financial_year']) {
      const r = resolveDateRange(preset);
      assert.equal(r.start.endsWith('+05:30'), true, `${preset} start should be IST`);
      assert.equal(r.end.endsWith('+05:30'), true, `${preset} end should be IST`);
      assert.equal(new Date(r.start) < new Date(r.end), true, `${preset} start < end`);
      assert.match(r.startDate, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(r.endDate, /^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('fixes FY end-date off-by-one IST bug for custom FY range (April 1 to March 31)', () => {
    const fyRange = resolveDateRange('custom', '2026-04-01', '2027-03-31');
    assert.equal(fyRange.start, '2026-04-01T00:00:00.000+05:30');
    // Exclusive upper bound must be April 1 00:00 IST so all of March 31 is included
    assert.equal(fyRange.end, '2027-04-01T00:00:00.000+05:30');
    assert.equal(fyRange.startDate, '2026-04-01');
    assert.equal(fyRange.endDate, '2027-03-31');
  });

  it('rejects inverted custom date ranges', () => {
    assert.throws(() => resolveDateRange('custom', '2026-05-10', '2026-05-01'), /cannot be after/i);
  });
});

describe('Product Normalization — Historical Snapshots & Null/Undefined Safety', () => {
  it('never emits undefined, null, or NaN for missing or deleted product snapshots', () => {
    assert.equal(safeProductName(undefined, null), 'Unnamed Item');
    assert.equal(safeProductName('undefined', 'Cold Coffee'), 'Cold Coffee');
    assert.equal(safeProductName('NaN', null), 'Unnamed Item');
    assert.equal(safeProductName('   ', 'Masala Chai'), 'Masala Chai');

    const normalized = normalizeProductRows([
      { product_name: undefined, name: null, sku: 'undefined', total_quantity: 5, total_revenue: '500.00' },
      { item_name_snapshot: 'Cappuccino', sku_snapshot: 'CAP-01', total_quantity: 12, total_revenue: '1800.00' },
      { name: 'Brownie', total_quantity: 12, total_revenue: '2400.00' }
    ]);

    assert.equal(normalized.length, 3);
    // Sorted by quantity desc, tie broken by revenue desc
    assert.equal(normalized[0].productName, 'Brownie');
    assert.equal(normalized[1].productName, 'Cappuccino');
    assert.equal(normalized[2].productName, 'Unnamed Item');
    assert.equal(normalized[2].sku, null);
    assert.equal(normalized[2].itemCode, null);
  });
});

describe('Order Channel & Payment Reconciliation Accuracy', () => {
  it('normalizes Dine-in, Parcel / Takeaway, and custom order types with reconciled totals', () => {
    const res = normalizeOrderTypeChannels([
      { order_type: 'DINE_IN', invoice_count: 15, net_sales: '5500.00', taxable_amount: '5238.10', total_tax: '261.90' },
      { order_type: 'PARCEL', invoice_count: 12, net_sales: '3200.00', taxable_amount: '3047.62', total_tax: '152.38' },
      { order_type: 'TAKEAWAY', invoice_count: 6, net_sales: '1060.00', taxable_amount: '1009.52', total_tax: '50.48' }
    ]);

    assert.equal(res.total.bills, 33);
    assert.equal(res.total.sales, '9760.00');
    assert.equal(res.dineIn.invoiceCount, 15);
    assert.equal(res.parcel.invoiceCount, 18);
    assert.equal(res.parcel.netSales, '4260.00');
    assert.equal(res.channels.length, 2);
  });

  it('handles split payments, partial payments, and refunds accurately', () => {
    const pay = buildReconciledPaymentSummary({
      paymentRows: [
        { payment_method: 'CASH', count: 10, total: '3500.00' },
        { payment_method: 'UPI', count: 20, total: '4760.00' },
        { payment_method: 'CARD', count: 5, total: '1000.00' }
      ],
      totalBilledPaise: 976000n,
      invoiceCount: 33,
      outstandingPaise: 50000n,
      outstandingInvoiceCount: 2,
      refundsPaise: 25000n,
      refundCount: 1
    });

    assert.equal(pay.totalCollected, '9260.00');
    assert.equal(pay.outstandingAmount, '500.00');
    assert.equal(pay.refundsAmount, '250.00');
    assert.equal(pay.netCollectedAmount, '9010.00');
    assert.equal(pay.paymentDataStatus, 'AVAILABLE');
    assert.equal(pay.byMethod.UPI, '4760.00');
    assert.equal(pay.byMethodDetails.UPI.count, 20);
    // Collected (9260) + Outstanding (500) === Total Billed (9760)
    assert.equal(fromPaise(toPaise(pay.totalCollected) + toPaise(pay.outstandingAmount)), '9760.00');
  });

  it('distinguishes missing payment records from genuine zero collections on empty periods', () => {
    const missing = buildReconciledPaymentSummary({
      paymentRows: [],
      totalBilledPaise: 976000n,
      invoiceCount: 33,
      outstandingPaise: 0n
    });
    assert.equal(missing.paymentDataStatus, 'MISSING_RECORDS');
    assert.equal(missing.paymentDataAvailable, false);
    assert.match(missing.statusMessage, /Payment records unavailable for 33 billed invoice/i);

    const genuineZero = buildReconciledPaymentSummary({
      paymentRows: [],
      totalBilledPaise: 0n,
      invoiceCount: 0,
      outstandingPaise: 0n
    });
    assert.equal(genuineZero.paymentDataStatus, 'AVAILABLE');
    assert.equal(genuineZero.paymentDataAvailable, true);
    assert.equal(genuineZero.totalCollected, '0.00');
  });
});
