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
import { UserPlus, Eye, Pencil, Power, RefreshCw, MessageCircle, Settings2, Check, X } from 'lucide-react';
import { interpolateQuickWhatsAppPreview } from '../../utils/whatsappAutomation';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';

function WhatsAppIcon({ size = 15 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M20.52 3.48A11.86 11.86 0 0 0 12.06 0C5.46 0 .1 5.36.1 11.96c0 2.11.55 4.17 1.6 5.99L0 24l6.22-1.63a11.92 11.92 0 0 0 5.84 1.5h.01c6.6 0 11.96-5.36 11.96-11.96 0-3.19-1.24-6.19-3.51-8.43Zm-8.46 18.38h-.01a9.9 9.9 0 0 1-5.05-1.38l-.36-.21-3.69.97.98-3.6-.23-.37a9.92 9.92 0 0 1-1.52-5.31C2.18 6.5 6.62 2.06 12.06 2.06c2.64 0 5.12 1.03 6.99 2.9a9.83 9.83 0 0 1 2.9 6.99c0 5.45-4.44 9.91-9.89 9.91Zm5.43-7.41c-.3-.15-1.76-.87-2.04-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.17-.17.2-.35.22-.65.07-.3-.15-1.26-.46-2.4-1.48-.89-.79-1.49-1.77-1.66-2.07-.17-.3-.02-.46.13-.61.13-.13.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.08-.15-.67-1.62-.92-2.22-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.79.37-.27.3-1.04 1.02-1.04 2.48s1.07 2.88 1.22 3.08c.15.2 2.1 3.21 5.09 4.5.71.31 1.27.49 1.7.63.71.23 1.36.2 1.87.12.57-.09 1.76-.72 2.01-1.41.25-.7.25-1.29.17-1.41-.07-.12-.27-.2-.57-.35Z" />
    </svg>
  );
}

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
  const [sourceFilter, setSourceFilter] = useState('all');
  const canManageConsent = hasPermission('customer:manage_consent');
  const canViewInvoiceDetails = hasPermission('order:read');
  const canReadGroupCheckins = hasPermission('group_checkin:read');
  const canApproveGroupCheckins = hasPermission('group_checkin:approve');
  const canManageQuickTemplates =
    hasPermission('whatsapp:manage_templates') || hasPermission('whatsapp:configure');

  const [customers, setCustomers] = useState([]);
  const [pendingGroupClaims, setPendingGroupClaims] = useState([]);
  const [groupClaimBusyId, setGroupClaimBusyId] = useState(null);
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
  const [waConnectInfo, setWaConnectInfo] = useState(null);
  const [waConnectLoading, setWaConnectLoading] = useState(false);

  useEffect(() => {
    setWaConnectInfo(null);
  }, [selectedCustomer?.id]);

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

  // Quick WhatsApp Message Modal & Editable Templates
  const [waModalCustomer, setWaModalCustomer] = useState(null);
  const [waDraft, setWaDraft] = useState(null);
  const [waDraftLoading, setWaDraftLoading] = useState(false);
  const [waDraftError, setWaDraftError] = useState('');
  const [waMode, setWaMode] = useState('near_streak');
  const [waMessageText, setWaMessageText] = useState('');
  const [waSending, setWaSending] = useState(false);
  const [waEditTemplateOpen, setWaEditTemplateOpen] = useState(false);
  const [waTplModalOpen, setWaTplModalOpen] = useState(false);
  const [waTplForm, setWaTplForm] = useState({ near_streak: '', general: '' });
  const [waTplSaving, setWaTplSaving] = useState(false);
  const [waTplError, setWaTplError] = useState('');
  const [waTplSuccess, setWaTplSuccess] = useState('');

  const hasLoadedCustomersRef = useRef(false);
  const customersReqSeqRef = useRef(0);
  const fetchCustomersRef = useRef(null);
  const fetchPendingGroupClaimsRef = useRef(null);

  const fetchPendingGroupClaims = useCallback(async () => {
    if (!canReadGroupCheckins) return;
    try {
      const res = await api.groupCheckin.listAdminSessions({ limit: 20 });
      const sd = res?.data || res;
      setPendingGroupClaims(sd?.pending_claims || []);
    } catch {
      // Non-fatal: keep Customer Directory usable
    }
  }, [canReadGroupCheckins]);

  const fetchCustomers = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++customersReqSeqRef.current;
    const isInitialLoad = !hasLoadedCustomersRef.current;
    if (!silent && isInitialLoad) setLoading(true);
    if (!silent) setError('');
    try {
      const res = await api.customers.list({
        search: search.trim(),
        status: statusFilter,
        ...(sourceFilter !== 'all' ? { registrationSource: sourceFilter } : {}),
        page,
        limit: 20
      });
      if (reqId !== customersReqSeqRef.current) return;
      const payload = res?.data || res;
      hasLoadedCustomersRef.current = true;
      setCustomers(payload?.items || []);
      setPagination(payload?.pagination || { page: 1, limit: 20, total: 0, totalPages: 1 });
    } catch (err) {
      if (reqId !== customersReqSeqRef.current) return;
      if (!silent || isInitialLoad) setError(err.message || 'Failed to load customers.');
    } finally {
      if (reqId === customersReqSeqRef.current) setLoading(false);
    }
  }, [search, statusFilter, sourceFilter, page]);

  fetchCustomersRef.current = fetchCustomers;
  fetchPendingGroupClaimsRef.current = fetchPendingGroupClaims;

  useEffect(() => {
    fetchCustomers();
  }, [fetchCustomers]);

  useEffect(() => {
    fetchPendingGroupClaims();
  }, [fetchPendingGroupClaims]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['customer', 'loyalty'],
      onEvent: () => {
        fetchCustomersRef.current?.({ silent: true });
        fetchPendingGroupClaimsRef.current?.();
      }
    });
  }, []);

  const handleApproveGroupClaim = async (claim) => {
    if (!canApproveGroupCheckins) return;
    setGroupClaimBusyId(claim.id);
    try {
      await api.groupCheckin.approveClaim(claim.id);
      setFeedback({
        type: 'success',
        text: `Approved ${claim.submitted_name} (Invoice ${claim.invoice_number}) and added customer to directory.`
      });
      await Promise.all([fetchPendingGroupClaims(), fetchCustomers()]);
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to approve group check-in request.' });
    } finally {
      setGroupClaimBusyId(null);
    }
  };

  const handleRejectGroupClaim = async (claim) => {
    if (!canApproveGroupCheckins) return;
    setGroupClaimBusyId(claim.id);
    try {
      await api.groupCheckin.rejectClaim(claim.id, 'Rejected by administrator');
      setFeedback({ type: 'info', text: `Rejected group check-in request from ${claim.submitted_name}.` });
      await fetchPendingGroupClaims();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to reject group check-in request.' });
    } finally {
      setGroupClaimBusyId(null);
    }
  };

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
      const detailRes = await api.customers.getById(customerId);
      const detail = detailRes?.data || detailRes;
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
      const updRes = await api.customers.recordConsent(selectedCustomer.id, {
        consentType,
        isGranted: nextGranted,
        collectionSource: 'ADMIN'
      });
      setSelectedCustomer(updRes?.data || updRes);
      setFeedback({ type: 'success', text: 'Customer consent updated.' });
      await fetchCustomers();
    } catch (err) {
      setProfileError(err.message || 'Failed to update consent.');
    } finally {
      setSavingProfile(false);
    }
  };

  const openWhatsAppQuickModal = async (customer) => {
    setWaModalCustomer(customer);
    setWaDraft(null);
    setWaDraftError('');
    setWaTplError('');
    setWaTplSuccess('');
    setWaEditTemplateOpen(false);
    setWaDraftLoading(true);
    try {
      const res = await api.customers.getWhatsAppQuickDraft(customer.id);
      const data = res?.data || res;
      setWaDraft(data);
      const initialMode = data?.streak?.has_active_program ? 'near_streak' : 'near_streak';
      setWaMode(initialMode);
      setWaMessageText(data?.rendered?.[initialMode] || '');
      setWaTplForm({
        near_streak: data?.templates?.near_streak || '',
        general: data?.templates?.general || ''
      });
    } catch (err) {
      setWaDraftError(err?.message || 'Unable to prepare WhatsApp message.');
    } finally {
      setWaDraftLoading(false);
    }
  };

  const handleOpenTemplateSettingsModal = async () => {
    setWaTplModalOpen(true);
    setWaTplError('');
    setWaTplSuccess('');
    try {
      const res = await api.whatsappAutomation.getSettings();
      const s = res?.data?.settings || {};
      setWaTplForm({
        near_streak: s.quick_message_near_streak_template || '',
        general: s.quick_message_general_template || ''
      });
    } catch (err) {
      setWaTplError(err?.message || 'Unable to load message templates.');
    }
  };

  const handleSaveQuickTemplates = async (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    setWaTplError('');
    setWaTplSuccess('');
    setWaTplSaving(true);
    try {
      const res = await api.whatsappAutomation.saveQuickTemplates({
        quick_message_near_streak_template: waTplForm.near_streak,
        quick_message_general_template: waTplForm.general
      });
      const saved = res?.data || {};
      setWaTplForm({
        near_streak: saved.quick_message_near_streak_template || waTplForm.near_streak,
        general: saved.quick_message_general_template || waTplForm.general
      });
      setWaTplSuccess('WhatsApp message templates saved.');
      if (waModalCustomer) {
        const refreshed = await api.customers.getWhatsAppQuickDraft(waModalCustomer.id);
        const rData = refreshed?.data || refreshed;
        setWaDraft(rData);
        setWaMessageText(rData?.rendered?.[waMode] || '');
        setWaEditTemplateOpen(false);
      }
    } catch (err) {
      setWaTplError(err?.message || 'Failed to save quick message templates.');
    } finally {
      setWaTplSaving(false);
    }
  };

  const handleOpenInWhatsApp = async () => {
    if (!waModalCustomer || !waMessageText.trim()) return;
    setWaDraftError('');
    setWaSending(true);
    try {
      const res = await api.customers.openWhatsAppQuickMessage(waModalCustomer.id, {
        messageText: waMessageText,
        templateType: waMode === 'near_streak' ? 'NEAR_STREAK' : 'GENERAL'
      });
      const waUrl = res?.data?.wa_url;
      if (waUrl && typeof window !== 'undefined') {
        window.open(waUrl, '_blank', 'noopener,noreferrer');
      }
      setFeedback({ type: 'success', text: `WhatsApp message prepared for ${waModalCustomer.full_name}.` });
      setWaModalCustomer(null);
    } catch (err) {
      setWaDraftError(err?.message || 'Unable to generate WhatsApp link.');
    } finally {
      setWaSending(false);
    }
  };

  return (
    <div className="ui-page-stack">
      <PageHeader
        title="Customers"
        subtitle="Manage customer profiles, normalized mobile identities, and communication consents."
        actions={
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {canManageQuickTemplates && (
              <Button variant="secondary" onClick={handleOpenTemplateSettingsModal}>
                <Settings2 className="ui-icon" aria-hidden="true" />
                WhatsApp Templates
              </Button>
            )}
            {canCreate && (
              <Button variant="primary" onClick={handleOpenAdd}>
                <UserPlus className="ui-icon" aria-hidden="true" />
                Add Customer
              </Button>
            )}
          </div>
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
        {pendingGroupClaims.length > 0 && (
          <div style={{ marginBottom: '1rem', padding: '0.85rem', borderRadius: '8px', backgroundColor: '#FFFBEB', border: '1px solid #FDE68A' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '0.5rem', flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: '0.9rem', color: '#92400E' }}>
                  Pending Group Bill Check-In Requests ({pendingGroupClaims.length})
                </div>
                <div style={{ fontSize: '0.78rem', color: '#78350F' }}>
                  Submitted via Bill QR while Manual Approval is active. Approve to add the customer to the CRM directory.
                </div>
              </div>
              <Button size="sm" variant="secondary" onClick={() => Promise.all([fetchPendingGroupClaims(), fetchCustomers()])}>
                <RefreshCw size={13} style={{ marginRight: '4px' }} /> Refresh
              </Button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
              {pendingGroupClaims.map((claim) => (
                <div key={claim.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '0.5rem 0.65rem', background: '#FFFFFF', borderRadius: '6px', border: '1px solid #FDE68A', fontSize: '0.84rem' }}>
                  <div>
                    <strong>{claim.submitted_name}</strong>{' '}
                    <span className="mono" style={{ color: '#475569' }}>({claim.masked_phone})</span>{' '}
                    · Invoice <strong>{claim.invoice_number}</strong> (₹{claim.grand_total})
                    {claim.loyalty_consent && <Badge variant="success" style={{ marginLeft: '6px' }}>Loyalty</Badge>}
                    {claim.whatsapp_consent && <Badge variant="info" style={{ marginLeft: '6px' }}>WhatsApp</Badge>}
                  </div>
                  {canApproveGroupCheckins && (
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <Button size="sm" variant="primary" disabled={groupClaimBusyId === claim.id} onClick={() => handleApproveGroupClaim(claim)}>
                        <Check size={13} style={{ marginRight: '4px' }} /> Approve &amp; Add Customer
                      </Button>
                      <Button size="sm" variant="danger" disabled={groupClaimBusyId === claim.id} onClick={() => handleRejectGroupClaim(claim)}>
                        <X size={13} style={{ marginRight: '4px' }} /> Reject
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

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
              <option value="GROUP_CHECKIN">Group Check-In</option>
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
                  <th>Mobile &amp; Consents</th>
                  <th>Loyalty &amp; Visits</th>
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
                    <td>
                      <div className="mono">{c.phone_e164}</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px' }}>
                        <Badge variant={c.phone_verification_status === 'VERIFIED' ? 'success' : 'neutral'}>
                          {c.phone_verification_status === 'VERIFIED' ? 'Verified' : 'Unverified'}
                        </Badge>
                        <Badge variant={c.whatsapp_consent ? 'success' : 'neutral'}>
                          {c.whatsapp_consent ? 'WA Opt-In' : 'WA Off'}
                        </Badge>
                      </div>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600, fontSize: '0.88rem' }}>
                        {Number(c.points_balance || 0)} pts
                        {c.streak_required_days ? ` · ${Number(c.streak_completed_days || 0)}/${c.streak_required_days} visits` : ''}
                      </div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                        {Number(c.available_rewards_count || 0) > 0 ? (
                          <span style={{ color: '#065F46', fontWeight: 600 }}>
                            {c.available_rewards_count} reward{Number(c.available_rewards_count) > 1 ? 's' : ''} ready
                          </span>
                        ) : (
                          '0 rewards'
                        )}
                        {` · ${Number(c.valid_purchases_count || 0)} orders`}
                      </div>
                    </td>
                    <td>
                      <Badge variant="neutral">{c.registration_source}</Badge>
                      {c.registration_qr_name && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '0.2rem' }}>
                          QR: {c.registration_qr_name}
                        </div>
                      )}
                    </td>
                    <td>{formatDate(c.created_at)}</td>
                    <td>
                      <Badge variant={c.is_active ? 'success' : 'danger'}>
                        {c.is_active ? 'Active' : 'Inactive'}
                      </Badge>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!c.is_active}
                          onClick={() => openWhatsAppQuickModal(c)}
                          title={c.is_active ? `Send WhatsApp message to ${c.full_name}` : 'Activate customer to send WhatsApp'}
                          aria-label={`Send WhatsApp message to ${c.full_name}`}
                          style={{
                            color: c.is_active ? '#15803D' : undefined,
                            borderColor: c.is_active ? '#86EFAC' : undefined,
                            backgroundColor: c.is_active ? '#F0FDF4' : undefined
                          }}
                        >
                          <WhatsAppIcon size={15} />
                        </Button>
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
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>Mobile Verification</div>
                          <Badge variant={selectedCustomer.phone_verification_status === 'VERIFIED' ? 'success' : 'neutral'}>
                            {selectedCustomer.phone_verification_status === 'VERIFIED' ? 'Verified' : 'Unverified'}
                          </Badge>
                        </div>
                        <div>
                          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>WhatsApp Updates</div>
                          <Badge variant={selectedCustomer.whatsapp_consent ? 'success' : 'neutral'}>
                            {selectedCustomer.whatsapp_consent ? 'Opted In' : 'Not Consented'}
                          </Badge>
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
                    onOpenInvoice={handleViewInvoiceDetail}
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

      {/* Quick Send WhatsApp Message Modal */}
      {waModalCustomer && (
        <Modal
          isOpen={Boolean(waModalCustomer)}
          onClose={() => setWaModalCustomer(null)}
          title={`WhatsApp Message — ${waModalCustomer.full_name}`}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            {waDraftError && <Alert type="danger">{waDraftError}</Alert>}
            {waTplSuccess && <Alert type="success">{waTplSuccess}</Alert>}

            {waDraftLoading ? (
              <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                Loading customer streak details and message template...
              </div>
            ) : waDraft ? (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', backgroundColor: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{waDraft.full_name}</div>
                    <div className="mono" style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                      {waModalCustomer.phone_e164 || waDraft.masked_phone}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
                    <Badge variant={waDraft.whatsapp_consent ? 'success' : 'warning'}>
                      {waDraft.whatsapp_consent ? 'WhatsApp Consent Granted' : 'No WhatsApp Opt-In'}
                    </Badge>
                    {waDraft.streak?.has_active_program && (
                      <Badge variant="info">
                        {waDraft.streak.remaining_visits} {waDraft.streak.remaining_visits === 1 ? 'visit' : 'visits'} to {waDraft.streak.reward_text}
                      </Badge>
                    )}
                  </div>
                </div>

                {!waDraft.whatsapp_consent && (
                  <Alert type="warning">
                    This customer has not granted promotional WhatsApp consent in CRM yet. Confirm customer permission before sending promotional offers.
                  </Alert>
                )}

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div style={{ display: 'flex', gap: '0.4rem' }}>
                    <Button
                      size="sm"
                      variant={waMode === 'near_streak' ? 'primary' : 'secondary'}
                      onClick={() => {
                        setWaMode('near_streak');
                        setWaMessageText(waDraft.rendered?.near_streak || '');
                      }}
                    >
                      Near-Streak Reminder
                    </Button>
                    <Button
                      size="sm"
                      variant={waMode === 'general' ? 'primary' : 'secondary'}
                      onClick={() => {
                        setWaMode('general');
                        setWaMessageText(waDraft.rendered?.general || '');
                      }}
                    >
                      General Message
                    </Button>
                  </div>
                  {canManageQuickTemplates && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setWaEditTemplateOpen((prev) => !prev)}
                    >
                      <Settings2 className="ui-icon" aria-hidden="true" />
                      {waEditTemplateOpen ? 'Hide Template Editor' : 'Customize Saved Template'}
                    </Button>
                  )}
                </div>

                {waEditTemplateOpen && canManageQuickTemplates && (
                  <form
                    onSubmit={handleSaveQuickTemplates}
                    style={{ padding: '0.75rem', borderRadius: '8px', backgroundColor: '#F0FDF4', border: '1px solid #BBF7D0', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}
                  >
                    {waTplError && <Alert type="danger">{waTplError}</Alert>}
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: '#065F46' }}>
                      Edit Default Saved Template ({waMode === 'near_streak' ? 'Reward Reminder' : 'General Message'})
                    </div>
                    <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                      {(waDraft.placeholders || []).map((ph) => (
                        <button
                          key={ph}
                          type="button"
                          className="ui-btn ui-btn--outline ui-btn--sm"
                          style={{ fontSize: '0.72rem', padding: '0.15rem 0.4rem' }}
                          onClick={() => {
                            const key = waMode === 'near_streak' ? 'near_streak' : 'general';
                            setWaTplForm((prev) => ({ ...prev, [key]: `${prev[key]} ${ph}`.trim() }));
                          }}
                        >
                          + {ph}
                        </button>
                      ))}
                    </div>
                    <textarea
                      rows={3}
                      className="form-control"
                      value={waMode === 'near_streak' ? waTplForm.near_streak : waTplForm.general}
                      onChange={(e) => {
                        const key = waMode === 'near_streak' ? 'near_streak' : 'general';
                        setWaTplForm((prev) => ({ ...prev, [key]: e.target.value }));
                      }}
                      required
                    />
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <Button type="submit" size="sm" variant="primary" disabled={waTplSaving}>
                        {waTplSaving ? 'Saving...' : 'Save Default Template'}
                      </Button>
                    </div>
                  </form>
                )}

                <div>
                  <label className="form-label" htmlFor="wa-quick-message-box">
                    Message to Send (editable before opening WhatsApp)
                  </label>
                  <textarea
                    id="wa-quick-message-box"
                    rows={4}
                    className="form-control"
                    maxLength={1000}
                    value={waMessageText}
                    onChange={(e) => setWaMessageText(e.target.value)}
                  />
                  <div style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)', marginTop: '0.25rem' }}>
                    {waMessageText.length}/1000 characters · Opens WhatsApp Web/App with this message pre-filled.
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', borderTop: '1px solid var(--color-border, #e2e8f0)', paddingTop: '0.75rem' }}>
                  <Button size="sm" variant="ghost" onClick={() => setWaModalCustomer(null)}>
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={waSending || !waMessageText.trim() || !waDraft.has_valid_phone}
                    onClick={handleOpenInWhatsApp}
                    style={{ backgroundColor: '#15803D', borderColor: '#15803D' }}
                  >
                    <WhatsAppIcon size={15} />
                    {waSending ? 'Preparing...' : 'Open in WhatsApp'}
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        </Modal>
      )}

      {/* Standalone Quick WhatsApp Templates Settings Modal */}
      {waTplModalOpen && (
        <Modal
          isOpen={waTplModalOpen}
          onClose={() => setWaTplModalOpen(false)}
          title="WhatsApp Quick Messages"
        >
          <form onSubmit={handleSaveQuickTemplates} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            {waTplError && <Alert type="danger">{waTplError}</Alert>}
            {waTplSuccess && <Alert type="success">{waTplSuccess}</Alert>}

            <div>
              <label className="form-label" htmlFor="wa-tpl-near-streak">
                Reward Reminder
              </label>
              <textarea
                id="wa-tpl-near-streak"
                rows={3}
                className="form-control"
                value={waTplForm.near_streak}
                onChange={(e) => setWaTplForm((prev) => ({ ...prev, near_streak: e.target.value }))}
                placeholder="Hi {{name}}, you are just {{remaining_visits}} {{visit_word}} away from getting {{reward_text}} at {{cafe_name}}!"
                required
              />
              {waTplForm.near_streak && (
                <div style={{ marginTop: '0.35rem', padding: '0.5rem 0.65rem', borderRadius: '6px', backgroundColor: '#F0FDF4', border: '1px solid #DCFCE7', fontSize: '0.78rem', color: '#166534' }}>
                  <strong>Preview:</strong> {interpolateQuickWhatsAppPreview(waTplForm.near_streak)}
                </div>
              )}
            </div>

            <div>
              <label className="form-label" htmlFor="wa-tpl-general">
                General Message
              </label>
              <textarea
                id="wa-tpl-general"
                rows={3}
                className="form-control"
                value={waTplForm.general}
                onChange={(e) => setWaTplForm((prev) => ({ ...prev, general: e.target.value }))}
                placeholder="Hi {{name}}, thank you for visiting {{cafe_name}}!"
                required
              />
              {waTplForm.general && (
                <div style={{ marginTop: '0.35rem', padding: '0.5rem 0.65rem', borderRadius: '6px', backgroundColor: '#F8FAFC', border: '1px solid #E2E8F0', fontSize: '0.78rem', color: '#334155' }}>
                  <strong>Preview:</strong> {interpolateQuickWhatsAppPreview(waTplForm.general)}
                </div>
              )}
            </div>

            <details style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', backgroundColor: '#F8FAFC', padding: '0.45rem 0.65rem', borderRadius: '6px', border: '1px solid #E2E8F0' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600, color: '#0F172A' }}>Available variables</summary>
              <div style={{ marginTop: '0.4rem', lineHeight: 1.5 }}>
                <code>{'{{name}}'}</code>, <code>{'{{first_name}}'}</code>, <code>{'{{remaining_visits}}'}</code>,{' '}
                <code>{'{{visit_word}}'}</code>, <code>{'{{completed_visits}}'}</code>, <code>{'{{required_visits}}'}</code>,{' '}
                <code>{'{{reward_text}}'}</code>, <code>{'{{cafe_name}}'}</code>
              </div>
            </details>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="ghost" onClick={() => setWaTplModalOpen(false)}>
                Close
              </Button>
              <Button type="submit" variant="primary" disabled={waTplSaving}>
                {waTplSaving ? 'Saving...' : 'Save'}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
