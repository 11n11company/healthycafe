import { jsPDF } from 'jspdf';
import { BRAND_CONFIG } from '../config/branding.js';
import { INTER_REGULAR_BASE64, INTER_BOLD_BASE64 } from './pdfInterFonts.js';
import {
  REPORT_COLORS,
  safeText,
  formatINR,
  formatInt,
  formatIndianNumber,
  formatPeriodDisplay,
  formatDisplayDate,
  formatGeneratedTimestampIST,
  resolveReportTitle,
  resolveCompanyMeta,
  resolveOutletMeta,
  buildReportFilename
} from './reportFormatters.js';

const PAGE_W = 210; // A4 portrait mm
const PAGE_H = 297;
const MARGIN_L = 13;
const MARGIN_R = 13;
const CONTENT_W = PAGE_W - MARGIN_L - MARGIN_R; // 184mm
const TOP_Y = 9;
const FOOTER_RULE_Y = 285;
const MAX_CONTENT_Y = 281;

let fontsRegisteredFlag = false;

function registerFonts(doc) {
  doc.addFileToVFS('Inter-Regular.ttf', INTER_REGULAR_BASE64);
  doc.addFont('Inter-Regular.ttf', 'Inter', 'normal');
  doc.addFileToVFS('Inter-Bold.ttf', INTER_BOLD_BASE64);
  doc.addFont('Inter-Bold.ttf', 'Inter', 'bold');
  doc.setFont('Inter', 'normal');
  fontsRegisteredFlag = true;
}

/**
 * Loads an image URL (PNG/SVG/JPG) in browser into a crisp PNG data URL for jsPDF.
 * Resolves to null cleanly in Node or if loading fails.
 */
export async function loadLogoDataUrl(url) {
  if (!url || typeof window === 'undefined' || typeof Image === 'undefined') return null;
  try {
    return await new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const timer = setTimeout(() => resolve(null), 2000);
      img.onload = () => {
        clearTimeout(timer);
        try {
          const canvas = document.createElement('canvas');
          const size = 128;
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, size, size);
          const ratio = Math.min(size / (img.width || size), size / (img.height || size));
          const drawW = (img.width || size) * ratio;
          const drawH = (img.height || size) * ratio;
          ctx.drawImage(img, (size - drawW) / 2, (size - drawH) / 2, drawW, drawH);
          resolve(canvas.toDataURL('image/png'));
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      img.src = url;
    });
  } catch {
    return null;
  }
}

function setHexDrawColor(doc, hex) {
  doc.setDrawColor(hex);
}

function setHexFillColor(doc, hex) {
  doc.setFillColor(hex);
}

function setHexTextColor(doc, hex) {
  doc.setTextColor(hex);
}

