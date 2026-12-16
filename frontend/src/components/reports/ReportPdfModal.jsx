import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Download, Printer, RefreshCw } from 'lucide-react';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { Alert } from '../common/Alert';
import { api } from '../../services/api';
import {
  formatINR,
  formatInt,
  formatDisplayDate,
  formatPeriodDisplay,
  getISTTodayStr,
  resolveReportTitle,
  resolveCompanyMeta,
  resolveOutletMeta,
  safeText
} from '../../utils/reportFormatters';
import { downloadReportPdf } from '../../utils/reportPdfGenerator';
import {
  ReportDocumentHeader,
  BusinessOverviewGrid,
  ReportNotice,
  OutletSalesSection,
  OrderSummarySection,
  PaymentSummarySection,
  GstSummarySection,
  TopSellingProductsSection,
  ReportLedgerCard
} from './ReportPrimitives';

function getISTYesterdayStr() {
  const today = getISTTodayStr();
  const d = new Date(Date.parse(`${today}T00:00:00+05:30`) - 86400000);
  return d.toISOString().slice(0, 10);
}

function getISTMonthStr() {
  return getISTTodayStr().slice(0, 7);
}

function getMonthDateRange(ym) {
  const clean = /^\d{4}-\d{2}$/.test(String(ym || '')) ? ym : getISTMonthStr();
  const [y, m] = clean.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    startDate: `${clean}-01`,
    endDate: `${clean}-${String(lastDay).padStart(2, '0')}`
  };
}

function getFinancialYearRange(fyStr) {
  const m = /^(\d{4})-(\d{2,4})$/.exec(String(fyStr || '').trim());
  if (m) {
    const sy = parseInt(m[1], 10);
    return { startDate: `${sy}-04-01`, endDate: `${sy + 1}-03-31` };
  }
  const yr = /^\d{4}$/.test(String(fyStr || '').trim()) ? parseInt(fyStr, 10) : parseInt(getISTTodayStr().slice(0, 4), 10);
  return { startDate: `${yr}-01-01`, endDate: `${yr}-12-31` };
}

