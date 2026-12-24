import React from 'react';
import {
  formatINR,
  formatInt,
  safeText
} from '../../utils/reportFormatters';

/**
 * Clean Minimal Header displayed at the top of every Report view and Print Preview.
 */
export function ReportDocumentHeader({ companyMeta, reportTitle, periodDisplay, outletMeta }) {
  const outletText =
    outletMeta?.isConsolidated && outletMeta?.outletNamesText && outletMeta.outletNamesText !== 'All Outlets'
      ? `Consolidated (${outletMeta.outletNamesText})`
      : outletMeta?.outletLabel || 'All Outlets';

  return (
    <header className="rpt-doc-header">
      <div className="rpt-doc-brand-row">
        <div className="rpt-doc-identity">
          {companyMeta?.logoUrl ? (
            <img
              src={companyMeta.logoUrl}
              alt={companyMeta.businessName}
              className="rpt-doc-logo"
              onError={(e) => {
                e.currentTarget.style.display = 'none';
              }}
            />
          ) : null}
          <div>
            <div className="rpt-doc-business-name">{companyMeta?.businessName || 'HealthyCafe'}</div>
            {(companyMeta?.gstin || companyMeta?.phone) && (
              <div className="rpt-doc-submeta">
                {companyMeta.gstin ? `GSTIN: ${companyMeta.gstin}` : ''}
                {companyMeta.gstin && companyMeta.phone ? '  •  ' : ''}
                {companyMeta.phone || ''}
              </div>
            )}
          </div>
        </div>

        <div className="rpt-doc-period-meta">
          <div>
            <span className="rpt-meta-label">Period:</span>{' '}
            <strong className="rpt-meta-val">{periodDisplay}</strong>
          </div>
          <div>
            <span className="rpt-meta-label">Outlet:</span>{' '}
            <strong className="rpt-meta-val">{outletText}</strong>
          </div>
        </div>
      </div>

      <h2 className="rpt-doc-title">{reportTitle}</h2>
    </header>
  );
}

/**
 * 2x2 Essential Business Overview Grid.
 * Makes the first metric (Total Sales) most prominent.
 */
