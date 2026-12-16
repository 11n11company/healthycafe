import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatINR,
  formatIndianNumber,
  resolveReportTitle,
  resolveCompanyMeta,
  resolveOutletMeta,
  buildReportFilename
} from '../src/utils/reportFormatters.js';
import { buildReportPdfDocument } from '../src/utils/reportPdfGenerator.js';

const MOCK_COMPANY = {
  tradeName: '8it Cafe',
  legalName: '8it Hospitality Pvt Ltd',
  gstin: '29AABCU9603R1ZM',
  phone: '+91 9876543210'
};

const MOCK_BRANDS = [
  { id: 'b1', name: '8it Cafe' },
  { id: 'b2', name: "Seri's Hub" }
];

const MOCK_DASHBOARD = {
  period: { startDate: '2026-11-01', endDate: '2026-11-30', preset: 'this_month' },
  summary: {
    totalInvoices: 33,
    itemsSold: 60,
    grossSales: '9760.00',
    discounts: '0.00',
    taxableAmount: '9295.28',
    cgst: '232.36',
    sgst: '232.36',
    igst: '0.00',
    cess: '0.00',
    totalTax: '464.72',
    netSales: '9760.00',
    averageInvoiceValue: '295.76'
  },
  brandPerformance: [
    { brandId: 'b1', brandName: '8it Cafe', invoiceCount: 20, netSales: '6200.00' },
    { brandId: 'b2', brandName: "Seri's Hub", invoiceCount: 13, netSales: '3560.00' }
  ],
  orderTypeBreakdown: {
    channels: [
      { key: 'DINE_IN', label: 'Dine-in', bills: 18, sales: '5400.00' },
      { key: 'PARCEL_TAKEAWAY', label: 'Parcel / Takeaway', bills: 15, sales: '4360.00' }
    ]
  },
  payments: {
    paymentDataStatus: 'AVAILABLE',
    totalSuccessfulCount: 34,
    totalSuccessfulAmount: '9260.00',
    outstandingAmount: '500.00',
    outstandingInvoiceCount: 2,
    refundsAmount: '200.00',
    refundCount: 1,
    byMethod: { CASH: '3060.00', UPI: '4800.00', CARD: '1400.00', OTHER: '0.00' },
    byMethodDetails: {
      CASH: { count: 12, amount: '3060.00' },
      UPI: { count: 17, amount: '4800.00' },
      CARD: { count: 5, amount: '1400.00' },
      OTHER: { count: 0, amount: '0.00' }
    }
  },
  topProducts: [
    { productId: 'p1', productName: 'Vietnamese Iced Coffee', quantitySold: 18, salesAmount: '3240.00' },
    { productId: 'p2', productName: 'Classic Margherita Flatbread (Extra Large Stone Baked)', quantitySold: 14, salesAmount: '2800.00' },
    { productId: 'p3', productName: 'Cold Brew Tonic', quantitySold: 12, salesAmount: '1920.00' },
    { productId: 'p4', productName: 'Blueberry Cheesecake', quantitySold: 9, salesAmount: '1350.00' },
    { productId: 'p5', productName: 'Masala Chai', quantitySold: 7, salesAmount: '450.00' },
    { productId: 'p6', productName: 'Should Be Truncated Beyond Top 5', quantitySold: 2, salesAmount: '100.00' }
  ]
};

