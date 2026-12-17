import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Button } from '../common/Button';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { formatCapacitySummary } from '../../utils/groupCheckin';
import { QrCode, Users, UserPlus, Check, X, RotateCw, Power, RefreshCw } from 'lucide-react';

export function InvoiceGroupCheckinPanel({ invoice }) {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('group_checkin:read');
  const canManage = hasPermission('group_checkin:manage');
  const canApprove = hasPermission('group_checkin:approve');

  const invoiceId = invoice?.id || invoice?.invoiceId;
  const isPaid = String(invoice?.payment_status || invoice?.paymentStatus || 'PAID').toUpperCase() === 'PAID';

  const [loading, setLoading] = useState(false);
  const [details, setDetails] = useState(null);
  const [qrAssets, setQrAssets] = useState(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);

  const [manualName, setManualName] = useState('');
  const [manualPhone, setManualPhone] = useState('');
  const [manualLoyaltyConsent, setManualLoyaltyConsent] = useState(false);

  const loadDetails = useCallback(async () => {
    if (!invoiceId || !canRead || !isPaid) return;
    setLoading(true);
    setError('');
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
      setError(err?.message || 'Unable to load group check-in details.');
    } finally {
      setLoading(false);
    }
  }, [invoiceId, canRead, isPaid]);

  useEffect(() => {
    loadDetails();
  }, [loadDetails]);

  if (!invoiceId || !canRead || !isPaid) return null;
  if (details && !details.settings?.group_checkin_enabled) return null;

  const handleCreateOrRotate = async (forceRegenerate = false) => {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      await api.groupCheckin.createSession(invoiceId, { forceRegenerate });
      setFeedback(forceRegenerate ? 'Group check-in QR regenerated.' : 'Group check-in QR session opened.');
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
      await api.groupCheckin.rotateSession(details.session.id);
      setFeedback('Session token rotated; previous QR link is now invalid.');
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

      {error && <Alert type="danger" style={{ marginBottom: '0.5rem' }}>{error}</Alert>}
      {feedback && <Alert type="success" style={{ marginBottom: '0.5rem' }}>{feedback}</Alert>}

      {loading && !details && <div style={{ fontSize: '0.8rem', color: '#64748B' }}>Loading group check-in...</div>}

      {details && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          {/* Session QR Controls */}
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            {(!session || session.status !== 'OPEN') && canManage && (
              <Button size="sm" variant="primary" onClick={() => handleCreateOrRotate(session?.status === 'EXPIRED')} disabled={busy}>
                <QrCode size={14} style={{ marginRight: '4px' }} />
                {session?.status === 'EXPIRED' ? 'Regenerate Expired QR' : 'Open Group Check-In QR'}
              </Button>
            )}
            {session?.status === 'OPEN' && canManage && (
              <>
                <Button size="sm" variant="secondary" onClick={handleRotateToken} disabled={busy}>
                  <RotateCw size={13} style={{ marginRight: '4px' }} /> Rotate QR
                </Button>
                <Button size="sm" variant="secondary" onClick={handleCloseSession} disabled={busy}>
                  <Power size={13} style={{ marginRight: '4px' }} /> Close Session
                </Button>
              </>
            )}
            {session && (
              <span style={{ fontSize: '0.78rem', color: '#475569' }}>
                Status: <strong>{session.status}</strong> · Expires: {new Date(session.expires_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
              </span>
            )}
          </div>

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