export function BusinessOverviewGrid({ title = 'Business Overview', cards = [] }) {
  return (
    <section className="rpt-section" aria-label={title}>
      <h3 className="rpt-section-title">{title}</h3>
      <div className="rpt-kpi-grid">
        {cards.map((card, idx) => (
          <div
            key={card.key || idx}
            className={`rpt-kpi-card${card.featured ? ' rpt-kpi-card--featured' : ''}`}
          >
            <div className="rpt-kpi-label">{card.label}</div>
            <div className={`rpt-kpi-value${card.featured ? ' rpt-kpi-value--featured' : ''}`}>
              {card.value}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * Clean factual banner for empty reporting periods or missing payment records.
 */
export function ReportNotice({ message, tone = 'neutral' }) {
  if (!message) return null;
  return (
    <div className={`rpt-notice rpt-notice--${tone}`} role="status">
      {message}
    </div>
  );
}

/**
 * Generic ledger table card with responsive scroll and right-aligned tabular figures.
 */
export function ReportLedgerCard({ title, rightHint = '', children }) {
  return (
    <section className="rpt-section" aria-label={title}>
      <div className="rpt-section-head">
        <h3 className="rpt-section-title">{title}</h3>
        {rightHint ? <span className="rpt-section-hint">{rightHint}</span> : null}
      </div>
      <div className="rpt-table-wrap">{children}</div>
    </section>
  );
}

/**
 * Outlet Sales (shown ONLY on consolidated reports).
 */
export function OutletSalesSection({ brands = [] }) {
  if (!Array.isArray(brands) || brands.length === 0) return null;

  let totalBills = 0;
  let totalSalesPaise = 0;
  for (const b of brands) {
    totalBills += Number(b.invoiceCount || 0);
    totalSalesPaise += Math.round((Number(b.netSales || 0) || 0) * 100);
  }

  return (
    <ReportLedgerCard title="Outlet Sales">
      <table className="rpt-table">
        <thead>
          <tr>
            <th>Outlet Name</th>
            <th className="rpt-num">Total Bills</th>
            <th className="rpt-num">Total Sales</th>
          </tr>
        </thead>
        <tbody>
          {brands.map((b, idx) => (
            <tr key={b.brandId || b.id || idx}>
              <td className="rpt-cell-strong">{safeText(b.brandName || b.name, 'Outlet')}</td>
              <td className="rpt-num">{formatInt(b.invoiceCount || 0)}</td>
              <td className="rpt-num rpt-cell-strong">{formatINR(b.netSales || '0.00')}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>Total</td>
            <td className="rpt-num">{formatInt(totalBills)}</td>
            <td className="rpt-num">{formatINR((totalSalesPaise / 100).toFixed(2))}</td>
          </tr>
        </tfoot>
      </table>
    </ReportLedgerCard>
  );
}

/**
 * Order Summary (Order Type | Bills | Sales).
 */
export function OrderSummarySection({ orderTypeBreakdown }) {
  const ch = orderTypeBreakdown || {};
  const channels =
    Array.isArray(ch.channels) && ch.channels.length > 0
      ? ch.channels
      : [
          { key: 'DINE_IN', label: 'Dine-in', bills: ch.dineIn?.invoiceCount || 0, sales: ch.dineIn?.netSales || '0.00' },
          { key: 'PARCEL_TAKEAWAY', label: 'Parcel / Takeaway', bills: ch.parcel?.invoiceCount || 0, sales: ch.parcel?.netSales || '0.00' }
        ];

  let totalBills = 0;
  let totalPaise = 0;
  for (const row of channels) {
    totalBills += Number(row.bills ?? row.invoiceCount ?? 0);
    totalPaise += Math.round((Number(row.sales ?? row.netSales ?? 0) || 0) * 100);
  }

  return (
    <ReportLedgerCard title="Order Summary">
      <table className="rpt-table">
        <thead>
          <tr>
            <th>Order Type</th>
            <th className="rpt-num">Bills</th>
            <th className="rpt-num">Sales</th>
          </tr>
        </thead>
        <tbody>
          {channels.map((row) => (
            <tr key={row.key || row.label}>
              <td>{safeText(row.label, 'Other')}</td>
              <td className="rpt-num">{formatInt(row.bills ?? row.invoiceCount ?? 0)}</td>
              <td className="rpt-num rpt-cell-strong">{formatINR(row.sales ?? row.netSales ?? '0.00')}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>Total</td>
            <td className="rpt-num">{formatInt(totalBills)}</td>
            <td className="rpt-num">{formatINR((totalPaise / 100).toFixed(2))}</td>
          </tr>
        </tfoot>
      </table>
    </ReportLedgerCard>
  );
}

/**
 * Payment Summary (reconciled Cash / UPI / Card / Other / Outstanding / Refunds + missing record warning).
 */
export function PaymentSummarySection({ payments, refunds }) {
  const p = payments || {};
  const byM = p.byMethod || {};
  const byDet = p.byMethodDetails || {};
  const outstandingNum = Number(p.outstandingAmount || 0) || 0;
  const refundNum = Number(p.refundsAmount ?? refunds?.totalAmount ?? 0) || 0;

  if (p.paymentDataStatus === 'MISSING_RECORDS') {
    return (
      <section className="rpt-section" aria-label="Payment Summary">
        <div className="rpt-section-head">
          <h3 className="rpt-section-title">Payment Summary</h3>
        </div>
        <ReportNotice
          tone="warning"
          message={
            p.statusMessage ||
            'Payment collection records are unavailable for billed invoices in this reporting period.'
          }
        />
      </section>
    );
  }

  const rows = [
    { key: 'CASH', label: 'Cash', count: byDet.CASH?.count ?? 0, amount: byM.CASH ?? '0.00' },
    { key: 'UPI', label: 'UPI', count: byDet.UPI?.count ?? 0, amount: byM.UPI ?? '0.00' },
    { key: 'CARD', label: 'Card', count: byDet.CARD?.count ?? 0, amount: byM.CARD ?? '0.00' }
  ];
  if ((Number(byM.OTHER || 0) || 0) > 0 || (byDet.OTHER?.count ?? 0) > 0) {
    rows.push({ key: 'OTHER', label: 'Other', count: byDet.OTHER?.count ?? 0, amount: byM.OTHER ?? '0.00' });
  }

  return (
    <section className="rpt-section" aria-label="Payment Summary">
      <div className="rpt-section-head">
        <h3 className="rpt-section-title">Payment Summary</h3>
      </div>
      {p.paymentDataStatus === 'PARTIAL_RECORDS' && p.statusMessage ? (
        <ReportNotice tone="warning" message={p.statusMessage} />
      ) : null}
      <div className="rpt-table-wrap">
        <table className="rpt-table">
          <thead>
            <tr>
              <th>Payment Method</th>
              <th className="rpt-num">Transactions</th>
              <th className="rpt-num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.label}</td>
                <td className="rpt-num">{formatInt(r.count)}</td>
                <td className="rpt-num rpt-cell-strong">{formatINR(r.amount)}</td>
              </tr>
            ))}
            {outstandingNum > 0 && (
              <tr>
                <td>Outstanding Amount</td>
                <td className="rpt-num">{formatInt(p.outstandingInvoiceCount || 0)}</td>
                <td className="rpt-num rpt-cell-strong">{formatINR(p.outstandingAmount)}</td>
              </tr>
            )}
            {refundNum > 0 && (
              <tr>
                <td>Refunds</td>
                <td className="rpt-num">{formatInt(p.refundCount ?? refunds?.totalCount ?? 0)}</td>
                <td className="rpt-num rpt-cell-danger">-{formatINR(refundNum)}</td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <td>Total Collected</td>
              <td className="rpt-num">{formatInt(p.totalSuccessfulCount ?? p.totalTransactions ?? 0)}</td>
              <td className="rpt-num">{formatINR(p.totalSuccessfulAmount ?? p.totalCollected ?? '0.00')}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

/**
 * GST Summary (Taxable, CGST, SGST, optional IGST/Cess, Total GST, Total Sales Including GST).
 */
export function GstSummarySection({ summary }) {
  const s = summary || {};
  const igstNum = Number(s.igst || 0) || 0;
  const cessNum = Number(s.cess || 0) || 0;

  return (
    <ReportLedgerCard title="GST Summary">
      <table className="rpt-table">
        <thead>
          <tr>
            <th>Tax Component</th>
            <th className="rpt-num">Amount</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Taxable Amount</td>
            <td className="rpt-num">{formatINR(s.taxableAmount || '0.00')}</td>
          </tr>
          <tr>
            <td>CGST</td>
            <td className="rpt-num">{formatINR(s.cgst || '0.00')}</td>
          </tr>
          <tr>
            <td>SGST</td>
            <td className="rpt-num">{formatINR(s.sgst || '0.00')}</td>
          </tr>
          {igstNum > 0 && (
            <tr>
              <td>IGST</td>
              <td className="rpt-num">{formatINR(s.igst)}</td>
            </tr>
          )}
          {cessNum > 0 && (
            <tr>
              <td>Cess</td>
              <td className="rpt-num">{formatINR(s.cess)}</td>
            </tr>
          )}
          <tr>
            <td className="rpt-cell-strong">Total GST</td>
            <td className="rpt-num rpt-cell-strong">{formatINR(s.totalTax || '0.00')}</td>
          </tr>
        </tbody>
        <tfoot>
          <tr>
            <td>Total Sales Including GST</td>
            <td className="rpt-num">{formatINR(s.netSales || '0.00')}</td>
          </tr>
        </tfoot>
      </table>
    </ReportLedgerCard>
  );
}

/**
 * Top Selling Products (max 5 rows for general summary, NO item codes or serial numbers).
 */
export function TopSellingProductsSection({ products = [], limit = 5 }) {
  const top = [...(Array.isArray(products) ? products : [])]
    .sort((a, b) => Number(b.quantitySold ?? b.totalQuantity ?? 0) - Number(a.quantitySold ?? a.totalQuantity ?? 0))
    .slice(0, limit);

  return (
    <ReportLedgerCard title="Top Selling Products" rightHint={top.length > 0 ? `Top ${top.length}` : ''}>
      {top.length === 0 ? (
        <div className="rpt-empty-cell">No product sales recorded in this reporting period.</div>
      ) : (
        <table className="rpt-table">
          <thead>
            <tr>
              <th>Product Name</th>
              <th className="rpt-num">Quantity Sold</th>
              <th className="rpt-num">Sales Amount</th>
            </tr>
          </thead>
          <tbody>
            {top.map((item, idx) => (
              <tr key={item.productId || `${item.productName || item.name}-${idx}`}>
                <td className="rpt-cell-strong">
                  {safeText(item.productName ?? item.name, 'Unnamed Item')}
                </td>
                <td className="rpt-num">{formatInt(item.quantitySold ?? item.totalQuantity ?? 0)}</td>
                <td className="rpt-num rpt-cell-strong">
                  {formatINR(item.salesAmount ?? item.totalRevenue ?? item.totalSales ?? '0.00')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </ReportLedgerCard>
  );
}

/**
 * Expense Summary by Category for the selected reporting period.
 */
export function ExpenseSummarySection({ expenses }) {
  const exp = expenses || {};
  const byCat = Array.isArray(exp.byCategory) ? exp.byCategory : [];
  const totalAmt = Number(exp.totalAmount || 0);
  const count = Number(exp.count || 0);

  return (
    <ReportLedgerCard title="Expense Summary" rightHint={`${formatInt(count)} entries`}>
      {byCat.length === 0 ? (
        <div className="rpt-empty-cell">No expenses recorded in this reporting period.</div>
      ) : (
        <table className="rpt-table">
          <thead>
            <tr>
              <th>Expense Type</th>
              <th className="rpt-num">Entries</th>
              <th className="rpt-num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {byCat.map((cat, idx) => (
              <tr key={cat.categoryId || idx}>
                <td className="rpt-cell-strong">{safeText(cat.categoryName, 'Other')}</td>
                <td className="rpt-num">{formatInt(cat.count || 0)}</td>
                <td className="rpt-num rpt-cell-strong">{formatINR(cat.totalAmount || '0.00')}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Total Expenses</td>
              <td className="rpt-num">{formatInt(count)}</td>
              <td className="rpt-num">{formatINR(totalAmt.toFixed(2))}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </ReportLedgerCard>
  );
}
