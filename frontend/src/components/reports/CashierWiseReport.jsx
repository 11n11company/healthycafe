import React, { useState, useEffect, useCallback } from 'react';
import { jsPDF } from 'jspdf';
import { Download, FileSpreadsheet, Printer, ArrowUpDown, Eye } from 'lucide-react';
import { Button } from '../common/Button';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Modal } from '../common/Modal';
import { SearchBar, TableScrollContainer, EmptyState } from '../common/PagePrimitives';
import { ReceiptModal } from '../pos/ReceiptModal';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';

function formatMoney(val) {
  return `₹${Number(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function CashierWiseReport({ company = null }) {
  const { company: authCompany } = useAuth();
  const activeCompany = company || authCompany;

  const [preset, setPreset] = useState('today');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState('netSales');
  const [sortDir, setSortDir] = useState('desc');

  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState({
    totalCashiers: 0,
    totalInvoices: 0,
    grossSales: '0.00',
    refundAmount: '0.00',
    netSales: '0.00',
    averageInvoiceValue: '0.00'
  });
  const [period, setPeriod] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Cashier Detail Drawer/Modal
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState(null);
  const [selectedInvoiceForReceipt, setSelectedInvoiceForReceipt] = useState(null);

  const loadCashierReport = useCallback(async () => {
    if (preset === 'custom' && (!startDate || !endDate)) return;
    setLoading(true);
    setError(null);
    try {
      const params = {
        preset,
        search: search.trim() || undefined,
        sortBy,
        sortDir
      };
      if (preset === 'custom') {
        params.startDate = startDate;
        params.endDate = endDate;
      }
      const res = await api.reports.getCashierWise(params);
      setRows(res?.data || []);
      setSummary(res?.summary || {
        totalCashiers: (res?.data || []).length,
        totalInvoices: 0,
        grossSales: '0.00',
        refundAmount: '0.00',
        netSales: '0.00',
        averageInvoiceValue: '0.00'
      });
      setPeriod(res?.period || null);
    } catch (err) {
      setError(err.message || 'Failed to load cashier-wise sales report.');
    } finally {
      setLoading(false);
    }
  }, [preset, startDate, endDate, search, sortBy, sortDir]);

  useEffect(() => {
    loadCashierReport();
  }, [loadCashierReport]);

  const handleSort = (field) => {
    if (sortBy === field) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(field);
      setSortDir('desc');
    }
  };

  const handleOpenCashierDetail = async (cashier) => {
    setDetailOpen(true);
    setDetailLoading(true);
    setDetailData(null);
    try {
      const params = { preset };
      if (preset === 'custom') {
        params.startDate = startDate;
        params.endDate = endDate;
      }
      const res = await api.reports.getCashierWiseDetail(cashier.cashierId, params);
      setDetailData(res?.data || null);
    } catch (err) {
      setError(err.message || 'Failed to load cashier invoice details.');
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleOpenInvoiceReceipt = async (inv) => {
    try {
      const res = await api.billing.getInvoice(inv.id);
      setSelectedInvoiceForReceipt(res?.data || res);
    } catch (err) {
      alert(err.message || 'Failed to load invoice receipt');
    }
  };

  const handleExportCsv = () => {
    const headers = [
      'Cashier Name',
      'Username',
      'Invoice Count',
      'Gross Sales',
      'Refund Amount',
      'Net Sales',
      'Cash Collection',
      'UPI Collection',
      'Card Collection',
      'Other Payments',
      'Average Bill Value'
    ];
    const escapeCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csvLines = [
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => [
        r.cashierName,
        r.username ? `@${r.username}` : '',
        r.invoiceCount,
        r.grossSales,
        r.refundAmount,
        r.netSales,
        r.cashCollection,
        r.upiCollection,
        r.cardCollection,
        r.otherPayments,
        r.averageInvoiceValue
      ].map(escapeCsv).join(','))
    ];
    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `HealthyCafe_Cashier_Sales_${preset}_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportPdf = () => {
    const doc = new jsPDF('l', 'mm', 'a4');
    const pageW = doc.internal.pageSize.getWidth();
    let y = 14;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.text((activeCompany?.trade_name || activeCompany?.legal_name || 'HealthyCafe').toUpperCase(), 14, y);
    y += 6;
    doc.setFontSize(10.5);
    doc.setTextColor(6, 63, 46);
    doc.text(`CASHIER-WISE SALES & REVENUE REPORT — ${period?.label || preset.toUpperCase()}`, 14, y);
    y += 6;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(
      `Cashiers: ${summary.totalCashiers} | Invoices: ${summary.totalInvoices} | Gross: Rs.${summary.grossSales} | Refunds: Rs.${summary.refundAmount} | Net: Rs.${summary.netSales} | Avg Bill: Rs.${summary.averageInvoiceValue}`,
      14,
      y
    );
    y += 6;

    doc.setFillColor(241, 245, 249);
    doc.rect(14, y, pageW - 28, 6, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(15, 23, 42);
    const cols = [16, 56, 86, 104, 128, 152, 176, 200, 224, 248, 270];
    const labels = ['Cashier', 'User', 'Bills', 'Gross', 'Refund', 'Net', 'Cash', 'UPI', 'Card', 'Other', 'Avg'];
    labels.forEach((lbl, idx) => doc.text(lbl, cols[idx], y + 4));
    y += 7;

    doc.setFont('helvetica', 'normal');
    rows.forEach((r) => {
      if (y > 192) {
        doc.addPage();
        y = 14;
      }
      const vals = [
        String(r.cashierName || '').slice(0, 20),
        String(r.username || '').slice(0, 14),
        String(r.invoiceCount),
        r.grossSales,
        r.refundAmount,
        r.netSales,
        r.cashCollection,
        r.upiCollection,
        r.cardCollection,
        r.otherPayments,
        r.averageInvoiceValue
      ];
      vals.forEach((val, idx) => doc.text(val, cols[idx], y + 3.5));
      doc.setDrawColor(226, 232, 240);
      doc.line(14, y + 5, pageW - 14, y + 5);
      y += 6;
    });

    doc.save(`HealthyCafe_Cashier_Sales_${preset}_${new Date().toISOString().slice(0, 10)}.pdf`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Filter & Export Toolbar */}
      <div className="reports-toolbar">
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', flex: 1 }}>
          <SearchBar
            value={search}
            onChange={setSearch}
            onClear={() => setSearch('')}
            placeholder="Search by cashier name or username..."
          />

          <select
            className="form-control"
            value={preset}
            onChange={(e) => setPreset(e.target.value)}
            aria-label="Select date filter"
            style={{ width: '190px', minHeight: '38px', height: '38px' }}
          >
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
            <option value="this_week">This Week</option>
            <option value="this_month">This Month</option>
            <option value="this_financial_year">This Financial Year</option>
            <option value="custom">Custom Date Range</option>
          </select>

          {preset === 'custom' && (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="date"
                className="form-control"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                aria-label="Start date"
                style={{ width: '150px', height: '38px' }}
              />
              <span className="text-xs text-muted">to</span>
              <input
                type="date"
                className="form-control"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                aria-label="End date"
                style={{ width: '150px', height: '38px' }}
              />
            </div>
          )}
        </div>

        <div className="reports-actions-group">
          <Button variant="outline" size="sm" onClick={handleExportCsv} disabled={rows.length === 0}>
            <FileSpreadsheet className="ui-icon" aria-hidden="true" />
            <span>Export CSV</span>
          </Button>
          <Button variant="primary" size="sm" onClick={handleExportPdf} disabled={rows.length === 0}>
            <Download className="ui-icon" aria-hidden="true" />
            <span>Export PDF</span>
          </Button>
          <Button variant="outline" size="sm" onClick={() => window.print()}>
            <Printer className="ui-icon" aria-hidden="true" />
            <span>Print Report</span>
          </Button>
        </div>
      </div>

      {error && <Alert type="error" message={error} />}

      {/* Summary Cards */}
      <div className="stat-card-row" style={{ marginBottom: 0 }}>
        <div className="stat-card">
          <span className="stat-card-title">Total Cashiers</span>
          <span className="stat-card-val mono">{summary.totalCashiers}</span>
          <span className="stat-card-sub">{period?.label || 'Selected period'}</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Total Invoices</span>
          <span className="stat-card-val mono">{summary.totalInvoices}</span>
          <span className="stat-card-sub">Settled bills</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Gross Sales</span>
          <span className="stat-card-val mono">{formatMoney(summary.grossSales)}</span>
          <span className="stat-card-sub">Before refunds</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Refund Amount</span>
          <span className="stat-card-val mono" style={{ color: 'var(--color-danger)' }}>
            {formatMoney(summary.refundAmount)}
          </span>
          <span className="stat-card-sub">Completed refunds</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Net Sales</span>
          <span className="stat-card-val mono" style={{ color: 'var(--color-primary)' }}>
            {formatMoney(summary.netSales)}
          </span>
          <span className="stat-card-sub">Gross less refunds</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Average Invoice Value</span>
          <span className="stat-card-val mono">{formatMoney(summary.averageInvoiceValue)}</span>
          <span className="stat-card-sub">Per settled bill</span>
        </div>
      </div>

      {/* Cashier-wise Report Table */}
      <div className="admin-table-card">
        <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
          <h3 className="ui-card-title" style={{ margin: 0 }}>Cashier-wise Sales Breakdown</h3>
          <span className="text-xs text-muted">Click any cashier row to inspect individual invoices</span>
        </div>
        <TableScrollContainer>
          <table className="admin-table">
            <thead>
              <tr>
                <th>Cashier Name</th>
                <th>Username</th>
                <th className="text-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('invoiceCount')}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    Invoice Count <ArrowUpDown size={13} />
                  </span>
                </th>
                <th className="text-right">Gross Sales</th>
                <th className="text-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('refundAmount')}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    Refund Amount <ArrowUpDown size={13} />
                  </span>
                </th>
                <th className="text-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('netSales')}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    Net Sales <ArrowUpDown size={13} />
                  </span>
                </th>
                <th className="text-right">Cash Collection</th>
                <th className="text-right">UPI Collection</th>
                <th className="text-right">Card Collection</th>
                <th className="text-right">Other Payments</th>
                <th className="text-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('averageInvoiceValue')}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    Average Bill Value <ArrowUpDown size={13} />
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan="11" style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>
                    Loading cashier performance...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan="11" style={{ padding: '16px' }}>
                    <EmptyState
                      title="No Cashier Sales Found"
                      description="No settled invoices match the selected date range or search query."
                    />
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr
                    key={r.cashierId}
                    onClick={() => handleOpenCashierDetail(r)}
                    style={{ cursor: 'pointer' }}
                    title="View individual invoices for this cashier"
                  >
                    <td className="font-bold">{r.cashierName}</td>
                    <td className="mono text-xs text-muted">{r.username ? `@${r.username}` : '—'}</td>
                    <td className="text-right mono font-bold">{r.invoiceCount}</td>
                    <td className="text-right mono">{formatMoney(r.grossSales)}</td>
                    <td className="text-right mono" style={{ color: Number(r.refundAmount) > 0 ? 'var(--color-danger)' : undefined }}>
                      {formatMoney(r.refundAmount)}
                    </td>
                    <td className="text-right mono font-bold" style={{ color: 'var(--color-primary)' }}>
                      {formatMoney(r.netSales)}
                    </td>
                    <td className="text-right mono">{formatMoney(r.cashCollection)}</td>
                    <td className="text-right mono">{formatMoney(r.upiCollection)}</td>
                    <td className="text-right mono">{formatMoney(r.cardCollection)}</td>
                    <td className="text-right mono">{formatMoney(r.otherPayments)}</td>
                    <td className="text-right mono font-bold">{formatMoney(r.averageInvoiceValue)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* Cashier Detail Modal */}
      {detailOpen && (
        <Modal
          isOpen={detailOpen}
          onClose={() => setDetailOpen(false)}
          title={detailData?.cashier ? `Cashier Detail: ${detailData.cashier.cashierName}` : 'Cashier Detail'}
          subtitle={detailData?.period?.label || ''}
          maxWidth="920px"
          footer={
            <Button variant="outline" onClick={() => setDetailOpen(false)}>
              Close
            </Button>
          }
        >
          {detailLoading ? (
            <div style={{ padding: '24px', textAlign: 'center', color: 'var(--color-text-muted)' }}>
              Loading cashier invoices...
            </div>
          ) : !detailData || detailData.invoices.length === 0 ? (
            <EmptyState
              title="No Invoices"
              description="No invoices recorded for this cashier in the selected period."
            />
          ) : (
            <TableScrollContainer>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Invoice #</th>
                    <th>Date &amp; Time</th>
                    <th>Order Type</th>
                    <th>Payment Mode</th>
                    <th className="text-right">Invoice Amount</th>
                    <th className="text-right">Refund Details</th>
                    <th>Status</th>
                    <th className="text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {detailData.invoices.map((inv) => (
                    <tr key={inv.id}>
                      <td className="mono font-bold">{inv.invoiceNumber}</td>
                      <td className="text-xs text-secondary">
                        {new Date(inv.createdAt).toLocaleString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: true
                        })}
                      </td>
                      <td>
                        <span className="ui-badge ui-badge--ghost">
                          {inv.orderType === 'DINE_IN'
                            ? `Dine-in${inv.tableNumber ? ` (${inv.tableNumber})` : ''}`
                            : `Parcel${inv.parcelOrderNumber ? ` (${inv.parcelOrderNumber})` : ''}`}
                        </span>
                      </td>
                      <td className="text-xs font-semibold">{inv.paymentMode}</td>
                      <td className="text-right mono font-bold">{formatMoney(inv.grandTotal)}</td>
                      <td className="text-right text-xs">
                        {Number(inv.refundAmount) > 0 ? (
                          <span style={{ color: 'var(--color-danger)', fontWeight: 600 }}>
                            -{formatMoney(inv.refundAmount)}
                            {inv.refundDetails?.[0]?.reason ? ` (${inv.refundDetails[0].reason})` : ''}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <Badge status={inv.paymentStatus} />
                      </td>
                      <td className="text-right">
                        <Button variant="outline" size="sm" onClick={() => handleOpenInvoiceReceipt(inv)}>
                          <Eye className="ui-icon" aria-hidden="true" />
                          <span>Open</span>
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          )}
        </Modal>
      )}

      {selectedInvoiceForReceipt && (
        <ReceiptModal
          isOpen={!!selectedInvoiceForReceipt}
          onClose={() => setSelectedInvoiceForReceipt(null)}
          invoice={selectedInvoiceForReceipt}
          company={activeCompany}
        />
      )}
    </div>
  );
}
