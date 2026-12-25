import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api, generateUUID } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';
import { Wallet, PlusCircle, Clock, CheckCircle2, Receipt, CreditCard, RefreshCw } from 'lucide-react';

const fmtCurrency = (v) =>
  `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const APPROVAL_BADGE = {
  APPROVED: 'ui-badge ui-badge--success',
  AUTO_APPROVED: 'ui-badge ui-badge--success',
  PENDING_APPROVAL: 'ui-badge ui-badge--warning',
  REJECTED: 'ui-badge ui-badge--danger',
  CANCELLED: 'ui-badge ui-badge--neutral',
  DRAFT: 'ui-badge ui-badge--neutral'
};

const PAYMENT_BADGE = {
  PAID: 'ui-badge ui-badge--success',
  PARTIALLY_PAID: 'ui-badge ui-badge--warning',
  UNPAID: 'ui-badge ui-badge--neutral'
};

const PAYMENT_MODE_MAP = {
  POS_CASH_DRAWER: { paymentMethod: 'CASH', paymentSource: 'POS_CASH_DRAWER' },
  PETTY_CASH: { paymentMethod: 'CASH', paymentSource: 'PETTY_CASH' },
  OWNER_CASH: { paymentMethod: 'CASH', paymentSource: 'OWNER_CASH' },
  UPI: { paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK' },
  BANK_TRANSFER: { paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' },
  CARD: { paymentMethod: 'CARD', paymentSource: 'BUSINESS_BANK' }
};

const PAYMENT_MODES = [
  { value: 'POS_CASH_DRAWER', label: 'Cash (Active Cashier Drawer)' },
  { value: 'PETTY_CASH', label: 'Cash (Petty Cash)' },
  { value: 'OWNER_CASH', label: 'Cash (Owner Cash — Not Drawer)' },
  { value: 'UPI', label: 'UPI (Business Bank)' },
  { value: 'BANK_TRANSFER', label: 'Bank Transfer (Business Bank)' },
  { value: 'CARD', label: 'Card (Business Bank)' }
];

export function CashierExpenses() {
  const [subTab, setSubTab] = useState('record');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [categories, setCategories] = useState([]);
  const [dashboard, setDashboard] = useState(null);
  const [shiftSummary, setShiftSummary] = useState(null);

  const [form, setForm] = useState({
    categoryId: '',
    subcategoryId: '',
    title: '',
    amount: '',
    expenseDate: new Date().toISOString().slice(0, 10),
    vendorName: '',
    invoiceReference: '',
    paymentMode: 'POS_CASH_DRAWER',
    payNow: true,
    paidAmount: '',
    notes: '',
    attachmentFile: null
  });
  const [submitting, setSubmitting] = useState(false);

  const [paymentExpense, setPaymentExpense] = useState(null);
  const [paymentForm, setPaymentForm] = useState({
    amount: '',
    paymentMode: 'POS_CASH_DRAWER',
    referenceNumber: '',
    notes: ''
  });
  const [paying, setPaying] = useState(false);

  const hasLoadedRef = useRef(false);
  const reqSeqRef = useRef(0);

  const loadData = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++reqSeqRef.current;
    if (!silent && !hasLoadedRef.current) setLoading(true);
    if (!silent) setError(null);
    try {
      const [catRes, dashRes, shiftRes] = await Promise.all([
        api.expenses.listCategories(),
        api.expenses.getDashboard({ preset: 'month' }),
        api.billing.getCashierSummary().catch(() => null)
      ]);
      if (reqId !== reqSeqRef.current) return;
      hasLoadedRef.current = true;
      const cats = catRes?.data || [];
      setCategories(cats);
      setDashboard(dashRes?.data || dashRes);
      setShiftSummary(shiftRes?.data || shiftRes || null);
      const topCats = cats.filter((c) => !c.parent_id);
      setForm((prev) => ({
        ...prev,
        categoryId: prev.categoryId || topCats[0]?.id || cats[0]?.id || ''
      }));
    } catch (err) {
      if (reqId !== reqSeqRef.current) return;
      setError(err?.message || 'Failed to load cashier expenses.');
    } finally {
      if (reqId === reqSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    const unsub = subscribeStaffRealtime({
      domains: ['expense', 'invoice'],
      onEvent: (_eventName, ev) => {
        if (!ev) return;
        const t = String(ev.type || '').toUpperCase();
        if (ev.domain === 'expense' || t.startsWith('EXPENSE') || t.startsWith('CASH_DRAWER') || t.startsWith('PAYMENT')) {
          loadData({ silent: true });
        }
      }
    });
    return () => unsub();
  }, [loadData]);

  const topCategories = categories.filter((c) => !c.parent_id);
  const subCategories = categories.filter((c) => c.parent_id && c.parent_id === form.categoryId);
  const selectedCategory = categories.find((c) => c.id === form.categoryId);
  const selectedSubCategory = categories.find((c) => c.id === form.subcategoryId);
  const receiptRequired = Boolean(selectedCategory?.requires_receipt || selectedSubCategory?.requires_receipt);

  const handleSubmitExpense = async (e) => {
    e.preventDefault();
    if (!form.categoryId || !form.title.trim() || !form.amount) {
      setError('Category, description, and amount are required.');
      return;
    }
    if (receiptRequired && !form.attachmentFile) {
      setError('Receipt attachment is required for the selected expense category.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      let attachmentMeta = {};
      if (form.attachmentFile) {
        const upRes = await api.expenses.uploadTempAttachment(form.attachmentFile);
        const upData = upRes?.data || upRes;
        attachmentMeta = {
          attachmentKey: upData.attachmentKey,
          attachmentName: upData.attachmentName
        };
      }

      const modeCfg = PAYMENT_MODE_MAP[form.paymentMode] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      const amt = Number(form.amount);
      const payAmt = form.payNow
        ? (form.paidAmount ? Number(form.paidAmount) : amt)
        : 0;

      const payload = {
        categoryId: form.categoryId,
        subcategoryId: form.subcategoryId || null,
        description: form.title.trim(),
        amount: amt,
        incurredDate: form.expenseDate || undefined,
        vendorPayee: form.vendorName.trim() || undefined,
        referenceNumber: form.invoiceReference.trim() || undefined,
        notes: form.notes.trim() || undefined,
        ...attachmentMeta,
        paymentAmount: payAmt > 0 ? payAmt : null,
        paymentMethod: modeCfg.paymentMethod,
        paymentSource: modeCfg.paymentSource,
        shiftId: shiftSummary?.shift?.id || null
      };

      const res = await api.expenses.create(payload, generateUUID());
      const created = res?.data || res;

      setNotice(
        created?.approval_status === 'PENDING_APPROVAL'
          ? 'Expense submitted for administrator approval.'
          : 'Expense recorded successfully.'
      );
      setForm((prev) => ({
        ...prev,
        subcategoryId: '',
        title: '',
        amount: '',
        vendorName: '',
        invoiceReference: '',
        paidAmount: '',
        notes: '',
        attachmentFile: null
      }));
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to record expense.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordPayment = async (e) => {
    e.preventDefault();
    if (!paymentExpense) return;
    setPaying(true);
    setError(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[paymentForm.paymentMode] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      await api.expenses.recordPayment(
        paymentExpense.id,
        {
          amount: Number(paymentForm.amount),
          paymentMethod: modeCfg.paymentMethod,
          paymentSource: modeCfg.paymentSource,
          shiftId: shiftSummary?.shift?.id || null,
          referenceNumber: paymentForm.referenceNumber || undefined,
          notes: paymentForm.notes || undefined
        },
        generateUUID()
      );
      setNotice('Payment recorded against expense.');
      setPaymentExpense(null);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to record payment.');
    } finally {
      setPaying(false);
    }
  };

  const expenses = dashboard?.expenses || [];
  const todayStr = new Date().toISOString().slice(0, 10);
  const todaysExpenses = expenses.filter((x) => String(x.incurred_date || '').slice(0, 10) === todayStr);
  const pendingExpenses = expenses.filter((x) => x.approval_status === 'PENDING_APPROVAL');
  const payableExpenses = expenses.filter((x) => x.payment_status !== 'PAID' && !['REJECTED', 'CANCELLED'].includes(x.approval_status));
  const drawerMovements = shiftSummary?.cash_drawer_movements || {};

  const renderExpenseTable = (rows, emptyMsg) => {
    if (rows.length === 0) {
      return <div style={{ padding: '24px', textAlign: 'center', color: 'var(--color-text-muted)' }}>{emptyMsg}</div>;
    }
    return (
      <div style={{ overflowX: 'auto' }}>
        <table className="ui-table" style={{ width: '100%' }}>
          <thead>
            <tr>
              <th>Expense #</th>
              <th>Date</th>
              <th>Category</th>
              <th>Description</th>
              <th style={{ textAlign: 'right' }}>Amount</th>
              <th style={{ textAlign: 'right' }}>Paid</th>
              <th>Approval</th>
              <th>Payment</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((exp) => {
              const bal = Math.max(0, Number(exp.amount) - Number(exp.paid_amount || 0));
              return (
                <tr key={exp.id}>
                  <td><strong>{exp.expense_number}</strong></td>
                  <td>{String(exp.incurred_date || '').slice(0, 10)}</td>
                  <td>
                    {exp.category_name_snapshot}
                    {exp.subcategory_name_snapshot && (
                      <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>{exp.subcategory_name_snapshot}</div>
                    )}
                  </td>
                  <td>
                    {exp.description}
                    {exp.vendor_payee && <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>{exp.vendor_payee}</div>}
                  </td>
                  <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtCurrency(exp.amount)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtCurrency(exp.paid_amount)}</td>
                  <td><span className={APPROVAL_BADGE[exp.approval_status] || 'ui-badge'}>{exp.approval_status}</span></td>
                  <td><span className={PAYMENT_BADGE[exp.payment_status] || 'ui-badge'}>{exp.payment_status}</span></td>
                  <td>
                    {bal > 0 && !['REJECTED', 'CANCELLED'].includes(exp.approval_status) && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setPaymentExpense(exp);
                          setPaymentForm({
                            amount: bal.toFixed(2),
                            paymentMode: 'POS_CASH_DRAWER',
                            referenceNumber: '',
                            notes: ''
                          });
                        }}
                      >
                        Pay {fmtCurrency(bal)}
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div style={{ padding: '16px 20px', maxWidth: '1240px', margin: '0 auto' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: '1.35rem', color: 'var(--color-primary-dark, #174d38)' }}>Cashier Expenses &amp; Drawer</h2>
          <p style={{ margin: '2px 0 0', fontSize: '0.85rem', color: 'var(--color-text-muted)' }}>
            Record permitted outlet expenses, upload receipts, and track active shift cash drawer outflows.
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => loadData()} disabled={loading}>
          <RefreshCw className="ui-icon" size={14} /> Refresh
        </Button>
      </div>

      {error && <Alert type="error" message={error} onClose={() => setError(null)} style={{ marginBottom: '12px' }} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} style={{ marginBottom: '12px' }} />}

      {/* Tablet-friendly tab bar */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '16px' }}>
        {[
          { key: 'record', label: 'Record Expense', icon: PlusCircle },
          { key: 'today', label: `Today (${todaysExpenses.length})`, icon: Receipt },
          { key: 'pending', label: `Pending Approval (${pendingExpenses.length})`, icon: Clock },
          { key: 'history', label: `My History (${expenses.length})`, icon: CheckCircle2 },
          { key: 'payments', label: `Pay / Balance (${payableExpenses.length})`, icon: CreditCard },
          { key: 'drawer', label: 'Cash Drawer Summary', icon: Wallet }
        ].map((t) => {
          const Icon = t.icon;
          const active = subTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setSubTab(t.key)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '10px 14px',
                borderRadius: '8px',
                border: active ? '1px solid #174d38' : '1px solid #d1d5db',
                backgroundColor: active ? '#174d38' : '#ffffff',
                color: active ? '#ffffff' : '#1f2937',
                fontWeight: 600,
                fontSize: '0.88rem',
                cursor: 'pointer'
              }}
            >
              <Icon size={16} />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {subTab === 'record' && (
        <div className="ui-card" style={{ padding: '18px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          <form onSubmit={handleSubmitExpense} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
            <div>
              <label className="ui-label">Category *</label>
              <select
                className="ui-input"
                value={form.categoryId}
                onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value, subcategoryId: '' }))}
                required
              >
                <option value="">Select category...</option>
                {topCategories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}{c.requires_approval ? ' (Approval Req.)' : ''}{c.auto_approve_limit ? ` (Auto <= ₹${c.auto_approve_limit})` : ''}
                  </option>
                ))}
              </select>
            </div>

            {subCategories.length > 0 && (
              <div>
                <label className="ui-label">Subcategory</label>
                <select
                  className="ui-input"
                  value={form.subcategoryId}
                  onChange={(e) => setForm((f) => ({ ...f, subcategoryId: e.target.value }))}
                >
                  <option value="">None</option>
                  {subCategories.map((sc) => (
                    <option key={sc.id} value={sc.id}>{sc.name}</option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="ui-label">Description *</label>
              <input
                type="text"
                className="ui-input"
                placeholder="e.g., LPG cylinder refill"
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                required
              />
            </div>

            <div>
              <label className="ui-label">Amount (₹) *</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                className="ui-input"
                placeholder="0.00"
                value={form.amount}
                onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
                required
              />
            </div>

            <div>
              <label className="ui-label">Expense Date</label>
              <input
                type="date"
                className="ui-input"
                value={form.expenseDate}
                onChange={(e) => setForm((f) => ({ ...f, expenseDate: e.target.value }))}
              />
            </div>

            <div>
              <label className="ui-label">Vendor / Payee</label>
              <input
                type="text"
                className="ui-input"
                placeholder="Vendor or person paid"
                value={form.vendorName}
                onChange={(e) => setForm((f) => ({ ...f, vendorName: e.target.value }))}
              />
            </div>

            <div>
              <label className="ui-label">Reference / Bill #</label>
              <input
                type="text"
                className="ui-input"
                placeholder="Bill or voucher number"
                value={form.invoiceReference}
                onChange={(e) => setForm((f) => ({ ...f, invoiceReference: e.target.value }))}
              />
            </div>

            <div>
              <label className="ui-label">
                Receipt Attachment {receiptRequired ? '(Required *)' : '(Optional)'}
              </label>
              <input
                type="file"
                accept="image/*,application/pdf"
                className="ui-input"
                onChange={(e) => setForm((f) => ({ ...f, attachmentFile: e.target.files?.[0] || null }))}
              />
            </div>

            <div style={{ gridColumn: '1 / -1', display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'center', padding: '10px', background: '#f9fafb', borderRadius: '8px' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={form.payNow}
                  onChange={(e) => setForm((f) => ({ ...f, payNow: e.target.checked }))}
                />
                Record Payment Now
              </label>

              {form.payNow && (
                <>
                  <div style={{ minWidth: '220px' }}>
                    <select
                      className="ui-input"
                      value={form.paymentMode}
                      onChange={(e) => setForm((f) => ({ ...f, paymentMode: e.target.value }))}
                    >
                      {PAYMENT_MODES.map((m) => (
                        <option key={m.value} value={m.value}>{m.label}</option>
                      ))}
                    </select>
                  </div>
                  <div style={{ minWidth: '150px' }}>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      className="ui-input"
                      placeholder="Paid amount (blank = full)"
                      value={form.paidAmount}
                      onChange={(e) => setForm((f) => ({ ...f, paidAmount: e.target.value }))}
                    />
                  </div>
                </>
              )}
            </div>

            <div style={{ gridColumn: '1 / -1' }}>
              <label className="ui-label">Notes</label>
              <input
                type="text"
                className="ui-input"
                placeholder="Optional notes"
                value={form.notes}
                onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
              />
            </div>

            <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end' }}>
              <Button type="submit" variant="primary" disabled={submitting}>
                {submitting ? 'Saving...' : 'Submit Expense'}
              </Button>
            </div>
          </form>
        </div>
      )}

      {subTab === 'today' && (
        <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          {renderExpenseTable(todaysExpenses, 'No expenses recorded today.')}
        </div>
      )}

      {subTab === 'pending' && (
        <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          {renderExpenseTable(pendingExpenses, 'No expenses awaiting administrator approval.')}
        </div>
      )}

      {subTab === 'history' && (
        <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          {renderExpenseTable(expenses, 'No expense history found.')}
        </div>
      )}

      {subTab === 'payments' && (
        <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          {renderExpenseTable(payableExpenses, 'All recorded expenses are settled.')}
        </div>
      )}

      {subTab === 'drawer' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
          <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>Active Shift Status</div>
            <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px', color: shiftSummary?.shift ? '#174d38' : '#b45309' }}>
              {shiftSummary?.shift ? `OPEN (Float ${fmtCurrency(shiftSummary.opening_float)})` : 'No Open Shift'}
            </div>
          </div>
          <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>Cash Sales Collected</div>
            <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px' }}>{fmtCurrency(shiftSummary?.cash?.total_collected || 0)}</div>
          </div>
          <div className="ui-card" style={{ padding: '16px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>Drawer Expense Outflows</div>
            <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px', color: '#b91c1c' }}>
              -{fmtCurrency(drawerMovements.net_drawer_outflow || 0)}
            </div>
            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
              Expenses: {fmtCurrency(drawerMovements.expense_outflow || 0)} | Suppliers: {fmtCurrency(drawerMovements.supplier_outflow || 0)}
            </div>
          </div>
          <div className="ui-card" style={{ padding: '16px', background: '#f0fdf4', borderRadius: '10px', border: '1px solid #bbf7d0' }}>
            <div style={{ fontSize: '0.8rem', color: '#166534' }}>Expected Closing Cash in Drawer</div>
            <div style={{ fontSize: '1.35rem', fontWeight: 800, marginTop: '4px', color: '#14532d' }}>
              {fmtCurrency(shiftSummary?.expected_cash_in_drawer || 0)}
            </div>
          </div>
        </div>
      )}

      {paymentExpense && (
        <Modal
          isOpen={Boolean(paymentExpense)}
          onClose={() => setPaymentExpense(null)}
          title={`Record Payment — ${paymentExpense.expense_number}`}
        >
          <form onSubmit={handleRecordPayment} style={{ display: 'grid', gap: '12px' }}>
            <div>
              <label className="ui-label">Amount (₹) *</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                className="ui-input"
                value={paymentForm.amount}
                onChange={(e) => setPaymentForm((f) => ({ ...f, amount: e.target.value }))}
                required
              />
            </div>
            <div>
              <label className="ui-label">Payment Method &amp; Source *</label>
              <select
                className="ui-input"
                value={paymentForm.paymentMode}
                onChange={(e) => setPaymentForm((f) => ({ ...f, paymentMode: e.target.value }))}
              >
                {PAYMENT_MODES.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="ui-label">Reference #</label>
              <input
                type="text"
                className="ui-input"
                value={paymentForm.referenceNumber}
                onChange={(e) => setPaymentForm((f) => ({ ...f, referenceNumber: e.target.value }))}
              />
            </div>
            <div>
              <label className="ui-label">Notes</label>
              <input
                type="text"
                className="ui-input"
                value={paymentForm.notes}
                onChange={(e) => setPaymentForm((f) => ({ ...f, notes: e.target.value }))}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setPaymentExpense(null)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={paying}>
                {paying ? 'Posting...' : 'Record Payment'}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
