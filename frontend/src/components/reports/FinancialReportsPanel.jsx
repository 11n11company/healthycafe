import React, { useState, useEffect, useCallback, useRef } from 'react';
import { jsPDF } from 'jspdf';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';

const fmtCurrency = (v) =>
  `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const PRESETS = [
  { value: 'today', label: 'Today' },
  { value: 'yesterday', label: 'Yesterday' },
  { value: 'last_7_days', label: 'Last 7 Days' },
  { value: 'this_month', label: 'This Month' },
  { value: 'previous_month', label: 'Previous Month' },
  { value: 'this_financial_year', label: 'This Financial Year' },
  { value: 'custom', label: 'Custom Range' }
];

const TABS = [
  { id: 'overview', label: 'Financial Overview' },
  { id: 'pnl', label: 'P&L / Profitability' },
  { id: 'products', label: 'Product Profitability' },
  { id: 'categories', label: 'Category Profitability' },
  { id: 'sales', label: 'Sales Analysis' },
  { id: 'expenses', label: 'Expenses' },
  { id: 'inventory', label: 'Inventory Valuation' },
  { id: 'wastage', label: 'Wastage' },
  { id: 'suppliers', label: 'Supplier Balances' },
  { id: 'cash', label: 'Cash Movements' },
  { id: 'loyalty', label: 'Loyalty Performance' }
];

function BarChart({ title, rows, valueKey = 'value', labelKey = 'label', color = '#174d38' }) {
  const maxVal = Math.max(1, ...rows.map((r) => Math.abs(Number(r[valueKey] || 0))));
  return (
    <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
      <h4 style={{ margin: '0 0 10px', fontSize: '0.95rem', color: '#174d38' }}>{title}</h4>
      {rows.length === 0 ? (
        <div style={{ color: '#6b7280', fontSize: '0.85rem' }}>No data for selected period.</div>
      ) : (
        <div style={{ display: 'grid', gap: '8px' }}>
          {rows.slice(0, 6).map((r, i) => {
            const val = Number(r[valueKey] || 0);
            const pct = Math.min(100, Math.round((Math.abs(val) / maxVal) * 100));
            return (
              <div key={i}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', marginBottom: '2px' }}>
                  <span style={{ fontWeight: 600 }}>{r[labelKey]}</span>
                  <span>{fmtCurrency(val)}</span>
                </div>
                <div style={{ height: '8px', background: '#f3f4f6', borderRadius: '4px', overflow: 'hidden' }}>
                  <div style={{ width: `${pct}%`, height: '100%', background: val < 0 ? '#dc2626' : color, borderRadius: '4px' }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function FinancialReportsPanel({ initialTab = 'overview' }) {
  const [tab, setTab] = useState(initialTab);
  const [preset, setPreset] = useState('this_month');
  const [startDate, setStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [endDate, setEndDate] = useState(new Date().toISOString().slice(0, 10));
  const [locationId, setLocationId] = useState('');
  const [locations, setLocations] = useState([]);
  const [sortBy, setSortBy] = useState('net_sales');
  const [missingCostOnly, setMissingCostOnly] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [pnl, setPnl] = useState(null);
  const [prodProfit, setProdProfit] = useState([]);
  const [loyalty, setLoyalty] = useState(null);
  const [suppliers, setSuppliers] = useState(null);
  const [invFin, setInvFin] = useState(null);
  const [wastage, setWastage] = useState(null);
  const [cashMov, setCashMov] = useState(null);

  const [drilldown, setDrilldown] = useState(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState(null);

  const hasLoadedRef = useRef(false);
  const reqSeqRef = useRef(0);
  const debounceRef = useRef(null);

  useEffect(() => {
    setTab(initialTab || 'overview');
  }, [initialTab]);

  const loadAll = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++reqSeqRef.current;
    if (!silent && !hasLoadedRef.current) setLoading(true);
    if (!silent) setError(null);
    try {
      const q = { preset };
      if (preset === 'custom') {
        q.startDate = startDate;
        q.endDate = endDate;
      }
      if (locationId) q.locationId = locationId;

      const [pnlRes, ppRes, loyRes, supRes, invRes, wstRes, cashRes, locRes] = await Promise.all([
        api.reports.getProfitability(q),
        api.reports.getProductProfitability({ ...q, sortBy, missingCostOnly }),
        api.reports.getLoyaltyPerformance(q),
        api.reports.getSupplierFinancial(q),
        api.reports.getInventoryFinancial(q),
        api.reports.getWastage(q).catch(() => ({ summary: {}, data: [] })),
        api.reports.getCashMovements(q),
        api.inventory.listLocations().catch(() => ({ data: [] }))
      ]);
      if (reqId !== reqSeqRef.current) return;
      hasLoadedRef.current = true;
      setPnl(pnlRes?.data || pnlRes);
      setProdProfit(ppRes?.data?.items || []);
      setLoyalty(loyRes?.data || loyRes);
      setSuppliers(supRes?.data || supRes);
      setInvFin(invRes?.data || invRes);
      setWastage(wstRes);
      setCashMov(cashRes?.data || cashRes);
      setLocations(locRes?.data || []);
    } catch (err) {
      if (reqId !== reqSeqRef.current) return;
      setError(err?.message || 'Failed to load integrated financial reports.');
    } finally {
      if (reqId === reqSeqRef.current) setLoading(false);
    }
  }, [preset, startDate, endDate, locationId, sortBy, missingCostOnly]);

  useEffect(() => {
    loadAll();
    const unsub = subscribeStaffRealtime({
      domains: ['invoice', 'inventory', 'expense', 'loyalty'],
      onEvent: () => {
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => loadAll({ silent: true }), 250);
      }
    });
    return () => {
      unsub();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [loadAll]);

  const openDrilldown = async (productId, productName) => {
    try {
      const q = { preset };
      if (preset === 'custom') {
        q.startDate = startDate;
        q.endDate = endDate;
      }
      const res = await api.reports.getProductSalesDrilldown(productId, q);
      setDrilldown({ productName, sales: res?.data?.sales || [] });
    } catch (err) {
      setError(err?.message || 'Failed to load product sales drill-down.');
    }
  };

  const handleExportCsv = () => {
    const s = pnl?.summary || {};
    const rows = [
      ['Metric', 'Value'],
      ['Period', pnl?.period?.label || preset],
      ['Gross Sales', s.grossSales],
      ['Discounts', s.totalDiscounts],
      ['Sales Returns & Credit Notes (Excl. GST)', s.salesReturnsExclTax],
      ['Net Sales (Excl. GST)', s.netRevenueExclTax],
      ['GST Collected', s.totalGstCollected],
      ['Historical COGS', s.cogsTotal],
      ['Gross Profit', s.grossProfit],
      ['Gross Margin %', s.grossMarginPct],
      ['Approved Operating Expenses', s.operatingExpensesTotal],
      ['Additional Wastage Cost', s.wastageCost],
      ['Estimated Operating Profit', s.estimatedOperatingProfit],
      ['Operating Margin %', s.estimatedOperatingMarginPct],
      ['Costing Coverage %', s.costingCoveragePct]
    ];
    const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `healthycafe-financial-pnl-${preset}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleGeneratePdf = () => {
    const s = pnl?.summary || {};
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    doc.setFontSize(16);
    doc.setTextColor(23, 77, 56);
    doc.text('HealthyCafe — Integrated Financial & P&L Report', 40, 48);
    doc.setFontSize(10);
    doc.setTextColor(80, 80, 80);
    doc.text(`Period: ${pnl?.period?.label || preset} | Outlet: ${locationId ? (locations.find((l) => l.id === locationId)?.name || 'Outlet') : 'Consolidated (All Outlets)'}`, 40, 68);
    doc.text(`Generated: ${new Date().toLocaleString('en-IN')} | Revenue excludes GST collected`, 40, 84);

    let y = 114;
    const lines = [
      ['Gross Sales', `INR ${s.grossSales || '0.00'}`],
      ['Discounts', `INR ${s.totalDiscounts || '0.00'}`],
      ['Net Sales (Excl. GST)', `INR ${s.netRevenueExclTax || '0.00'}`],
      ['GST Collected (Liability)', `INR ${s.totalGstCollected || '0.00'}`],
      ['Historical COGS', `INR ${s.cogsTotal || '0.00'}`],
      ['Gross Profit', `INR ${s.grossProfit || '0.00'} (${s.grossMarginPct || '0.00'}%)`],
      ['Approved Operating Expenses', `INR ${s.operatingExpensesTotal || '0.00'}`],
      ['Additional Wastage Cost', `INR ${s.wastageCost || '0.00'}`],
      ['Estimated Operating Profit', `INR ${s.estimatedOperatingProfit || '0.00'} (${s.estimatedOperatingMarginPct || '0.00'}%)`],
      ['Historical COGS Coverage', `${s.costingCoveragePct || '100.00'}% (${s.completenessStatus || 'COMPLETE'})`]
    ];
    doc.setFontSize(11);
    doc.setTextColor(20, 20, 20);
    for (const [k, v] of lines) {
      doc.text(k, 40, y);
      doc.text(v, 360, y);
      y += 20;
    }
    if (s.completenessWarning) {
      doc.setTextColor(180, 83, 9);
      doc.text(`Warning: ${s.completenessWarning}`, 40, y + 12, { maxWidth: 510 });
    }
    const blobUrl = doc.output('bloburl');
    setPdfPreviewUrl(blobUrl);
  };

  const s = pnl?.summary || {};
  const cf = pnl?.cashFlow || {};

  return (
    <div style={{ display: 'grid', gap: '16px' }}>
      {/* Filter & Export Bar */}
      <div className="ui-card" style={{ padding: '12px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
          <select className="ui-input" style={{ width: 'auto' }} value={preset} onChange={(e) => setPreset(e.target.value)}>
            {PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
          {preset === 'custom' && (
            <>
              <input type="date" className="ui-input" style={{ width: 'auto' }} value={startDate} onChange={(e) => setStartDate(e.target.value)} />
              <input type="date" className="ui-input" style={{ width: 'auto' }} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </>
          )}
          <select className="ui-input" style={{ width: 'auto' }} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
            <option value="">Consolidated (All Outlets)</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button size="sm" variant="secondary" onClick={() => loadAll()} disabled={loading}>Refresh</Button>
          <Button size="sm" variant="secondary" onClick={handleExportCsv}>Export CSV</Button>
          <Button size="sm" variant="primary" onClick={handleGeneratePdf}>Export PDF Preview</Button>
        </div>
      </div>

      {error && <Alert type="error" message={error} onClose={() => setError(null)} />}
      {s.completenessWarning && (
        <Alert type="warning" message={s.completenessWarning} />
      )}

      {/* 11-Tab Navigation */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
        {TABS.map((t) => (
          <Button
            key={t.id}
            size="sm"
            variant={tab === t.id ? 'primary' : 'secondary'}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </Button>
        ))}
      </div>

      {/* TAB 1: Financial Overview */}
      {tab === 'overview' && (
        <div style={{ display: 'grid', gap: '14px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px' }}>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Gross Sales</div><div className="saas-kpi-value">{fmtCurrency(s.grossSales)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Discounts</div><div className="saas-kpi-value">{fmtCurrency(s.totalDiscounts)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Returns / Refunds</div><div className="saas-kpi-value">{fmtCurrency(s.salesReturnsAndRefunds)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Net Sales (Excl. GST)</div><div className="saas-kpi-value">{fmtCurrency(s.netRevenueExclTax)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">GST Collected</div><div className="saas-kpi-value">{fmtCurrency(s.totalGstCollected)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Historical COGS</div><div className="saas-kpi-value">{fmtCurrency(s.cogsTotal)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Gross Profit</div><div className="saas-kpi-value" style={{ color: '#15803d' }}>{fmtCurrency(s.grossProfit)} ({s.grossMarginPct || '0.00'}%)</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Operating Expenses</div><div className="saas-kpi-value">{fmtCurrency(s.operatingExpensesTotal)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Additional Wastage</div><div className="saas-kpi-value">{fmtCurrency(s.wastageCost)}</div></div>
            <div className="saas-kpi-card" style={{ background: '#f0fdf4', borderColor: '#bbf7d0' }}><div className="saas-kpi-label">Estimated Operating Profit</div><div className="saas-kpi-value" style={{ color: '#14532d' }}>{fmtCurrency(s.estimatedOperatingProfit)} ({s.estimatedOperatingMarginPct || '0.00'}%)</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Outstanding Expenses</div><div className="saas-kpi-value" style={{ color: '#b45309' }}>{fmtCurrency(s.outstandingExpensePayables)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Outstanding Suppliers</div><div className="saas-kpi-value" style={{ color: '#b45309' }}>{fmtCurrency(s.outstandingSupplierBalances)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Inventory Valuation</div><div className="saas-kpi-value">{fmtCurrency(s.inventoryValuation)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">COGS Completeness</div><div className="saas-kpi-value">{s.costingCoveragePct || '100.00'}% · {s.completenessStatus || 'COMPLETE'}</div></div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
            <BarChart
              title="Sales vs Costs & Estimated Operating Profit"
              rows={[
                { label: 'Net Sales (Excl. GST)', value: s.netRevenueExclTax },
                { label: 'Historical COGS', value: s.cogsTotal },
                { label: 'Gross Profit', value: s.grossProfit },
                { label: 'Operating Expenses', value: s.operatingExpensesTotal },
                { label: 'Estimated Operating Profit', value: s.estimatedOperatingProfit }
              ]}
            />
            <BarChart
              title="Expense Category Breakdown"
              rows={(pnl?.expensesByCategory || []).map((e) => ({ label: e.categoryName, value: e.totalAmount }))}
              color="#b45309"
            />
            <BarChart
              title="Most Profitable Products"
              rows={prodProfit.filter((p) => p.grossProfit !== null).slice(0, 6).map((p) => ({ label: p.productName, value: p.grossProfit }))}
              color="#15803d"
            />
          </div>
        </div>
      )}

      {/* TAB 2: P&L / Profitability */}
      {tab === 'pnl' && (
        <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          <h3 style={{ marginTop: 0 }}>Management Profit &amp; Loss Statement (Estimated Operating Profit)</h3>
          <table className="ui-table" style={{ width: '100%' }}>
            <tbody>
              <tr><td>Gross Sales</td><td style={{ textAlign: 'right' }}>{fmtCurrency(s.grossSales)}</td></tr>
              <tr><td>Less: Discounts</td><td style={{ textAlign: 'right' }}>-{fmtCurrency(s.totalDiscounts)}</td></tr>
              <tr><td>Less: Sales Returns &amp; Credit Notes (Excl. GST)</td><td style={{ textAlign: 'right' }}>-{fmtCurrency(s.salesReturnsExclTax)}</td></tr>
              <tr><td><strong>Net Sales Excluding GST</strong></td><td style={{ textAlign: 'right' }}><strong>{fmtCurrency(s.netRevenueExclTax)}</strong></td></tr>
              <tr><td>Less: Historical COGS (from order-time snapshots)</td><td style={{ textAlign: 'right' }}>-{fmtCurrency(s.cogsTotal)}</td></tr>
              <tr style={{ background: '#f9fafb' }}><td><strong>Gross Profit ({s.grossMarginPct || '0.00'}%)</strong></td><td style={{ textAlign: 'right' }}><strong>{fmtCurrency(s.grossProfit)}</strong></td></tr>
              <tr><td>Less: Approved Operating Expenses</td><td style={{ textAlign: 'right' }}>-{fmtCurrency(s.operatingExpensesTotal)}</td></tr>
              <tr><td>Less: Additional Wastage Costs</td><td style={{ textAlign: 'right' }}>-{fmtCurrency(s.wastageCost)}</td></tr>
              <tr style={{ background: '#f0fdf4' }}><td><strong>Estimated Operating Profit ({s.estimatedOperatingMarginPct || '0.00'}%)</strong></td><td style={{ textAlign: 'right' }}><strong>{fmtCurrency(s.estimatedOperatingProfit)}</strong></td></tr>
            </tbody>
          </table>
          <p style={{ fontSize: '0.8rem', color: '#6b7280', marginTop: '10px' }}>{pnl?.disclaimer}</p>
        </div>
      )}

      {/* TAB 3: Product Profitability */}
      {tab === 'products' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', marginBottom: '10px' }}>
            <select className="ui-input" style={{ width: 'auto' }} value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
              <option value="net_sales">Highest Selling</option>
              <option value="most_profitable">Most Profitable</option>
              <option value="lowest_margin">Lowest Margin</option>
              <option value="highest_food_cost_pct">Highest Food-Cost %</option>
              <option value="qty_sold">Quantity Sold</option>
            </select>
            <label><input type="checkbox" checked={missingCostOnly} onChange={(e) => setMissingCostOnly(e.target.checked)} /> Missing / Incomplete Cost Only</label>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Product</th><th>Qty</th><th style={{ textAlign: 'right' }}>Net Sales</th><th style={{ textAlign: 'right' }}>Discounts</th>
                  <th style={{ textAlign: 'right' }}>Food Cost</th><th style={{ textAlign: 'right' }}>Packaging</th><th style={{ textAlign: 'right' }}>Total COGS</th>
                  <th style={{ textAlign: 'right' }}>Gross Profit</th><th style={{ textAlign: 'right' }}>Margin</th><th>Cost Status</th>
                </tr>
              </thead>
              <tbody>
                {prodProfit.map((p) => (
                  <tr key={p.productId}>
                    <td>
                      <button type="button" onClick={() => openDrilldown(p.productId, p.productName)} style={{ background: 'none', border: 'none', color: '#174d38', fontWeight: 600, cursor: 'pointer', padding: 0 }}>
                        {p.productName}
                      </button>
                    </td>
                    <td>{p.qtySold}</td>
                    <td style={{ textAlign: 'right' }}>{fmtCurrency(p.netSales)}</td>
                    <td style={{ textAlign: 'right' }}>{fmtCurrency(p.discounts)}</td>
                    <td style={{ textAlign: 'right' }}>{fmtCurrency(p.foodCost)}</td>
                    <td style={{ textAlign: 'right' }}>{fmtCurrency(p.packagingCost)}</td>
                    <td style={{ textAlign: 'right' }}>{p.totalCogs !== null ? fmtCurrency(p.totalCogs) : 'N/A'}</td>
                    <td style={{ textAlign: 'right' }}>{p.grossProfit !== null ? fmtCurrency(p.grossProfit) : 'N/A'}</td>
                    <td style={{ textAlign: 'right' }}>{p.grossMarginPct !== null ? `${p.grossMarginPct}%` : '—'}</td>
                    <td><span className={p.costStatus === 'COMPLETE' ? 'ui-badge ui-badge--success' : 'ui-badge ui-badge--warning'}>{p.costStatus}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: Category Profitability */}
      {tab === 'categories' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>Category</th><th>Qty Sold</th><th style={{ textAlign: 'right' }}>Net Sales</th><th style={{ textAlign: 'right' }}>Total COGS</th><th style={{ textAlign: 'right' }}>Gross Profit</th><th style={{ textAlign: 'right' }}>Margin</th><th>Status</th></tr></thead>
            <tbody>
              {(pnl?.categoryProfitability || []).map((c, i) => (
                <tr key={i}><td><strong>{c.categoryName}</strong></td><td>{c.qtySold}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(c.netSales)}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(c.totalCogs)}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(c.grossProfit)}</td><td style={{ textAlign: 'right' }}>{c.grossMarginPct}%</td><td>{c.costStatus}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 5: Sales Analysis */}
      {tab === 'sales' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          <h4 style={{ marginTop: 0 }}>Sales Summary ({s.invoiceCount || 0} Invoices · {s.creditNoteCount || 0} Credit Notes)</h4>
          <p>Gross Sales: {fmtCurrency(s.grossSales)} | Discounts: {fmtCurrency(s.totalDiscounts)} | Net Excl. GST: {fmtCurrency(s.netRevenueExclTax)} | GST Collected: {fmtCurrency(s.totalGstCollected)} | Net Incl. GST: {fmtCurrency(s.netSalesInclTax)}</p>
        </div>
      )}

      {/* TAB 6: Expenses */}
      {tab === 'expenses' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <h4 style={{ marginTop: 0 }}>Approved Expenses ({s.approvedExpenseCount || 0}) — Incurred {fmtCurrency(s.operatingExpensesTotal)} | Paid {fmtCurrency(s.expensePaidTotal)} | Unpaid {fmtCurrency(s.expenseUnpaidTotal)}</h4>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>Category</th><th>Class</th><th>Count</th><th style={{ textAlign: 'right' }}>Incurred</th><th style={{ textAlign: 'right' }}>Paid</th></tr></thead>
            <tbody>
              {(pnl?.expensesByCategory || []).map((e, i) => (
                <tr key={i}><td>{e.categoryName}</td><td>{e.expenseClass}</td><td>{e.count}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(e.totalAmount)}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(e.paidAmount)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 7: Inventory Valuation */}
      {tab === 'inventory' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <h4 style={{ marginTop: 0 }}>Inventory Valuation: {fmtCurrency(invFin?.summary?.closingValuation)} | Received: {fmtCurrency(invFin?.summary?.stockReceivedValue)} | Consumed: {fmtCurrency(invFin?.summary?.consumedSalesValue)} | Low Stock: {invFin?.summary?.lowStockCount || 0} | Out of Stock: {invFin?.summary?.outOfStockCount || 0}</h4>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>Ingredient</th><th>SKU</th><th style={{ textAlign: 'right' }}>Physical</th><th style={{ textAlign: 'right' }}>Reserved</th><th style={{ textAlign: 'right' }}>Available</th><th style={{ textAlign: 'right' }}>Valuation</th></tr></thead>
            <tbody>
              {(invFin?.items || []).map((it) => (
                <tr key={it.inventoryItemId}><td>{it.name}</td><td>{it.sku || '—'}</td><td style={{ textAlign: 'right' }}>{it.physicalQty}</td><td style={{ textAlign: 'right' }}>{it.reservedQty}</td><td style={{ textAlign: 'right' }}>{it.availableQty}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(it.closingValuation)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 8: Wastage */}
      {tab === 'wastage' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <h4 style={{ marginTop: 0 }}>Wastage &amp; Loss Analysis (Total Recorded: {fmtCurrency(wastage?.summary?.totalWastageCost || s.wastageCost)})</h4>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>Ingredient</th><th>Qty</th><th>Reason</th><th style={{ textAlign: 'right' }}>Cost</th><th>Date</th></tr></thead>
            <tbody>
              {(wastage?.data || []).map((w, i) => (
                <tr key={i}><td>{w.item_name || w.ingredient_name}</td><td>{w.quantity}</td><td>{w.reason || '—'}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(w.total_cost)}</td><td>{String(w.created_at || '').slice(0, 10)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 9: Supplier Balances */}
      {tab === 'suppliers' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <h4 style={{ marginTop: 0 }}>Supplier Balances — Total Outstanding: {fmtCurrency(suppliers?.summary?.totalOutstandingBalance)} | Period Purchased: {fmtCurrency(suppliers?.summary?.periodPurchased)} | Period Paid: {fmtCurrency(suppliers?.summary?.periodPaid)}</h4>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>Supplier</th><th>Code</th><th style={{ textAlign: 'right' }}>Purchased</th><th style={{ textAlign: 'right' }}>Paid</th><th style={{ textAlign: 'right' }}>Outstanding</th></tr></thead>
            <tbody>
              {(suppliers?.suppliers || []).map((sup) => (
                <tr key={sup.id}><td><strong>{sup.name}</strong></td><td>{sup.code || '—'}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(sup.total_purchased)}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(sup.total_paid)}</td><td style={{ textAlign: 'right', fontWeight: 700 }}>{fmtCurrency(sup.outstanding_balance)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 10: Cash Movements */}
      {tab === 'cash' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <h4 style={{ marginTop: 0 }}>Cash Movement &amp; Shift Reconciliation (Separate from P&amp;L)</h4>
          <p>Receipts: Cash {fmtCurrency(cashMov?.summary?.cashReceipts)} | UPI {fmtCurrency(cashMov?.summary?.upiReceipts)} | Card {fmtCurrency(cashMov?.summary?.cardReceipts)} | Outflows: Expenses {fmtCurrency(cashMov?.summary?.expensePayments)} | Suppliers {fmtCurrency(cashMov?.summary?.supplierPayments)} | Refunds {fmtCurrency(cashMov?.summary?.refundPayments)} | Net: <strong>{fmtCurrency(cashMov?.summary?.netRecordedCashMovements)}</strong></p>
          <p style={{ fontSize: '0.8rem', color: '#6b7280' }}>{cashMov?.disclaimer || cf.note}</p>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead><tr><th>Cashier</th><th>Status</th><th style={{ textAlign: 'right' }}>Float</th><th style={{ textAlign: 'right' }}>Expected</th><th style={{ textAlign: 'right' }}>Actual</th><th style={{ textAlign: 'right' }}>Variance</th></tr></thead>
            <tbody>
              {(cashMov?.shifts || []).map((sh) => (
                <tr key={sh.id}><td>{sh.cashier_name || 'Cashier'}</td><td>{sh.status}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(sh.opening_float)}</td><td style={{ textAlign: 'right' }}>{sh.expected_cash !== null ? fmtCurrency(sh.expected_cash) : 'Open'}</td><td style={{ textAlign: 'right' }}>{sh.actual_cash !== null ? fmtCurrency(sh.actual_cash) : '—'}</td><td style={{ textAlign: 'right' }}>{sh.variance !== null ? fmtCurrency(sh.variance) : '—'}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 11: Loyalty Performance */}
      {tab === 'loyalty' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          <h4 style={{ marginTop: 0 }}>Loyalty &amp; CRM Financial Performance</h4>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px' }}>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Rewards Redeemed</div><div className="saas-kpi-value">{loyalty?.summary?.rewardsRedeemedCount || 0}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Reward Fulfillment COGS</div><div className="saas-kpi-value">{fmtCurrency(loyalty?.summary?.rewardFulfillmentCogs)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Loyalty Discounts</div><div className="saas-kpi-value">{fmtCurrency(loyalty?.summary?.loyaltyDiscountsTotal)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Participating Revenue</div><div className="saas-kpi-value">{fmtCurrency(loyalty?.summary?.participatingCustomerRevenue)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">Repeat Customer Sales</div><div className="saas-kpi-value">{fmtCurrency(loyalty?.summary?.repeatCustomerSales)}</div></div>
            <div className="saas-kpi-card"><div className="saas-kpi-label">New Customer Sales</div><div className="saas-kpi-value">{fmtCurrency(loyalty?.summary?.newCustomerSales)}</div></div>
          </div>
          <p style={{ fontSize: '0.8rem', color: '#6b7280', marginTop: '10px' }}>{loyalty?.disclaimer}</p>
        </div>
      )}

      {/* Drill-down Modal */}
      {drilldown && (
        <Modal isOpen={Boolean(drilldown)} onClose={() => setDrilldown(null)} title={`Product Sales Drill-Down — ${drilldown.productName}`}>
          <div style={{ maxHeight: '380px', overflowY: 'auto' }}>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead><tr><th>Invoice #</th><th>Source</th><th>Qty</th><th style={{ textAlign: 'right' }}>Net Sales</th><th style={{ textAlign: 'right' }}>COGS</th><th>Ver</th></tr></thead>
              <tbody>
                {drilldown.sales.map((row) => (
                  <tr key={row.invoice_item_id}>
                    <td>{row.invoice_number}</td>
                    <td>{row.order_type}{row.is_loyalty_reward ? ' (Reward)' : ''}</td>
                    <td>{row.quantity}</td>
                    <td style={{ textAlign: 'right' }}>{fmtCurrency(row.net_sales)}</td>
                    <td style={{ textAlign: 'right' }}>{row.total_cogs !== null ? fmtCurrency(row.total_cogs) : 'N/A'}</td>
                    <td>{row.recipe_version || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}

      {/* PDF Preview Modal */}
      {pdfPreviewUrl && (
        <Modal isOpen={Boolean(pdfPreviewUrl)} onClose={() => { URL.revokeObjectURL(pdfPreviewUrl); setPdfPreviewUrl(null); }} title="Financial Report PDF Preview">
          <iframe src={pdfPreviewUrl} title="Financial PDF Preview" style={{ width: '100%', height: '480px', border: 'none' }} />
        </Modal>
      )}
    </div>
  );
}