function buildPrintableHtml({ companyMeta, reportTitle, periodDisplay, outletMeta, sheetInnerHtml }) {
  const outletLine =
    outletMeta?.isConsolidated && outletMeta?.outletNamesText && outletMeta?.outletNamesText !== 'All Outlets'
      ? `Consolidated (${outletMeta.outletNamesText})`
      : outletMeta?.outletLabel || 'All Outlets';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${safeText(reportTitle)} — ${safeText(companyMeta.businessName)}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      background: #FFFFFF;
      color: #111827;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      line-height: 1.45;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .print-wrap { max-width: 780px; margin: 0 auto; padding: 16px; background: #FFFFFF; }
    .rpt-doc-header { border-bottom: 1px solid #E2E8F0; padding-bottom: 12px; margin-bottom: 16px; }
    .rpt-doc-brand-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 10px; }
    .rpt-doc-identity { display: flex; align-items: center; gap: 10px; }
    .rpt-doc-logo { width: 36px; height: 36px; border-radius: 6px; object-fit: contain; border: 1px solid #E2E8F0; }
    .rpt-doc-business-name { font-size: 15px; font-weight: 700; color: #111827; }
    .rpt-doc-submeta { font-size: 11px; color: #64748B; }
    .rpt-doc-period-meta { font-size: 11px; color: #64748B; text-align: right; }
    .rpt-meta-val { color: #111827; font-weight: 600; }
    .rpt-doc-title { margin: 0; font-size: 22px; font-weight: 700; color: #111827; letter-spacing: -0.02em; }
    .rpt-section { margin-bottom: 16px; page-break-inside: avoid; }
    .rpt-section-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px; }
    .rpt-section-title { margin: 0 0 6px; font-size: 13px; font-weight: 700; color: #111827; }
    .rpt-section-head .rpt-section-title { margin-bottom: 0; }
    .rpt-section-hint { font-size: 11px; color: #64748B; }
    .rpt-kpi-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
    .rpt-kpi-card { border: 1px solid #E2E8F0; border-radius: 6px; padding: 10px 14px; background: #FFFFFF; }
    .rpt-kpi-card--featured { background: #F8FAFC; border-color: #CBD5E1; }
    .rpt-kpi-label { font-size: 11px; color: #64748B; margin-bottom: 3px; }
    .rpt-kpi-value { font-size: 22px; font-weight: 700; color: #111827; font-variant-numeric: tabular-nums; }
    .rpt-kpi-value--featured { font-size: 25px; }
    .rpt-table-wrap { border: 1px solid #E2E8F0; border-radius: 6px; overflow: hidden; }
    .rpt-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .rpt-table th { background: #F8FAFC; color: #64748B; font-size: 11px; font-weight: 600; text-align: left; padding: 7px 10px; border-bottom: 1px solid #E2E8F0; }
    .rpt-table td { padding: 7px 10px; border-bottom: 1px solid #E2E8F0; }
    .rpt-table tbody tr:last-child td { border-bottom: none; }
    .rpt-table tfoot td { padding: 8px 10px; background: #F8FAFC; border-top: 1px solid #E2E8F0; font-weight: 700; }
    .rpt-num { text-align: right !important; font-variant-numeric: tabular-nums; }
    .rpt-cell-strong { font-weight: 600; }
    .rpt-cell-danger { color: #B91C1C; font-weight: 600; }
    .rpt-notice { padding: 10px 12px; border: 1px solid #E2E8F0; background: #F8FAFC; color: #64748B; border-radius: 6px; font-size: 11.5px; }
    .rpt-notice--warning { background: #FFFBEB; border-color: #FDE68A; color: #92400E; }
    .rpt-empty-cell { padding: 14px; text-align: center; color: #64748B; font-size: 12px; }
    .rpt-print-footer { margin-top: 18px; padding-top: 10px; border-top: 1px solid #E2E8F0; display: flex; justify-content: space-between; font-size: 10.5px; color: #64748B; }
    @media print {
      .print-actions { display: none !important; }
      .print-wrap { padding: 0; max-width: none; }
    }
  </style>
</head>
<body>
  <div class="print-wrap">
    ${sheetInnerHtml}
    <div class="rpt-print-footer">
      <span>${safeText(companyMeta.businessName)} • ${safeText(outletLine)}</span>
      <span>${safeText(periodDisplay)}</span>
    </div>
  </div>
</body>
</html>`;
}

export function ReportPdfModal({
  isOpen,
  onClose,
  brands = [],
  initialBrandId = '',
  company = null,
  initialReportType = 'summary',
  initialPreset = 'today',
  initialStartDate = '',
  initialEndDate = ''
}) {
  const [reportType, setReportType] = useState(initialReportType || 'summary');
  const [periodMode, setPeriodMode] = useState('daily'); // daily | weekly | monthly | yearly | custom
  const [selectedBrandId, setSelectedBrandId] = useState(initialBrandId || '');
  const [dailyDate, setDailyDate] = useState(getISTTodayStr());
  const [selectedMonth, setSelectedMonth] = useState(getISTMonthStr());
  const [weekPreset, setWeekPreset] = useState('this_week');
  const [yearValue, setYearValue] = useState(() => {
    const today = getISTTodayStr();
    const y = parseInt(today.slice(0, 4), 10);
    const m = parseInt(today.slice(5, 7), 10);
    const fyStart = m >= 4 ? y : y - 1;
    return `${fyStart}-${String(fyStart + 1).slice(-2)}`;
  });
  const [customStart, setCustomStart] = useState(getISTTodayStr());
  const [customEnd, setCustomEnd] = useState(getISTTodayStr());

  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState(null);
  const [payload, setPayload] = useState(null);
  const previewRef = React.useRef(null);

  // Sync incoming filter state when modal opens
  useEffect(() => {
    if (!isOpen) return;
    setSelectedBrandId(initialBrandId || '');
    setReportType(initialReportType || 'summary');
    if (initialPreset === 'yesterday') {
      setPeriodMode('daily');
      setDailyDate(getISTYesterdayStr());
    } else if (initialPreset === 'this_week' || initialPreset === 'last_week') {
      setPeriodMode('weekly');
      setWeekPreset(initialPreset);
    } else if (initialPreset === 'this_month' || initialPreset === 'last_month') {
      setPeriodMode('monthly');
      if (initialStartDate && /^\d{4}-\d{2}/.test(initialStartDate)) {
        setSelectedMonth(initialStartDate.slice(0, 7));
      } else {
        setSelectedMonth(getISTMonthStr());
      }
    } else if (
      initialPreset === 'this_year' ||
      initialPreset === 'last_year' ||
      initialPreset === 'this_financial_year' ||
      initialPreset === 'last_financial_year'
    ) {
      setPeriodMode('yearly');
    } else if (initialPreset === 'custom' && initialStartDate && initialEndDate) {
      setPeriodMode('custom');
      setCustomStart(initialStartDate);
      setCustomEnd(initialEndDate);
    } else {
      setPeriodMode('daily');
      setDailyDate(getISTTodayStr());
    }
  }, [isOpen, initialBrandId, initialReportType, initialPreset, initialStartDate, initialEndDate]);

  const queryParams = useMemo(() => {
    const base = {};
    if (selectedBrandId) base.brandId = selectedBrandId;

    if (periodMode === 'daily') {
      return { ...base, preset: 'custom', startDate: dailyDate, endDate: dailyDate, resolvedPreset: 'daily' };
    }
    if (periodMode === 'weekly') {
      return { ...base, preset: weekPreset, resolvedPreset: weekPreset };
    }
    if (periodMode === 'monthly') {
      const r = getMonthDateRange(selectedMonth);
      return { ...base, preset: 'custom', startDate: r.startDate, endDate: r.endDate, resolvedPreset: 'monthly' };
    }
    if (periodMode === 'yearly') {
      const r = getFinancialYearRange(yearValue);
      return { ...base, preset: 'custom', startDate: r.startDate, endDate: r.endDate, financialYear: yearValue, resolvedPreset: 'yearly' };
    }
    return { ...base, preset: 'custom', startDate: customStart, endDate: customEnd, resolvedPreset: 'custom' };
  }, [selectedBrandId, periodMode, dailyDate, weekPreset, selectedMonth, yearValue, customStart, customEnd]);

  const fetchReportPayload = useCallback(async () => {
    if (!isOpen) return;
    if (periodMode === 'custom' && (!customStart || !customEnd)) return;
    if (periodMode === 'custom' && customStart > customEnd) {
      setError('Start date cannot be after end date.');
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const { resolvedPreset: _rp, financialYear, ...apiParams } = queryParams;

      if (reportType === 'summary' || reportType === 'consolidated') {
        const res = await api.reports.getDashboard(apiParams);
        setPayload({ type: reportType, dashboardData: res?.data || res });
      } else if (reportType === 'daily_breakdown') {
        const res = await api.reports.getDaily(apiParams);
        setPayload({ type: reportType, seriesData: res?.data || [], seriesSummary: res?.summary || null, period: res?.period });
      } else if (reportType === 'weekly_breakdown') {
        const res = await api.reports.getWeekly(apiParams);
        setPayload({ type: reportType, seriesData: res?.data || [], seriesSummary: res?.summary || null, period: res?.period });
      } else if (reportType === 'monthly_breakdown') {
        const res = await api.reports.getMonthly(apiParams);
        setPayload({ type: reportType, seriesData: res?.data || [], seriesSummary: res?.summary || null, period: res?.period });
      } else if (reportType === 'yearly_breakdown') {
        const res = await api.reports.getFinancialYear({ ...apiParams, financialYear });
        setPayload({ type: reportType, seriesData: res?.data || [], seriesSummary: res?.summary || null, period: res?.period });
      } else if (reportType === 'payments') {
        const res = await api.reports.getPayments(apiParams);
        setPayload({
          type: 'payments',
          paymentData: {
            summary: res?.summary || {},
            methods: res?.data || [],
            brands: res?.brands || [],
            period: res?.period
          }
        });
      } else if (reportType === 'gst') {
        const res = await api.reports.getTaxSummary(apiParams);
        setPayload({
          type: 'gst',
          gstData: {
            summary: res?.summary || {},
            rateSlabs: res?.rateSlabs || [],
            placeOfSupplyBreakdown: res?.placeOfSupplyBreakdown || [],
            creditNotes: res?.creditNotes || {},
            period: res?.period
          }
        });
      } else if (reportType === 'products') {
        const res = await api.reports.getProductWise({ ...apiParams, page: 1, limit: 250 });
        setPayload({
          type: 'products',
          productData: {
            summary: res?.summary || null,
            products: res?.data || [],
            period: res?.period
          }
        });
      }
    } catch (err) {
      setError(err?.message || 'Failed to load report data for PDF generation.');
    } finally {
      setLoading(false);
    }
  }, [isOpen, periodMode, customStart, customEnd, queryParams, reportType]);

  useEffect(() => {
    fetchReportPayload();
  }, [fetchReportPayload]);

  const companyMeta = useMemo(() => resolveCompanyMeta(company), [company]);
  const outletMeta = useMemo(() => resolveOutletMeta(brands, selectedBrandId), [brands, selectedBrandId]);

  const effectivePeriod = useMemo(() => {
    if (payload?.dashboardData?.period) return payload.dashboardData.period;
    if (payload?.period) return payload.period;
    if (payload?.paymentData?.period) return payload.paymentData.period;
    if (payload?.gstData?.period) return payload.gstData.period;
    if (payload?.productData?.period) return payload.productData.period;
    return { startDate: queryParams.startDate, endDate: queryParams.endDate, preset: queryParams.resolvedPreset };
  }, [payload, queryParams]);

  const periodDisplay = formatPeriodDisplay(effectivePeriod.startDate, effectivePeriod.endDate, effectivePeriod.label || '');
  const reportTitle = resolveReportTitle({
    reportType,
    preset: queryParams.resolvedPreset,
    isConsolidated: outletMeta.isConsolidated
  });

  const handleDirectDownload = async () => {
    if (!payload) return;
    setDownloading(true);
    setError(null);
    try {
      await downloadReportPdf({
        reportType,
        preset: queryParams.resolvedPreset,
        period: effectivePeriod,
        company,
        brands,
        selectedBrandId,
        dashboardData: payload.dashboardData,
        seriesData: payload.seriesData,
        seriesSummary: payload.seriesSummary,
        paymentData: payload.paymentData,
        gstData: payload.gstData,
        productData: payload.productData
      });
    } catch (err) {
      setError(err?.message || 'Unable to generate PDF file.');
    } finally {
      setDownloading(false);
    }
  };

  const handlePrintPreview = () => {
    if (!previewRef.current) return;
    const win = window.open('', '_blank', 'width=900,height=1050');
    if (!win) {
      setError('Popup blocked by browser. Please allow popups or use Download PDF.');
      return;
    }
    const html = buildPrintableHtml({
      companyMeta,
      reportTitle,
      periodDisplay,
      outletMeta,
      sheetInnerHtml: previewRef.current.innerHTML
    });
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 250);
  };

  // Generate selectable FY options (current & previous 3)
  const fyOptions = useMemo(() => {
    const todayY = parseInt(getISTTodayStr().slice(0, 4), 10);
    const list = [];
    for (let y = todayY + 1; y >= todayY - 3; y -= 1) {
      list.push({ value: `${y - 1}-${String(y).slice(-2)}`, label: `FY ${y - 1}-${String(y).slice(-2)} (Apr–Mar)` });
    }
    for (let y = todayY; y >= todayY - 2; y -= 1) {
      list.push({ value: String(y), label: `Calendar Year ${y}` });
    }
    return list;
  }, []);

  const renderPreviewContent = () => {
    if (!payload) return null;

    if (reportType === 'summary' || reportType === 'consolidated') {
      const d = payload.dashboardData || {};
      const sum = d.summary || {};
      const totalBills = Number(sum.totalInvoices || 0);
      return (
        <>
          <BusinessOverviewGrid
            cards={[
              { key: 'sales', label: 'Total Sales', value: formatINR(sum.netSales || '0.00'), featured: true },
              { key: 'bills', label: 'Total Bills', value: formatInt(totalBills) },
              { key: 'items', label: 'Items Sold', value: formatInt(sum.itemsSold || 0) },
              { key: 'aov', label: 'Average Bill Value', value: formatINR(sum.averageInvoiceValue || '0.00') }
            ]}
          />
          {totalBills === 0 ? (
            <ReportNotice message="No recorded sales transactions were found for the selected outlet and reporting period." />
          ) : null}
          {outletMeta.isConsolidated ? <OutletSalesSection brands={d.brandPerformance || []} /> : null}
          <OrderSummarySection orderTypeBreakdown={d.orderTypeBreakdown} />
          <PaymentSummarySection payments={d.payments} refunds={d.refunds} />
          <GstSummarySection summary={sum} />
          <TopSellingProductsSection products={d.topProducts || []} limit={5} />
        </>
      );
    }

    if (
      reportType === 'daily_breakdown' ||
      reportType === 'weekly_breakdown' ||
      reportType === 'monthly_breakdown' ||
      reportType === 'yearly_breakdown'
    ) {
      const rows = payload.seriesData || [];
      const sum = payload.seriesSummary || {};
      const bills = Number(sum.totalInvoices || rows.reduce((a, r) => a + Number(r.invoiceCount || 0), 0));
      const items = Number(sum.itemsSold || rows.reduce((a, r) => a + Number(r.itemsSold || 0), 0));
      const net = sum.netSales || '0.00';
      const avg = sum.averageInvoiceValue || '0.00';
      const colLabel =
        reportType === 'daily_breakdown' ? 'Date' :
        reportType === 'weekly_breakdown' ? 'Week Starting' : 'Month';

      return (
        <>
          <BusinessOverviewGrid
            cards={[
              { key: 'sales', label: 'Total Sales', value: formatINR(net), featured: true },
              { key: 'bills', label: 'Total Bills', value: formatInt(bills) },
              { key: 'items', label: 'Items Sold', value: formatInt(items) },
              { key: 'aov', label: 'Average Bill Value', value: formatINR(avg) }
            ]}
          />
          <ReportLedgerCard title="Period Breakdown">
            {rows.length === 0 ? (
              <div className="rpt-empty-cell">No recorded sales transactions in this period.</div>
            ) : (
              <table className="rpt-table">
                <thead>
                  <tr>
                    <th>{colLabel}</th>
                    <th className="rpt-num">Bills</th>
                    <th className="rpt-num">Items Sold</th>
                    <th className="rpt-num">Taxable</th>
                    <th className="rpt-num">Total GST</th>
                    <th className="rpt-num">Total Sales</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={r.date || r.weekStart || r.month || i}>
                      <td className="rpt-cell-strong">{formatDisplayDate(r.date || r.weekStart || r.month || r.label)}</td>
                      <td className="rpt-num">{formatInt(r.invoiceCount || 0)}</td>
                      <td className="rpt-num">{formatInt(r.itemsSold || 0)}</td>
                      <td className="rpt-num">{formatINR(r.taxableAmount || '0.00')}</td>
                      <td className="rpt-num">{formatINR(r.totalTax || '0.00')}</td>
                      <td className="rpt-num rpt-cell-strong">{formatINR(r.netSales || '0.00')}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Total</td>
                    <td className="rpt-num">{formatInt(bills)}</td>
                    <td className="rpt-num">{formatInt(items)}</td>
                    <td className="rpt-num">{formatINR(sum.taxableAmount || '0.00')}</td>
                    <td className="rpt-num">{formatINR(sum.totalTax || '0.00')}</td>
                    <td className="rpt-num">{formatINR(net)}</td>
                  </tr>
                </tfoot>
              </table>
            )}
          </ReportLedgerCard>
        </>
      );
    }

    if (reportType === 'payments') {
      const p = payload.paymentData || {};
      const sum = p.summary || {};
      const methods = p.methods || [];
      return (
        <>
          <BusinessOverviewGrid
            title="Payment Overview"
            cards={[
              { key: 'col', label: 'Total Collected', value: formatINR(sum.totalCollected || '0.00'), featured: true },
              { key: 'tx', label: 'Transactions', value: formatInt(sum.totalTransactions || 0) },
              { key: 'out', label: 'Outstanding Amount', value: formatINR(sum.outstandingAmount || '0.00') },
              { key: 'ref', label: 'Refunds', value: formatINR(sum.refundsAmount || '0.00') }
            ]}
          />
          {sum.paymentDataStatus === 'MISSING_RECORDS' ? (
            <ReportNotice tone="warning" message="Payment collection records are unavailable for billed invoices in this period." />
          ) : null}
          <ReportLedgerCard title="Payment Summary">
            <table className="rpt-table">
              <thead>
                <tr>
                  <th>Payment Method</th>
                  <th className="rpt-num">Transactions</th>
                  <th className="rpt-num">Share</th>
                  <th className="rpt-num">Amount Collected</th>
                </tr>
              </thead>
              <tbody>
                {methods.map((m) => (
                  <tr key={m.paymentMethod}>
                    <td className="rpt-cell-strong">{safeText(m.label || m.paymentMethod, 'Other')}</td>
                    <td className="rpt-num">{formatInt(m.transactionCount || 0)}</td>
                    <td className="rpt-num">{Number(m.percentageShare || 0).toFixed(1)}%</td>
                    <td className="rpt-num rpt-cell-strong">{formatINR(m.totalCollected || '0.00')}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total Collected</td>
                  <td className="rpt-num">{formatInt(sum.totalTransactions || 0)}</td>
                  <td className="rpt-num">100.0%</td>
                  <td className="rpt-num">{formatINR(sum.totalCollected || '0.00')}</td>
                </tr>
              </tfoot>
            </table>
          </ReportLedgerCard>
        </>
      );
    }

    if (reportType === 'gst') {
      const g = payload.gstData || {};
      const sum = g.summary || {};
      const slabs = g.rateSlabs || [];
      return (
        <>
          <BusinessOverviewGrid
            title="GST Overview"
            cards={[
              { key: 'gross', label: 'Total Sales Including GST', value: formatINR(sum.outwardGrossValue || '0.00'), featured: true },
              { key: 'taxable', label: 'Taxable Amount', value: formatINR(sum.outwardTaxableAmount || '0.00') },
              { key: 'tax', label: 'Total GST', value: formatINR(sum.outwardTotalTax || '0.00') },
              { key: 'net', label: 'Net GST Liability', value: formatINR(sum.netTotalTaxLiability || sum.outwardTotalTax || '0.00') }
            ]}
          />
          <GstSummarySection
            summary={{
              taxableAmount: sum.outwardTaxableAmount,
              cgst: sum.outwardCgst,
              sgst: sum.outwardSgst,
              igst: sum.outwardIgst,
              cess: sum.outwardCess,
              totalTax: sum.outwardTotalTax,
              netSales: sum.outwardGrossValue
            }}
          />
          <ReportLedgerCard title="GST Rate Slab Breakdown">
            {slabs.length === 0 ? (
              <div className="rpt-empty-cell">No taxable GST rate slabs recorded in this period.</div>
            ) : (
              <table className="rpt-table">
                <thead>
                  <tr>
                    <th>GST Rate</th>
                    <th className="rpt-num">Items</th>
                    <th className="rpt-num">Taxable</th>
                    <th className="rpt-num">CGST</th>
                    <th className="rpt-num">SGST</th>
                    <th className="rpt-num">Total Value</th>
                  </tr>
                </thead>
                <tbody>
                  {slabs.map((s) => (
                    <tr key={s.taxRate}>
                      <td className="rpt-cell-strong">{Number(s.taxRate || 0).toFixed(2)}%</td>
                      <td className="rpt-num">{formatInt(s.itemCount || 0)}</td>
                      <td className="rpt-num">{formatINR(s.taxableAmount || '0.00')}</td>
                      <td className="rpt-num">{formatINR(s.cgstAmount || '0.00')}</td>
                      <td className="rpt-num">{formatINR(s.sgstAmount || '0.00')}</td>
                      <td className="rpt-num rpt-cell-strong">{formatINR(s.grossAmount || '0.00')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </ReportLedgerCard>
        </>
      );
    }

    if (reportType === 'products') {
      const p = payload.productData || {};
      const items = p.products || [];
      const sum = p.summary || {};
      const totalQty = Number(sum.totalQuantity || items.reduce((a, r) => a + Number(r.quantitySold ?? r.totalQuantity ?? 0), 0));
      const totalRev = sum.totalRevenue || '0.00';

      return (
        <>
          <BusinessOverviewGrid
            title="Product Sales Overview"
            cards={[
              { key: 'rev', label: 'Total Product Sales', value: formatINR(totalRev), featured: true },
              { key: 'qty', label: 'Total Quantity Sold', value: formatInt(totalQty) },
              { key: 'cnt', label: 'Products Sold', value: formatInt(sum.totalProducts ?? items.length) },
              {
                key: 'avg',
                label: 'Average Revenue / Unit',
                value: formatINR(totalQty > 0 ? (Number(totalRev || 0) / totalQty).toFixed(2) : '0.00')
              }
            ]}
          />
          <ReportLedgerCard title="Product Sales Breakdown" rightHint={`${items.length} products`}>
            {items.length === 0 ? (
              <div className="rpt-empty-cell">No product sales recorded in this period.</div>
            ) : (
              <table className="rpt-table">
                <thead>
                  <tr>
                    <th>Product Name</th>
                    <th>Code</th>
                    <th className="rpt-num">Qty Sold</th>
                    <th className="rpt-num">Taxable</th>
                    <th className="rpt-num">GST</th>
                    <th className="rpt-num">Sales Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item, idx) => (
                    <tr key={item.productId || idx}>
                      <td className="rpt-cell-strong">{safeText(item.productName ?? item.name, 'Unnamed Item')}</td>
                      <td className="rpt-cell-muted">{safeText(item.sku ?? item.itemCode, '—')}</td>
                      <td className="rpt-num">{formatInt(item.quantitySold ?? item.totalQuantity ?? 0)}</td>
                      <td className="rpt-num">{formatINR(item.taxableAmount || '0.00')}</td>
                      <td className="rpt-num">{formatINR(item.totalTax || '0.00')}</td>
                      <td className="rpt-num rpt-cell-strong">{formatINR(item.salesAmount ?? item.totalRevenue ?? '0.00')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </ReportLedgerCard>
        </>
      );
    }

    return null;
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Export Business Summary Report (PDF)"
      maxWidth="920px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* Filter Controls */}
        <div className="rpt-controls-card" style={{ padding: '14px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                Report Type
              </label>
              <select
                className="rpt-select"
                style={{ width: '100%' }}
                value={reportType}
                onChange={(e) => setReportType(e.target.value)}
              >
                <option value="summary">General Sales Summary</option>
                <option value="payments">Payment Summary</option>
                <option value="gst">GST Summary</option>
                <option value="products">Product Sales Summary</option>
                <option value="daily_breakdown">Daily Breakdown</option>
                <option value="weekly_breakdown">Weekly Breakdown</option>
                <option value="monthly_breakdown">Monthly Breakdown</option>
                <option value="yearly_breakdown">Yearly Breakdown</option>
              </select>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                Outlet
              </label>
              <select
                className="rpt-select"
                style={{ width: '100%' }}
                value={selectedBrandId}
                onChange={(e) => setSelectedBrandId(e.target.value)}
              >
                <option value="">Consolidated (All Outlets)</option>
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                Period Type
              </label>
              <select
                className="rpt-select"
                style={{ width: '100%' }}
                value={periodMode}
                onChange={(e) => setPeriodMode(e.target.value)}
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
                <option value="yearly">Yearly / Financial Year</option>
                <option value="custom">Custom Date Range</option>
              </select>
            </div>

            {periodMode === 'daily' && (
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                  Select Date
                </label>
                <input
                  type="date"
                  className="rpt-date-input"
                  style={{ width: '100%' }}
                  value={dailyDate}
                  max={getISTTodayStr()}
                  onChange={(e) => setDailyDate(e.target.value)}
                />
              </div>
            )}

            {periodMode === 'weekly' && (
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                  Select Week
                </label>
                <select
                  className="rpt-select"
                  style={{ width: '100%' }}
                  value={weekPreset}
                  onChange={(e) => setWeekPreset(e.target.value)}
                >
                  <option value="this_week">This Week (Mon–Sun)</option>
                  <option value="last_week">Last Week (Mon–Sun)</option>
                </select>
              </div>
            )}

            {periodMode === 'monthly' && (
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                  Select Month
                </label>
                <input
                  type="month"
                  className="rpt-date-input"
                  style={{ width: '100%' }}
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(e.target.value)}
                />
              </div>
            )}

            {periodMode === 'yearly' && (
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                  Select Year
                </label>
                <select
                  className="rpt-select"
                  style={{ width: '100%' }}
                  value={yearValue}
                  onChange={(e) => setYearValue(e.target.value)}
                >
                  {fyOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
            )}

            {periodMode === 'custom' && (
              <>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                    From Date
                  </label>
                  <input
                    type="date"
                    className="rpt-date-input"
                    style={{ width: '100%' }}
                    value={customStart}
                    onChange={(e) => setCustomStart(e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#64748B', marginBottom: '4px' }}>
                    To Date
                  </label>
                  <input
                    type="date"
                    className="rpt-date-input"
                    style={{ width: '100%' }}
                    value={customEnd}
                    onChange={(e) => setCustomEnd(e.target.value)}
                  />
                </div>
              </>
            )}
          </div>

          <div className="rpt-action-group" style={{ justifyContent: 'flex-end', paddingTop: '6px' }}>
            <Button variant="secondary" onClick={fetchReportPayload} disabled={loading}>
              <RefreshCw size={15} /> Refresh
            </Button>
            <Button variant="secondary" onClick={handlePrintPreview} disabled={loading || !payload}>
              <Printer size={15} /> Print / Save PDF
            </Button>
            <Button variant="primary" onClick={handleDirectDownload} disabled={loading || downloading || !payload}>
              <Download size={15} /> {downloading ? 'Generating PDF...' : 'Download PDF File'}
            </Button>
          </div>
        </div>

        {error ? <Alert variant="danger">{error}</Alert> : null}

        {/* Crisp A4 White Preview */}
        <div
          ref={previewRef}
          className="rpt-sheet"
          style={{ maxHeight: '60vh', overflowY: 'auto' }}
        >
          <ReportDocumentHeader
            companyMeta={companyMeta}
            reportTitle={reportTitle}
            periodDisplay={periodDisplay}
            outletMeta={outletMeta}
          />
          {loading ? (
            <div className="rpt-empty-cell">Loading reconciled report figures...</div>
          ) : (
            renderPreviewContent()
          )}
        </div>
      </div>
    </Modal>
  );
}
