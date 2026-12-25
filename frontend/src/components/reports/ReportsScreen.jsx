import React, { useState, useEffect, useCallback, useMemo, Suspense } from 'react';
import { Download, FileText, RefreshCw } from 'lucide-react';
import { Alert } from '../common/Alert';
import { ResponsiveTabs } from '../common/PagePrimitives';
import { useAuth } from '../../context/AuthContext';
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

const ReportPdfModal = React.lazy(() =>
  import('./ReportPdfModal').then((m) => ({ default: m.ReportPdfModal }))
);
const CashierWiseReport = React.lazy(() =>
  import('./CashierWiseReport').then((m) => ({ default: m.CashierWiseReport }))
);
const FinancialReportsPanel = React.lazy(() =>
  import('./FinancialReportsPanel').then((m) => ({ default: m.FinancialReportsPanel }))
);
import {
  ReportDocumentHeader,
  BusinessOverviewGrid,
  ReportNotice,
  OutletSalesSection,
  OrderSummarySection,
  PaymentSummarySection,
  GstSummarySection,
  TopSellingProductsSection,
  ExpenseSummarySection,
  ReportLedgerCard
} from './ReportPrimitives';

const REPORT_TABS = [
  { id: 'summary', label: 'Summary' },
  { id: 'trends', label: 'Period Breakdown' },
  { id: 'payments', label: 'Payment Summary' },
  { id: 'gst', label: 'GST Summary' },
  { id: 'products', label: 'Product Sales' }
];

const PERIOD_PRESETS = [
  { value: 'today', label: 'Today' },
  { value: 'yesterday', label: 'Yesterday' },
  { value: 'this_week', label: 'This Week' },
  { value: 'last_week', label: 'Last Week' },
  { value: 'this_month', label: 'This Month' },
  { value: 'last_month', label: 'Last Month' },
  { value: 'this_year', label: 'This Year' },
  { value: 'this_financial_year', label: 'This Financial Year' },
  { value: 'last_financial_year', label: 'Last Financial Year' },
  { value: 'custom', label: 'Custom Range' }
];

const TREND_GRANULARITIES = [
  { id: 'daily_breakdown', label: 'Daily' },
  { id: 'weekly_breakdown', label: 'Weekly' },
  { id: 'monthly_breakdown', label: 'Monthly' },
  { id: 'yearly_breakdown', label: 'Yearly' }
];

