import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api, generateUUID } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';

const fmtCurrency = (v) =>
  `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const APPROVAL_BADGE = {
  APPROVED: 'ui-badge ui-badge--success',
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

const EXPENSE_CLASSES = ['OPERATING', 'RENT', 'UTILITY', 'MAINTENANCE', 'PAYROLL', 'MARKETING', 'CAPITAL', 'OTHER'];

const PAYMENT_MODE_MAP = {
  BUSINESS_BANK: { paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' },
  UPI: { paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK' },
  CARD: { paymentMethod: 'CARD', paymentSource: 'BUSINESS_BANK' },
  CHEQUE: { paymentMethod: 'CHEQUE', paymentSource: 'BUSINESS_BANK' },
  OWNER_CASH: { paymentMethod: 'CASH', paymentSource: 'OWNER_CASH' },
  PETTY_CASH: { paymentMethod: 'CASH', paymentSource: 'PETTY_CASH' },
  POS_CASH_DRAWER: { paymentMethod: 'CASH', paymentSource: 'POS_CASH_DRAWER' }
};

const PAYMENT_MODES = [
  { value: 'BUSINESS_BANK', label: 'Bank Transfer (Business Bank)' },
  { value: 'UPI', label: 'UPI (Business Bank)' },
  { value: 'CARD', label: 'Card (Business Bank)' },
  { value: 'CHEQUE', label: 'Cheque (Business Bank)' },
  { value: 'OWNER_CASH', label: 'Owner Cash (Not Drawer)' },
  { value: 'PETTY_CASH', label: 'Petty Cash' },
  { value: 'POS_CASH_DRAWER', label: 'Active POS Cash Drawer' }
];

export function ExpenseAdmin({ initialSubTab = 'dashboard' }) {
  const [subTab, setSubTab] = useState(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab || 'dashboard');
  }, [initialSubTab]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [dashboard, setDashboard] = useState(null);
  const [categories, setCategories] = useState([]);
  const [schedules, setSchedules] = useState([]);
  const [locations, setLocations] = useState([]);

  const [filters, setFilters] = useState({
    preset: 'month',
    dateFrom: '',
    dateTo: '',
    categoryId: '',
    locationId: '',
    approvalStatus: '',
    paymentStatus: '',
    paymentMethod: '',
    search: ''
  });

  // Expense Create / Correct Modal
  const [expenseModalOpen, setExpenseModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState(null);
  const [expenseForm, setExpenseForm] = useState({
    categoryId: '',
    subcategoryId: '',
    locationId: '',
    description: '',
    amount: '',
    incurredDate: new Date().toISOString().slice(0, 10),
    vendorPayee: '',
    referenceNumber: '',
    paymentMode: 'BUSINESS_BANK',
    payNow: false,
    paymentAmount: '',
    notes: '',
    correctionReason: '',
    attachmentFile: null
  });
  const [savingExpense, setSavingExpense] = useState(false);

  // Category Modal
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [editingCat, setEditingCat] = useState(null);
  const [catForm, setCatForm] = useState({
    name: '',
    code: '',
    parentId: '',
    expenseClass: 'OPERATING',
    description: '',
    cashierAllowed: true,
    requiresApproval: false,
    autoApproveLimit: '',
    requiresReceipt: false
  });
  const [savingCat, setSavingCat] = useState(false);

  // Payment Modal
  const [paymentExpense, setPaymentExpense] = useState(null);
  const [paymentForm, setPaymentForm] = useState({
    amount: '',
    paymentMode: 'BUSINESS_BANK',
    paymentDate: new Date().toISOString().slice(0, 10),
    referenceNumber: '',
    notes: ''
  });
  const [savingPayment, setSavingPayment] = useState(false);

  // Detail & History Modal
  const [detailExpense, setDetailExpense] = useState(null);
  const [reverseTarget, setReverseTarget] = useState(null);
  const [reverseReason, setReverseReason] = useState('');

  // Reject Modal
  const [rejectTarget, setRejectTarget] = useState(null);
  const [rejectReason, setRejectReason] = useState('');

  // Recurring Modal
  const [recModalOpen, setRecModalOpen] = useState(false);
  const [recForm, setRecForm] = useState({
    title: '',
    categoryId: '',
    expectedAmount: '',
    frequency: 'MONTHLY',
    nextDueDate: new Date().toISOString().slice(0, 10),
    vendorPayee: ''
  });

  const hasLoadedRef = useRef(false);
  const reqSeqRef = useRef(0);

  const loadData = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++reqSeqRef.current;
    if (!silent && !hasLoadedRef.current) setLoading(true);
    if (!silent) setError(null);
    try {
      const cleanFilters = {};
      Object.entries(filters).forEach(([k, v]) => {
        if (v !== '' && v !== null && v !== undefined) cleanFilters[k] = v;
      });
      if (cleanFilters.dateFrom || cleanFilters.dateTo) delete cleanFilters.preset;

      const [dashRes, catRes, recRes, locRes] = await Promise.all([
        api.expenses.getDashboard(cleanFilters),
        api.expenses.listCategories(),
        api.expenses.listRecurring().catch(() => ({ data: [] })),
        api.inventory.listLocations().catch(() => ({ data: [] }))
      ]);
      if (reqId !== reqSeqRef.current) return;
      hasLoadedRef.current = true;
      setDashboard(dashRes?.data || dashRes);
      setCategories(catRes?.data || []);
      setSchedules(recRes?.data || []);
      setLocations(locRes?.data || []);
    } catch (err) {
      if (reqId !== reqSeqRef.current) return;
      setError(err?.message || 'Failed to load expense management data.');
    } finally {
      if (reqId === reqSeqRef.current) setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    loadData();
    const unsub = subscribeStaffRealtime({
      domains: ['expense'],
      onEvent: (_eventName, ev) => {
        if (!ev) return;
        const t = String(ev.type || '').toUpperCase();
        if (ev.domain === 'expense' || t.startsWith('EXPENSE') || t.startsWith('CASH_DRAWER')) {
          loadData({ silent: true });
        }
      }
    });
    return () => unsub();
  }, [loadData]);

  const handleSeedStarters = async () => {
    setError(null);
    try {
      await api.expenses.seedStarterCategories();
      setNotice('Starter expense categories imported.');
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to import starter categories.');
    }
  };

  const handleSaveCategory = async (e) => {
    e.preventDefault();
    setSavingCat(true);
    setError(null);
    try {
      const payload = {
        name: catForm.name.trim(),
        code: catForm.code.trim().toUpperCase(),
        parentId: catForm.parentId || null,
        expenseClass: catForm.expenseClass,
        description: catForm.description.trim() || null,
        cashierAllowed: Boolean(catForm.cashierAllowed),
        requiresApproval: Boolean(catForm.requiresApproval),
        autoApproveLimit: catForm.autoApproveLimit !== '' ? Number(catForm.autoApproveLimit) : null,
        requiresReceipt: Boolean(catForm.requiresReceipt)
      };
      if (editingCat) {
        await api.expenses.updateCategory(editingCat.id, payload);
        setNotice('Expense category updated.');
      } else {
        await api.expenses.createCategory(payload);
        setNotice('Expense category created.');
      }
      setCatModalOpen(false);
      setEditingCat(null);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to save category.');
    } finally {
      setSavingCat(false);
    }
  };

  const handleToggleCategory = async (cat) => {
    try {
      await api.expenses.updateCategory(cat.id, { isActive: !cat.is_active });
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to toggle category status.');
    }
  };

  const handleSaveExpense = async (e) => {
    e.preventDefault();
    setSavingExpense(true);
    setError(null);
    try {
      if (editingExpense) {
        await api.expenses.correct(editingExpense.id, {
          description: expenseForm.description.trim(),
          amount: Number(expenseForm.amount),
          vendorPayee: expenseForm.vendorPayee.trim() || undefined,
          notes: expenseForm.notes.trim() || undefined,
          correctionReason: expenseForm.correctionReason.trim()
        });
        setNotice('Expense corrected.');
      } else {
        let attachmentMeta = {};
        if (expenseForm.attachmentFile) {
          const upRes = await api.expenses.uploadTempAttachment(expenseForm.attachmentFile);
          const upData = upRes?.data || upRes;
          attachmentMeta = {
            attachmentKey: upData.attachmentKey,
            attachmentName: upData.attachmentName
          };
        }
        const modeCfg = PAYMENT_MODE_MAP[expenseForm.paymentMode] || PAYMENT_MODE_MAP.BUSINESS_BANK;
        const payAmt = expenseForm.payNow
          ? (expenseForm.paymentAmount ? Number(expenseForm.paymentAmount) : Number(expenseForm.amount))
          : null;

        await api.expenses.create(
          {
            categoryId: expenseForm.categoryId,
            subcategoryId: expenseForm.subcategoryId || null,
            locationId: expenseForm.locationId || null,
            description: expenseForm.description.trim(),
            amount: Number(expenseForm.amount),
            incurredDate: expenseForm.incurredDate || undefined,
            vendorPayee: expenseForm.vendorPayee.trim() || undefined,
            referenceNumber: expenseForm.referenceNumber.trim() || undefined,
            notes: expenseForm.notes.trim() || undefined,
            ...attachmentMeta,
            paymentAmount: payAmt,
            paymentMethod: modeCfg.paymentMethod,
            paymentSource: modeCfg.paymentSource
          },
          generateUUID()
        );
        setNotice('Expense recorded.');
      }
      setExpenseModalOpen(false);
      setEditingExpense(null);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to save expense.');
    } finally {
      setSavingExpense(false);
    }
  };

  const handleApprove = async (exp) => {
    try {
      await api.expenses.review(exp.id, { decision: 'APPROVED' });
      setNotice(`Expense ${exp.expense_number} approved.`);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Approval failed.');
    }
  };

  const handleRejectSubmit = async (e) => {
    e.preventDefault();
    if (!rejectTarget) return;
    try {
      await api.expenses.review(rejectTarget.id, { decision: 'REJECTED', reason: rejectReason });
      setNotice(`Expense ${rejectTarget.expense_number} rejected.`);
      setRejectTarget(null);
      setRejectReason('');
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Rejection failed.');
    }
  };

  const handleRecordPayment = async (e) => {
    e.preventDefault();
    if (!paymentExpense) return;
    setSavingPayment(true);
    setError(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[paymentForm.paymentMode] || PAYMENT_MODE_MAP.BUSINESS_BANK;
      await api.expenses.recordPayment(
        paymentExpense.id,
        {
          amount: Number(paymentForm.amount),
          paymentDate: paymentForm.paymentDate || undefined,
          paymentMethod: modeCfg.paymentMethod,
          paymentSource: modeCfg.paymentSource,
          referenceNumber: paymentForm.referenceNumber || undefined,
          notes: paymentForm.notes || undefined
        },
        generateUUID()
      );
      setNotice('Expense payment recorded.');
      setPaymentExpense(null);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to record payment.');
    } finally {
      setSavingPayment(false);
    }
  };

  const openDetail = async (exp) => {
    try {
      const res = await api.expenses.getDetail(exp.id);
      setDetailExpense(res?.data || res);
    } catch (err) {
      setError(err?.message || 'Failed to load expense details.');
    }
  };

  const handleReversePayment = async (e) => {
    e.preventDefault();
    if (!reverseTarget) return;
    try {
      await api.expenses.reversePayment(reverseTarget.id, { reason: reverseReason });
      setNotice('Payment reversed cleanly.');
      setReverseTarget(null);
      setReverseReason('');
      if (detailExpense) await openDetail(detailExpense);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to reverse payment.');
    }
  };

  const handleCreateRecurring = async (e) => {
    e.preventDefault();
    try {
      await api.expenses.createRecurring({
        ...recForm,
        expectedAmount: Number(recForm.expectedAmount)
      });
      setNotice('Recurring expense schedule created.');
      setRecModalOpen(false);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to create recurring schedule.');
    }
  };

  const handleGenerateDue = async () => {
    try {
      const res = await api.expenses.generateDueRecurring();
      const created = res?.data || [];
      setNotice(`Generated ${created.length} due recurring expense draft(s).`);
      await loadData({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to generate due recurring drafts.');
    }
  };

  const handleExportCsv = () => {
    const rows = dashboard?.expenses || [];
    const header = ['Expense #', 'Date', 'Category', 'Subcategory', 'Description', 'Vendor', 'Amount', 'Paid', 'Approval', 'Payment'];
    const lines = [header.join(',')];
    rows.forEach((r) => {
      const vals = [
        r.expense_number,
        String(r.incurred_date || '').slice(0, 10),
        `"${(r.category_name_snapshot || '').replace(/"/g, '""')}"`,
        `"${(r.subcategory_name_snapshot || '').replace(/"/g, '""')}"`,
        `"${(r.description || '').replace(/"/g, '""')}"`,
        `"${(r.vendor_payee || '').replace(/"/g, '""')}"`,
        r.amount,
        r.paid_amount,
        r.approval_status,
        r.payment_status
      ];
      lines.push(vals.join(','));
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `expenses-report-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const summary = dashboard?.summary || {};
  const expenses = dashboard?.expenses || [];
  const pendingList = expenses.filter((x) => x.approval_status === 'PENDING_APPROVAL');
  const topCategories = categories.filter((c) => !c.parent_id);
  const formSubCategories = categories.filter((c) => c.parent_id && c.parent_id === expenseForm.categoryId);

  return (
    <div style={{ display: 'grid', gap: '16px' }}>
      {/* Top Action & Sub-tab Header */}
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {[
            { key: 'dashboard', label: 'Dashboard' },
            { key: 'records', label: 'Expense Records' },
            { key: 'categories', label: 'Categories' },
            { key: 'approvals', label: `Pending Approvals (${summary.pendingApprovalCount || pendingList.length})` },
            { key: 'recurring', label: 'Recurring' },
            { key: 'reports', label: 'Reports' }
          ].map((t) => (
            <Button
              key={t.key}
              size="sm"
              variant={subTab === t.key ? 'primary' : 'secondary'}
              onClick={() => setSubTab(t.key)}
            >
              {t.label}
            </Button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              setEditingExpense(null);
              setExpenseForm({
                categoryId: topCategories[0]?.id || categories[0]?.id || '',
                subcategoryId: '',
                locationId: locations[0]?.id || '',
                description: '',
                amount: '',
                incurredDate: new Date().toISOString().slice(0, 10),
                vendorPayee: '',
                referenceNumber: '',
                paymentMode: 'BUSINESS_BANK',
                payNow: false,
                paymentAmount: '',
                notes: '',
                correctionReason: '',
                attachmentFile: null
              });
              setExpenseModalOpen(true);
            }}
          >
            + Record Expense
          </Button>
        </div>
      </div>

      {error && <Alert type="error" message={error} onClose={() => setError(null)} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} />}

      {/* KPI Summary Cards */}
      {(subTab === 'dashboard' || subTab === 'reports') && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '12px' }}>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">Today Approved</div>
            <div className="saas-kpi-value">{fmtCurrency(summary.todayApprovedTotal)}</div>
          </div>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">This Week</div>
            <div className="saas-kpi-value">{fmtCurrency(summary.weekApprovedTotal)}</div>
          </div>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">This Month</div>
            <div className="saas-kpi-value">{fmtCurrency(summary.monthApprovedTotal)}</div>
          </div>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">Payments Made</div>
            <div className="saas-kpi-value" style={{ color: '#15803d' }}>{fmtCurrency(summary.totalPaidApproved)}</div>
          </div>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">Outstanding Payable</div>
            <div className="saas-kpi-value" style={{ color: '#b45309' }}>{fmtCurrency(summary.outstandingLiability)}</div>
          </div>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">Pending Approvals</div>
            <div className="saas-kpi-value">{summary.pendingApprovalCount || 0}</div>
          </div>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">Recurring Due</div>
            <div className="saas-kpi-value">{summary.recurringDueCount || 0}</div>
          </div>
          <div className="saas-kpi-card">
            <div className="saas-kpi-label">Supplier Outflow (Separate)</div>
            <div className="saas-kpi-value">{fmtCurrency(summary.supplierPaymentsMonthTotal)}</div>
          </div>
        </div>
      )}

      {/* Filter Bar for Records & Reports */}
      {(subTab === 'records' || subTab === 'reports' || subTab === 'dashboard') && (
        <div className="ui-card" style={{ padding: '12px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
          <select className="ui-input" style={{ width: 'auto' }} value={filters.preset} onChange={(e) => setFilters((f) => ({ ...f, preset: e.target.value, dateFrom: '', dateTo: '' }))}>
            <option value="today">Today</option>
            <option value="week">This Week</option>
            <option value="month">This Month</option>
            <option value="year">This Year</option>
            <option value="all">All Time</option>
          </select>
          <input type="date" className="ui-input" style={{ width: 'auto' }} value={filters.dateFrom} onChange={(e) => setFilters((f) => ({ ...f, dateFrom: e.target.value }))} />
          <input type="date" className="ui-input" style={{ width: 'auto' }} value={filters.dateTo} onChange={(e) => setFilters((f) => ({ ...f, dateTo: e.target.value }))} />
          <select className="ui-input" style={{ width: 'auto' }} value={filters.categoryId} onChange={(e) => setFilters((f) => ({ ...f, categoryId: e.target.value }))}>
            <option value="">All Categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select className="ui-input" style={{ width: 'auto' }} value={filters.approvalStatus} onChange={(e) => setFilters((f) => ({ ...f, approvalStatus: e.target.value }))}>
            <option value="">All Approvals</option>
            <option value="APPROVED">Approved</option>
            <option value="PENDING_APPROVAL">Pending</option>
            <option value="REJECTED">Rejected</option>
          </select>
          <select className="ui-input" style={{ width: 'auto' }} value={filters.paymentStatus} onChange={(e) => setFilters((f) => ({ ...f, paymentStatus: e.target.value }))}>
            <option value="">All Payment States</option>
            <option value="PAID">Paid</option>
            <option value="PARTIALLY_PAID">Partially Paid</option>
            <option value="UNPAID">Unpaid</option>
          </select>
          <input type="text" className="ui-input" style={{ minWidth: '160px', flex: 1 }} placeholder="Search description, #, vendor..." value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} />
          <Button size="sm" variant="secondary" onClick={handleExportCsv}>Export CSV</Button>
        </div>
      )}

      {/* Dashboard & Records Table */}
      {(subTab === 'dashboard' || subTab === 'records') && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>Expense #</th>
                <th>Date</th>
                <th>Category</th>
                <th>Description / Vendor</th>
                <th style={{ textAlign: 'right' }}>Amount</th>
                <th style={{ textAlign: 'right' }}>Paid</th>
                <th>Approval</th>
                <th>Payment</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {expenses.length === 0 ? (
                <tr><td colSpan={9} style={{ textAlign: 'center', padding: '24px' }}>{loading ? 'Loading expenses...' : 'No expense records found.'}</td></tr>
              ) : expenses.map((exp) => {
                const rem = Math.max(0, Number(exp.amount) - Number(exp.paid_amount || 0));
                return (
                  <tr key={exp.id}>
                    <td>
                      <button type="button" onClick={() => openDetail(exp)} style={{ background: 'none', border: 'none', color: '#174d38', fontWeight: 700, cursor: 'pointer', padding: 0 }}>
                        {exp.expense_number}
                      </button>
                    </td>
                    <td>{String(exp.incurred_date || '').slice(0, 10)}</td>
                    <td>
                      {exp.category_name_snapshot}
                      {exp.subcategory_name_snapshot && <div style={{ fontSize: '0.75rem', color: '#6b7280' }}>{exp.subcategory_name_snapshot}</div>}
                    </td>
                    <td>
                      {exp.description}
                      <div style={{ fontSize: '0.75rem', color: '#6b7280' }}>{exp.vendor_payee || '—'} · {exp.recorded_by_name || 'Staff'}</div>
                    </td>
                    <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtCurrency(exp.amount)}</td>
                    <td style={{ textAlign: 'right' }}>{fmtCurrency(exp.paid_amount)}</td>
                    <td><span className={APPROVAL_BADGE[exp.approval_status] || 'ui-badge'}>{exp.approval_status}</span></td>
                    <td><span className={PAYMENT_BADGE[exp.payment_status] || 'ui-badge'}>{exp.payment_status}</span></td>
                    <td>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        {exp.approval_status === 'PENDING_APPROVAL' && (
                          <Button size="sm" variant="primary" onClick={() => handleApprove(exp)}>Approve</Button>
                        )}
                        {rem > 0 && !['REJECTED', 'CANCELLED'].includes(exp.approval_status) && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              setPaymentExpense(exp);
                              setPaymentForm({
                                amount: rem.toFixed(2),
                                paymentMode: 'BUSINESS_BANK',
                                paymentDate: new Date().toISOString().slice(0, 10),
                                referenceNumber: '',
                                notes: ''
                              });
                            }}
                          >
                            Pay
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setEditingExpense(exp);
                            setExpenseForm({
                              categoryId: exp.category_id,
                              subcategoryId: exp.subcategory_id || '',
                              locationId: exp.location_id || '',
                              description: exp.description,
                              amount: exp.amount,
                              incurredDate: String(exp.incurred_date || '').slice(0, 10),
                              vendorPayee: exp.vendor_payee || '',
                              referenceNumber: exp.reference_number || '',
                              paymentMode: 'BUSINESS_BANK',
                              payNow: false,
                              paymentAmount: '',
                              notes: exp.notes || '',
                              correctionReason: '',
                              attachmentFile: null
                            });
                            setExpenseModalOpen(true);
                          }}
                        >
                          Correct
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Pending Approvals Tab */}
      {subTab === 'approvals' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb', overflowX: 'auto' }}>
          <table className="ui-table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>Expense #</th>
                <th>Date</th>
                <th>Category</th>
                <th>Description</th>
                <th>Recorded By</th>
                <th style={{ textAlign: 'right' }}>Amount</th>
                <th>Payment State</th>
                <th>Decision</th>
              </tr>
            </thead>
            <tbody>
              {pendingList.length === 0 ? (
                <tr><td colSpan={8} style={{ textAlign: 'center', padding: '24px' }}>No expenses pending approval.</td></tr>
              ) : pendingList.map((exp) => (
                <tr key={exp.id}>
                  <td><strong>{exp.expense_number}</strong></td>
                  <td>{String(exp.incurred_date || '').slice(0, 10)}</td>
                  <td>{exp.category_name_snapshot}</td>
                  <td>{exp.description}</td>
                  <td>{exp.recorded_by_name || 'Staff'}</td>
                  <td style={{ textAlign: 'right', fontWeight: 700 }}>{fmtCurrency(exp.amount)}</td>
                  <td><span className={PAYMENT_BADGE[exp.payment_status] || 'ui-badge'}>{exp.payment_status}</span></td>
                  <td>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <Button size="sm" variant="primary" onClick={() => handleApprove(exp)}>Approve</Button>
                      <Button size="sm" variant="danger" onClick={() => { setRejectTarget(exp); setRejectReason(''); }}>Reject</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Categories Tab */}
      {subTab === 'categories' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
            <h3 style={{ margin: 0 }}>Dynamic Expense Categories</h3>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button size="sm" variant="secondary" onClick={handleSeedStarters}>Import Starter Categories</Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setEditingCat(null);
                  setCatForm({
                    name: '',
                    code: '',
                    parentId: '',
                    expenseClass: 'OPERATING',
                    description: '',
                    cashierAllowed: true,
                    requiresApproval: false,
                    autoApproveLimit: '',
                    requiresReceipt: false
                  });
                  setCatModalOpen(true);
                }}
              >
                + Add Category
              </Button>
            </div>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Code</th>
                  <th>Parent</th>
                  <th>Class</th>
                  <th>Cashier</th>
                  <th>Approval</th>
                  <th>Auto Limit</th>
                  <th>Receipt</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {categories.map((c) => (
                  <tr key={c.id}>
                    <td><strong>{c.name}</strong></td>
                    <td><code>{c.code}</code></td>
                    <td>{c.parent_name || '—'}</td>
                    <td>{c.expense_class}</td>
                    <td>{c.cashier_allowed ? 'Yes' : 'Admin Only'}</td>
                    <td>{c.requires_approval ? 'Required' : 'Auto'}</td>
                    <td>{c.auto_approve_limit ? fmtCurrency(c.auto_approve_limit) : '—'}</td>
                    <td>{c.requires_receipt ? 'Required' : 'Optional'}</td>
                    <td><span className={c.is_active ? 'ui-badge ui-badge--success' : 'ui-badge ui-badge--neutral'}>{c.is_active ? 'Active' : 'Inactive'}</span></td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setEditingCat(c);
                            setCatForm({
                              name: c.name,
                              code: c.code,
                              parentId: c.parent_id || '',
                              expenseClass: c.expense_class,
                              description: c.description || '',
                              cashierAllowed: Boolean(c.cashier_allowed),
                              requiresApproval: Boolean(c.requires_approval),
                              autoApproveLimit: c.auto_approve_limit ?? '',
                              requiresReceipt: Boolean(c.requires_receipt)
                            });
                            setCatModalOpen(true);
                          }}
                        >
                          Edit
                        </Button>
                        <Button size="sm" variant="secondary" onClick={() => handleToggleCategory(c)}>
                          {c.is_active ? 'Deactivate' : 'Activate'}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Recurring Expenses Tab */}
      {subTab === 'recurring' && (
        <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
            <h3 style={{ margin: 0 }}>Recurring Expense Schedules</h3>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button size="sm" variant="secondary" onClick={handleGenerateDue}>Generate Due Drafts</Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setRecForm({
                    title: '',
                    categoryId: topCategories[0]?.id || '',
                    expectedAmount: '',
                    frequency: 'MONTHLY',
                    nextDueDate: new Date().toISOString().slice(0, 10),
                    vendorPayee: ''
                  });
                  setRecModalOpen(true);
                }}
              >
                + Add Schedule
              </Button>
            </div>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Category</th>
                  <th>Frequency</th>
                  <th style={{ textAlign: 'right' }}>Expected Amount</th>
                  <th>Next Due</th>
                  <th>Last Period</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {schedules.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: '20px' }}>No recurring schedules configured.</td></tr>
                ) : schedules.map((s) => (
                  <tr key={s.id}>
                    <td><strong>{s.title}</strong></td>
                    <td>{s.category_name}</td>
                    <td>{s.frequency}</td>
                    <td style={{ textAlign: 'right' }}>{fmtCurrency(s.expected_amount)}</td>
                    <td>{String(s.next_due_date || '').slice(0, 10)}</td>
                    <td>{s.last_generated_period || '—'}</td>
                    <td><span className={s.is_active ? 'ui-badge ui-badge--success' : 'ui-badge ui-badge--neutral'}>{s.is_active ? 'Active' : 'Paused'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Reports Tab */}
      {subTab === 'reports' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '12px' }}>
          <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
            <h4 style={{ marginTop: 0 }}>By Category (Approved)</h4>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead><tr><th>Category</th><th>Count</th><th style={{ textAlign: 'right' }}>Total</th></tr></thead>
              <tbody>
                {(dashboard?.byCategory || []).map((r, i) => (
                  <tr key={i}><td>{r.category_name}</td><td>{r.count}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(r.total_amount)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
            <h4 style={{ marginTop: 0 }}>By Payment Method &amp; Source</h4>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead><tr><th>Method / Source</th><th>Count</th><th style={{ textAlign: 'right' }}>Paid</th></tr></thead>
              <tbody>
                {(dashboard?.byPaymentMethod || []).map((r, i) => (
                  <tr key={i}><td>{r.payment_method} ({r.payment_source})</td><td>{r.count}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(r.total_paid)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ui-card" style={{ padding: '14px', background: '#fff', borderRadius: '10px', border: '1px solid #e5e7eb' }}>
            <h4 style={{ marginTop: 0 }}>By Outlet &amp; Employee</h4>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead><tr><th>Outlet</th><th>Count</th><th style={{ textAlign: 'right' }}>Total</th></tr></thead>
              <tbody>
                {(dashboard?.byOutlet || []).map((r, i) => (
                  <tr key={i}><td>{r.outlet_name}</td><td>{r.count}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(r.total_amount)}</td></tr>
                ))}
              </tbody>
            </table>
            <h4 style={{ marginTop: '14px' }}>By Employee</h4>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead><tr><th>Employee</th><th>Count</th><th style={{ textAlign: 'right' }}>Total</th></tr></thead>
              <tbody>
                {(dashboard?.byEmployee || []).map((r, i) => (
                  <tr key={i}><td>{r.employee_name}</td><td>{r.count}</td><td style={{ textAlign: 'right' }}>{fmtCurrency(r.total_amount)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Add / Correct Expense Modal */}
      {expenseModalOpen && (
        <Modal isOpen={expenseModalOpen} onClose={() => setExpenseModalOpen(false)} title={editingExpense ? `Correct Expense ${editingExpense.expense_number}` : 'Record Expense'}>
          <form onSubmit={handleSaveExpense} style={{ display: 'grid', gap: '10px' }}>
            {!editingExpense && (
              <>
                <div>
                  <label className="ui-label">Category *</label>
                  <select className="ui-input" value={expenseForm.categoryId} onChange={(e) => setExpenseForm((f) => ({ ...f, categoryId: e.target.value, subcategoryId: '' }))} required>
                    <option value="">Select category...</option>
                    {topCategories.filter((c) => c.is_active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                {formSubCategories.length > 0 && (
                  <div>
                    <label className="ui-label">Subcategory</label>
                    <select className="ui-input" value={expenseForm.subcategoryId} onChange={(e) => setExpenseForm((f) => ({ ...f, subcategoryId: e.target.value }))}>
                      <option value="">None</option>
                      {formSubCategories.map((sc) => <option key={sc.id} value={sc.id}>{sc.name}</option>)}
                    </select>
                  </div>
                )}
              </>
            )}
            <div>
              <label className="ui-label">Description *</label>
              <input type="text" className="ui-input" value={expenseForm.description} onChange={(e) => setExpenseForm((f) => ({ ...f, description: e.target.value }))} required />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <div>
                <label className="ui-label">Amount (₹) *</label>
                <input type="number" step="0.01" min="0.01" className="ui-input" value={expenseForm.amount} onChange={(e) => setExpenseForm((f) => ({ ...f, amount: e.target.value }))} required />
              </div>
              {!editingExpense && (
                <div>
                  <label className="ui-label">Incurred Date</label>
                  <input type="date" className="ui-input" value={expenseForm.incurredDate} onChange={(e) => setExpenseForm((f) => ({ ...f, incurredDate: e.target.value }))} />
                </div>
              )}
            </div>
            <div>
              <label className="ui-label">Vendor / Payee</label>
              <input type="text" className="ui-input" value={expenseForm.vendorPayee} onChange={(e) => setExpenseForm((f) => ({ ...f, vendorPayee: e.target.value }))} />
            </div>
            {editingExpense ? (
              <div>
                <label className="ui-label">Correction Reason *</label>
                <input type="text" className="ui-input" value={expenseForm.correctionReason} onChange={(e) => setExpenseForm((f) => ({ ...f, correctionReason: e.target.value }))} required />
              </div>
            ) : (
              <>
                <div>
                  <label className="ui-label">Receipt Attachment</label>
                  <input type="file" className="ui-input" onChange={(e) => setExpenseForm((f) => ({ ...f, attachmentFile: e.target.files?.[0] || null }))} />
                </div>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
                  <input type="checkbox" checked={expenseForm.payNow} onChange={(e) => setExpenseForm((f) => ({ ...f, payNow: e.target.checked }))} />
                  Record Payment Immediately
                </label>
                {expenseForm.payNow && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                    <select className="ui-input" value={expenseForm.paymentMode} onChange={(e) => setExpenseForm((f) => ({ ...f, paymentMode: e.target.value }))}>
                      {PAYMENT_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                    </select>
                    <input type="number" step="0.01" className="ui-input" placeholder="Amount (blank = full)" value={expenseForm.paymentAmount} onChange={(e) => setExpenseForm((f) => ({ ...f, paymentAmount: e.target.value }))} />
                  </div>
                )}
              </>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setExpenseModalOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={savingExpense}>{savingExpense ? 'Saving...' : 'Save'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Add / Edit Category Modal */}
      {catModalOpen && (
        <Modal isOpen={catModalOpen} onClose={() => setCatModalOpen(false)} title={editingCat ? 'Edit Expense Category' : 'Add Expense Category'}>
          <form onSubmit={handleSaveCategory} style={{ display: 'grid', gap: '10px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <div>
                <label className="ui-label">Category Name *</label>
                <input type="text" className="ui-input" value={catForm.name} onChange={(e) => setCatForm((f) => ({ ...f, name: e.target.value }))} required />
              </div>
              <div>
                <label className="ui-label">Code *</label>
                <input type="text" className="ui-input" value={catForm.code} onChange={(e) => setCatForm((f) => ({ ...f, code: e.target.value }))} required disabled={Boolean(editingCat)} />
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <div>
                <label className="ui-label">Parent Category (Optional)</label>
                <select className="ui-input" value={catForm.parentId} onChange={(e) => setCatForm((f) => ({ ...f, parentId: e.target.value }))}>
                  <option value="">Top-Level Category</option>
                  {topCategories.filter((c) => !editingCat || c.id !== editingCat.id).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <label className="ui-label">Classification</label>
                <select className="ui-input" value={catForm.expenseClass} onChange={(e) => setCatForm((f) => ({ ...f, expenseClass: e.target.value }))}>
                  {EXPENSE_CLASSES.map((ec) => <option key={ec} value={ec}>{ec}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="ui-label">Auto-Approve Limit (₹, optional)</label>
              <input type="number" step="0.01" className="ui-input" value={catForm.autoApproveLimit} onChange={(e) => setCatForm((f) => ({ ...f, autoApproveLimit: e.target.value }))} />
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '14px' }}>
              <label><input type="checkbox" checked={catForm.cashierAllowed} onChange={(e) => setCatForm((f) => ({ ...f, cashierAllowed: e.target.checked }))} /> Cashier Allowed</label>
              <label><input type="checkbox" checked={catForm.requiresApproval} onChange={(e) => setCatForm((f) => ({ ...f, requiresApproval: e.target.checked }))} /> Always Require Approval</label>
              <label><input type="checkbox" checked={catForm.requiresReceipt} onChange={(e) => setCatForm((f) => ({ ...f, requiresReceipt: e.target.checked }))} /> Require Receipt</label>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setCatModalOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={savingCat}>{savingCat ? 'Saving...' : 'Save Category'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Payment Modal */}
      {paymentExpense && (
        <Modal isOpen={Boolean(paymentExpense)} onClose={() => setPaymentExpense(null)} title={`Record Payment — ${paymentExpense.expense_number}`}>
          <form onSubmit={handleRecordPayment} style={{ display: 'grid', gap: '10px' }}>
            <div>
              <label className="ui-label">Amount (₹) *</label>
              <input type="number" step="0.01" min="0.01" className="ui-input" value={paymentForm.amount} onChange={(e) => setPaymentForm((f) => ({ ...f, amount: e.target.value }))} required />
            </div>
            <div>
              <label className="ui-label">Payment Method &amp; Source *</label>
              <select className="ui-input" value={paymentForm.paymentMode} onChange={(e) => setPaymentForm((f) => ({ ...f, paymentMode: e.target.value }))}>
                {PAYMENT_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </div>
            <div>
              <label className="ui-label">Payment Date</label>
              <input type="date" className="ui-input" value={paymentForm.paymentDate} onChange={(e) => setPaymentForm((f) => ({ ...f, paymentDate: e.target.value }))} />
            </div>
            <div>
              <label className="ui-label">Reference #</label>
              <input type="text" className="ui-input" value={paymentForm.referenceNumber} onChange={(e) => setPaymentForm((f) => ({ ...f, referenceNumber: e.target.value }))} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setPaymentExpense(null)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={savingPayment}>{savingPayment ? 'Recording...' : 'Record Payment'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Reject Modal */}
      {rejectTarget && (
        <Modal isOpen={Boolean(rejectTarget)} onClose={() => setRejectTarget(null)} title={`Reject ${rejectTarget.expense_number}`}>
          <form onSubmit={handleRejectSubmit} style={{ display: 'grid', gap: '10px' }}>
            <label className="ui-label">Rejection Reason *</label>
            <input type="text" className="ui-input" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} required />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setRejectTarget(null)}>Cancel</Button>
              <Button type="submit" variant="danger">Confirm Reject</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Recurring Modal */}
      {recModalOpen && (
        <Modal isOpen={recModalOpen} onClose={() => setRecModalOpen(false)} title="Create Recurring Expense Schedule">
          <form onSubmit={handleCreateRecurring} style={{ display: 'grid', gap: '10px' }}>
            <div>
              <label className="ui-label">Title *</label>
              <input type="text" className="ui-input" value={recForm.title} onChange={(e) => setRecForm((f) => ({ ...f, title: e.target.value }))} required />
            </div>
            <div>
              <label className="ui-label">Category *</label>
              <select className="ui-input" value={recForm.categoryId} onChange={(e) => setRecForm((f) => ({ ...f, categoryId: e.target.value }))} required>
                {topCategories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <div>
                <label className="ui-label">Expected Amount (₹) *</label>
                <input type="number" step="0.01" className="ui-input" value={recForm.expectedAmount} onChange={(e) => setRecForm((f) => ({ ...f, expectedAmount: e.target.value }))} required />
              </div>
              <div>
                <label className="ui-label">Frequency</label>
                <select className="ui-input" value={recForm.frequency} onChange={(e) => setRecForm((f) => ({ ...f, frequency: e.target.value }))}>
                  <option value="DAILY">Daily</option>
                  <option value="WEEKLY">Weekly</option>
                  <option value="MONTHLY">Monthly</option>
                  <option value="QUARTERLY">Quarterly</option>
                  <option value="YEARLY">Yearly</option>
                </select>
              </div>
            </div>
            <div>
              <label className="ui-label">Next Due Date *</label>
              <input type="date" className="ui-input" value={recForm.nextDueDate} onChange={(e) => setRecForm((f) => ({ ...f, nextDueDate: e.target.value }))} required />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setRecModalOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary">Save Schedule</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Detail & Audit History Modal */}
      {detailExpense && (
        <Modal isOpen={Boolean(detailExpense)} onClose={() => setDetailExpense(null)} title={`Expense ${detailExpense.expense_number}`}>
          <div style={{ display: 'grid', gap: '12px' }}>
            <div>
              <strong>{detailExpense.description}</strong> — {fmtCurrency(detailExpense.amount)} (Paid: {fmtCurrency(detailExpense.paid_amount)})
            </div>
            <div>
              <strong>Payments ({(detailExpense.payments || []).length})</strong>
              {(detailExpense.payments || []).map((p) => (
                <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid #f3f4f6' }}>
                  <span>{String(p.payment_date).slice(0, 10)} · {p.payment_method} ({p.payment_source}) · {fmtCurrency(p.amount)} [{p.status}]</span>
                  {p.status === 'POSTED' && (
                    <Button size="sm" variant="danger" onClick={() => { setReverseTarget(p); setReverseReason(''); }}>Reverse</Button>
                  )}
                </div>
              ))}
            </div>
            <div>
              <strong>Approval &amp; Correction History</strong>
              {(detailExpense.history || []).map((h) => (
                <div key={h.id} style={{ fontSize: '0.82rem', padding: '4px 0', borderBottom: '1px solid #f3f4f6' }}>
                  <strong>{h.action}</strong> ({h.previous_status || '—'} → {h.new_status || '—'}) by {h.actor_name || 'System'}
                  {h.reason && <div style={{ color: '#6b7280' }}>Reason: {h.reason}</div>}
                </div>
              ))}
            </div>
            {reverseTarget && (
              <form onSubmit={handleReversePayment} style={{ display: 'grid', gap: '8px', padding: '10px', background: '#fef2f2', borderRadius: '8px' }}>
                <label className="ui-label">Reversal Reason *</label>
                <input type="text" className="ui-input" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} required />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                  <Button size="sm" type="button" variant="secondary" onClick={() => setReverseTarget(null)}>Cancel</Button>
                  <Button size="sm" type="submit" variant="danger">Confirm Reverse</Button>
                </div>
              </form>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
