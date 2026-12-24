import React, { useState, useEffect, useCallback } from 'react';
import {
  Wallet,
  Plus,
  Pencil,
  Trash2,
  Tags,
  Receipt,
  Power,
  Search,
  RotateCcw
} from 'lucide-react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { TableScrollContainer, EmptyState } from '../common/PagePrimitives';

const PAYMENT_MODES = [
  { value: 'CASH', label: 'Cash' },
  { value: 'UPI', label: 'UPI' },
  { value: 'CARD', label: 'Card' },
  { value: 'BANK_TRANSFER', label: 'Bank Transfer' },
  { value: 'OTHER', label: 'Other' }
];

const PAYMENT_MODE_LABELS = Object.fromEntries(PAYMENT_MODES.map((m) => [m.value, m.label]));

const todayIso = () => new Date().toISOString().slice(0, 10);

const monthStartIso = () => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
};

export function ExpensesAdmin() {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('expense:read');
  const canManage = hasPermission('expense:manage');

  const [activeTab, setActiveTab] = useState('ledger');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [categories, setCategories] = useState([]);
  const [brands, setBrands] = useState([]);
  const [expenses, setExpenses] = useState([]);
  const [summary, setSummary] = useState({
    total_amount: '0.00',
    count: 0,
    cash_amount: '0.00',
    digital_amount: '0.00',
    top_category: null,
    top_category_amount: '0.00'
  });

  // Filters
  const [filters, setFilters] = useState({
    startDate: monthStartIso(),
    endDate: todayIso(),
    categoryId: '',
    paymentMode: '',
    search: ''
  });

  // Expense Modal
  const [expenseModalOpen, setExpenseModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState(null);
  const [savingExpense, setSavingExpense] = useState(false);
  const [expenseForm, setExpenseForm] = useState({
    category_id: '',
    brand_id: '',
    title: '',
    amount: '',
    expense_date: todayIso(),
    payment_mode: 'CASH',
    vendor_name: '',
    reference_number: '',
    notes: ''
  });

  // Delete Confirmation Modal
  const [expenseToDelete, setExpenseToDelete] = useState(null);
  const [deletingExpense, setDeletingExpense] = useState(false);

  // Category Modal
  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [editingCategory, setEditingCategory] = useState(null);
  const [savingCategory, setSavingCategory] = useState(false);
  const [categoryForm, setCategoryForm] = useState({ name: '', description: '' });
  const [busyCategoryId, setBusyCategoryId] = useState(null);

  const loadData = useCallback(async ({ silent = false } = {}) => {
    if (!canRead) return;
    if (!silent) setLoading(true);
    setError('');
    try {
      const [catRes, expRes, brandRes] = await Promise.all([
        api.expenses.listCategories({ includeInactive: true }),
        api.expenses.list(filters),
        api.brands.list().catch(() => ({ data: [] }))
      ]);
      setCategories(catRes?.data || []);
      setExpenses(expRes?.data?.items || []);
      setSummary(expRes?.data?.summary || {
        total_amount: '0.00',
        count: 0,
        cash_amount: '0.00',
        digital_amount: '0.00',
        top_category: null,
        top_category_amount: '0.00'
      });
      setBrands(brandRes?.data || []);
    } catch (err) {
      setError(err?.message || 'Failed to load expenses.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [canRead, filters]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  if (!canRead) {
    return <Alert type="danger">You do not have permission to view Expenses.</Alert>;
  }

  const activeCategories = categories.filter((c) => c.is_active);

  const openAddExpense = () => {
    setEditingExpense(null);
    setExpenseForm({
      category_id: activeCategories[0]?.id || '',
      brand_id: '',
      title: '',
      amount: '',
      expense_date: todayIso(),
      payment_mode: 'CASH',
      vendor_name: '',
      reference_number: '',
      notes: ''
    });
    setExpenseModalOpen(true);
  };

  const openEditExpense = (item) => {
    setEditingExpense(item);
    setExpenseForm({
      category_id: item.category_id || '',
      brand_id: item.brand_id || '',
      title: item.title || '',
      amount: item.amount || '',
      expense_date: item.expense_date || todayIso(),
      payment_mode: item.payment_mode || 'CASH',
      vendor_name: item.vendor_name || '',
      reference_number: item.reference_number || '',
      notes: item.notes || ''
    });
    setExpenseModalOpen(true);
  };

  const handleSaveExpense = async (e) => {
    e.preventDefault();
    if (!canManage) return;
    setSavingExpense(true);
    setFeedback({ type: '', text: '' });
    try {
      const payload = {
        ...expenseForm,
        brand_id: expenseForm.brand_id || null,
        amount: Number(expenseForm.amount)
      };
      if (editingExpense) {
        await api.expenses.update(editingExpense.id, payload);
        setFeedback({ type: 'success', text: 'Expense updated successfully.' });
      } else {
        await api.expenses.create(payload);
        setFeedback({ type: 'success', text: 'Expense recorded successfully.' });
      }
      setExpenseModalOpen(false);
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save expense.' });
    } finally {
      setSavingExpense(false);
    }
  };

  const handleDeleteExpense = async () => {
    if (!expenseToDelete || !canManage) return;
    setDeletingExpense(true);
    setFeedback({ type: '', text: '' });
    try {
      await api.expenses.remove(expenseToDelete.id);
      setFeedback({ type: 'success', text: `Deleted "${expenseToDelete.title}".` });
      setExpenseToDelete(null);
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to delete expense.' });
    } finally {
      setDeletingExpense(false);
    }
  };

  const openAddCategory = () => {
    setEditingCategory(null);
    setCategoryForm({ name: '', description: '' });
    setCategoryModalOpen(true);
  };

  const openEditCategory = (cat) => {
    setEditingCategory(cat);
    setCategoryForm({ name: cat.name || '', description: cat.description || '' });
    setCategoryModalOpen(true);
  };

  const handleSaveCategory = async (e) => {
    e.preventDefault();
    if (!canManage) return;
    setSavingCategory(true);
    setFeedback({ type: '', text: '' });
    try {
      if (editingCategory) {
        await api.expenses.updateCategory(editingCategory.id, categoryForm);
        setFeedback({ type: 'success', text: 'Expense type updated.' });
      } else {
        const res = await api.expenses.createCategory(categoryForm);
        if (expenseModalOpen && res?.data?.id) {
          setExpenseForm((f) => ({ ...f, category_id: res.data.id }));
        }
        setFeedback({ type: 'success', text: 'Expense type added.' });
      }
      setCategoryModalOpen(false);
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save expense type.' });
    } finally {
      setSavingCategory(false);
    }
  };

  const handleToggleCategory = async (cat) => {
    if (!canManage) return;
    setBusyCategoryId(cat.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.expenses.toggleCategoryStatus(cat.id, !cat.is_active);
      setFeedback({
        type: 'success',
        text: `${cat.name} ${cat.is_active ? 'deactivated' : 'activated'}.`
      });
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update expense type status.' });
    } finally {
      setBusyCategoryId(null);
    }
  };

  const handleResetFilters = () => {
    setFilters({
      startDate: monthStartIso(),
      endDate: todayIso(),
      categoryId: '',
      paymentMode: '',
      search: ''
    });
  };

  return (
    <div className="ui-page-stack">
      {/* Header Card */}
      <div
        className="ui-card"
        style={{
          padding: '1.1rem 1.25rem',
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '0.85rem'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
          <div
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '10px',
              background: 'var(--color-primary-tint)',
              border: '1px solid var(--color-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            <Wallet size={20} color="var(--color-primary)" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700, color: 'var(--color-heading)' }}>
                Expenses &amp; Expense Types
              </h2>
              <Badge variant="secondary">{activeCategories.length} Active Types</Badge>
            </div>
            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.2rem' }}>
              Track operational costs and configure custom expense categories for your outlet.
            </div>
          </div>
        </div>

        {canManage && (
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <Button size="sm" variant="secondary" onClick={openAddCategory}>
              <Tags className="ui-icon" aria-hidden="true" />
              Add Expense Type
            </Button>
            <Button size="sm" variant="primary" onClick={openAddExpense}>
              <Plus className="ui-icon" aria-hidden="true" />
              Add Expense
            </Button>
          </div>
        )}
      </div>

      {/* Sub-navigation Tabs */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem' }}>
        <Button
          size="sm"
          variant={activeTab === 'ledger' ? 'primary' : 'secondary'}
          onClick={() => setActiveTab('ledger')}
        >
          <Receipt className="ui-icon" aria-hidden="true" />
          Expenses Ledger
        </Button>
        <Button
          size="sm"
          variant={activeTab === 'types' ? 'primary' : 'secondary'}
          onClick={() => setActiveTab('types')}
        >
          <Tags className="ui-icon" aria-hidden="true" />
          Expense Types ({categories.length})
        </Button>
      </div>

      {error && <Alert type="danger" onClose={() => setError('')}>{error}</Alert>}
      {feedback.text && (
        <Alert type={feedback.type} onClose={() => setFeedback({ type: '', text: '' })}>
          {feedback.text}
        </Alert>
      )}

      {/* Tab 1: Expenses Ledger */}
      {activeTab === 'ledger' && (
        <div className="ui-page-stack">
          {/* Summary KPI Grid */}
          <div className="saas-kpi-grid" style={{ marginBottom: 0 }}>
            <div className="saas-kpi-card">
              <div className="saas-kpi-label">Total Expenses</div>
              <div className="saas-kpi-value mono">₹{Number(summary.total_amount || 0).toFixed(2)}</div>
              <div className="saas-kpi-sub">{summary.count} recorded {summary.count === 1 ? 'entry' : 'entries'}</div>
            </div>
            <div className="saas-kpi-card">
              <div className="saas-kpi-label">Cash Paid</div>
              <div className="saas-kpi-value mono">₹{Number(summary.cash_amount || 0).toFixed(2)}</div>
              <div className="saas-kpi-sub">Petty cash &amp; drawer</div>
            </div>
            <div className="saas-kpi-card">
              <div className="saas-kpi-label">Digital / Bank</div>
              <div className="saas-kpi-value mono">₹{Number(summary.digital_amount || 0).toFixed(2)}</div>
              <div className="saas-kpi-sub">UPI, card &amp; bank transfers</div>
            </div>
            <div className="saas-kpi-card">
              <div className="saas-kpi-label">Top Category</div>
              <div className="saas-kpi-value" style={{ fontSize: '1.15rem', lineHeight: 1.35 }}>
                {summary.top_category || '—'}
              </div>
              <div className="saas-kpi-sub mono">
                {summary.top_category ? `₹${Number(summary.top_category_amount || 0).toFixed(2)}` : 'No entries in range'}
              </div>
            </div>
          </div>

          {/* Filter Bar */}
          <div
            className="ui-card"
            style={{
              padding: '1rem 1.15rem',
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              gap: '0.75rem',
              alignItems: 'end'
            }}
          >
            <div>
              <label className="form-label">Search</label>
              <div style={{ position: 'relative' }}>
                <input
                  type="text"
                  className="form-control"
                  placeholder="Title, vendor, ref..."
                  value={filters.search}
                  onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
                />
              </div>
            </div>
            <div>
              <label className="form-label">Expense Type</label>
              <select
                className="form-control"
                value={filters.categoryId}
                onChange={(e) => setFilters((f) => ({ ...f, categoryId: e.target.value }))}
              >
                <option value="">All Types</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}{!cat.is_active ? ' (Inactive)' : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="form-label">Payment Mode</label>
              <select
                className="form-control"
                value={filters.paymentMode}
                onChange={(e) => setFilters((f) => ({ ...f, paymentMode: e.target.value }))}
              >
                <option value="">All Modes</option>
                {PAYMENT_MODES.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="form-label">From Date</label>
              <input
                type="date"
                className="form-control"
                value={filters.startDate}
                onChange={(e) => setFilters((f) => ({ ...f, startDate: e.target.value }))}
              />
            </div>
            <div>
              <label className="form-label">To Date</label>
              <input
                type="date"
                className="form-control"
                value={filters.endDate}
                onChange={(e) => setFilters((f) => ({ ...f, endDate: e.target.value }))}
              />
            </div>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <Button size="sm" variant="secondary" onClick={handleResetFilters}>
                <RotateCcw className="ui-icon" aria-hidden="true" />
                Reset
              </Button>
            </div>
          </div>

          {/* Expenses Table */}
          <div className="ui-card" style={{ padding: 0, overflow: 'hidden' }}>
            {loading ? (
              <div style={{ padding: '2.5rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                Loading expenses...
              </div>
            ) : expenses.length === 0 ? (
              <EmptyState
                icon={<Search className="ui-icon" aria-hidden="true" />}
                title="No Expenses Found"
                description="Record your first expense or adjust the date and type filters above."
              />
            ) : (
              <TableScrollContainer>
                <table className="ui-table admin-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Expense</th>
                      <th>Type</th>
                      <th>Vendor / Ref</th>
                      <th>Mode</th>
                      <th style={{ textAlign: 'right' }}>Amount</th>
                      {canManage && <th style={{ textAlign: 'right' }}>Actions</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {expenses.map((item) => (
                      <tr key={item.id}>
                        <td className="mono" style={{ whiteSpace: 'nowrap' }}>{item.expense_date}</td>
                        <td>
                          <div style={{ fontWeight: 600, color: 'var(--color-heading)' }}>{item.title}</div>
                          {(item.brand_name || item.notes) && (
                            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                              {[item.brand_name, item.notes].filter(Boolean).join(' · ')}
                            </div>
                          )}
                        </td>
                        <td>
                          <Badge variant="secondary">{item.category_name}</Badge>
                        </td>
                        <td>
                          <div style={{ fontSize: '0.82rem' }}>{item.vendor_name || '—'}</div>
                          {item.reference_number && (
                            <div className="mono" style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)' }}>
                              Ref: {item.reference_number}
                            </div>
                          )}
                        </td>
                        <td>{PAYMENT_MODE_LABELS[item.payment_mode] || item.payment_mode}</td>
                        <td className="mono" style={{ textAlign: 'right', fontWeight: 700, color: 'var(--color-heading)' }}>
                          ₹{Number(item.amount).toFixed(2)}
                        </td>
                        {canManage && (
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                              <Button size="sm" variant="secondary" onClick={() => openEditExpense(item)}>
                                <Pencil className="ui-icon" aria-hidden="true" />
                                Edit
                              </Button>
                              <Button size="sm" variant="danger" onClick={() => setExpenseToDelete(item)}>
                                <Trash2 className="ui-icon" aria-hidden="true" />
                              </Button>
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScrollContainer>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Expense Types */}
      {activeTab === 'types' && (
        <div className="ui-card" style={{ padding: 0, overflow: 'hidden' }}>
          <TableScrollContainer>
            <table className="ui-table admin-table">
              <thead>
                <tr>
                  <th>Expense Type</th>
                  <th>Description</th>
                  <th>Entries</th>
                  <th>Total Recorded</th>
                  <th>Status</th>
                  {canManage && <th style={{ textAlign: 'right' }}>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {categories.length === 0 ? (
                  <tr>
                    <td colSpan={canManage ? 6 : 5} style={{ textAlign: 'center', padding: '2rem', color: 'var(--color-text-muted)' }}>
                      No expense types configured yet.
                    </td>
                  </tr>
                ) : (
                  categories.map((cat) => (
                    <tr key={cat.id}>
                      <td style={{ fontWeight: 700, color: 'var(--color-heading)' }}>{cat.name}</td>
                      <td style={{ color: 'var(--color-text-muted)', fontSize: '0.82rem' }}>{cat.description || '—'}</td>
                      <td className="mono">{cat.expense_count}</td>
                      <td className="mono" style={{ fontWeight: 600 }}>₹{Number(cat.total_amount || 0).toFixed(2)}</td>
                      <td>
                        <Badge variant={cat.is_active ? 'success' : 'secondary'}>
                          {cat.is_active ? 'Active' : 'Inactive'}
                        </Badge>
                      </td>
                      {canManage && (
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                            <Button size="sm" variant="secondary" onClick={() => openEditCategory(cat)}>
                              <Pencil className="ui-icon" aria-hidden="true" />
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={busyCategoryId === cat.id}
                              onClick={() => handleToggleCategory(cat)}
                            >
                              <Power className="ui-icon" aria-hidden="true" />
                              {cat.is_active ? 'Deactivate' : 'Activate'}
                            </Button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* Add / Edit Expense Modal */}
      {expenseModalOpen && (
        <Modal
          isOpen
          onClose={() => setExpenseModalOpen(false)}
          title={editingExpense ? 'Edit Expense' : 'Add New Expense'}
        >
          <form onSubmit={handleSaveExpense} className="ui-page-stack">
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                <label className="form-label" style={{ marginBottom: 0 }}>Expense Type *</label>
                {canManage && (
                  <button
                    type="button"
                    onClick={openAddCategory}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--color-primary)',
                      fontSize: '0.78rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      padding: 0
                    }}
                  >
                    + New Expense Type
                  </button>
                )}
              </div>
              <select
                className="form-control"
                required
                value={expenseForm.category_id}
                onChange={(e) => setExpenseForm((f) => ({ ...f, category_id: e.target.value }))}
              >
                <option value="">Select expense type...</option>
                {categories
                  .filter((c) => c.is_active || c.id === expenseForm.category_id)
                  .map((cat) => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
              </select>
            </div>

            <div>
              <label className="form-label">Title / Description *</label>
              <input
                type="text"
                className="form-control"
                required
                maxLength={160}
                placeholder="e.g. Milk & Coffee Beans Delivery"
                value={expenseForm.title}
                onChange={(e) => setExpenseForm((f) => ({ ...f, title: e.target.value }))}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.75rem' }}>
              <div>
                <label className="form-label">Amount (₹) *</label>
                <input
                  type="number"
                  className="form-control"
                  required
                  min="0.01"
                  step="0.01"
                  placeholder="0.00"
                  value={expenseForm.amount}
                  onChange={(e) => setExpenseForm((f) => ({ ...f, amount: e.target.value }))}
                />
              </div>
              <div>
                <label className="form-label">Date *</label>
                <input
                  type="date"
                  className="form-control"
                  required
                  value={expenseForm.expense_date}
                  onChange={(e) => setExpenseForm((f) => ({ ...f, expense_date: e.target.value }))}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.75rem' }}>
              <div>
                <label className="form-label">Payment Mode</label>
                <select
                  className="form-control"
                  value={expenseForm.payment_mode}
                  onChange={(e) => setExpenseForm((f) => ({ ...f, payment_mode: e.target.value }))}
                >
                  {PAYMENT_MODES.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>
              {brands.length > 0 && (
                <div>
                  <label className="form-label">Brand (Optional)</label>
                  <select
                    className="form-control"
                    value={expenseForm.brand_id}
                    onChange={(e) => setExpenseForm((f) => ({ ...f, brand_id: e.target.value }))}
                  >
                    <option value="">All / Shared</option>
                    {brands.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.75rem' }}>
              <div>
                <label className="form-label">Vendor / Payee</label>
                <input
                  type="text"
                  className="form-control"
                  maxLength={150}
                  placeholder="Optional"
                  value={expenseForm.vendor_name}
                  onChange={(e) => setExpenseForm((f) => ({ ...f, vendor_name: e.target.value }))}
                />
              </div>
              <div>
                <label className="form-label">Bill / Ref #</label>
                <input
                  type="text"
                  className="form-control"
                  maxLength={100}
                  placeholder="Optional"
                  value={expenseForm.reference_number}
                  onChange={(e) => setExpenseForm((f) => ({ ...f, reference_number: e.target.value }))}
                />
              </div>
            </div>

            <div>
              <label className="form-label">Notes</label>
              <textarea
                className="form-control"
                rows={2}
                placeholder="Any additional notes..."
                value={expenseForm.notes}
                onChange={(e) => setExpenseForm((f) => ({ ...f, notes: e.target.value }))}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button size="sm" variant="secondary" onClick={() => setExpenseModalOpen(false)} disabled={savingExpense}>
                Cancel
              </Button>
              <Button size="sm" type="submit" variant="primary" disabled={savingExpense}>
                {savingExpense ? 'Saving...' : editingExpense ? 'Update Expense' : 'Save Expense'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Add / Edit Expense Type Modal */}
      {categoryModalOpen && (
        <Modal
          isOpen
          onClose={() => setCategoryModalOpen(false)}
          title={editingCategory ? 'Edit Expense Type' : 'Add Expense Type'}
        >
          <form onSubmit={handleSaveCategory} className="ui-page-stack">
            <div>
              <label className="form-label">Type Name *</label>
              <input
                type="text"
                className="form-control"
                required
                maxLength={100}
                placeholder="e.g. Electricity, Delivery Rider, Dairy & Milk"
                value={categoryForm.name}
                onChange={(e) => setCategoryForm((f) => ({ ...f, name: e.target.value }))}
              />
            </div>
            <div>
              <label className="form-label">Description (Optional)</label>
              <textarea
                className="form-control"
                rows={2}
                placeholder="What expenses belong under this type?"
                value={categoryForm.description}
                onChange={(e) => setCategoryForm((f) => ({ ...f, description: e.target.value }))}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button size="sm" variant="secondary" onClick={() => setCategoryModalOpen(false)} disabled={savingCategory}>
                Cancel
              </Button>
              <Button size="sm" type="submit" variant="primary" disabled={savingCategory}>
                {savingCategory ? 'Saving...' : editingCategory ? 'Update Type' : 'Create Type'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Delete Expense Confirmation Modal */}
      {expenseToDelete && (
        <Modal
          isOpen
          onClose={() => setExpenseToDelete(null)}
          title="Delete Expense Entry?"
        >
          <div className="ui-page-stack">
            <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--color-text)' }}>
              Are you sure you want to delete <strong>{expenseToDelete.title}</strong> (₹{Number(expenseToDelete.amount).toFixed(2)})?
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button size="sm" variant="secondary" onClick={() => setExpenseToDelete(null)} disabled={deletingExpense}>
                Cancel
              </Button>
              <Button size="sm" variant="danger" onClick={handleDeleteExpense} disabled={deletingExpense}>
                {deletingExpense ? 'Deleting...' : 'Delete Expense'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default ExpensesAdmin;
