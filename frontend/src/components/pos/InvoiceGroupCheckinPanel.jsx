import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Button } from '../common/Button';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { formatCapacitySummary, formatOtpCountdown, computeGroupHeadcountBreakdown } from '../../utils/groupCheckin';
import { QrCode, Users, UserPlus, Check, X, RotateCw, Power, RefreshCw } from 'lucide-react';

export function InvoiceGroupCheckinPanel({
  invoice,
  initialGroupSession = null,
  initialGroupError = null,
  initialGroupRetryParams = null,
  onReceiptGroupChange = null
}) {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('group_checkin:read');
  const canManage = hasPermission('group_checkin:manage');
  const canApprove = hasPermission('group_checkin:approve');

  const invoiceId = invoice?.id || invoice?.invoiceId;
  const hasPrimaryCustomer = Boolean(invoice?.customer_id || invoice?.customerId);
  const isPaid = String(invoice?.payment_status || invoice?.paymentStatus || 'PAID').toUpperCase() === 'PAID';

  const [loading, setLoading] = useState(false);
  const [details, setDetails] = useState(null);
  const [qrAssets, setQrAssets] = useState(null);
  const [error, setError] = useState(initialGroupError || '');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);

  const [manualName, setManualName] = useState('');
  const [manualPhone, setManualPhone] = useState('');
  const [manualLoyaltyConsent, setManualLoyaltyConsent] = useState(false);
  const [totalGroupSizeInput, setTotalGroupSizeInput] = useState(
    initialGroupRetryParams?.totalGroupSize ||
    initialGroupSession?.max_participants ||
    (hasPrimaryCustomer ? 3 : 2)
  );
  const [validityMinutesInput, setValidityMinutesInput] = useState(
    initialGroupRetryParams?.validityMinutes ||
    initialGroupSession?.validity_minutes ||
    2
  );
  const [activeJoinOtp, setActiveJoinOtp] = useState(initialGroupSession?.join_otp || '');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadDetails = useCallback(async ({ silent = false } = {}) => {
    if (!invoiceId || !canRead || !isPaid) return;
    if (!silent) setLoading(true);
    try {
      const res = await api.groupCheckin.getInvoiceDetails(invoiceId);
      const data = res?.data || res;
      setDetails(data);
      if (data?.session?.id && data.session.status === 'OPEN') {
        const qrRes = await api.groupCheckin.getSessionQr(data.session.id);
        setQrAssets(qrRes?.data || qrRes);
      } else {
        setQrAssets(null);
      }
    } catch (err) {
      if (!silent) setError(err?.message || 'Unable to load group check-in details.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [invoiceId, canRead, isPaid]);

  useEffect(() => {
    if (!onReceiptGroupChange) return;
    const sess = details?.session;
    if (sess?.status === 'OPEN' && !sess.otp_exhausted && !sess.otp_locked) {
      onReceiptGroupChange({
        checkinUrl: qrAssets?.checkin_url || sess.checkin_url,
        joinOtp: activeJoinOtp || initialGroupSession?.join_otp || '',
        additionalGuestSlots: sess.otp_max_redemptions ?? sess.max_additional_guests ?? details?.capacity?.additional_guest_slots_total,
        validityMinutes: sess.validity_minutes,
        qrDataUrl: qrAssets?.png_data_url || null,
        includeOnReceipt: details?.settings?.include_otp_on_thermal_receipt !== false
      });
    } else if (details) {
      onReceiptGroupChange(null);
    }
  }, [details, qrAssets, activeJoinOtp, initialGroupSession?.join_otp, onReceiptGroupChange]);

  useEffect(() => {
    loadDetails();
  }, [loadDetails]);

  useEffect(() => {
    if (!invoiceId || !canRead || !isPaid) return undefined;
    if (details?.session?.status !== 'OPEN') return undefined;
    const pollTimer = setInterval(() => {
      loadDetails({ silent: true });
    }, 4000);
    return () => clearInterval(pollTimer);
  }, [invoiceId, canRead, isPaid, details?.session?.status, loadDetails]);

  useEffect(() => {
    if (initialGroupSession?.join_otp) {
      setActiveJoinOtp(initialGroupSession.join_otp);
    }
  }, [initialGroupSession]);

  useEffect(() => {
    if (initialGroupError) {
      setError(initialGroupError);
    }
  }, [initialGroupError]);

  useEffect(() => {
    const sess = details?.session;
    if (!sess || sess.status !== 'OPEN' || !sess.expires_at) return undefined;
    const timer = setInterval(() => {
      const t = Date.now();
      setNowMs(t);
      if (new Date(sess.expires_at).getTime() <= t) {
        clearInterval(timer);
        loadDetails();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [details?.session?.id, details?.session?.status, details?.session?.expires_at, loadDetails]);

  if (!invoiceId || !canRead || !isPaid) return null;
  if (details && !details.settings?.group_checkin_enabled) return null;

  const effectiveHasPrimary = details?.capacity
    ? Number(details.capacity.primary_customer_count || 0) > 0
    : hasPrimaryCustomer;
  const maxConfiguredParticipants = Number(details?.settings?.max_participants_per_invoice || 20);
  const headcount = computeGroupHeadcountBreakdown({
    totalGroupSize: totalGroupSizeInput,
    hasPrimaryCustomer: effectiveHasPrimary,
    maxParticipants: maxConfiguredParticipants
  });

  const handleCreateOrRotate = async (forceRegenerate = false) => {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const cleanValidity = Math.max(1, Math.min(120, Number(validityMinutesInput) || 2));
      const res = await api.groupCheckin.createSession(invoiceId, {
        forceRegenerate,
        totalGroupSize: headcount.totalGroupSize,
        guestsCount: headcount.additionalGuestSlots,
        validityMinutes: cleanValidity,
        requireOtp: true
      });
      const created = res?.data || res;
      if (created?.join_otp) {
        setActiveJoinOtp(created.join_otp);
      }
      setFeedback(
        forceRegenerate
          ? `New bill OTP generated (${headcount.totalGroupSize} total · ${headcount.additionalGuestSlots} additional guest slot(s) · ${cleanValidity}m).`
          : `Group check-in OTP generated (${headcount.totalGroupSize} total · ${headcount.additionalGuestSlots} additional guest slot(s) · ${cleanValidity}m).`
      );
      await loadDetails();
    } catch (err) {
      setError(err?.message || 'Failed to open group check-in QR.');
    } finally {
      setBusy(false);
    }
  };

  const handleRotateToken = async () => {
    if (!details?.session?.id) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.groupCheckin.rotateSession(details.session.id);
      const rotated = res?.data || res;
      if (rotated?.join_otp) {
        setActiveJoinOtp(rotated.join_otp);
      }
      setFeedback('Session token & OTP rotated; previous QR and OTP are now invalid.');
      await loadDetails();
    } catch (err) {
      setError(err?.message || 'Failed to rotate session token.');
    } finally {
      setBusy(false);
    }
  };

  const handleCloseSession = async () => {
    if (!details?.session?.id) return;
    setBusy(true);
    setError('');
    try {
      await api.groupCheckin.closeSession(details.session.id);
      setFeedback('Group check-in session closed.');
      await loadDetails();
    } catch (err) {
      setError(err?.message || 'Failed to close session.');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveClaim = async (claimId) => {
    setBusy(true);
    setError('');
    try {
      await api.groupCheckin.approveClaim(claimId);
      setFeedback('Participant approved.');
      await loadDetails();
    } catch (err) {
      setError(err?.message || 'Failed to approve claim.');
    } finally {
      setBusy(false);
    }
  };

  const handleRejectClaim = async (claimId) => {
    setBusy(true);
    setError('');
    try {
      await api.groupCheckin.rejectClaim(claimId, 'Rejected by cashier');
      setFeedback('Claim rejected.');
      await loadDetails();
    } catch (err) {
      setError(err?.message || 'Failed to reject claim.');
    } finally {
      setBusy(false);
    }
  };

  const handleManualAdd = async (e) => {
    e.preventDefault();
    if (!manualPhone.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api.groupCheckin.addParticipant(invoiceId, {
        fullName: manualName.trim() || undefined,
        phone: manualPhone.trim(),
        loyaltyConsent: manualLoyaltyConsent
      });
      setManualName('');
      setManualPhone('');
      setManualLoyaltyConsent(false);
      setFeedback('Participant added to bill.');
      await loadDetails();
    } catch (err) {
      setError(err?.message || 'Failed to add participant.');
    } finally {
      setBusy(false);
    }
  };

  const session = details?.session;
  const capacity = details?.capacity || {};
  const pendingClaims = details?.pending_claims || [];
  const participants = details?.participants || [];

  return (
    <div className="no-print" style={{ marginTop: '1rem', padding: '0.85rem', borderRadius: '10px', border: '1px solid #E2E8F0', backgroundColor: '#F8FAFC' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, fontSize: '0.9rem' }}>
          <Users size={16} /> Group Bill Check-In
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {details && <Badge variant="info">{formatCapacitySummary(capacity)}</Badge>}
          <Button size="sm" variant="ghost" onClick={loadDetails} disabled={loading || busy}>
            <RefreshCw size={13} />
          </Button>
        </div>
      </div>

      {error && (
        <Alert type="danger" style={{ marginBottom: '0.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span>{error}</span>
            {canManage && (!details?.session || details.session.status !== 'OPEN') && (
              <Button size="sm" variant="primary" onClick={() => handleCreateOrRotate(false)} disabled={busy}>
                Retry Generate Bill OTP
              </Button>
            )}
          </div>
        </Alert>
      )}
      {feedback && <Alert type="success" style={{ marginBottom: '0.5rem' }}>{feedback}</Alert>}

      {loading && !details && <div style={{ fontSize: '0.8rem', color: '#64748B' }}>Loading group check-in...</div>}

      {details && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          {/* OTP & Headcount Breakdown + Time Controls */}
          {canManage && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', background: '#FFFFFF', padding: '0.55rem', borderRadius: '8px', border: '1px solid #E2E8F0' }}>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.7rem', fontWeight: 600, color: '#475569' }}>
                    Total People ({headcount.minTotal}–{headcount.maxTotal})
                  </label>
                  <input
                    type="number"
                    min={headcount.minTotal}
                    max={headcount.maxTotal}
                    value={totalGroupSizeInput}
                    onChange={(e) => setTotalGroupSizeInput(e.target.value)}
                    disabled={busy}
                    style={{ width: '82px', padding: '4px 6px', fontSize: '0.82rem', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.7rem', fontWeight: 600, color: '#475569' }}>Time Limit (min)</label>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={validityMinutesInput}
                    onChange={(e) => setValidityMinutesInput(e.target.value)}
                    disabled={busy}
                    style={{ width: '74px', padding: '4px 6px', fontSize: '0.82rem', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                  />
                </div>
                {(!session || session.status !== 'OPEN') ? (
                  <Button size="sm" variant="primary" onClick={() => handleCreateOrRotate(Boolean(session))} disabled={busy}>
                    <QrCode size={14} style={{ marginRight: '4px' }} />
                    {session ? 'Generate New Bill OTP & QR' : 'Open Group Check-In QR'}
                  </Button>
                ) : (
                  <>
                    <Button size="sm" variant="secondary" onClick={() => handleCreateOrRotate(true)} disabled={busy}>
                      <RefreshCw size={13} style={{ marginRight: '4px' }} /> New OTP
                    </Button>
                    <Button size="sm" variant="secondary" onClick={handleRotateToken} disabled={busy}>
                      <RotateCw size={13} style={{ marginRight: '4px' }} /> Rotate Link
                    </Button>
                    <Button size="sm" variant="secondary" onClick={handleCloseSession} disabled={busy}>
                      <Power size={13} style={{ marginRight: '4px' }} /> Close
                    </Button>
                  </>
                )}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', fontSize: '0.73rem', color: '#475569', borderTop: '1px dashed #E2E8F0', paddingTop: '4px' }}>
                <span><strong>Primary Customer:</strong> {effectiveHasPrimary ? '1 (Linked)' : '0 (Anonymous)'}</span>
                <span><strong>Additional Guest Slots:</strong> {headcount.additionalGuestSlots}</span>
                <span><strong>Approval:</strong> {details.settings?.approval_mode === 'AUTOMATIC_APPROVAL' ? 'Automatic' : 'Manual Cashier'}</span>
              </div>
            </div>
          )}

          {session && (
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.78rem', color: '#475569' }}>
              <span>Status: <strong>{session.status}</strong></span>
              {session.otp_required && (
                <span>
                  · OTP Uses: <strong>{session.otp_redemptions_count} / {session.otp_max_redemptions}</strong>
                  {session.otp_exhausted ? ' (Exhausted — Invalid)' : session.otp_locked ? ' (Locked)' : ''}
                </span>
              )}
              {session.status === 'OPEN' && (
                <span>· Time Left: <strong>{formatOtpCountdown(session.expires_at, nowMs)}</strong></span>
              )}
            </div>
          )}

          {session?.status === 'OPEN' && session?.otp_required && activeJoinOtp && (
            <div style={{ padding: '0.6rem 0.75rem', borderRadius: '8px', backgroundColor: '#ECFDF5', border: '1px solid #6EE7B7', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
              <div>
                <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#065F46', textTransform: 'uppercase' }}>
                  Bill Group Loyalty OTP (Share with {session.otp_max_redemptions} {session.otp_max_redemptions === 1 ? 'guest' : 'guests'})
                </div>
                <div style={{ fontSize: '0.75rem', color: '#047857' }}>
                  Valid only for this bill · Auto-expires after {session.otp_max_redemptions} uses or {formatOtpCountdown(session.expires_at, nowMs)}
                </div>
              </div>
              <div className="mono" style={{ fontSize: '1.35rem', fontWeight: 800, letterSpacing: '0.18em', color: '#065F46', background: '#FFFFFF', padding: '0.25rem 0.65rem', borderRadius: '6px', border: '1px solid #A7F3D0' }}>
                {activeJoinOtp}
              </div>
            </div>
          )}

          {qrAssets?.png_data_url && (
            <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', background: '#FFF', padding: '0.5rem', borderRadius: '8px', border: '1px solid #E2E8F0' }}>
              <img src={qrAssets.png_data_url} alt="Group Check-In QR" style={{ width: '96px', height: '96px' }} />
              <div style={{ fontSize: '0.78rem', color: '#475569', wordBreak: 'break-all' }}>
                <div style={{ fontWeight: 600, color: '#0F172A', marginBottom: '2px' }}>Customer Scan URL</div>
                <div>{qrAssets.checkin_url}</div>
              </div>
            </div>
          )}

          {/* Pending Claims */}
          {pendingClaims.length > 0 && (
            <div style={{ borderTop: '1px solid #E2E8F0', paddingTop: '0.5rem' }}>
              <div style={{ fontSize: '0.8rem', fontWeight: 700, marginBottom: '0.35rem' }}>Pending Claims ({pendingClaims.length})</div>
              {pendingClaims.map((c) => (
                <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.35rem 0.5rem', background: '#FFFBEB', borderRadius: '6px', marginBottom: '4px', fontSize: '0.8rem' }}>
                  <div>
                    <strong>{c.submitted_name}</strong> ({c.masked_phone})
                    {c.loyalty_consent && <Badge variant="success" style={{ marginLeft: '6px' }}>Loyalty</Badge>}
                  </div>
                  {canApprove && (
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <Button size="sm" variant="primary" onClick={() => handleApproveClaim(c.id)} disabled={busy}>
                        <Check size={12} /> Approve
                      </Button>
                      <Button size="sm" variant="danger" onClick={() => handleRejectClaim(c.id)} disabled={busy}>
                        <X size={12} /> Reject
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Approved Participants */}
          {participants.length > 0 && (
            <div style={{ fontSize: '0.78rem', color: '#334155' }}>
              <strong>Participants:</strong>{' '}
              {participants.map((p) => `${p.full_name} (${p.participant_role === 'PRIMARY' ? 'Primary' : 'Guest'})`).join(', ')}
            </div>
          )}

          {/* Cashier Manual Add */}
          {canManage && details.settings?.allow_cashier_manual_add && Number(capacity.remaining_slots || 0) > 0 && (
            <form onSubmit={handleManualAdd} style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center', borderTop: '1px solid #E2E8F0', paddingTop: '0.5rem' }}>
              <input
                type="tel"
                placeholder="Guest mobile"
                value={manualPhone}
                onChange={(e) => setManualPhone(e.target.value)}
                style={{ padding: '4px 8px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid #CBD5E1', width: '125px' }}
              />
              <input
                type="text"
                placeholder="Name (if new)"
                value={manualName}
                onChange={(e) => setManualName(e.target.value)}
                style={{ padding: '4px 8px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid #CBD5E1', width: '130px' }}
              />
              <label style={{ fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '4px' }}>
                <input type="checkbox" checked={manualLoyaltyConsent} onChange={(e) => setManualLoyaltyConsent(e.target.checked)} />
                Loyalty
              </label>
              <Button size="sm" type="submit" variant="secondary" disabled={busy || !manualPhone.trim()}>
                <UserPlus size={12} style={{ marginRight: '4px' }} /> Add Guest
              </Button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