function toPaiseNum(v) {
  const n = Number(String(v ?? '0').replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function paiseToStr(p) {
  return (p / 100).toFixed(2);
}

/**
 * Generates an A4 Portrait jsPDF document adhering to the unified 8it Cafe visual design system.
 */
export function buildReportPdfDocument({
  reportType = 'summary',
  preset = 'today',
  period = {},
  company = null,
  brands = [],
  selectedBrandId = '',
  dashboardData = null,
  seriesData = [],
  seriesSummary = null,
  paymentData = null,
  gstData = null,
  productData = null,
  logoDataUrl = null
}) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
  registerFonts(doc);

  const companyMeta = resolveCompanyMeta(company);
  const outletMeta = resolveOutletMeta(brands, selectedBrandId);
  const effectivePeriod = period && (period.startDate || period.endDate)
    ? period
    : (dashboardData?.period || paymentData?.period || gstData?.period || productData?.period || {});

  const startDate = safeText(effectivePeriod.startDate);
  const endDate = safeText(effectivePeriod.endDate);
  const periodDisplay = formatPeriodDisplay(startDate, endDate, effectivePeriod.label || '');
  const reportTitle = resolveReportTitle({
    reportType,
    preset: effectivePeriod.preset || preset,
    isConsolidated: outletMeta.isConsolidated
  });
  const generatedAtStr = formatGeneratedTimestampIST();

  let cursorY = TOP_Y;

  const paintPageBackground = () => {
    setHexFillColor(doc, REPORT_COLORS.background);
    doc.rect(0, 0, PAGE_W, PAGE_H, 'F');
  };

  paintPageBackground();

  const startNewPage = (continuationTitle = null) => {
    doc.addPage('a4', 'portrait');
    paintPageBackground();
    cursorY = TOP_Y;
    if (continuationTitle) {
      doc.setFont('Inter', 'bold');
      doc.setFontSize(9);
      setHexTextColor(doc, REPORT_COLORS.textSecondary);
      doc.text(`${companyMeta.businessName} — ${reportTitle}`, MARGIN_L, cursorY + 3);
      doc.text(periodDisplay, MARGIN_L + CONTENT_W, cursorY + 3, { align: 'right' });
      setHexDrawColor(doc, REPORT_COLORS.borderSubtle);
      doc.setLineWidth(0.25);
      doc.line(MARGIN_L, cursorY + 5.5, MARGIN_L + CONTENT_W, cursorY + 5.5);
      cursorY += 10;
    }
  };

  const ensureSpace = (neededMm, onNewPage = null) => {
    if (cursorY + neededMm > MAX_CONTENT_Y) {
      startNewPage(reportTitle);
      if (typeof onNewPage === 'function') onNewPage();
      return true;
    }
    return false;
  };

  const drawSectionHeading = (title, rightHint = '', minSpaceMm = 22) => {
    // Keep heading glued to its following table/block so headings never orphan at page bottom
    ensureSpace(minSpaceMm);
    doc.setFont('Inter', 'bold');
    doc.setFontSize(11);
    setHexTextColor(doc, REPORT_COLORS.textPrimary);
    doc.text(title, MARGIN_L, cursorY + 3.5);

    if (rightHint) {
      doc.setFont('Inter', 'normal');
      doc.setFontSize(9);
      setHexTextColor(doc, REPORT_COLORS.textSecondary);
      doc.text(rightHint, MARGIN_L + CONTENT_W, cursorY + 3.5, { align: 'right' });
    }

    cursorY += 4.8;
  };

  /**
   * Compact Dynamic Header
   */
  const drawDocumentHeader = () => {
    const logoSize = 11;
    if (logoDataUrl) {
      try {
        doc.addImage(logoDataUrl, 'PNG', MARGIN_L, cursorY, logoSize, logoSize);
      } catch {
        // fallback monochrome badge
        setHexFillColor(doc, REPORT_COLORS.textPrimary);
        doc.roundedRect(MARGIN_L, cursorY, logoSize, logoSize, 2, 2, 'F');
        doc.setFont('Inter', 'bold');
        doc.setFontSize(9);
        setHexTextColor(doc, REPORT_COLORS.background);
        doc.text(BRAND_CONFIG.logoText, MARGIN_L + logoSize / 2, cursorY + 7, { align: 'center' });
      }
    } else {
      setHexFillColor(doc, REPORT_COLORS.textPrimary);
      doc.roundedRect(MARGIN_L, cursorY, logoSize, logoSize, 2, 2, 'F');
      doc.setFont('Inter', 'bold');
      doc.setFontSize(9);
      setHexTextColor(doc, REPORT_COLORS.background);
      doc.text(BRAND_CONFIG.logoText, MARGIN_L + logoSize / 2, cursorY + 7, { align: 'center' });
    }

    const leftTextX = MARGIN_L + logoSize + 3.5;
    doc.setFont('Inter', 'bold');
    doc.setFontSize(11.5);
    setHexTextColor(doc, REPORT_COLORS.textPrimary);
    doc.text(companyMeta.businessName, leftTextX, cursorY + 4.3);

    doc.setFont('Inter', 'normal');
    doc.setFontSize(9);
    setHexTextColor(doc, REPORT_COLORS.textSecondary);
    const subParts = [];
    if (companyMeta.gstin) subParts.push(`GSTIN: ${companyMeta.gstin}`);
    if (companyMeta.phone) subParts.push(companyMeta.phone);
    if (subParts.length > 0) {
      doc.text(subParts.join('  •  '), leftTextX, cursorY + 8.8);
    } else if (companyMeta.legalName && companyMeta.legalName !== companyMeta.businessName) {
      doc.text(companyMeta.legalName, leftTextX, cursorY + 8.8);
    }

    // Right metadata block
    const rightX = MARGIN_L + CONTENT_W;
    doc.setFont('Inter', 'normal');
    doc.setFontSize(9);
    setHexTextColor(doc, REPORT_COLORS.textSecondary);
    doc.text(`Period: ${periodDisplay}`, rightX, cursorY + 4, { align: 'right' });

    const outletMetaStr = outletMeta.isConsolidated && outletMeta.outletNamesText && outletMeta.outletNamesText !== 'All Outlets'
      ? `Outlet: Consolidated (${outletMeta.outletNamesText})`
      : `Outlet: ${outletMeta.outletLabel}`;
    const wrappedOutlet = doc.splitTextToSize(outletMetaStr, 90);
    doc.text(wrappedOutlet.slice(0, 2), rightX, cursorY + 8.5, { align: 'right' });

    cursorY += Math.max(12.5, 8.8 + wrappedOutlet.slice(0, 2).length * 3.8);

    // Main Report Title (20-24pt)
    doc.setFont('Inter', 'bold');
    doc.setFontSize(20);
    setHexTextColor(doc, REPORT_COLORS.textPrimary);
    doc.text(reportTitle, MARGIN_L, cursorY + 6.2);

    cursorY += 8.8;
    setHexDrawColor(doc, REPORT_COLORS.borderSubtle);
    doc.setLineWidth(0.35);
    doc.line(MARGIN_L, cursorY, MARGIN_L + CONTENT_W, cursorY);
    cursorY += 4.5;
  };

  /**
   * 2x2 Essential Business Overview Grid
   */
  const drawKpiGrid = (cards) => {
    const gap = 3;
    const cardW = (CONTENT_W - gap) / 2;
    const cardH = 16.5;

    for (let i = 0; i < cards.length; i += 2) {
      ensureSpace(cardH + 2.5);
      const pair = cards.slice(i, i + 2);
      pair.forEach((card, colIdx) => {
        const x = MARGIN_L + colIdx * (cardW + gap);
        const y = cursorY;

        setHexFillColor(doc, card.featured ? REPORT_COLORS.surfaceLight : REPORT_COLORS.background);
        setHexDrawColor(doc, REPORT_COLORS.borderSubtle);
        doc.setLineWidth(card.featured ? 0.45 : 0.25);
        doc.roundedRect(x, y, cardW, cardH, 1.5, 1.5, 'FD');

        doc.setFont('Inter', 'normal');
        doc.setFontSize(9);
        setHexTextColor(doc, REPORT_COLORS.textSecondary);
        doc.text(card.label, x + 4.2, y + 5.0);

        doc.setFont('Inter', 'bold');
        let fontSize = card.featured ? 24 : 22;
        doc.setFontSize(fontSize);
        setHexTextColor(doc, REPORT_COLORS.textPrimary);
        while (fontSize > 15 && doc.getTextWidth(card.value) > cardW - 8.4) {
          fontSize -= 1;
          doc.setFontSize(fontSize);
        }
        doc.text(card.value, x + 4.2, y + 13.4);
      });
      cursorY += cardH + gap;
    }
    cursorY += 1.0;
  };

  /**
   * Notice / Status Box (for missing payment records or empty periods)
   */
  const drawNoticeBox = (message, tone = 'neutral') => {
    const wrapped = doc.splitTextToSize(message, CONTENT_W - 8);
    const boxH = Math.max(9, wrapped.length * 4.5 + 4);
    ensureSpace(boxH + 3);
    setHexFillColor(doc, tone === 'warning' ? REPORT_COLORS.warningBg : REPORT_COLORS.surfaceLight);
    setHexDrawColor(doc, tone === 'warning' ? REPORT_COLORS.warningBorder : REPORT_COLORS.borderSubtle);
    doc.setLineWidth(0.25);
    doc.roundedRect(MARGIN_L, cursorY, CONTENT_W, boxH, 1.2, 1.2, 'FD');

    doc.setFont('Inter', 'normal');
    doc.setFontSize(9);
    setHexTextColor(doc, tone === 'warning' ? REPORT_COLORS.warningText : REPORT_COLORS.textSecondary);
    doc.text(wrapped, MARGIN_L + 4, cursorY + 5.2);
    cursorY += boxH + 4;
  };

  /**
   * Reusable paginated table renderer with automatic continuation header repeat
   */
  const drawTable = ({ columns, rows, totalRow = null, fontSize = 10, keepSmallTogether = true }) => {
    const headerH = 5.8;
    const lineH = 3.5;
    const padY = 1.15;
    const rawSum = columns.reduce((s, c) => s + c.width, 0) || CONTENT_W;
    const scaledCols = columns.map((c) => ({ ...c, width: (c.width / rawSum) * CONTENT_W }));

    const drawHeaderRow = () => {
      setHexFillColor(doc, REPORT_COLORS.surfaceLight);
      setHexDrawColor(doc, REPORT_COLORS.borderSubtle);
      doc.setLineWidth(0.25);
      doc.rect(MARGIN_L, cursorY, CONTENT_W, headerH, 'FD');

      doc.setFont('Inter', 'bold');
      doc.setFontSize(9);
      setHexTextColor(doc, REPORT_COLORS.textSecondary);

      let colX = MARGIN_L;
      for (const col of scaledCols) {
        const tx = col.align === 'right' ? colX + col.width - 2.2 : colX + 2.2;
        doc.text(col.header, tx, cursorY + 4.0, { align: col.align === 'right' ? 'right' : 'left' });
        colX += col.width;
      }
      cursorY += headerH;
    };

    // Estimate height if small table (<= 6 rows) to avoid 1-row page orphans
    const totalEstimatedRows = rows.length + (totalRow ? 1 : 0);
    if (keepSmallTogether && totalEstimatedRows <= 6) {
      const neededSmall = headerH + totalEstimatedRows * 6.0;
      if (cursorY + neededSmall > MAX_CONTENT_Y && cursorY > TOP_Y + 30) {
        startNewPage(reportTitle);
      }
    } else {
      ensureSpace(headerH + 10);
    }
    drawHeaderRow();

    const drawDataRow = (rowObj, isTotal = false) => {
      doc.setFont('Inter', isTotal ? 'bold' : 'normal');
      doc.setFontSize(fontSize);

      // Compute wrapped lines per cell — right-aligned financial columns remain single-line
      const cellLines = scaledCols.map((col) => {
        const raw = safeText(rowObj[col.key], col.fallback ?? '');
        if (col.align === 'right') {
          return [raw];
        }
        return doc.splitTextToSize(raw, Math.max(8, col.width - 4.4));
      });
      const maxLines = Math.max(1, ...cellLines.map((l) => l.length));
      const rowH = Math.max(5.4, maxLines * lineH + padY * 2);

      ensureSpace(rowH + 1, () => {
        drawHeaderRow();
        doc.setFont('Inter', isTotal ? 'bold' : 'normal');
        doc.setFontSize(fontSize);
      });

      if (isTotal) {
        setHexFillColor(doc, REPORT_COLORS.surfaceLight);
        doc.rect(MARGIN_L, cursorY, CONTENT_W, rowH, 'F');
      }

      setHexDrawColor(doc, REPORT_COLORS.borderSubtle);
      doc.setLineWidth(isTotal ? 0.35 : 0.2);
      doc.line(MARGIN_L, cursorY + rowH, MARGIN_L + CONTENT_W, cursorY + rowH);
      if (isTotal) {
        doc.line(MARGIN_L, cursorY, MARGIN_L + CONTENT_W, cursorY);
      }

      setHexTextColor(doc, REPORT_COLORS.textPrimary);
      let colX = MARGIN_L;
      scaledCols.forEach((col, idx) => {
        const lines = cellLines[idx];
        const tx = col.align === 'right' ? colX + col.width - 2.2 : colX + 2.2;
        doc.text(lines, tx, cursorY + padY + 2.7, {
          align: col.align === 'right' ? 'right' : 'left',
          lineHeightFactor: 1.15
        });
        colX += col.width;
      });

      cursorY += rowH;
    };

    for (const row of rows) {
      drawDataRow(row, false);
    }
    if (totalRow) {
      drawDataRow(totalRow, true);
    }

    cursorY += 2.4;
  };

  // Start rendering header
  drawDocumentHeader();

  // Route rendering logic by reportType
  if (reportType === 'summary' || reportType === 'consolidated') {
    const d = dashboardData || {};
    const summary = d.summary || {};
    const exp = d.expenses || {};
    const totalBills = Number(summary.totalInvoices || 0);
    const itemsSold = Number(summary.itemsSold || 0);
    const totalSales = summary.netSales || '0.00';
    const avgBillValue = summary.averageInvoiceValue || '0.00';
    const totalExpensesStr = exp.totalAmount || '0.00';
    const netAfterExpStr = (Number(totalSales || 0) - Number(totalExpensesStr || 0)).toFixed(2);

    drawSectionHeading('Business Overview');
    drawKpiGrid([
      { label: 'Total Sales', value: formatINR(totalSales), featured: true },
      { label: 'Total Bills', value: formatInt(totalBills) },
      { label: 'Items Sold', value: formatInt(itemsSold) },
      { label: 'Average Bill Value', value: formatINR(avgBillValue) },
      { label: 'Total Expenses', value: formatINR(totalExpensesStr) },
      { label: 'Net After Expenses', value: formatINR(netAfterExpStr) }
    ]);

    if (totalBills === 0) {
      drawNoticeBox('No recorded sales transactions were found for the selected outlet and reporting period.');
    }

    // Outlet Sales (Consolidated only)
    if (outletMeta.isConsolidated && Array.isArray(d.brandPerformance) && d.brandPerformance.length > 0) {
      drawSectionHeading('Outlet Sales');
      let sumBills = 0;
      let sumSalesPaise = 0;
      const outletRows = d.brandPerformance.map((b) => {
        const bills = Number(b.invoiceCount || 0);
        sumBills += bills;
        sumSalesPaise += toPaiseNum(b.netSales);
        return {
          name: safeText(b.brandName || b.name, 'Outlet'),
          bills: formatInt(bills),
          sales: formatINR(b.netSales)
        };
      });
      drawTable({
        columns: [
          { header: 'Outlet Name', key: 'name', width: 98, align: 'left' },
          { header: 'Total Bills', key: 'bills', width: 34, align: 'right' },
          { header: 'Total Sales', key: 'sales', width: 50, align: 'right' }
        ],
        rows: outletRows,
        totalRow: {
          name: 'Total',
          bills: formatInt(sumBills),
          sales: formatINR(paiseToStr(sumSalesPaise))
        }
      });
    }

    // Order Summary (3 columns: Order Type | Bills | Sales)
    const ch = d.orderTypeBreakdown || {};
    const channelList = Array.isArray(ch.channels) && ch.channels.length > 0
      ? ch.channels
      : [
          { label: 'Dine-in', bills: ch.dineIn?.invoiceCount || 0, sales: ch.dineIn?.netSales || '0.00' },
          { label: 'Parcel / Takeaway', bills: ch.parcel?.invoiceCount || 0, sales: ch.parcel?.netSales || '0.00' }
        ];

    drawSectionHeading('Order Summary');
    let orderTotalBills = 0;
    let orderTotalSalesPaise = 0;
    const orderRows = channelList.map((row) => {
      const b = Number(row.bills ?? row.invoiceCount ?? 0);
      orderTotalBills += b;
      orderTotalSalesPaise += toPaiseNum(row.sales ?? row.netSales ?? 0);
      return {
        label: safeText(row.label, 'Other'),
        bills: formatInt(b),
        sales: formatINR(row.sales ?? row.netSales ?? '0.00')
      };
    });
    drawTable({
      columns: [
        { header: 'Order Type', key: 'label', width: 98, align: 'left' },
        { header: 'Bills', key: 'bills', width: 34, align: 'right' },
        { header: 'Sales', key: 'sales', width: 50, align: 'right' }
      ],
      rows: orderRows,
      totalRow: {
        label: 'Total',
        bills: formatInt(orderTotalBills),
        sales: formatINR(paiseToStr(orderTotalSalesPaise))
      }
    });

    // Payment Summary
    const p = d.payments || {};
    drawSectionHeading('Payment Summary');
    if (p.paymentDataStatus === 'MISSING_RECORDS') {
      drawNoticeBox(
        safeText(
          p.statusMessage,
          `Payment collection records are unavailable for ${totalBills} billed invoice(s) in this period.`
        ),
        'warning'
      );
    } else {
      if (p.paymentDataStatus === 'PARTIAL_RECORDS' && p.statusMessage) {
        drawNoticeBox(p.statusMessage, 'warning');
      }

      const byM = p.byMethod || {};
      const byDet = p.byMethodDetails || {};
      const payRows = [
        { method: 'Cash', count: formatInt(byDet.CASH?.count ?? 0), amount: formatINR(byM.CASH ?? '0.00') },
        { method: 'UPI', count: formatInt(byDet.UPI?.count ?? 0), amount: formatINR(byM.UPI ?? '0.00') },
        { method: 'Card', count: formatInt(byDet.CARD?.count ?? 0), amount: formatINR(byM.CARD ?? '0.00') }
      ];
      if (toPaiseNum(byM.OTHER) > 0 || (byDet.OTHER?.count ?? 0) > 0) {
        payRows.push({ method: 'Other', count: formatInt(byDet.OTHER?.count ?? 0), amount: formatINR(byM.OTHER ?? '0.00') });
      }
      const outstandingPaise = toPaiseNum(p.outstandingAmount);
      const refundsPaise = toPaiseNum(p.refundsAmount ?? d.refunds?.totalAmount);
      if (outstandingPaise > 0) {
        payRows.push({
          method: 'Outstanding Amount',
          count: formatInt(p.outstandingInvoiceCount || 0),
          amount: formatINR(p.outstandingAmount)
        });
      }
      if (refundsPaise > 0) {
        payRows.push({
          method: 'Refunds',
          count: formatInt(p.refundCount ?? d.refunds?.totalCount ?? 0),
          amount: `-${formatINR(p.refundsAmount ?? d.refunds?.totalAmount)}`
        });
      }

      drawTable({
        columns: [
          { header: 'Payment Method', key: 'method', width: 98, align: 'left' },
          { header: 'Transactions', key: 'count', width: 34, align: 'right' },
          { header: 'Amount', key: 'amount', width: 50, align: 'right' }
        ],
        rows: payRows,
        totalRow: {
          method: 'Total Collected',
          count: formatInt(p.totalSuccessfulCount ?? p.totalTransactions ?? 0),
          amount: formatINR(p.totalSuccessfulAmount ?? p.totalCollected ?? '0.00')
        }
      });
    }

    // GST Summary
    const cgst = toPaiseNum(summary.cgst);
    const sgst = toPaiseNum(summary.sgst);
    const igst = toPaiseNum(summary.igst);
    const cess = toPaiseNum(summary.cess);
    const gstRows = [
      { label: 'Taxable Amount', amount: formatINR(summary.taxableAmount || '0.00') },
      { label: 'CGST', amount: formatINR(summary.cgst || '0.00') },
      { label: 'SGST', amount: formatINR(summary.sgst || '0.00') }
    ];
    if (igst > 0) gstRows.push({ label: 'IGST', amount: formatINR(summary.igst || '0.00') });
    if (cess > 0) gstRows.push({ label: 'Cess', amount: formatINR(summary.cess || '0.00') });
    gstRows.push({ label: 'Total GST', amount: formatINR(summary.totalTax || paiseToStr(cgst + sgst + igst + cess)) });

    drawSectionHeading('GST Summary');
    drawTable({
      columns: [
        { header: 'Tax Component', key: 'label', width: 132, align: 'left' },
        { header: 'Amount', key: 'amount', width: 50, align: 'right' }
      ],
      rows: gstRows,
      totalRow: {
        label: 'Total Sales Including GST',
        amount: formatINR(totalSales)
      }
    });

    // Top Selling Products (max 5, sorted by qty desc, NO item code)
    const rawProds = Array.isArray(d.topProducts) ? d.topProducts : [];
    const sortedTop5 = [...rawProds]
      .sort((a, b) => Number(b.quantitySold ?? b.totalQuantity ?? 0) - Number(a.quantitySold ?? a.totalQuantity ?? 0))
      .slice(0, 5);

    drawSectionHeading(
      'Top Selling Products',
      sortedTop5.length > 0 ? `Top ${sortedTop5.length}` : '',
      sortedTop5.length > 0 ? 12 + sortedTop5.length * 6.0 : 22
    );
    if (sortedTop5.length === 0) {
      drawNoticeBox('No product sales recorded in this period.');
    } else {
      drawTable({
        columns: [
          { header: 'Product Name', key: 'name', width: 98, align: 'left' },
          { header: 'Quantity Sold', key: 'qty', width: 34, align: 'right' },
          { header: 'Sales Amount', key: 'sales', width: 50, align: 'right' }
        ],
        rows: sortedTop5.map((item) => ({
          name: safeText(item.productName ?? item.name, 'Unnamed Item'),
          qty: formatInt(item.quantitySold ?? item.totalQuantity ?? 0),
          sales: formatINR(item.salesAmount ?? item.totalRevenue ?? item.totalSales ?? '0.00')
        }))
      });
    }
  } else if (
    reportType === 'daily_breakdown' ||
    reportType === 'weekly_breakdown' ||
    reportType === 'monthly_breakdown' ||
    reportType === 'yearly_breakdown'
  ) {
    const rows = Array.isArray(seriesData) ? seriesData : [];
    const s = seriesSummary || {};

    let totalBills = Number(s.totalInvoices || 0);
    let totalItems = Number(s.itemsSold || 0);
    let totalTaxablePaise = toPaiseNum(s.taxableAmount);
    let totalTaxPaise = toPaiseNum(s.totalTax);
    let totalNetPaise = toPaiseNum(s.netSales);
    let totalExpPaise = toPaiseNum(s.totalExpenses);

    if (!seriesSummary && rows.length > 0) {
      totalBills = rows.reduce((a, r) => a + Number(r.invoiceCount || 0), 0);
      totalItems = rows.reduce((a, r) => a + Number(r.itemsSold || 0), 0);
      totalTaxablePaise = rows.reduce((a, r) => a + toPaiseNum(r.taxableAmount), 0);
      totalTaxPaise = rows.reduce((a, r) => a + toPaiseNum(r.totalTax), 0);
      totalNetPaise = rows.reduce((a, r) => a + toPaiseNum(r.netSales), 0);
      totalExpPaise = rows.reduce((a, r) => a + toPaiseNum(r.totalExpenses), 0);
    }

    const avgStr = s.averageInvoiceValue || (totalBills > 0 ? paiseToStr(Math.round(totalNetPaise / totalBills)) : '0.00');
    const netAfterExpStr = paiseToStr(totalNetPaise - totalExpPaise);

    drawSectionHeading('Business Overview');
    drawKpiGrid([
      { label: 'Total Sales', value: formatINR(paiseToStr(totalNetPaise)), featured: true },
      { label: 'Total Bills', value: formatInt(totalBills) },
      { label: 'Items Sold', value: formatInt(totalItems) },
      { label: 'Average Bill Value', value: formatINR(avgStr) },
      { label: 'Total Expenses', value: formatINR(paiseToStr(totalExpPaise)) },
      { label: 'Net After Expenses', value: formatINR(netAfterExpStr) }
    ]);

    const periodColTitle =
      reportType === 'daily_breakdown' ? 'Date' :
      reportType === 'weekly_breakdown' ? 'Week Starting' : 'Month';

    drawSectionHeading('Period Breakdown');
    if (rows.length === 0) {
      drawNoticeBox('No recorded sales transactions were found for this period.');
    } else {
      drawTable({
        columns: [
          { header: periodColTitle, key: 'periodLabel', width: 36, align: 'left' },
          { header: 'Bills', key: 'bills', width: 18, align: 'right' },
          { header: 'Items', key: 'items', width: 22, align: 'right' },
          { header: 'Taxable', key: 'taxable', width: 26, align: 'right' },
          { header: 'Total GST', key: 'tax', width: 24, align: 'right' },
          { header: 'Total Sales', key: 'sales', width: 28, align: 'right' },
          { header: 'Expenses', key: 'expenses', width: 28, align: 'right' }
        ],
        rows: rows.map((r) => ({
          periodLabel: formatDisplayDate(r.date || r.weekStart || r.month || r.label),
          bills: formatInt(r.invoiceCount || 0),
          items: formatInt(r.itemsSold || 0),
          taxable: formatINR(r.taxableAmount || '0.00'),
          tax: formatINR(r.totalTax || '0.00'),
          sales: formatINR(r.netSales || '0.00'),
          expenses: formatINR(r.totalExpenses || '0.00')
        })),
        totalRow: {
          periodLabel: 'Total',
          bills: formatInt(totalBills),
          items: formatInt(totalItems),
          taxable: formatINR(paiseToStr(totalTaxablePaise)),
          tax: formatINR(paiseToStr(totalTaxPaise)),
          sales: formatINR(paiseToStr(totalNetPaise)),
          expenses: formatINR(paiseToStr(totalExpPaise))
        }
      });
    }
  } else if (reportType === 'payments') {
    const p = paymentData || {};
    const sum = p.summary || {};
    const methods = Array.isArray(p.methods) ? p.methods : (Array.isArray(p.data) ? p.data : []);
    const brandsList = Array.isArray(p.brands) ? p.brands : [];

    drawSectionHeading('Payment Overview');
    drawKpiGrid([
      { label: 'Total Collected', value: formatINR(sum.totalCollected || '0.00'), featured: true },
      { label: 'Transactions', value: formatInt(sum.totalTransactions || 0) },
      { label: 'Outstanding Amount', value: formatINR(sum.outstandingAmount || '0.00') },
      { label: 'Refunds', value: formatINR(sum.refundsAmount || '0.00') }
    ]);

    if (sum.paymentDataStatus === 'MISSING_RECORDS') {
      drawNoticeBox('Payment collection records are unavailable for billed invoices in this period.', 'warning');
    } else if (sum.paymentDataStatus === 'PARTIAL_RECORDS') {
      drawNoticeBox('Some settled invoices are missing itemized payment tender records.', 'warning');
    }

    drawSectionHeading('Payment Summary');
    if (methods.length === 0) {
      drawNoticeBox('No payment transactions recorded in this period.');
    } else {
      drawTable({
        columns: [
          { header: 'Payment Method', key: 'method', width: 74, align: 'left' },
          { header: 'Transactions', key: 'count', width: 32, align: 'right' },
          { header: 'Share', key: 'share', width: 26, align: 'right' },
          { header: 'Amount Collected', key: 'amount', width: 50, align: 'right' }
        ],
        rows: methods.map((m) => ({
          method: safeText(m.label || m.paymentMethod, 'Other'),
          count: formatInt(m.transactionCount || 0),
          share: `${Number(m.percentageShare || 0).toFixed(1)}%`,
          amount: formatINR(m.totalCollected || '0.00')
        })),
        totalRow: {
          method: 'Total Collected',
          count: formatInt(sum.totalTransactions || 0),
          share: '100.0%',
          amount: formatINR(sum.totalCollected || '0.00')
        }
      });
    }

    if (outletMeta.isConsolidated && brandsList.length > 0) {
      drawSectionHeading('Outlet Sales');
      let bTx = 0;
      let bPaise = 0;
      const bRows = brandsList.map((b) => {
        bTx += Number(b.transactionCount || 0);
        bPaise += toPaiseNum(b.totalCollected);
        return {
          name: safeText(b.brandName || b.name, 'Outlet'),
          count: formatInt(b.transactionCount || 0),
          amount: formatINR(b.totalCollected || '0.00')
        };
      });
      drawTable({
        columns: [
          { header: 'Outlet Name', key: 'name', width: 98, align: 'left' },
          { header: 'Transactions', key: 'count', width: 34, align: 'right' },
          { header: 'Amount Collected', key: 'amount', width: 50, align: 'right' }
        ],
        rows: bRows,
        totalRow: {
          name: 'Total',
          count: formatInt(bTx),
          amount: formatINR(paiseToStr(bPaise))
        }
      });
    }
  } else if (reportType === 'gst') {
    const g = gstData || {};
    const sum = g.summary || {};
    const slabs = Array.isArray(g.rateSlabs) ? g.rateSlabs : [];
    const pos = Array.isArray(g.placeOfSupplyBreakdown) ? g.placeOfSupplyBreakdown : [];
    const cn = g.creditNotes || {};

    drawSectionHeading('GST Overview');
    drawKpiGrid([
      { label: 'Total Sales Including GST', value: formatINR(sum.outwardGrossValue || '0.00'), featured: true },
      { label: 'Taxable Amount', value: formatINR(sum.outwardTaxableAmount || '0.00') },
      { label: 'Total GST (Outward)', value: formatINR(sum.outwardTotalTax || '0.00') },
      { label: 'Net GST Liability', value: formatINR(sum.netTotalTaxLiability || sum.outwardTotalTax || '0.00') }
    ]);

    drawSectionHeading('GST Summary');
    const summaryTaxRows = [
      { label: 'Taxable Amount', amount: formatINR(sum.outwardTaxableAmount || '0.00') },
      { label: 'CGST', amount: formatINR(sum.outwardCgst || '0.00') },
      { label: 'SGST', amount: formatINR(sum.outwardSgst || '0.00') },
      { label: 'IGST', amount: formatINR(sum.outwardIgst || '0.00') }
    ];
    if (toPaiseNum(sum.outwardCess) > 0) {
      summaryTaxRows.push({ label: 'Cess', amount: formatINR(sum.outwardCess || '0.00') });
    }
    summaryTaxRows.push({ label: 'Total GST', amount: formatINR(sum.outwardTotalTax || '0.00') });

    drawTable({
      columns: [
        { header: 'Tax Component', key: 'label', width: 132, align: 'left' },
        { header: 'Amount', key: 'amount', width: 50, align: 'right' }
      ],
      rows: summaryTaxRows,
      totalRow: {
        label: 'Total Sales Including GST',
        amount: formatINR(sum.outwardGrossValue || '0.00')
      }
    });

    drawSectionHeading('GST Rate Slab Breakdown');
    if (slabs.length === 0) {
      drawNoticeBox('No taxable GST rate slabs recorded in this period.');
    } else {
      drawTable({
        fontSize: 9.5,
        columns: [
          { header: 'GST Rate', key: 'rate', width: 22, align: 'left' },
          { header: 'Items', key: 'items', width: 16, align: 'right' },
          { header: 'Taxable', key: 'taxable', width: 32, align: 'right' },
          { header: 'CGST', key: 'cgst', width: 27, align: 'right' },
          { header: 'SGST', key: 'sgst', width: 27, align: 'right' },
          { header: 'IGST', key: 'igst', width: 24, align: 'right' },
          { header: 'Total Value', key: 'total', width: 34, align: 'right' }
        ],
        rows: slabs.map((s) => ({
          rate: `${Number(s.taxRate || 0).toFixed(2)}%`,
          items: formatInt(s.itemCount || 0),
          taxable: formatINR(s.taxableAmount || '0.00'),
          cgst: formatINR(s.cgstAmount || '0.00'),
          sgst: formatINR(s.sgstAmount || '0.00'),
          igst: formatINR(s.igstAmount || '0.00'),
          total: formatINR(s.grossAmount || '0.00')
        }))
      });
    }

    if (Number(cn.count || 0) > 0 || toPaiseNum(cn.totalTaxReversed) > 0) {
      drawSectionHeading('Credit Notes (Section 34 Adjustments)');
      drawTable({
        columns: [
          { header: 'Credit Notes', key: 'count', width: 40, align: 'left' },
          { header: 'Taxable Reversed', key: 'taxable', width: 48, align: 'right' },
          { header: 'GST Reversed', key: 'tax', width: 44, align: 'right' },
          { header: 'Total Credit Value', key: 'total', width: 50, align: 'right' }
        ],
        rows: [{
          count: `${formatInt(cn.count || 0)} note(s)`,
          taxable: formatINR(cn.taxableAdjusted || '0.00'),
          tax: formatINR(cn.totalTaxReversed || '0.00'),
          total: formatINR(cn.totalCreditValue || '0.00')
        }]
      });
    }

    if (pos.length > 0) {
      drawSectionHeading('Place of Supply');
      drawTable({
        columns: [
          { header: 'State', key: 'state', width: 70, align: 'left' },
          { header: 'Bills', key: 'bills', width: 24, align: 'right' },
          { header: 'Taxable', key: 'taxable', width: 32, align: 'right' },
          { header: 'Total GST', key: 'tax', width: 26, align: 'right' },
          { header: 'Invoice Value', key: 'total', width: 30, align: 'right' }
        ],
        rows: pos.map((row) => ({
          state: safeText(row.stateName || row.stateCode, 'Local'),
          bills: formatInt(row.invoiceCount || 0),
          taxable: formatINR(row.taxableAmount || '0.00'),
          tax: formatINR(row.totalTax || '0.00'),
          total: formatINR(row.grossAmount || '0.00')
        }))
      });
    }
  } else if (reportType === 'products') {
    const p = productData || {};
    const items = Array.isArray(p.products) ? p.products : (Array.isArray(p.data) ? p.data : []);
    const sum = p.summary || {};

    let totalQty = Number(sum.totalQuantity || 0);
    let totalRevPaise = toPaiseNum(sum.totalRevenue);
    if (!p.summary && items.length > 0) {
      totalQty = items.reduce((a, r) => a + Number(r.totalQuantity ?? r.quantitySold ?? 0), 0);
      totalRevPaise = items.reduce((a, r) => a + toPaiseNum(r.totalRevenue ?? r.salesAmount), 0);
    }

    drawSectionHeading('Product Sales Overview');
    drawKpiGrid([
      { label: 'Total Product Sales', value: formatINR(paiseToStr(totalRevPaise)), featured: true },
      { label: 'Total Quantity Sold', value: formatInt(totalQty) },
      { label: 'Products Sold', value: formatInt(sum.totalProducts ?? items.length) },
      {
        label: 'Average Revenue / Unit',
        value: formatINR(totalQty > 0 ? paiseToStr(Math.round(totalRevPaise / totalQty)) : '0.00')
      }
    ]);

    drawSectionHeading('Product Sales Breakdown');
    if (items.length === 0) {
      drawNoticeBox('No product sales recorded in this period.');
    } else {
      const sorted = [...items].sort(
        (a, b) => Number(b.quantitySold ?? b.totalQuantity ?? 0) - Number(a.quantitySold ?? a.totalQuantity ?? 0)
      );
      drawTable({
        fontSize: 9.5,
        columns: [
          { header: 'Product Name', key: 'name', width: 59, align: 'left' },
          { header: 'Code', key: 'code', width: 21, align: 'left' },
          { header: 'Qty Sold', key: 'qty', width: 17, align: 'right' },
          { header: 'Taxable', key: 'taxable', width: 29, align: 'right' },
          { header: 'GST', key: 'tax', width: 25, align: 'right' },
          { header: 'Sales Amount', key: 'sales', width: 33, align: 'right' }
        ],
        rows: sorted.map((item) => ({
          name: safeText(item.productName ?? item.name, 'Unnamed Item'),
          code: safeText(item.sku ?? item.itemCode, '—'),
          qty: formatInt(item.quantitySold ?? item.totalQuantity ?? 0),
          taxable: formatINR(item.taxableAmount || '0.00'),
          tax: formatINR(item.totalTax || '0.00'),
          sales: formatINR(item.salesAmount ?? item.totalRevenue ?? '0.00')
        })),
        totalRow: {
          name: 'Total',
          code: '',
          qty: formatInt(totalQty),
          taxable: formatINR(
            paiseToStr(sorted.reduce((a, r) => a + toPaiseNum(r.taxableAmount), 0))
          ),
          tax: formatINR(
            paiseToStr(sorted.reduce((a, r) => a + toPaiseNum(r.totalTax), 0))
          ),
          sales: formatINR(paiseToStr(totalRevPaise))
        }
      });
    }
  }

  // Stamp Minimal Footer on every page
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p += 1) {
    doc.setPage(p);
    setHexDrawColor(doc, REPORT_COLORS.borderSubtle);
    doc.setLineWidth(0.25);
    doc.line(MARGIN_L, FOOTER_RULE_Y, MARGIN_L + CONTENT_W, FOOTER_RULE_Y);

    doc.setFont('Inter', 'normal');
    doc.setFontSize(9);
    setHexTextColor(doc, REPORT_COLORS.textSecondary);
    doc.text(companyMeta.businessName, MARGIN_L, FOOTER_RULE_Y + 5);
    doc.text(
      `Generated: ${generatedAtStr}   |   Page ${p} of ${totalPages}`,
      MARGIN_L + CONTENT_W,
      FOOTER_RULE_Y + 5,
      { align: 'right' }
    );
  }

  const filename = buildReportFilename({
    reportType,
    preset: effectivePeriod.preset || preset,
    startDate,
    endDate,
    outletLabel: outletMeta.outletLabel
  });

  return { doc, filename, totalPages, reportTitle, periodDisplay, outletMeta, companyMeta };
}

/**
 * Convenience helper for frontend download buttons: preloads logo and triggers direct PDF download.
 */
export async function downloadReportPdf(options) {
  const companyMeta = resolveCompanyMeta(options.company);
  const logoDataUrl = options.logoDataUrl || (await loadLogoDataUrl(companyMeta.logoUrl));
  const result = buildReportPdfDocument({ ...options, logoDataUrl });
  result.doc.save(result.filename);
  return result;
}
