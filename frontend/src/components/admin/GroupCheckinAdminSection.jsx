import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { TableScrollContainer } from '../common/PagePrimitives';
import { validateGroupCheckinSettings } from '../../utils/groupCheckin';
import { Users, Save, RefreshCw, Check, X } from 'lucide-react';

export function GroupCheckinAdminSection() {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('group_checkin:read');
  const canConfigure = hasPermission('group_checkin:configure');
  const canApprove = hasPermission('group_checkin:approve');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [form, setForm] = useState({
    group_checkin_enabled: false,
    auto_generate_bill_qr: true,
    max_participants_per_invoice: 4,
    qr_validity_minutes: 5,
    min_qualifying_bill_amount: '0.00',
    guest_streak_eligible: false,
    allow_new_customer_registration: true,
    allow_cashier_manual_add: true,
    require_bill_otp: true,
    approval_mode: 'MANUAL_APPROVAL',
    include_otp_on_thermal_receipt: true,
    checkin_instructions: '',
    privacy_notice: '',
    privacy_notice_version: 'v1.0-dev'
  });
  const [sessions, setSessions] = useState([]);
  const [pendingClaims, setPendingClaims] = useState([]);
  const [failedRecoveries, setFailedRecoveries] = useState([]);
  const [claimBusyId, setClaimBusyId] = useState(null);

  const loadData = useCallback(async () => {
    if (!canRead) return;
    setLoading(true);
    setError('');
    try {
      const [settingsRes, sessRes] = await Promise.all([
        api.groupCheckin.getSettings(),
        api.groupCheckin.listAdminSessions()
      ]);
      const s = settingsRes?.data || settingsRes;
      if (s) setForm(s);
      const sd = sessRes?.data || sessRes;
      setSessions(sd?.items || []);
      setPendingClaims(sd?.pending_claims || []);
      setFailedRecoveries(sd?.failed_recoveries || []);
    } catch (err) {
      setError(err?.message || 'Failed to load group check-in settings.');
    } finally {
      setLoading(false);
    }
  }, [canRead]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  if (!canRead) return null;

  const handleSave = async (e) => {
    e.preventDefault();
    if (!canConfigure) return;
    const check = validateGroupCheckinSettings(form);
    if (!check.valid) {
      setFeedback({ type: 'danger', text: check.errors[0] });
      return;
    }
    setSaving(true);
    setFeedback({ type: '', text: '' });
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
        requireBillOtp: Boolean(form.require_bill_otp),
        approvalMode: form.approval_mode || 'MANUAL_APPROVAL',
        includeOtpOnThermalReceipt: form.include_otp_on_thermal_receipt !== false,
        checkinInstructions: form.checkin_instructions,
        privacyNotice: form.privacy_notice,
        privacyNoticeVersion: form.privacy_notice_version
      });
      setForm(res?.data || res);
      setFeedback({ type: 'success', text: 'Group check-in settings saved.' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save group check-in settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleRetryRecovery = async (participantId) => {
    if (!canConfigure) return;
    try {
      await api.groupCheckin.retryLoyalty(participantId);
      setFeedback({ type: 'success', text: 'Group loyalty recovery retried.' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Retry failed.' });
    }
  };

  const handleApprovePendingClaim = async (claim) => {
    if (!canApprove) return;
    setClaimBusyId(claim.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.groupCheckin.approveClaim(claim.id);
      setFeedback({ type: 'success', text: `Approved ${claim.submitted_name} on invoice ${claim.invoice_number} and updated Customers.` });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to approve check-in claim.' });
    } finally {
      setClaimBusyId(null);
    }
  };

  const handleRejectPendingClaim = async (claim) => {
    if (!canApprove) return;
    setClaimBusyId(claim.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.groupCheckin.rejectClaim(claim.id, 'Rejected by administrator');
      setFeedback({ type: 'info', text: `Rejected request from ${claim.submitted_name}.` });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to reject check-in claim.' });
    } finally {
      setClaimBusyId(null);
    }
  };

  return (
    <div className="ui-card" style={{ marginTop: '1.25rem', padding: '1.25rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Users size={18} />
          <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Group Bill Check-In Settings & Sessions</h3>
          <Badge variant={form.group_checkin_enabled ? 'success' : 'secondary'}>
            {form.group_checkin_enabled ? 'Enabled' : 'Disabled'}
          </Badge>
        </div>
        <Button size="sm" variant="secondary" onClick={loadData} disabled={loading}>
          <RefreshCw size={14} style={{ marginRight: '4px' }} /> Refresh
        </Button>
      </div>

      {error && <Alert type="danger" style={{ marginBottom: '0.75rem' }}>{error}</Alert>}
      {feedback.text && <Alert type={feedback.type} style={{ marginBottom: '0.75rem' }}>{feedback.text}</Alert>}

      <form onSubmit={handleSave} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem', marginBottom: '1rem' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
          <input
            type="checkbox"
            checked={Boolean(form.group_checkin_enabled)}
            disabled={!canConfigure}
            onChange={(e) => setForm((f) => ({ ...f, group_checkin_enabled: e.target.checked }))}
          />
          Enable Group Bill Check-In
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
          <input
            type="checkbox"
            checked={form.auto_generate_bill_qr !== false}
            disabled={!canConfigure}
            onChange={(e) => setForm((f) => ({ ...f, auto_generate_bill_qr: e.target.checked }))}
          />
          Auto-Generate Dynamic Bill QR on Paid Bills (Default 5 mins)
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <input
            type="checkbox"
            checked={Boolean(form.guest_streak_eligible)}
            disabled={!canConfigure}
            onChange={(e) => setForm((f) => ({ ...f, guest_streak_eligible: e.target.checked }))}
          />
          Guest Streak Eligible
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <input
            type="checkbox"
            checked={Boolean(form.allow_new_customer_registration)}
            disabled={!canConfigure}
            onChange={(e) => setForm((f) => ({ ...f, allow_new_customer_registration: e.target.checked }))}
          />
          Allow New Customer Registration
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <input
            type="checkbox"
            checked={Boolean(form.allow_cashier_manual_add)}
            disabled={!canConfigure}
            onChange={(e) => setForm((f) => ({ ...f, allow_cashier_manual_add: e.target.checked }))}
          />
          Allow Cashier Manual Add
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
          <input
            type="checkbox"
            checked={Boolean(form.require_bill_otp)}
            disabled={!canConfigure}
            onChange={(e) => setForm((f) => ({ ...f, require_bill_otp: e.target.checked }))}
          />
          Require Bill OTP &amp; Headcount Cap
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <input
            type="checkbox"
            checked={form.include_otp_on_thermal_receipt !== false}
            disabled={!canConfigure}
            onChange={(e) => setForm((f) => ({ ...f, include_otp_on_thermal_receipt: e.target.checked }))}
          />
          Include Loyalty QR &amp; Bill OTP on Thermal Receipt
        </label>

        <div>
          <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>
            Guest Approval Mode
          </label>
          <select
            disabled={!canConfigure}
            value={form.approval_mode || 'MANUAL_APPROVAL'}
            onChange={(e) => setForm((f) => ({ ...f, approval_mode: e.target.value }))}
            style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1', background: '#FFF' }}
          >
            <option value="MANUAL_APPROVAL">Manual Cashier Approval (Default)</option>
            <option value="AUTOMATIC_APPROVAL">Automatic Approval on Valid Claim</option>
          </select>
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Max Participants (2–20)</label>
          <input
            type="number"
            min={2}
            max={20}
            disabled={!canConfigure}
            value={form.max_participants_per_invoice}
            onChange={(e) => setForm((f) => ({ ...f, max_participants_per_invoice: e.target.value }))}
            style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
          />
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>QR Validity (1–120 mins)</label>
          <input
            type="number"
            min={1}
            max={120}
            disabled={!canConfigure}
            value={form.qr_validity_minutes}
            onChange={(e) => setForm((f) => ({ ...f, qr_validity_minutes: e.target.value }))}
            style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
          />
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Min Qualifying Bill (₹)</label>
          <input
            type="number"
            min={0}
            step="0.01"
            disabled={!canConfigure}
            value={form.min_qualifying_bill_amount}
            onChange={(e) => setForm((f) => ({ ...f, min_qualifying_bill_amount: e.target.value }))}
            style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
          />
        </div>

        <div style={{ gridColumn: '1 / -1' }}>
          <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Customer Check-In Instructions</label>
          <input
            type="text"
            disabled={!canConfigure}
            value={form.checkin_instructions || ''}
            onChange={(e) => setForm((f) => ({ ...f, checkin_instructions: e.target.value }))}
            style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
          />
        </div>

        <div style={{ gridColumn: '1 / -1' }}>
          <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Privacy Notice (Shown on Guest Check-In Form)</label>
          <input
            type="text"
            disabled={!canConfigure}
            value={form.privacy_notice || ''}
            onChange={(e) => setForm((f) => ({ ...f, privacy_notice: e.target.value }))}
            style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
          />
        </div>

        {canConfigure && (
          <div style={{ gridColumn: '1 / -1' }}>
            <Button type="submit" variant="primary" disabled={saving}>
              <Save size={14} style={{ marginRight: '6px' }} /> Save Group Check-In Settings
            </Button>
          </div>
        )}
      </form>

      {failedRecoveries.length > 0 && (
        <div style={{ marginBottom: '1rem', padding: '0.75rem', borderRadius: '8px', background: '#FEF2F2', border: '1px solid #FECACA' }}>
          <div style={{ fontWeight: 700, fontSize: '0.85rem', color: '#991B1B', marginBottom: '0.4rem' }}>
            Pending / Failed Group Streak Recoveries ({failedRecoveries.length})
          </div>
          {failedRecoveries.map((fr) => (
            <div key={fr.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem', marginBottom: '4px' }}>
              <span>{fr.invoice_number} · {fr.full_name} · {fr.loyalty_processing_status} ({fr.loyalty_last_error || 'Pending'})</span>
              {canConfigure && (
                <Button size="sm" variant="secondary" onClick={() => handleRetryRecovery(fr.id)}>Retry</Button>
              )}
            </div>
          ))}
        </div>
      )}

      {pendingClaims.length > 0 && (
        <div style={{ marginBottom: '1rem', padding: '0.85rem', borderRadius: '8px', background: '#FFFBEB', border: '1px solid #FDE68A' }}>
          <div style={{ fontWeight: 700, fontSize: '0.88rem', color: '#92400E', marginBottom: '0.5rem' }}>
            Pending Check-In Requests ({pendingClaims.length})
          </div>
          {pendingClaims.map((c) => (
            <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '0.45rem 0.6rem', background: '#FFFFFF', borderRadius: '6px', border: '1px solid #FDE68A', marginBottom: '0.35rem', fontSize: '0.82rem' }}>
              <div>
                <strong>{c.submitted_name}</strong> <span className="mono">({c.masked_phone})</span> · Invoice <strong>{c.invoice_number}</strong> (₹{c.grand_total})
                {c.loyalty_consent && <Badge variant="success" style={{ marginLeft: '6px' }}>Loyalty</Badge>}
                {c.whatsapp_consent && <Badge variant="info" style={{ marginLeft: '6px' }}>WhatsApp</Badge>}
              </div>
              {canApprove && (
                <div style={{ display: 'flex', gap: '6px' }}>
                  <Button size="sm" variant="primary" disabled={claimBusyId === c.id} onClick={() => handleApprovePendingClaim(c)}>
                    <Check size={12} style={{ marginRight: '4px' }} /> Approve
                  </Button>
                  <Button size="sm" variant="danger" disabled={claimBusyId === c.id} onClick={() => handleRejectPendingClaim(c)}>
                    <X size={12} style={{ marginRight: '4px' }} /> Reject
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {sessions.length > 0 && (
        <TableScrollContainer>
          <table className="ui-table" style={{ width: '100%', fontSize: '0.82rem' }}>
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Status</th>
                <th>Approved</th>
                <th>Pending</th>
                <th>Expires</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td>{s.invoice_number}</td>
                  <td><Badge variant={s.status === 'OPEN' ? 'success' : 'secondary'}>{s.status}</Badge></td>
                  <td>{s.approved_count} / {s.max_participants}</td>
                  <td>{s.pending_count}</td>
                  <td>{new Date(s.expires_at).toLocaleString('en-IN')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollContainer>
      )}
    </div>
  );
}