describe('Report Formatters & Dynamic Metadata', () => {
  it('formats Indian currency and lakh/crore grouping cleanly', () => {
    assert.equal(formatINR(9760), '₹9,760.00');
    assert.equal(formatINR('12456789.5'), '₹1,24,56,789.50');
    assert.equal(formatINR(-250.5), '-₹250.50');
    assert.equal(formatIndianNumber('1000000', 2), '10,00,000.00');
  });

  it('resolves dynamic titles and filenames without hardcoding', () => {
    assert.equal(resolveReportTitle({ reportType: 'summary', preset: 'today' }), 'Daily Sales Summary');
    assert.equal(resolveReportTitle({ reportType: 'summary', preset: 'this_week' }), 'Weekly Sales Summary');
    assert.equal(resolveReportTitle({ reportType: 'summary', preset: 'this_month' }), 'Monthly Sales Summary');
    assert.equal(resolveReportTitle({ reportType: 'summary', preset: 'this_financial_year' }), 'Yearly Sales Summary');
    assert.equal(resolveReportTitle({ reportType: 'summary', preset: 'custom' }), 'Custom Period Sales Summary');
    assert.equal(resolveReportTitle({ reportType: 'payments' }), 'Payment Summary');
    assert.equal(resolveReportTitle({ reportType: 'gst' }), 'GST Summary');
    assert.equal(resolveReportTitle({ reportType: 'products' }), 'Product Sales Summary');

    const fname = buildReportFilename({
      reportType: 'summary',
      preset: 'this_month',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      outletLabel: "Seri's Hub"
    });
    assert.equal(fname, 'healthycafe-monthly-sales-summary-seri-s-hub-2026-11-01-to-2026-11-30.pdf');
  });

  it('normalizes company and outlet metadata cleanly from DB shapes', () => {
    const c = resolveCompanyMeta(MOCK_COMPANY);
    assert.equal(c.businessName, '8it Cafe');
    assert.equal(c.gstin, '29AABCU9603R1ZM');

    const consolidated = resolveOutletMeta(MOCK_BRANDS, '');
    assert.equal(consolidated.isConsolidated, true);
    assert.equal(consolidated.outletNamesText, "8it Cafe, Seri's Hub");

    const single = resolveOutletMeta(MOCK_BRANDS, 'b2');
    assert.equal(single.isConsolidated, false);
    assert.equal(single.outletLabel, "Seri's Hub");
  });
});