export function ReportsScreen({ brandId: initialBrandId = '', onBrandChange = null }) {
  const { hasRole, hasPermission } = useAuth();
  const canViewCashierWise = hasRole('ADMIN', 'STORE_MANAGER') || hasPermission('reports:cashier_wise');
  const [reportSection, setReportSection] = useState('overview'); // 'overview' | 'cashier_wise'
  const [activeTab, setActiveTab] = useState('summary');
  const [trendMode, setTrendMode] = useState('daily_breakdown');
  const [datePreset, setDatePreset] = useState('today');
  const [customStart, setCustomStart] = useState(getISTTodayStr());
  const [customEnd, setCustomEnd] = useState(getISTTodayStr());
  const [brandId, setBrandId] = useState(initialBrandId || '');
  const [productPage, setProductPage] = useState(1);

  const [brands, setBrands] = useState([]);
  const [company, setCompany] = useState(null);
  const [pdfModalOpen, setPdfModalOpen] = useState(false);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (initialBrandId !== undefined) {
      setBrandId(initialBrandId || '');
      setProductPage(1);
    }
  }, [initialBrandId]);

  const handleBrandSelect = (bId) => {
    setBrandId(bId);
    setProductPage(1);
    if (onBrandChange) onBrandChange(bId);
  };

  useEffect(() => {
    api.brands.list()
      .then((res) => setBrands(res?.data || []))
      .catch(() => {});
    api.company.get()
      .then((res) => setCompany(res?.data || null))
      .catch(() => {});
  }, []);

  const effectiveParams = useMemo(() => {
    const p = { preset: datePreset };
    if (brandId) p.brandId = brandId;
    if (datePreset === 'custom') {
      p.startDate = customStart;
      p.endDate = customEnd;
    }
    return p;
  }, [datePreset, brandId, customStart, customEnd]);

  const fetchReport = useCallback(async () => {
    if (datePreset === 'custom') {
      if (!customStart || !customEnd) return;
      if (customStart > customEnd) {
        setError('Start date cannot be after end date.');
        return;
      }
    }

    setLoading(true);
    setError(null);
    try {
      if (activeTab === 'summary') {
        const res = await api.reports.getDashboard(effectiveParams);
        setData({ kind: 'summary', dashboard: res?.data || res });
      } else if (activeTab === 'trends') {
        if (trendMode === 'daily_breakdown') {
          const res = await api.reports.getDaily(effectiveParams);
          setData({ kind: trendMode, rows: res?.data || [], summary: res?.summary || null, period: res?.period });
        } else if (trendMode === 'weekly_breakdown') {
          const res = await api.reports.getWeekly(effectiveParams);
          setData({ kind: trendMode, rows: res?.data || [], summary: res?.summary || null, period: res?.period });
        } else if (trendMode === 'monthly_breakdown') {
          const res = await api.reports.getMonthly(effectiveParams);
          setData({ kind: trendMode, rows: res?.data || [], summary: res?.summary || null, period: res?.period });
        } else {
          const res = await api.reports.getFinancialYear(effectiveParams);
          setData({ kind: trendMode, rows: res?.data || [], summary: res?.summary || null, period: res?.period });
        }
      } else if (activeTab === 'payments') {
        const res = await api.reports.getPayments(effectiveParams);
        setData({
          kind: 'payments',
          summary: res?.summary || {},
          methods: res?.data || [],
          brands: res?.brands || [],
          period: res?.period
        });
      } else if (activeTab === 'gst') {
        const res = await api.reports.getTaxSummary(effectiveParams);
        setData({
          kind: 'gst',
          summary: res?.summary || {},
          rateSlabs: res?.rateSlabs || [],
          placeOfSupplyBreakdown: res?.placeOfSupplyBreakdown || [],
          creditNotes: res?.creditNotes || {},
          period: res?.period,
          meta: res?.meta || {}
        });
      } else if (activeTab === 'products') {
        const res = await api.reports.getProductWise({ ...effectiveParams, page: productPage, limit: 50 });
        setData({
          kind: 'products',
          summary: res?.summary || null,
          products: res?.data || [],
          pagination: res?.pagination || { page: 1, totalPages: 1, totalCount: 0 },
          period: res?.period
        });
      }
    } catch (err) {
      setError(err?.message || 'Failed to load business report.');
    } finally {
      setLoading(false);
    }
  }, [activeTab, trendMode, datePreset, customStart, customEnd, effectiveParams, productPage]);

  useEffect(() => {
    fetchReport();
  }, [fetchReport]);

  const companyMeta = useMemo(() => resolveCompanyMeta(company), [company]);
  const outletMeta = useMemo(() => resolveOutletMeta(brands, brandId), [brands, brandId]);

  const activeReportType = useMemo(() => {
    if (activeTab === 'trends') return trendMode;
    return activeTab;
  }, [activeTab, trendMode]);

  const activePeriod = useMemo(() => {
    if (data?.kind === 'summary') return data.dashboard?.period || {};
    return data?.period || { startDate: customStart, endDate: customEnd, preset: datePreset };
  }, [data, customStart, customEnd, datePreset]);

  const periodDisplay = formatPeriodDisplay(
    activePeriod.startDate,
    activePeriod.endDate,
    activePeriod.label || ''
  );

  const reportTitle = resolveReportTitle({
    reportType: activeReportType,
    preset: activePeriod.preset || datePreset,
    isConsolidated: outletMeta.isConsolidated
  });

  const handleQuickPdfDownload = async () => {
    if (!data) return;
    setDownloadingPdf(true);
    setError(null);
    try {
      let productExportData = null;
      if (activeTab === 'products') {
        const allRes = await api.reports.getProductWise({ ...effectiveParams, page: 1, limit: 250 });
        productExportData = {
          summary: allRes?.summary || data.summary,
          products: allRes?.data || data.products,
          period: allRes?.period || data.period
        };
      }

      const { downloadReportPdf } = await import('../../utils/reportPdfGenerator');
      await downloadReportPdf({
        reportType: activeReportType,
        preset: datePreset,
        period: activePeriod,
        company,
        brands,
        selectedBrandId: brandId,
        dashboardData: data?.kind === 'summary' ? data.dashboard : null,
        seriesData: activeTab === 'trends' ? data.rows : [],
        seriesSummary: activeTab === 'trends' ? data.summary : null,
        paymentData: data?.kind === 'payments' ? data : null,
        gstData: data?.kind === 'gst' ? data : null,
        productData: productExportData
      });
    } catch (err) {
      setError(err?.message || 'Failed to generate PDF export.');
    } finally {
      setDownloadingPdf(false);
    }
  };

  return (
    <div className="rpt-shell">
      {canViewCashierWise && (
        <div style={{ marginBottom: '12px' }}>
          <ResponsiveTabs
            tabs={[
              { id: 'overview', label: 'Business Overview' },
              { id: 'cashier_wise', label: 'Cashier-wise Sales Report' },
              { id: 'financial_pnl', label: 'Financial & P&L Analytics' }
            ]}
            activeId={reportSection}
            onSelect={setReportSection}
          />
        </div>
      )}

      {reportSection === 'financial_pnl' && canViewCashierWise ? (
        <Suspense fallback={<div className="rpt-empty-cell">Loading financial analytics...</div>}>
          <FinancialReportsPanel />
        </Suspense>
      ) : reportSection === 'cashier_wise' && canViewCashierWise ? (
        <Suspense fallback={<div className="rpt-empty-cell">Loading cashier-wise report...</div>}>
          <CashierWiseReport />
        </Suspense>
      ) : (
        <>
      {/* Unified Controls Bar */}
      <div className="rpt-controls-card">
        <div className="rpt-controls-top">
          <div className="rpt-type-tabs" role="tablist" aria-label="Report types">
            {REPORT_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`rpt-type-tab${activeTab === tab.id ? ' rpt-type-tab--active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="rpt-action-group">
            <button
              type="button"
              className="rpt-btn-secondary"
              onClick={fetchReport}
              disabled={loading}
            >
              <RefreshCw size={15} /> Refresh
            </button>
            <button
              type="button"
              className="rpt-btn-secondary"
              onClick={handleQuickPdfDownload}
              disabled={loading || downloadingPdf || !data}
            >
              <Download size={15} /> {downloadingPdf ? 'Exporting...' : 'Download PDF'}
            </button>
            <button
              type="button"
              className="rpt-btn-primary"
              onClick={() => setPdfModalOpen(true)}
            >
              <FileText size={15} /> Generate PDF Report
            </button>
          </div>
        </div>

        <div className="rpt-filter-bar">
          <div className="rpt-filter-group">
            <select
              aria-label="Select Outlet"
              className="rpt-select"
              value={brandId}
              onChange={(e) => handleBrandSelect(e.target.value)}
            >
              <option value="">Consolidated (All Outlets)</option>
              {brands.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Reporting Period"
              className="rpt-select"
              value={datePreset}
              onChange={(e) => {
                setDatePreset(e.target.value);
                setProductPage(1);
              }}
            >
              {PERIOD_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>

            {datePreset === 'custom' && (
              <>
                <input
                  type="date"
                  aria-label="Start Date"
                  className="rpt-date-input"
                  value={customStart}
                  max={getISTTodayStr()}
                  onChange={(e) => {
                    setCustomStart(e.target.value);
                    setProductPage(1);
                  }}
                />
                <input
                  type="date"
                  aria-label="End Date"
                  className="rpt-date-input"
                  value={customEnd}
                  max={getISTTodayStr()}
                  onChange={(e) => {
                    setCustomEnd(e.target.value);
                    setProductPage(1);
                  }}
                />
              </>
            )}

            {activeTab === 'trends' && (
              <select
                aria-label="Breakdown Granularity"
                className="rpt-select"
                value={trendMode}
                onChange={(e) => setTrendMode(e.target.value)}
              >
                {TREND_GRANULARITIES.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.label} Breakdown
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </div>

      {error ? <Alert variant="danger">{error}</Alert> : null}

      {/* Unified Minimal Pure White Report Sheet */}
      <div className="rpt-sheet">
        <ReportDocumentHeader
          companyMeta={companyMeta}
          reportTitle={reportTitle}
          periodDisplay={periodDisplay}
          outletMeta={outletMeta}
        />

        {loading && !data ? (
          <div className="rpt-empty-cell">Loading business summary...</div>
        ) : null}

        {/* 1. GENERAL BUSINESS SUMMARY TAB */}
        {data?.kind === 'summary' && data.dashboard ? (() => {
          const d = data.dashboard;
          const sum = d.summary || {};
          const exp = d.expenses || {};
          const totalBills = Number(sum.totalInvoices || 0);
          const totalSalesNum = Number(sum.netSales || 0);
          const totalExpensesNum = Number(exp.totalAmount || 0);
          const netAfterExpenses = (totalSalesNum - totalExpensesNum).toFixed(2);
          return (
            <>
              <BusinessOverviewGrid
                title="Business Overview"
                cards={[
                  { key: 'sales', label: 'Total Sales', value: formatINR(sum.netSales || '0.00'), featured: true },
                  { key: 'bills', label: 'Total Bills', value: formatInt(totalBills) },
                  { key: 'items', label: 'Items Sold', value: formatInt(sum.itemsSold || 0) },
                  { key: 'aov', label: 'Average Bill Value', value: formatINR(sum.averageInvoiceValue || '0.00') },
                  { key: 'expenses', label: 'Total Expenses', value: formatINR(exp.totalAmount || '0.00') },
                  { key: 'net_after_exp', label: 'Net After Expenses', value: formatINR(netAfterExpenses) }
                ]}
              />

              {totalBills === 0 && Number(exp.count || 0) === 0 ? (
                <ReportNotice message="No recorded sales transactions or expenses were found for the selected outlet and reporting period." />
              ) : null}

              {outletMeta.isConsolidated ? (
                <OutletSalesSection brands={d.brandPerformance || []} />
              ) : null}

              <div className="rpt-two-col">
                <OrderSummarySection orderTypeBreakdown={d.orderTypeBreakdown} />
                <PaymentSummarySection payments={d.payments} refunds={d.refunds} />
              </div>

              <div className="rpt-two-col">
                <GstSummarySection summary={sum} />
                <TopSellingProductsSection products={d.topProducts || []} limit={5} />
              </div>

              <ExpenseSummarySection expenses={exp} />
            </>
          );
        })() : null}

        {/* 2. PERIOD BREAKDOWN TAB (Daily / Weekly / Monthly / Yearly) */}
        {activeTab === 'trends' && data && data.kind !== 'summary' && data.kind !== 'payments' && data.kind !== 'gst' && data.kind !== 'products' ? (() => {
          const rows = data.rows || [];
          const sum = data.summary || {};
          const bills = Number(sum.totalInvoices || rows.reduce((a, r) => a + Number(r.invoiceCount || 0), 0));
          const items = Number(sum.itemsSold || rows.reduce((a, r) => a + Number(r.itemsSold || 0), 0));
          const net = sum.netSales || '0.00';
          const totalExp = sum.totalExpenses ?? rows.reduce((a, r) => a + Number(r.totalExpenses || 0), 0).toFixed(2);
          const netAfterExp = (Number(net || 0) - Number(totalExp || 0)).toFixed(2);
          const avg = sum.averageInvoiceValue || '0.00';
          const colLabel =
            data.kind === 'daily_breakdown' ? 'Date' :
            data.kind === 'weekly_breakdown' ? 'Week Starting' : 'Month';

          return (
            <>
              <BusinessOverviewGrid
                title="Business Overview"
                cards={[
                  { key: 'sales', label: 'Total Sales', value: formatINR(net), featured: true },
                  { key: 'bills', label: 'Total Bills', value: formatInt(bills) },
                  { key: 'items', label: 'Items Sold', value: formatInt(items) },
                  { key: 'aov', label: 'Average Bill Value', value: formatINR(avg) },
                  { key: 'expenses', label: 'Total Expenses', value: formatINR(totalExp) },
                  { key: 'net_after_exp', label: 'Net After Expenses', value: formatINR(netAfterExp) }
                ]}
              />
              <ReportLedgerCard title="Period Breakdown" rightHint={`${rows.length} period(s)`}>
                {rows.length === 0 ? (
                  <div className="rpt-empty-cell">No recorded sales or expenses found in this period.</div>
                ) : (
                  <table className="rpt-table">
                    <thead>
                      <tr>
                        <th>{colLabel}</th>
                        <th className="rpt-num">Bills</th>
                        <th className="rpt-num">Items Sold</th>
                        <th className="rpt-num">Taxable Amount</th>
                        <th className="rpt-num">Total GST</th>
                        <th className="rpt-num">Total Sales</th>
                        <th className="rpt-num">Expenses</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, idx) => (
                        <tr key={r.date || r.weekStart || r.month || idx}>
                          <td className="rpt-cell-strong">
                            {formatDisplayDate(r.date || r.weekStart || r.month || r.label)}
                          </td>
                          <td className="rpt-num">{formatInt(r.invoiceCount || 0)}</td>
                          <td className="rpt-num">{formatInt(r.itemsSold || 0)}</td>
                          <td className="rpt-num">{formatINR(r.taxableAmount || '0.00')}</td>
                          <td className="rpt-num">{formatINR(r.totalTax || '0.00')}</td>
                          <td className="rpt-num rpt-cell-strong">{formatINR(r.netSales || '0.00')}</td>
                          <td className="rpt-num">{formatINR(r.totalExpenses || '0.00')}</td>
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
                        <td className="rpt-num">{formatINR(totalExp)}</td>
                      </tr>
                    </tfoot>
                  </table>
                )}
              </ReportLedgerCard>
            </>
          );
        })() : null}

        {/* 3. PAYMENT SUMMARY TAB */}
        {data?.kind === 'payments' ? (() => {
          const sum = data.summary || {};
          const methods = data.methods || [];
          const outletPayments = data.brands || [];
          return (
            <>
              <BusinessOverviewGrid
                title="Payment Overview"
                cards={[
                  { key: 'collected', label: 'Total Collected', value: formatINR(sum.totalCollected || '0.00'), featured: true },
                  { key: 'tx', label: 'Transactions', value: formatInt(sum.totalTransactions || 0) },
                  { key: 'outstanding', label: 'Outstanding Amount', value: formatINR(sum.outstandingAmount || '0.00') },
                  { key: 'refunds', label: 'Refunds', value: formatINR(sum.refundsAmount || '0.00') }
                ]}
              />

              {sum.paymentDataStatus === 'MISSING_RECORDS' ? (
                <ReportNotice
                  tone="warning"
                  message="Payment collection records are unavailable for billed invoices in this reporting period."
                />
              ) : null}

              <ReportLedgerCard title="Payment Summary">
                {methods.length === 0 ? (
                  <div className="rpt-empty-cell">No payment transactions recorded in this period.</div>
                ) : (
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
                )}
              </ReportLedgerCard>

              {outletMeta.isConsolidated && outletPayments.length > 0 ? (
                <ReportLedgerCard title="Outlet Sales">
                  <table className="rpt-table">
                    <thead>
                      <tr>
                        <th>Outlet Name</th>
                        <th className="rpt-num">Transactions</th>
                        <th className="rpt-num">Amount Collected</th>
                      </tr>
                    </thead>
                    <tbody>
                      {outletPayments.map((b, idx) => (
                        <tr key={b.brandId || idx}>
                          <td className="rpt-cell-strong">{safeText(b.brandName, 'Outlet')}</td>
                          <td className="rpt-num">{formatInt(b.transactionCount || 0)}</td>
                          <td className="rpt-num rpt-cell-strong">{formatINR(b.totalCollected || '0.00')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ReportLedgerCard>
              ) : null}
            </>
          );
        })() : null}

        {/* 4. GST SUMMARY TAB */}
        {data?.kind === 'gst' ? (() => {
          const sum = data.summary || {};
          const slabs = data.rateSlabs || [];
          const pos = data.placeOfSupplyBreakdown || [];
          const cn = data.creditNotes || {};
          return (
            <>
              <BusinessOverviewGrid
                title="GST Overview"
                cards={[
                  { key: 'gross', label: 'Total Sales Including GST', value: formatINR(sum.outwardGrossValue || '0.00'), featured: true },
                  { key: 'taxable', label: 'Taxable Amount', value: formatINR(sum.outwardTaxableAmount || '0.00') },
                  { key: 'gst', label: 'Total GST', value: formatINR(sum.outwardTotalTax || '0.00') },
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
                        <th className="rpt-num">Taxable Amount</th>
                        <th className="rpt-num">CGST</th>
                        <th className="rpt-num">SGST</th>
                        <th className="rpt-num">IGST</th>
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
                          <td className="rpt-num">{formatINR(s.igstAmount || '0.00')}</td>
                          <td className="rpt-num rpt-cell-strong">{formatINR(s.grossAmount || '0.00')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </ReportLedgerCard>

              {Number(cn.count || 0) > 0 || Number(cn.totalTaxReversed || 0) > 0 ? (
                <ReportLedgerCard title="Credit Notes (Section 34 Adjustments)">
                  <table className="rpt-table">
                    <thead>
                      <tr>
                        <th>Issued Notes</th>
                        <th className="rpt-num">Taxable Adjusted</th>
                        <th className="rpt-num">GST Reversed</th>
                        <th className="rpt-num">Total Credit Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td className="rpt-cell-strong">{formatInt(cn.count || 0)} note(s)</td>
                        <td className="rpt-num">{formatINR(cn.taxableAdjusted || '0.00')}</td>
                        <td className="rpt-num rpt-cell-danger">{formatINR(cn.totalTaxReversed || '0.00')}</td>
                        <td className="rpt-num rpt-cell-strong">{formatINR(cn.totalCreditValue || '0.00')}</td>
                      </tr>
                    </tbody>
                  </table>
                </ReportLedgerCard>
              ) : null}

              {pos.length > 0 ? (
                <ReportLedgerCard title="Place of Supply">
                  <table className="rpt-table">
                    <thead>
                      <tr>
                        <th>State</th>
                        <th className="rpt-num">Bills</th>
                        <th className="rpt-num">Taxable Amount</th>
                        <th className="rpt-num">Total GST</th>
                        <th className="rpt-num">Invoice Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pos.map((row, idx) => (
                        <tr key={row.stateCode || idx}>
                          <td className="rpt-cell-strong">{safeText(row.stateName || row.stateCode, 'Local')}</td>
                          <td className="rpt-num">{formatInt(row.invoiceCount || 0)}</td>
                          <td className="rpt-num">{formatINR(row.taxableAmount || '0.00')}</td>
                          <td className="rpt-num">{formatINR(row.totalTax || '0.00')}</td>
                          <td className="rpt-num rpt-cell-strong">{formatINR(row.grossAmount || '0.00')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ReportLedgerCard>
              ) : null}
            </>
          );
        })() : null}

        {/* 5. PRODUCT SALES SUMMARY TAB (Full Breakdown with ITEM CODE) */}
        {data?.kind === 'products' ? (() => {
          const items = data.products || [];
          const sum = data.summary || {};
          const pag = data.pagination || { page: 1, totalPages: 1, totalCount: items.length };
          const totalQty = Number(sum.totalQuantity || items.reduce((a, r) => a + Number(r.quantitySold ?? r.totalQuantity ?? 0), 0));
          const totalRev = sum.totalRevenue || '0.00';

          return (
            <>
              <BusinessOverviewGrid
                title="Product Sales Overview"
                cards={[
                  { key: 'rev', label: 'Total Product Sales', value: formatINR(totalRev), featured: true },
                  { key: 'qty', label: 'Total Quantity Sold', value: formatInt(totalQty) },
                  { key: 'cnt', label: 'Products Sold', value: formatInt(sum.totalProducts ?? pag.totalCount ?? items.length) },
                  {
                    key: 'avg',
                    label: 'Average Revenue / Unit',
                    value: formatINR(totalQty > 0 ? (Number(totalRev || 0) / totalQty).toFixed(2) : '0.00')
                  }
                ]}
              />

              <ReportLedgerCard title="Product Sales Breakdown" rightHint={`${pag.totalCount ?? items.length} items`}>
                {items.length === 0 ? (
                  <div className="rpt-empty-cell">No product sales recorded in this period.</div>
                ) : (
                  <>
                    <table className="rpt-table">
                      <thead>
                        <tr>
                          <th>PRODUCT NAME</th>
                          <th>ITEM CODE</th>
                          <th className="rpt-num">QTY SOLD</th>
                          <th className="rpt-num">TAXABLE</th>
                          <th className="rpt-num">GST</th>
                          <th className="rpt-num">SALES AMOUNT</th>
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
                    {pag.totalPages > 1 ? (
                      <div className="rpt-pagination">
                        <span>Page {pag.page} of {pag.totalPages}</span>
                        <div className="rpt-filter-group">
                          <button
                            type="button"
                            className="rpt-btn-secondary"
                            disabled={pag.page <= 1}
                            onClick={() => setProductPage((p) => Math.max(1, p - 1))}
                          >
                            Previous
                          </button>
                          <button
                            type="button"
                            className="rpt-btn-secondary"
                            disabled={pag.page >= pag.totalPages}
                            onClick={() => setProductPage((p) => Math.min(pag.totalPages, p + 1))}
                          >
                            Next
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
              </ReportLedgerCard>
            </>
          );
        })() : null}

        <div className="rpt-footer-note">
          <span>{companyMeta.businessName} — {outletMeta.outletLabel}</span>
          <span>All figures rounded half-up (₹ INR, Asia/Kolkata)</span>
        </div>
      </div>

      {pdfModalOpen && (
        <Suspense fallback={null}>
          <ReportPdfModal
            isOpen={pdfModalOpen}
            onClose={() => setPdfModalOpen(false)}
            brands={brands}
            initialBrandId={brandId}
            company={company}
            initialReportType={activeReportType}
            initialPreset={datePreset}
            initialStartDate={customStart}
            initialEndDate={customEnd}
          />
        </Suspense>
      )}
        </>
      )}
    </div>
  );
}
