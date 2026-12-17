import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { PageHeader, SearchBar, FilterGroup, TableScrollContainer, EmptyState } from '../common/PagePrimitives';
import { ReceiptModal } from '../pos/ReceiptModal';
import { CustomerPointsSection } from './CustomerPointsSection';
import { CustomerRewardWallet } from './CustomerRewardWallet';
import { CustomerRegistrationQrSection } from './CustomerRegistrationQrSection';
import {
  CUSTOMER_PROFILE_TABS,
  formatINRCurrency,
  validateProfileDateRange,
  mapCustomerOverview,
  getPurchaseStatusBadge,
  buildCustomerHistoryQuery
} from '../../utils/customerProfile';
import { UserPlus, Eye, Pencil, Power, RefreshCw } from 'lucide-react';

const STATUS_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'inactive', label: 'Inactive' }
];

function formatDate(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString('en-IN', {
      year: 'numeric',
      month: 'short',
      day: '2-digit'
    });
  } catch {
    return '—';
  }
}

export function CustomerAdmin() {
  const { hasPermission } = useAuth();
  const canCreate = hasPermission('customer:create');
  const canUpdate = hasPermission('customer:update');
  const canManageStatus = hasPermission('customer:manage_status');
  const canViewQrReg = hasPermission('customer_registration:read');
  const [adminView, setAdminView] = useState('directory');
  const [waConnectInfo, setWaConnectInfo] = useState(null);
  const [waConnectLoading, setWaConnectLoading] = useState(false);
  useEffect(() => {
    setWaConnectInfo(null);
  }, [selectedCustomer?.id]);
  const [sourceFilter, setSourceFilter] = useState('all');
  const canManageConsent = hasPermission('customer:manage_consent');
  const canViewInvoiceDetails = hasPermission('order:read');

  const [customers, setCustomers] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, totalPages: 1 });
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(1);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  // Add Customer Modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [addForm, setAddForm] = useState({
    fullName: '',
    phone: '',
    email: '',
    loyaltyConsent: false,
    whatsappConsent: false
  });
  const [addError, setAddError] = useState('');
  const [savingAdd, setSavingAdd] = useState(false);

  // Profile / Edit / Consent / Activity / Purchase History Modal
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [editingProfile, setEditingProfile] = useState(false);
  const [editForm, setEditForm] = useState({ fullName: '', phone: '', email: '' });
  const [profileError, setProfileError] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileTab, setProfileTab] = useState('overview');
  const profileSeqRef = useRef(0);

  // Summary state
  const [summaryData, setSummaryData] = useState(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [summaryError, setSummaryError] = useState('');

  // Shared date filter + separate paginated state for purchases & activity
  const [historyDates, setHistoryDates] = useState({ startDate: '', endDate: '', status: 'all' });
  const [appliedDates, setAppliedDates] = useState({ startDate: '', endDate: '', status: 'all' });
  const [dateFilterError, setDateFilterError] = useState('');

  const [purchases, setPurchases] = useState([]);
  const [purchasesPage, setPurchasesPage] = useState(1);
  const [purchasesPagination, setPurchasesPagination] = useState({ page: 1, limit: 10, total: 0, totalPages: 1 });
  const [loadingPurchases, setLoadingPurchases] = useState(false);
  const [purchasesError, setPurchasesError] = useState('');

  const [activityRows, setActivityRows] = useState([]);
  const [activityPage, setActivityPage] = useState(1);
  const [activityPagination, setActivityPagination] = useState({ page: 1, limit: 14, total: 0, totalPages: 1 });
  const [loadingActivity, setLoadingActivity] = useState(false);
  const [activityError, setActivityError] = useState('');

  // Existing Invoice / Receipt modal integration
  const [companyInfo, setCompanyInfo] = useState(null);
  const [selectedInvoiceDetail, setSelectedInvoiceDetail] = useState(null);
  const [loadingInvoiceDetail, setLoadingInvoiceDetail] = useState(false);

  const fetchCustomers = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.customers.list({
        search: search.trim(),
        status: statusFilter,
        ...(sourceFilter !== 'all' ? { registrationSource: sourceFilter } : {}),
        page,
        limit: 20
      });
      setCustomers(res?.items || []);
      setPagination(res?.pagination || { page: 1, limit: 20, total: 0, totalPages: 1 });
    } catch (err) {
      setError(err.message || 'Failed to load customers.');
    } finally {
      setLoading(false);
    }
  }, [search, statusFilter, sourceFilter, page]);

  useEffect(() => {
    fetchCustomers();
  }, [fetchCustomers]);

  const handleSearchChange = (val) => {
    setSearch(val);
    setPage(1);
  };

  const handleStatusFilterChange = (val) => {
    setStatusFilter(val);
    setPage(1);
  };

  const handleOpenAdd = () => {
    setAddForm({
      fullName: '',
      phone: '',
      email: '',
      loyaltyConsent: false,
      whatsappConsent: false
    });
    setAddError('');
    setShowAddModal(true);
  };

  const handleCreateCustomer = async (e) => {
    e.preventDefault();
    setAddError('');

    if (!addForm.fullName.trim() || addForm.fullName.trim().length < 2) {
      setAddError('Customer name must be at least 2 characters.');
      return;
    }
    if (!addForm.phone.trim()) {
      setAddError('Mobile number is required.');
      return;
    }

    setSavingAdd(true);
    try {
      await api.customers.create({
        fullName: addForm.fullName.trim(),
        phone: addForm.phone.trim(),
        email: addForm.email.trim() || null,
        loyaltyConsent: Boolean(addForm.loyaltyConsent),
        whatsappConsent: Boolean(addForm.whatsappConsent),
        registrationSource: 'ADMIN',
        collectionSource: 'ADMIN'
      });
      setShowAddModal(false);
      setFeedback({ type: 'success', text: 'Customer registered successfully.' });
      await fetchCustomers();
    } catch (err) {
      setAddError(err.message || 'Failed to register customer.');
    } finally {
      setSavingAdd(false);
    }
  };

  const loadSummary = useCallback(async (customerId, seq) => {
    setLoadingSummary(true);
    setSummaryError('');
    try {
      const res = await api.customers.getSummary(customerId);
      if (seq !== profileSeqRef.current) return;
      setSummaryData(res?.data || res);
    } catch (err) {
      if (seq !== profileSeqRef.current) return;
      setSummaryError(err.message || 'Failed to load customer metrics.');
    } finally {
      if (seq === profileSeqRef.current) {
        setLoadingSummary(false);
      }
    }
  }, []);

  const loadPurchases = useCallback(async (customerId, filters, targetPage, seq) => {
    setLoadingPurchases(true);
    setPurchasesError('');
    try {
      const query = buildCustomerHistoryQuery({
        startDate: filters.startDate,
        endDate: filters.endDate,
        status: filters.status,
        page: targetPage,
        limit: 10
      });
      const res = await api.customers.getPurchases(customerId, query);
      if (seq !== profileSeqRef.current) return;
      const payload = res?.data || res;
      setPurchases(payload?.items || []);
      setPurchasesPagination(payload?.pagination || { page: targetPage, limit: 10, total: 0, totalPages: 1 });
    } catch (err) {
      if (seq !== profileSeqRef.current) return;
      setPurchasesError(err.message || 'Failed to load purchase history.');
    } finally {
      if (seq === profileSeqRef.current) {
        setLoadingPurchases(false);
      }
    }
  }, []);

  const loadActivity = useCallback(async (customerId, filters, targetPage, seq) => {
    setLoadingActivity(true);
    setActivityError('');
    try {
      const query = buildCustomerHistoryQuery({
        startDate: filters.startDate,
        endDate: filters.endDate,
        page: targetPage,
        limit: 14
      });
      const res = await api.customers.getActivity(customerId, query);
      if (seq !== profileSeqRef.current) return;
      const payload = res?.data || res;
      setActivityRows(payload?.items || []);
      setActivityPagination(payload?.pagination || { page: targetPage, limit: 14, total: 0, totalPages: 1 });
    } catch (err) {
      if (seq !== profileSeqRef.current) return;
      setActivityError(err.message || 'Failed to load activity history.');
    } finally {
      if (seq === profileSeqRef.current) {
        setLoadingActivity(false);
      }
    }
  }, []);

  const openProfile = async (customerId) => {
    const seq = ++profileSeqRef.current;
    setLoadingProfile(true);
    setProfileError('');
    setEditingProfile(false);
    setProfileTab('overview');
    setSummaryData(null);
    setSummaryError('');
    setPurchases([]);
    setPurchasesError('');
    setPurchasesPage(1);
    setActivityRows([]);
    setActivityError('');
    setActivityPage(1);
    setHistoryDates({ startDate: '', endDate: '', status: 'all' });
    setAppliedDates({ startDate: '', endDate: '', status: 'all' });
    setDateFilterError('');
    try {
      const detail = await api.customers.getById(customerId);
      if (seq !== profileSeqRef.current) return;
      setSelectedCustomer(detail);
      setEditForm({
        fullName: detail.full_name || '',
        phone: detail.phone_e164 || '',
        email: detail.email || ''
      });
      loadSummary(customerId, seq);
    } catch (err) {
      if (seq === profileSeqRef.current) {
        setFeedback({ type: 'danger', text: err.message || 'Failed to load customer profile.' });
      }
    } finally {
      if (seq === profileSeqRef.current) {
        setLoadingProfile(false);
      }
    }
  };

  useEffect(() => {
    if (!selectedCustomer?.id) return;
    const seq = profileSeqRef.current;
    if (profileTab === 'purchases') {
      loadPurchases(selectedCustomer.id, appliedDates, purchasesPage, seq);
    } else if (profileTab === 'activity') {
      loadActivity(selectedCustomer.id, appliedDates, activityPage, seq);
    }
  }, [selectedCustomer?.id, profileTab, appliedDates, purchasesPage, activityPage, loadPurchases, loadActivity]);

  const handleApplyHistoryFilters = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    const check = validateProfileDateRange(historyDates.startDate, historyDates.endDate);
    if (!check.valid) {
      setDateFilterError(check.error);
      return;
    }
    setDateFilterError('');
    setPurchasesPage(1);
    setActivityPage(1);
    setAppliedDates({
      startDate: check.startDate,
      endDate: check.endDate,
      status: historyDates.status || 'all'
    });
  };

  const handleResetHistoryFilters = () => {
    setDateFilterError('');
    setHistoryDates({ startDate: '', endDate: '', status: 'all' });
    setAppliedDates({ startDate: '', endDate: '', status: 'all' });
    setPurchasesPage(1);
    setActivityPage(1);
  };

  const handleViewInvoiceDetail = async (invoiceId) => {
    if (!invoiceId || loadingInvoiceDetail) return;
    setLoadingInvoiceDetail(true);
    try {
      const [invRes, compRes] = await Promise.all([
        api.billing.getInvoice(invoiceId),
        companyInfo ? Promise.resolve(companyInfo) : api.company.get().catch(() => null)
      ]);
      const inv = invRes?.data || invRes;
      if (compRes && !companyInfo) {
        setCompanyInfo(compRes?.data || compRes);
      }
      setSelectedInvoiceDetail(inv);
    } catch (err) {
      setProfileError(err.message || 'Failed to load invoice details.');
    } finally {
      setLoadingInvoiceDetail(false);
    }
  };

  const handleSaveEdit = async (e) => {
    e.preventDefault();
    if (!selectedCustomer) return;
    setProfileError('');
    setSavingProfile(true);
    try {
      await api.customers.update(selectedCustomer.id, {
        fullName: editForm.fullName.trim(),
        phone: editForm.phone.trim(),
        email: editForm.email.trim() || null
      });
      setEditingProfile(false);
      setFeedback({ type: 'success', text: 'Customer details updated.' });
      await openProfile(selectedCustomer.id);
      await fetchCustomers();
    } catch (err) {
      setProfileError(err.message || 'Failed to update customer details.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleToggleStatus = async (customer) => {
    if (!customer) return;
    try {
      await api.customers.updateStatus(customer.id, !customer.is_active);
      setFeedback({
        type: 'success',
        text: `Customer ${!customer.is_active ? 'activated' : 'deactivated'} successfully.`
      });
      if (selectedCustomer?.id === customer.id) {
        await openProfile(customer.id);
      }
      await fetchCustomers();
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to update customer status.' });
    }
  };

  const handleConsentChange = async (consentType, nextGranted) => {
    if (!selectedCustomer) return;
    setProfileError('');
    setSavingProfile(true);
    try {
      const updated = await api.customers.recordConsent(selectedCustomer.id, {
        consentType,
        isGranted: nextGranted,
        collectionSource: 'ADMIN'
      });
      setSelectedCustomer(updated);
      setFeedback({ type: 'success', text: 'Customer consent updated.' });
      await fetchCustomers();
    } catch (err) {
      setProfileError(err.message || 'Failed to update consent.');
    } finally {
      setSavingProfile(false);
    }
  };

  return (
    <div className="ui-page-stack">
      <PageHeader
        title="Customers"
        subtitle="Manage customer profiles, normalized mobile identities, and communication consents."
        actions={
          canCreate ? (
            <Button variant="primary" onClick={handleOpenAdd}>
              <UserPlus className="ui-icon" aria-hidden="true" />
              Add Customer
            </Button>
          ) : null
        }
      />

      {feedback.text && (
        <Alert
          type={feedback.type || 'info'}
          onClose={() => setFeedback({ type: '', text: '' })}
        >
          {feedback.text}
        </Alert>
      )}

      {canViewQrReg && (
        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.25rem' }}>
          <Button
            size="sm"
            variant={adminView === 'directory' ? 'primary' : 'secondary'}
            onClick={() => setAdminView('directory')}
          >
            Customer Directory
          </Button>
          <Button
            size="sm"
            variant={adminView === 'qr' ? 'primary' : 'secondary'}
            onClick={() => setAdminView('qr')}
          >
            Registration QR Codes
          </Button>
        </div>
      )}

      {adminView === 'qr' && canViewQrReg ? (
        <CustomerRegistrationQrSection />
      ) : (
      <div className="ui-card">
        <div className="ui-toolbar" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', justifyContent: 'space-between', marginBottom: '1rem' }}>
          <SearchBar
            value={search}
            onChange={handleSearchChange}
            placeholder="Search by customer name or mobile number..."
          />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
            <select
              aria-label="Filter by registration source"
              className="form-control"
              value={sourceFilter}
              onChange={(e) => {
                setSourceFilter(e.target.value);
                setPage(1);
              }}
              style={{ width: 'auto' }}
            >
              <option value="all">All Sources</option>
              <option value="QR_REGISTRATION">QR Registration</option>
              <option value="ADMIN">Admin</option>
              <option value="CASHIER">Cashier</option>
              <option value="POS_CHECKOUT">POS Checkout</option>
            </select>
            <FilterGroup
              options={STATUS_FILTERS}
              value={statusFilter}
              onChange={handleStatusFilterChange}
            />
          </div>
        </div>

        {error && <Alert type="danger">{error}</Alert>}

        {loading ? (
          <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
            Loading customers...
          </div>
        ) : customers.length === 0 ? (
          <EmptyState
            title="No customers found"
            description={
              search || statusFilter !== 'all'
                ? 'Try adjusting your search query or status filter.'
                : 'Register your first customer to build the HealthyCafe CRM directory.'
            }
          />
        ) : (
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Mobile</th>
                  <th>Source</th>
                  <th>Registered</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {customers.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{c.full_name}</div>
                      {c.email && (
                        <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>{c.email}</div>
                      )}
                    </td>
                    <td className="mono">{c.phone_e164}</td>
                    <td>
                      <Badge variant="neutral">{c.registration_source}</Badge>
                      {c.registration_qr_name && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '0.2rem' }}>
                          QR: {c.registration_qr_name}
                        </div>
                      )}
                      <div style={{ fontSize: '0.72rem', color: c.phone_verification_status === 'VERIFIED' ? '#065F46' : '#64748B', marginTop: '0.15rem' }}>
                        Mobile: {c.phone_verification_status || 'UNVERIFIED'}
                      </div>
                    </td>
                    <td>{formatDate(c.created_at)}</td>
                    <td>
                      <Badge variant={c.is_active ? 'success' : 'danger'}>
                        {c.is_active ? 'Active' : 'Inactive'}
                      </Badge>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '0.4rem' }}>
                        <Button size="sm" variant="secondary" onClick={() => openProfile(c.id)}>
                          <Eye className="ui-icon" aria-hidden="true" />
                          Profile
                        </Button>
                        {canManageStatus && (
                          <Button
                            size="sm"
                            variant={c.is_active ? 'ghost' : 'secondary'}
                            onClick={() => handleToggleStatus(c)}
                            title={c.is_active ? 'Deactivate customer' : 'Activate customer'}
                          >
                            <Power className="ui-icon" aria-hidden="true" />
                            {c.is_active ? 'Deactivate' : 'Activate'}
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        )}

        {!loading && pagination.totalPages > 1 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '1rem', fontSize: '0.85rem' }}>
            <span style={{ color: 'var(--color-text-muted)' }}>
              Page {pagination.page} of {pagination.totalPages} ({pagination.total} customers)
            </span>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <Button
                size="sm"
                variant="secondary"
                disabled={pagination.page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={pagination.page >= pagination.totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </div>
      )}

      {/* Add Customer Modal */}
      {showAddModal && (
        <Modal
          isOpen={showAddModal}
          onClose={() => setShowAddModal(false)}
          title="Add Customer"
        >
          <form onSubmit={handleCreateCustomer} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            {addError && <Alert type="danger">{addError}</Alert>}

            <div>
              <label className="form-label" htmlFor="crm-add-name">Customer Name *</label>
              <input
                id="crm-add-name"
                type="text"
                className="form-control"
                value={addForm.fullName}
                onChange={(e) => setAddForm({ ...addForm, fullName: e.target.value })}
                placeholder="Enter full name"
                required
              />
            </div>

            <div>
              <label className="form-label" htmlFor="crm-add-phone">Mobile Number *</label>
              <input
                id="crm-add-phone"
                type="tel"
                className="form-control"
                value={addForm.phone}
                onChange={(e) => setAddForm({ ...addForm, phone: e.target.value })}
                placeholder="10-digit Indian or E.164 (e.g. +919876543210)"
                required
              />
            </div>

            <div>
              <label className="form-label" htmlFor="crm-add-email">Email (Optional)</label>
              <input
                id="crm-add-email"
                type="email"
                className="form-control"
                value={addForm.email}
                onChange={(e) => setAddForm({ ...addForm, email: e.target.value })}
                placeholder="customer@example.com"
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', padding: '0.75rem', background: 'var(--color-surface-subtle, #f7faf8)', borderRadius: '8px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={addForm.loyaltyConsent}
                  onChange={(e) => setAddForm({ ...addForm, loyaltyConsent: e.target.checked })}
                />
                <span>Customer consents to loyalty program participation</span>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={addForm.whatsappConsent}
                  onChange={(e) => setAddForm({ ...addForm, whatsappConsent: e.target.checked })}
                />
                <span>Customer consents to WhatsApp promotional communication</span>
              </label>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowAddModal(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={savingAdd}>
                {savingAdd ? 'Saving...' : 'Register Customer'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Customer Profile Modal */}
      {(selectedCustomer || loadingProfile) && (
        <Modal
          isOpen={Boolean(selectedCustomer || loadingProfile)}
          onClose={() => {
            profileSeqRef.current += 1;
            setSelectedCustomer(null);
            setSelectedInvoiceDetail(null);
          }}
          maxWidth="820px"
          title={selectedCustomer ? `Customer Profile — ${selectedCustomer.full_name}` : 'Loading Profile...'}
        >
          {loadingProfile ? (
            <div style={{ padding: '1.5rem', textAlign: 'center' }}>Loading profile...</div>
          ) : selectedCustomer && (() => {
            const overview = mapCustomerOverview(summaryData);
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                {profileError && <Alert type="danger">{profileError}</Alert>}

                {/* Profile Section Tabs */}
                <div
                  role="tablist"
                  aria-label="Customer profile sections"
                  style={{
                    display: 'flex',
                    gap: '0.5rem',
                    borderBottom: '1px solid var(--color-border, #e2e8f0)',
                    paddingBottom: '0.6rem',
                    flexWrap: 'wrap'
                  }}
                >
                  {[...CUSTOMER_PROFILE_TABS, { id: 'points', label: 'Points Ledger' }, { id: 'rewards', label: 'Reward Wallet' }].map((tab) => (
                    <Button
                      key={tab.id}
                      type="button"
                      size="sm"
                      role="tab"
                      aria-selected={profileTab === tab.id}
                      variant={profileTab === tab.id ? 'primary' : 'secondary'}
                      onClick={() => setProfileTab(tab.id)}
                    >
                      {tab.label}
                    </Button>
                  ))}
                </div>

                {profileTab === 'overview' && (
                  <>
                    {!editingProfile ? (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.75rem', fontSize: '0.9rem' }}>
                        <div>
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>Full Name</div>
                          <div style={{ fontWeight: 600 }}>{selectedCustomer.full_name}</div>
                        </div>
                        <div>
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>Mobile Number</div>
                          <div className="mono">{selectedCustomer.phone_e164}</div>
                        </div>
                        <div>
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>Email</div>
                          <div>{selectedCustomer.email || '—'}</div>
                        </div>
                        <div>
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>Status</div>
                          <Badge variant={selectedCustomer.is_active ? 'success' : 'danger'}>
                            {selectedCustomer.is_active ? 'Active' : 'Inactive'}
                          </Badge>
                        </div>
                        <div>
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>Registration Source</div>
                          <div>{selectedCustomer.registration_source}</div>
                        </div>
                        <div>
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>Registered On</div>
                          <div>{formatDate(selectedCustomer.created_at)}</div>
                        </div>
                      </div>
                    ) : (
                      <form onSubmit={handleSaveEdit} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                        <div>
                          <label className="form-label" htmlFor="crm-edit-name">Customer Name</label>
                          <input
                            id="crm-edit-name"
                            type="text"
                            className="form-control"
                            value={editForm.fullName}
                            onChange={(e) => setEditForm({ ...editForm, fullName: e.target.value })}
                            required
                          />
                        </div>
                        <div>
                          <label className="form-label" htmlFor="crm-edit-phone">Mobile Number</label>
                          <input
                            id="crm-edit-phone"
                            type="tel"
                            className="form-control"
                            value={editForm.phone}
                            onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                            required
                          />
                        </div>
                        <div>
                          <label className="form-label" htmlFor="crm-edit-email">Email</label>
                          <input
                            id="crm-edit-email"
                            type="email"
                            className="form-control"
                            value={editForm.email}
                            onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                          />
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                          <Button type="button" variant="secondary" onClick={() => setEditingProfile(false)}>
                            Cancel
                          </Button>
                          <Button type="submit" variant="primary" disabled={savingProfile}>
                            {savingProfile ? 'Saving...' : 'Save Changes'}
                          </Button>
                        </div>
                      </form>
                    )}

                    {/* Purchase-Derived Spending & Visit Summary */}
                    <div style={{ borderTop: '1px solid var(--color-border, #e2e8f0)', paddingTop: '0.75rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.6rem' }}>
                        <div style={{ fontWeight: 600 }}>Purchase &amp; Activity Summary</div>
                        {summaryError && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => loadSummary(selectedCustomer.id, profileSeqRef.current)}
                          >
                            <RefreshCw className="ui-icon" aria-hidden="true" />
                            Retry
                          </Button>
                        )}
                      </div>

                      {loadingSummary ? (
                        <div style={{ padding: '0.75rem', color: 'var(--color-text-muted)', fontSize: '0.85rem' }}>
                          Loading purchase summary...
                        </div>
                      ) : summaryError ? (
                        <Alert type="danger">{summaryError}</Alert>
                      ) : (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                            gap: '0.65rem'
                          }}
                        >
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Completed Purchases</div>
                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{overview.completedPurchases}</div>
                          </div>
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Distinct Purchase Days</div>
                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{overview.distinctPurchaseDays}</div>
                          </div>
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
                            <div style={{ fontSize: '0.72rem', color: '#166534' }}>Net Lifetime Spending</div>
                            <div style={{ fontWeight: 700, fontSize: '1.05rem', color: '#0A3D29' }}>{formatINRCurrency(overview.netSpend)}</div>
                          </div>
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Lifetime Refunds</div>
                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{formatINRCurrency(overview.lifetimeRefunds)}</div>
                          </div>
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Average Order Value</div>
                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{formatINRCurrency(overview.averageOrderValue)}</div>
                          </div>
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>First Purchase</div>
                            <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>{formatDate(overview.firstPurchaseDate)}</div>
                          </div>
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Last Purchase</div>
                            <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>{formatDate(overview.lastPurchaseDate)}</div>
                          </div>
                          <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Days Since Last Purchase</div>
                            <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>
                              {overview.daysSinceLastPurchase !== null ? overview.daysSinceLastPurchase : '—'}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    <CustomerPointsSection
                      customer={selectedCustomer}
                      mode="summary"
                      canViewInvoiceDetails={canViewInvoiceDetails}
                    />
                  </>
                )}

                {profileTab === 'points' && (
                  <CustomerPointsSection
                    customer={selectedCustomer}
                    mode="ledger"
                    canViewInvoiceDetails={canViewInvoiceDetails}
                    onOpenInvoice={handleOpenInvoice}
                  />
                )}

                {profileTab === 'rewards' && (
                  <CustomerRewardWallet customer={selectedCustomer} />
                )}

                {profileTab === 'purchases' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                    <form
                      onSubmit={handleApplyHistoryFilters}
                      style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'flex-end' }}
                    >
                      <div>
                        <label className="form-label" htmlFor="crm-purch-start" style={{ fontSize: '0.75rem' }}>From</label>
                        <input
                          id="crm-purch-start"
                          type="date"
                          className="form-control"
                          value={historyDates.startDate}
                          onChange={(e) => setHistoryDates({ ...historyDates, startDate: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="crm-purch-end" style={{ fontSize: '0.75rem' }}>To</label>
                        <input
                          id="crm-purch-end"
                          type="date"
                          className="form-control"
                          value={historyDates.endDate}
                          onChange={(e) => setHistoryDates({ ...historyDates, endDate: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="crm-purch-status" style={{ fontSize: '0.75rem' }}>Status</label>
                        <select
                          id="crm-purch-status"
                          className="form-control"
                          value={historyDates.status}
                          onChange={(e) => setHistoryDates({ ...historyDates, status: e.target.value })}
                        >
                          <option value="all">All</option>
                          <option value="valid">Valid Purchases</option>
                          <option value="PAID">Paid</option>
                          <option value="REFUNDED">Refunded</option>
                          <option value="VOIDED">Voided</option>
                          <option value="DELETED">Deleted</option>
                          <option value="PENDING">Pending</option>
                        </select>
                      </div>
                      <Button type="submit" size="sm" variant="primary">Apply</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={handleResetHistoryFilters}>Reset</Button>
                    </form>

                    {dateFilterError && <Alert type="danger">{dateFilterError}</Alert>}

                    {loadingPurchases ? (
                      <div style={{ padding: '1.25rem', textAlign: 'center' }}>Loading purchase history...</div>
                    ) : purchasesError ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <Alert type="danger">{purchasesError}</Alert>
                        <div>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => loadPurchases(selectedCustomer.id, appliedDates, purchasesPage, profileSeqRef.current)}
                          >
                            Retry
                          </Button>
                        </div>
                      </div>
                    ) : purchases.length === 0 ? (
                      <EmptyState
                        title="No purchase history"
                        description="No invoices have been associated with this customer for the selected filters."
                      />
                    ) : (
                      <>
                        <TableScrollContainer>
                          <table className="ui-table">
                            <thead>
                              <tr>
                                <th>Invoice #</th>
                                <th>Date</th>
                                <th>Order Type</th>
                                <th>Invoice Amt</th>
                                <th>Refund Adj.</th>
                                <th>Net Amt</th>
                                <th>Status</th>
                                {canViewInvoiceDetails && <th>Details</th>}
                              </tr>
                            </thead>
                            <tbody>
                              {purchases.map((row) => {
                                const badge = getPurchaseStatusBadge(row);
                                return (
                                  <tr key={row.invoice_id}>
                                    <td className="mono">{row.invoice_number}</td>
                                    <td>{formatDate(row.business_date)}</td>
                                    <td>{row.order_type}</td>
                                    <td>{formatINRCurrency(row.original_total)}</td>
                                    <td>{formatINRCurrency(row.refund_adjustment)}</td>
                                    <td style={{ fontWeight: 600 }}>{formatINRCurrency(row.net_amount)}</td>
                                    <td><Badge variant={badge.variant}>{badge.label}</Badge></td>
                                    {canViewInvoiceDetails && (
                                      <td>
                                        <Button
                                          size="sm"
                                          variant="secondary"
                                          disabled={loadingInvoiceDetail}
                                          onClick={() => handleViewInvoiceDetail(row.invoice_id)}
                                        >
                                          <Eye className="ui-icon" aria-hidden="true" />
                                          View
                                        </Button>
                                      </td>
                                    )}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </TableScrollContainer>

                        {purchasesPagination.totalPages > 1 && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                              Page {purchasesPagination.page} of {purchasesPagination.totalPages} ({purchasesPagination.total} total)
                            </span>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={purchasesPage <= 1}
                                onClick={() => setPurchasesPage((p) => Math.max(1, p - 1))}
                              >
                                Previous
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={purchasesPage >= purchasesPagination.totalPages}
                                onClick={() => setPurchasesPage((p) => p + 1)}
                              >
                                Next
                              </Button>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {profileTab === 'activity' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                    <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                      Purchase-derived activity grouped by business date ({overview.timezone}). Qualifying purchase days exclude voided, deleted, pending, and fully refunded orders.
                    </div>

                    <form
                      onSubmit={handleApplyHistoryFilters}
                      style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'flex-end' }}
                    >
                      <div>
                        <label className="form-label" htmlFor="crm-act-start" style={{ fontSize: '0.75rem' }}>From</label>
                        <input
                          id="crm-act-start"
                          type="date"
                          className="form-control"
                          value={historyDates.startDate}
                          onChange={(e) => setHistoryDates({ ...historyDates, startDate: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="form-label" htmlFor="crm-act-end" style={{ fontSize: '0.75rem' }}>To</label>
                        <input
                          id="crm-act-end"
                          type="date"
                          className="form-control"
                          value={historyDates.endDate}
                          onChange={(e) => setHistoryDates({ ...historyDates, endDate: e.target.value })}
                        />
                      </div>
                      <Button type="submit" size="sm" variant="primary">Apply</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={handleResetHistoryFilters}>Reset</Button>
                    </form>

                    {dateFilterError && <Alert type="danger">{dateFilterError}</Alert>}

                    {loadingActivity ? (
                      <div style={{ padding: '1.25rem', textAlign: 'center' }}>Loading activity history...</div>
                    ) : activityError ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <Alert type="danger">{activityError}</Alert>
                        <div>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => loadActivity(selectedCustomer.id, appliedDates, activityPage, profileSeqRef.current)}
                          >
                            Retry
                          </Button>
                        </div>
                      </div>
                    ) : activityRows.length === 0 ? (
                      <EmptyState
                        title="No activity history"
                        description="No purchase activity recorded for this customer in the selected date range."
                      />
                    ) : (
                      <>
                        <TableScrollContainer>
                          <table className="ui-table">
                            <thead>
                              <tr>
                                <th>Business Date</th>
                                <th>Day Status</th>
                                <th>Valid Bills</th>
                                <th>Gross</th>
                                <th>Refund Adj.</th>
                                <th>Net Amount</th>
                              </tr>
                            </thead>
                            <tbody>
                              {activityRows.map((day) => (
                                <tr key={`${day.activity_date}-${day.activity_type || 'PURCHASE_DAY'}`}>
                                  <td>{formatDate(day.activity_date)}</td>
                                  <td>
                                    {day.activity_type === 'GROUP_PARTICIPATION' ? (
                                      <Badge variant="info">
                                        Group Participation ({day.group_participation_count || 1})
                                      </Badge>
                                    ) : (
                                      <Badge variant={day.qualifies_as_purchase_day ? 'success' : 'neutral'}>
                                        {day.qualifies_as_purchase_day ? 'Qualifying Day' : 'Excluded Only'}
                                      </Badge>
                                    )}
                                  </td>
                                  <td>{day.valid_purchase_count}</td>
                                  <td>{formatINRCurrency(day.gross_amount)}</td>
                                  <td>{formatINRCurrency(day.refund_adjustment)}</td>
                                  <td style={{ fontWeight: 600 }}>{formatINRCurrency(day.net_amount)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </TableScrollContainer>

                        {activityPagination.totalPages > 1 && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                              Page {activityPagination.page} of {activityPagination.totalPages} ({activityPagination.total} days)
                            </span>
                            <div style={{ display: 'flex', gap: '0.5rem' }}>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={activityPage <= 1}
                                onClick={() => setActivityPage((p) => Math.max(1, p - 1))}
                              >
                                Previous
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={activityPage >= activityPagination.totalPages}
                                onClick={() => setActivityPage((p) => p + 1)}
                              >
                                Next
                              </Button>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {profileTab === 'consents' && (
                  <>
                    {/* Consent Preferences */}
                    <div>
                      <div style={{ fontWeight: 600, marginBottom: '0.5rem' }}>Consent Preferences</div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span>Loyalty Program Participation</span>
                          {canManageConsent ? (
                            <Button
                              size="sm"
                              variant={selectedCustomer.loyalty_consent ? 'secondary' : 'primary'}
                              disabled={savingProfile}
                              onClick={() => handleConsentChange('LOYALTY', !selectedCustomer.loyalty_consent)}
                            >
                              {selectedCustomer.loyalty_consent ? 'Withdraw Consent' : 'Grant Consent'}
                            </Button>
                          ) : (
                            <Badge variant={selectedCustomer.loyalty_consent ? 'success' : 'neutral'}>
                              {selectedCustomer.loyalty_consent ? 'Granted' : 'Not Granted'}
                            </Badge>
                          )}
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span>WhatsApp Promotional Communication</span>
                          {canManageConsent ? (
                            <Button
                              size="sm"
                              variant={selectedCustomer.whatsapp_consent ? 'secondary' : 'primary'}
                              disabled={savingProfile}
                              onClick={() => handleConsentChange('WHATSAPP_PROMOTIONAL', !selectedCustomer.whatsapp_consent)}
                            >
                              {selectedCustomer.whatsapp_consent ? 'Withdraw Consent' : 'Grant Consent'}
                            </Button>
                          ) : (
                            <Badge variant={selectedCustomer.whatsapp_consent ? 'success' : 'neutral'}>
                              {selectedCustomer.whatsapp_consent ? 'Granted' : 'Not Granted'}
                            </Badge>
                          )}
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.35rem', paddingTop: '0.5rem', borderTop: '1px dashed var(--color-border, #e2e8f0)' }}>
                          <span style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)' }}>
                            Customer WhatsApp Verification (No OTP)
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={waConnectLoading || !selectedCustomer.is_active}
                            onClick={async () => {
                              setWaConnectLoading(true);
                              setWaConnectInfo(null);
                              try {
                                const res = await api.customers.getWhatsAppConnectLink(selectedCustomer.id, 'ADMIN_CRM');
                                setWaConnectInfo(res?.data || null);
                              } catch (err) {
                                setWaConnectInfo({ available: false, reason: err?.message || 'Unable to generate link' });
                              } finally {
                                setWaConnectLoading(false);
                              }
                            }}
                          >
                            {waConnectLoading ? 'Generating...' : 'Connect WhatsApp Link'}
                          </Button>
                        </div>

                        {waConnectInfo && (
                          <div style={{ fontSize: '0.78rem', padding: '0.55rem', borderRadius: '6px', backgroundColor: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                            {waConnectInfo.available && waConnectInfo.wa_url ? (
                              <>
                                <div style={{ fontWeight: 600, color: '#065F46' }}>Customer Connect WhatsApp Link Ready</div>
                                <div style={{ marginTop: '0.25rem', wordBreak: 'break-all' }}>
                                  <a href={waConnectInfo.wa_url} target="_blank" rel="noopener noreferrer">{waConnectInfo.wa_url}</a>
                                </div>
                              </>
                            ) : (
                              <span className="text-muted">WhatsApp connect unavailable: {waConnectInfo.reason || 'Disabled'}</span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Consent History */}
                    {Array.isArray(selectedCustomer.consent_history) && selectedCustomer.consent_history.length > 0 ? (
                      <div style={{ borderTop: '1px solid var(--color-border, #e2e8f0)', paddingTop: '0.75rem' }}>
                        <div style={{ fontWeight: 600, marginBottom: '0.4rem', fontSize: '0.85rem' }}>Consent History</div>
                        <div style={{ maxHeight: '180px', overflowY: 'auto', fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                          {selectedCustomer.consent_history.map((h) => (
                            <div key={h.id} style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--color-text-muted)' }}>
                              <span>
                                <strong>{h.consent_type}</strong> — {h.is_granted ? 'Granted' : 'Withdrawn'} ({h.collection_source})
                              </span>
                              <span>{formatDate(h.granted_at || h.withdrawn_at || h.created_at)}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <EmptyState title="No consent history" description="No consent audit records exist yet for this customer." />
                    )}
                  </>
                )}

                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', borderTop: '1px solid var(--color-border, #e2e8f0)', paddingTop: '0.75rem' }}>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    {canUpdate && profileTab === 'overview' && !editingProfile && (
                      <Button size="sm" variant="secondary" onClick={() => setEditingProfile(true)}>
                        <Pencil className="ui-icon" aria-hidden="true" />
                        Edit Details
                      </Button>
                    )}
                    {canManageStatus && profileTab === 'overview' && (
                      <Button
                        size="sm"
                        variant={selectedCustomer.is_active ? 'danger' : 'primary'}
                        onClick={() => handleToggleStatus(selectedCustomer)}
                      >
                        {selectedCustomer.is_active ? 'Deactivate' : 'Activate'}
                      </Button>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      profileSeqRef.current += 1;
                      setSelectedCustomer(null);
                      setSelectedInvoiceDetail(null);
                    }}
                  >
                    Close
                  </Button>
                </div>
              </div>
            );
          })()}
        </Modal>
      )}

      {/* Existing Invoice Detail / Receipt Modal */}
      {selectedInvoiceDetail && (
        <ReceiptModal
          isOpen={Boolean(selectedInvoiceDetail)}
          onClose={() => setSelectedInvoiceDetail(null)}
          invoice={selectedInvoiceDetail}
          company={companyInfo}
        />
      )}
    </div>
  );
}