describe('Shared PDF Export Engine — Multi-Report Types, Fonts & Pagination', () => {
  it('generates Consolidated Monthly Sales Summary PDF with embedded Inter font & dynamic filename', () => {
    const res = buildReportPdfDocument({
      reportType: 'summary',
      preset: 'this_month',
      company: MOCK_COMPANY,
      brands: MOCK_BRANDS,
      selectedBrandId: '',
      dashboardData: MOCK_DASHBOARD
    });
    const bytes = Buffer.from(res.doc.output('arraybuffer'));
    assert.ok(bytes.length > 50000, 'PDF should embed Inter TTF fonts and content');
    assert.ok(bytes.includes('Inter'), 'PDF should embed Inter font');
    assert.equal(res.reportTitle, 'Monthly Sales Summary');
    assert.equal(res.filename, 'healthycafe-monthly-sales-summary-consolidated-2026-11-01-to-2026-11-30.pdf');
  });

  it('generates Single Outlet Daily Sales Summary cleanly on 1 A4 page', () => {
    const res = buildReportPdfDocument({
      reportType: 'summary',
      preset: 'today',
      company: MOCK_COMPANY,
      brands: MOCK_BRANDS,
      selectedBrandId: 'b2',
      dashboardData: {
        ...MOCK_DASHBOARD,
        period: { startDate: '2026-12-01', endDate: '2026-12-01', preset: 'today' }
      }
    });
    assert.equal(res.totalPages, 1, 'Single outlet general summary should fit on 1 A4 page');
    assert.equal(res.outletMeta.outletLabel, "Seri's Hub");
  });

  it('handles Empty Reporting Period & Missing Payment Records cleanly', () => {
    const res = buildReportPdfDocument({
      reportType: 'summary',
      preset: 'custom',
      company: MOCK_COMPANY,
      brands: MOCK_BRANDS,
      selectedBrandId: '',
      dashboardData: {
        period: { startDate: '2026-01-01', endDate: '2026-01-31', preset: 'custom' },
        summary: { totalInvoices: 0, itemsSold: 0, taxableAmount: '0.00', cgst: '0.00', sgst: '0.00', totalTax: '0.00', netSales: '0.00', averageInvoiceValue: '0.00' },
        brandPerformance: [],
        orderTypeBreakdown: { channels: [] },
        payments: { paymentDataStatus: 'MISSING_RECORDS', statusMessage: 'Payment records unavailable for 10 billed invoice(s).' },
        topProducts: []
      }
    });
    assert.equal(res.totalPages, 1);
    assert.equal(res.reportTitle, 'Custom Period Sales Summary');
  });

  it('generates Payment, GST, and Multi-Page Product Sales Summary PDFs without errors', () => {
    const payPdf = buildReportPdfDocument({
      reportType: 'payments',
      preset: 'this_month',
      company: MOCK_COMPANY,
      brands: MOCK_BRANDS,
      selectedBrandId: '',
      paymentData: {
        period: { startDate: '2026-11-01', endDate: '2026-11-30', preset: 'this_month' },
        summary: { totalTransactions: 34, totalCollected: '9260.00', outstandingAmount: '500.00', refundsAmount: '200.00', paymentDataStatus: 'AVAILABLE' },
        methods: [
          { paymentMethod: 'CASH', label: 'Cash', transactionCount: 12, percentageShare: 33.05, totalCollected: '3060.00' },
          { paymentMethod: 'UPI', label: 'UPI', transactionCount: 17, percentageShare: 51.84, totalCollected: '4800.00' },
          { paymentMethod: 'CARD', label: 'Card', transactionCount: 5, percentageShare: 15.11, totalCollected: '1400.00' }
        ],
        brands: [{ brandName: '8it Cafe', transactionCount: 20, totalCollected: '6000.00' }]
      }
    });
    assert.equal(payPdf.totalPages, 1);

    const gstPdf = buildReportPdfDocument({
      reportType: 'gst',
      preset: 'this_month',
      company: MOCK_COMPANY,
      brands: MOCK_BRANDS,
      selectedBrandId: '',
      gstData: {
        period: { startDate: '2026-11-01', endDate: '2026-11-30', preset: 'this_month' },
        summary: { outwardTaxableAmount: '9295.28', outwardCgst: '232.36', outwardSgst: '232.36', outwardIgst: '0.00', outwardTotalTax: '464.72', outwardGrossValue: '9760.00', netTotalTaxLiability: '464.72' },
        rateSlabs: [
          { taxRate: '5.00', itemCount: 50, taxableAmount: '8000.00', cgstAmount: '200.00', sgstAmount: '200.00', igstAmount: '0.00', grossAmount: '8400.00' },
          { taxRate: '18.00', itemCount: 10, taxableAmount: '1295.28', cgstAmount: '116.58', sgstAmount: '116.58', igstAmount: '0.00', grossAmount: '1528.44' }
        ],
        creditNotes: { count: 1, taxableAdjusted: '100.00', totalTaxReversed: '5.00', totalCreditValue: '105.00' },
        placeOfSupplyBreakdown: [{ stateCode: '29', stateName: 'Karnataka', invoiceCount: 33, taxableAmount: '9295.28', totalTax: '464.72', grossAmount: '9760.00' }]
      }
    });
    assert.equal(gstPdf.totalPages, 1);

    // 55 long product rows -> must paginate cleanly across >= 2 pages with repeated headers
    const manyProducts = Array.from({ length: 55 }, (_, i) => ({
      productName: `Artisan Pour Over Coffee Blend No. ${i + 1} (Single Origin Arabica Estate)`,
      sku: `SKU-${String(i + 1).padStart(3, '0')}`,
      quantitySold: 60 - i,
      taxableAmount: '12500.00',
      totalTax: '625.00',
      salesAmount: '13125.00'
    }));
    const prodPdf = buildReportPdfDocument({
      reportType: 'products',
      preset: 'this_year',
      company: MOCK_COMPANY,
      brands: MOCK_BRANDS,
      selectedBrandId: '',
      productData: {
        period: { startDate: '2026-01-01', endDate: '2026-12-31', preset: 'this_year' },
        summary: { totalProducts: 55, totalQuantity: 1815, totalRevenue: '721875.00' },
        products: manyProducts
      }
    });
    assert.ok(prodPdf.totalPages >= 2, `Expected multi-page product report, got ${prodPdf.totalPages} pages`);
  });
});
