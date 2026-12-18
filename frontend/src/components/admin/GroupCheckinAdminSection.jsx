import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  QrCode,
  RefreshCw,
  Save,
  Sliders,
  Users
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { TableScrollContainer } from '../common/PagePrimitives';

const DEFAULT_INSTRUCTIONS = 'Scan your bill QR to collect your loyalty rewards.';
const DEFAULT_PRIVACY_NOTICE =
  'Your name and mobile number are used only to verify your identity and credit loyalty rewards for this bill. Promotional WhatsApp messages are optional.';

function formatDateTime(val) {
  if (!val) return '—';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getEffectiveSessionStatus(s) {
  if (!s) return 'EXPIRED';
  if (s.status === 'ACTIVE' && s.expires_at && new Date(s.expires_at).getTime() <= Date.now()) {
    return 'EXPIRED';
  }
  return s.status || 'ACTIVE';
}

export function GroupCheckinAdminSection() {
  const { hasPermission } = useAuth();
  const canConfigure = hasPermission('group_checkin:configure');
  const canApprove = hasPermission('group_checkin:approve');

  const [loading, setLoading] = useState(true);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [form, setForm] = useState({
    group_checkin_enabled: false,
    auto_generate_bill_qr: true,
    max_participants_per_invoice: 6,
    qr_validity_minutes: 5,
    min_qualifying_bill_amount: '0.00',
    guest_streak_eligible: true,
    allow_new_customer_registration: true,
    allow_cashier_manual_add: true,
    approval_mode: 'AUTOMATIC_APPROVAL',
    include_otp_on_thermal_receipt: true,
    checkin_instructions: DEFAULT_INSTRUCTIONS,
    privacy_notice: DEFAULT_PRIVACY_NOTICE,
    privacy_notice_version: 'v1.0'
  });

  const [sessions, setSessions] = useState([]);
  const [pendingClaims, setPendingClaims] = useState([]);
  const [failedParticipants, setFailedParticipants] = useState([]);
  const [sessionStatusFilter, setSessionStatusFilter] = useState('ACTIVE');
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, limit: 10, total: 0, totalPages: 1 });
  const [busyId, setBusyId] = useState(null);

  const [isDirty, setIsDirty] = useState(false);
  const isDirtyRef = useRef(false);
  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  const loadSettings = useCallback(async ({ silent = false } = {}) => {
    try {
      const res = await api.groupCheckin.getSettings();
      const s = res?.data || res;
      if (s && (!silent || !isDirtyRef.current)) {
        setForm({
          ...s,
          checkin_instructions:
            !s.checkin_instructions || /otp/i.test(s.checkin_instructions)
              ? DEFAULT_INSTRUCTIONS
              : s.checkin_instructions,
          privacy_notice:
            !s.privacy_notice || /development notice/i.test(s.privacy_notice)
              ? DEFAULT_PRIVACY_NOTICE
              : s.privacy_notice,
          privacy_notice_version:
            !s.privacy_notice_version || /-dev$/i.test(s.privacy_notice_version)
              ? 'v1.0'
              : s.privacy_notice_version
        });
        setIsDirty(false);
      }
    } catch (err) {
      if (!silent) setError(err?.message || 'Failed to load Bill QR settings.');
    }
  }, []);

  const loadSessions = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setSessionsLoading(true);
    try {
      const res = await api.groupCheckin.listAdminSessions({
        page,
        limit: 10,
        status: sessionStatusFilter
      });
      const data = res?.data || res || {};
      setSessions(Array.isArray(data.items) ? data.items : []);
      setPendingClaims(Array.isArray(data.pending_claims) ? data.pending_claims : []);
      setFailedParticipants(
        Array.isArray(data.failed_loyalty_participants) ? data.failed_loyalty_participants : []
      );
      if (data.pagination) setPagination(data.pagination);
    } catch (err) {
      if (!silent) setError(err?.message || 'Failed to load Bill QR sessions.');
    } finally {
      setSessionsLoading(false);
    }
  }, [page, sessionStatusFilter]);

  const loadSettingsRef = useRef(null);
  const loadSessionsRef = useRef(null);
  loadSettingsRef.current = loadSettings;
  loadSessionsRef.current = loadSessions;

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([loadSettingsRef.current?.(), loadSessionsRef.current?.()]).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  const hasMountedSessionsRef = useRef(false);
  useEffect(() => {
    if (!hasMountedSessionsRef.current) {
      hasMountedSessionsRef.current = true;
      return;
    }
    loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['loyalty'],
      onEvent: (evt) => {
        if (!evt?.eventType) return;
        if (evt.eventType === 'GROUP_CHECKIN_SETTINGS_UPDATED') {
          loadSettingsRef.current?.({ silent: true });
        } else {
          loadSessionsRef.current?.({ silent: true });
        }
      }
    });
  }, []);

  const updateField = (key, value) => {
    setForm((f) => ({ ...f, [key]: value }));
    setIsDirty(true);
    setFeedback(null);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!canConfigure || saving) return;
    setSaving(true);
    setFeedback(null);
    setError('');
    try {
      const res = await api.groupCheckin.updateSettings({
        groupCheckinEnabled: Boolean(form.group_checkin_enabled),
        autoGenerateBillQr: form.auto_generate_bill_qr !== false,
        maxParticipantsPerInvoice: Number(form.max_participants_per_invoice),
        qrValidityMinutes: Number(form.qr_validity_minutes),
        minQualifyingBillAmount: Number(form.min_qualifying_bill_amount || 0),
        guestStreakEligible: Boolean(form.guest_streak_eligible),
        allowNewCustomerRegistration: Boolean(form.allow_new_customer_registration),
        allowCashierManualAdd: Boolean(form.allow_cashier_manual_add),
        approvalMode: form.approval_mode || 'AUTOMATIC_APPROVAL',
        includeQrOnThermalReceipt: form.include_otp_on_thermal_receipt !== false,
        checkinInstructions: form.checkin_instructions,
        privacyNotice: form.privacy_notice,
        privacyNoticeVersion: form.privacy_notice_version
      });
      const updated = res?.data || res;
      if (updated) setForm(updated);
      setIsDirty(false);
      setFeedback({ type: 'success', text: 'Bill QR settings saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save Bill QR settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleApproveClaim = async (claim) => {
    if (!canApprove || busyId) return;
    setBusyId(claim.id);
    setFeedback(null);
    try {
      await api.groupCheckin.approveClaim(claim.id);
      setFeedback({ type: 'success', text: `Approved ${claim.submitted_name} on invoice ${claim.invoice_number}.` });
      await loadSessions({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to approve claim.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRejectClaim = async (claim) => {
    if (!canApprove || busyId) return;
    setBusyId(claim.id);
    setFeedback(null);
    try {
      await api.groupCheckin.rejectClaim(claim.id, 'Rejected by administrator');
      setFeedback({ type: 'success', text: `Rejected request from ${claim.submitted_name}.` });
      await loadSessions({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to reject claim.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRetryLoyalty = async (participantId) => {
    if (busyId) return;
    setBusyId(participantId);
    setFeedback(null);
    try {
      await api.groupCheckin.retryLoyalty(participantId);
      setFeedback({ type: 'success', text: 'Participant loyalty retried.' });
      await loadSessions({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Retry failed.' });
    } finally {
      setBusyId(null);
    }
  };

  if (loading) {
    return (
      <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>
        Loading Bill QR settings...
      </div>
    );
  }

  return (
    <div className="ui-page-stack">
      <form onSubmit={handleSave} className="ui-card" style={{ padding: '1.25rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', paddingBottom: '0.85rem', borderBottom: '1px solid #E2E8F0', marginBottom: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
            <div style={{ width: '36px', height: '36px', borderRadius: '10px', background: '#ECFDF5', border: '1px solid #A7F3D0', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <QrCode size={18} color="#065F46" />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>Bill QR Settings</h3>
                <Badge variant={form.group_checkin_enabled ? 'success' : 'secondary'}>
                  {form.group_checkin_enabled ? 'Enabled' : 'Disabled'}
                </Badge>
              </div>
              <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.15rem' }}>
                Customers scan the printed bill QR to claim loyalty visits without cashier assistance.
              </div>
            </div>
          </div>

          {canConfigure && (
            <Button type="submit" size="sm" variant="primary" disabled={saving}>
              <Save className="ui-icon" aria-hidden="true" />
              {saving ? 'Saving...' : 'Save Settings'}
            </Button>
          )}
        </div>

        {error && <Alert type="danger" onClose={() => setError('')}>{error}</Alert>}
        {feedback && <Alert type={feedback.type} onClose={() => setFeedback(null)}>{feedback.text}</Alert>}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem', marginBottom: '1rem' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
            <input type="checkbox" checked={Boolean(form.group_checkin_enabled)} onChange={(e) => updateField('group_checkin_enabled', e.target.checked)} disabled={!canConfigure} />
            <span>Enable Bill QR Loyalty</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
            <input type="checkbox" checked={form.auto_generate_bill_qr !== false} onChange={(e) => updateField('auto_generate_bill_qr', e.target.checked)} disabled={!canConfigure} />
            <span>Auto-Generate QR on Paid Bills</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
            <input type="checkbox" checked={form.include_otp_on_thermal_receipt !== false} onChange={(e) => updateField('include_otp_on_thermal_receipt', e.target.checked)} disabled={!canConfigure} />
            <span>Include Rewards QR on Thermal Receipt</span>
          </label>

          <div>
            <label className="form-label">QR Validity (Minutes)</label>
            <input type="number" min={1} max={60} className="form-control" value={form.qr_validity_minutes} onChange={(e) => updateField('qr_validity_minutes', e.target.value)} disabled={!canConfigure} />
          </div>
          <div>
            <label className="form-label">Max People per Bill</label>
            <input type="number" min={1} max={20} className="form-control" value={form.max_participants_per_invoice} onChange={(e) => updateField('max_participants_per_invoice', e.target.value)} disabled={!canConfigure} />
          </div>
          <div>
            <label className="form-label">Minimum Bill Amount (₹)</label>
            <input type="number" min={0} step="0.01" className="form-control" value={form.min_qualifying_bill_amount} onChange={(e) => updateField('min_qualifying_bill_amount', e.target.value)} disabled={!canConfigure} />
          </div>
        </div>

        <div style={{ marginBottom: '0.85rem' }}>
          <label className="form-label">Customer Instructions</label>
          <input type="text" className="form-control" value={form.checkin_instructions || ''} onChange={(e) => updateField('checkin_instructions', e.target.value)} disabled={!canConfigure} />
        </div>

        <div style={{ borderTop: '1px solid #E2E8F0', paddingTop: '0.85rem' }}>
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            style={{ background: 'none', border: 'none', padding: 0, display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.82rem', fontWeight: 700, color: '#475569', cursor: 'pointer' }}
          >
            {showAdvanced ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            <Sliders size={14} />
            <span>Advanced Settings</span>
          </button>

          {showAdvanced && (
            <div style={{ marginTop: '0.85rem', padding: '1rem', borderRadius: '10px', background: '#F8FAFC', border: '1px solid #E2E8F0', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
                <div>
                  <label className="form-label">Claim Approval Mode</label>
                  <select className="form-control" value={form.approval_mode || 'AUTOMATIC_APPROVAL'} onChange={(e) => updateField('approval_mode', e.target.value)} disabled={!canConfigure}>
                    <option value="AUTOMATIC_APPROVAL">Automatic Approval (QR Only)</option>
                    <option value="MANUAL_APPROVAL">Manual Cashier Approval</option>
                  </select>
                </div>
                <div>
                  <label className="form-label">Privacy Notice Version</label>
                  <input type="text" className="form-control" value={form.privacy_notice_version || 'v1.0'} onChange={(e) => updateField('privacy_notice_version', e.target.value)} disabled={!canConfigure} />
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', fontSize: '0.82rem' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer' }}>
                  <input type="checkbox" checked={Boolean(form.guest_streak_eligible)} onChange={(e) => updateField('guest_streak_eligible', e.target.checked)} disabled={!canConfigure} />
                  <span>Guests Earn Visit Credit</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer' }}>
                  <input type="checkbox" checked={Boolean(form.allow_new_customer_registration)} onChange={(e) => updateField('allow_new_customer_registration', e.target.checked)} disabled={!canConfigure} />
                  <span>Allow New Customer Registration</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', cursor: 'pointer' }}>
                  <input type="checkbox" checked={Boolean(form.allow_cashier_manual_add)} onChange={(e) => updateField('allow_cashier_manual_add', e.target.checked)} disabled={!canConfigure} />
                  <span>Allow Cashier Manual Add</span>
                </label>
              </div>

              <div>
                <label className="form-label">Privacy Notice</label>
                <textarea rows={2} className="form-control" value={form.privacy_notice || ''} onChange={(e) => updateField('privacy_notice', e.target.value)} disabled={!canConfigure} />
              </div>
            </div>
          )}
        </div>
      </form>

      {pendingClaims.length > 0 && (
        <div className="ui-card" style={{ padding: '1rem', borderColor: '#FDE68A', background: '#FFFBEB' }}>
          <div style={{ fontWeight: 700, fontSize: '0.85rem', color: '#92400E', marginBottom: '0.5rem' }}>
            Pending Check-In Requests ({pendingClaims.length})
          </div>
          <div className="ui-page-stack">
            {pendingClaims.map((claim) => (
              <div key={claim.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', background: '#FFFFFF', padding: '0.65rem 0.85rem', borderRadius: '8px', border: '1px solid #FDE68A', fontSize: '0.82rem' }}>
                <div>
                  <strong>{claim.submitted_name}</strong>
                  <span style={{ color: '#64748B', marginLeft: '0.5rem' }}>Invoice {claim.invoice_number}</span>
                </div>
                {canApprove && (
                  <div style={{ display: 'flex', gap: '0.4rem' }}>
                    <Button size="sm" variant="primary" disabled={busyId === claim.id} onClick={() => handleApproveClaim(claim)}>Approve</Button>
                    <Button size="sm" variant="danger" disabled={busyId === claim.id} onClick={() => handleRejectClaim(claim)}>Reject</Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', marginBottom: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Users size={18} color="#065F46" />
            <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>Bill QR Sessions</h3>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' }}>
            {[
              { id: 'ACTIVE', label: 'Active' },
              { id: 'EXPIRED', label: 'Expired / Closed' },
              { id: 'ALL', label: 'All' }
            ].map((opt) => (
              <Button
                key={opt.id}
                size="sm"
                variant={sessionStatusFilter === opt.id ? 'primary' : 'secondary'}
                onClick={() => {
                  setSessionStatusFilter(opt.id);
                  setPage(1);
                }}
              >
                {opt.label}
              </Button>
            ))}
            <Button size="sm" variant="secondary" onClick={() => loadSessions()} disabled={sessionsLoading}>
              <RefreshCw className="ui-icon" aria-hidden="true" />
              Refresh
            </Button>
          </div>
        </div>

        {sessionsLoading && sessions.length === 0 ? (
          <div style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>Loading Bill QR sessions...</div>
        ) : sessions.length === 0 ? (
          <div style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>
            No {sessionStatusFilter === 'ACTIVE' ? 'active ' : sessionStatusFilter === 'EXPIRED' ? 'expired ' : ''}Bill QR sessions found.
          </div>
        ) : (
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Invoice Number</th>
                  <th>Status</th>
                  <th>Claimed Participants</th>
                  <th>Available Slots</th>
                  <th>Expiry</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => {
                  const effectiveStatus = getEffectiveSessionStatus(s);
                  const claimed = Number(s.approved_count || 0);
                  const maxSlots = Number(s.max_participants || 1);
                  const available = Math.max(0, maxSlots - claimed);
                  return (
                    <tr key={s.id}>
                      <td style={{ fontWeight: 700 }}>{s.invoice_number || '—'}</td>
                      <td>
                        <Badge variant={effectiveStatus === 'ACTIVE' ? 'success' : 'secondary'}>{effectiveStatus}</Badge>
                      </td>
                      <td>{claimed} / {maxSlots}</td>
                      <td>{available}</td>
                      <td style={{ color: '#64748B', whiteSpace: 'nowrap' }}>
                        <Clock size={12} style={{ marginRight: '4px', verticalAlign: 'middle' }} />
                        {formatDateTime(s.expires_at)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScrollContainer>
        )}

        {pagination.totalPages > 1 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '0.85rem', borderTop: '1px solid #E2E8F0', marginTop: '0.85rem', fontSize: '0.8rem', color: '#64748B' }}>
            <span>Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)</span>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
              <Button size="sm" variant="secondary" disabled={page >= pagination.totalPages} onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}>Next</Button>
            </div>
          </div>
        )}
      </div>

      {failedParticipants.length > 0 && (
        <div className="ui-card" style={{ padding: '1rem', borderColor: '#FDE68A', background: '#FFFBEB' }}>
          <div style={{ fontWeight: 700, fontSize: '0.85rem', color: '#92400E', marginBottom: '0.5rem' }}>
            Pending Participant Loyalty Recoveries ({failedParticipants.length})
          </div>
          <div className="ui-page-stack">
            {failedParticipants.map((fp) => (
              <div key={fp.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#FFFFFF', padding: '0.6rem 0.85rem', borderRadius: '8px', border: '1px solid #FDE68A', fontSize: '0.8rem' }}>
                <div>
                  <strong>{fp.full_name}</strong>
                  <span style={{ color: '#64748B', marginLeft: '0.5rem' }}>Invoice {fp.invoice_number}</span>
                </div>
                <Button size="sm" variant="secondary" disabled={busyId === fp.id} onClick={() => handleRetryLoyalty(fp.id)}>Retry</Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default GroupCheckinAdminSection;
