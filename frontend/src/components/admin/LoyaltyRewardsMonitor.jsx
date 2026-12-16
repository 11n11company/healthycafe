import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { TableScrollContainer } from '../common/PagePrimitives';
import {
  REWARD_STATUS_FILTERS,
  formatRewardValue,
  getRewardStatusBadge
} from '../../utils/loyaltyRewards';
import { RefreshCw } from 'lucide-react';

function formatDateTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('en-IN', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '—';
  }
}

export function LoyaltyRewardsMonitor() {
  const { hasPermission } = useAuth();
  const canManageRewards = hasPermission('loyalty:manage_rewards');

  const [summary, setSummary] = useState({
    total_rewards: 0,
    available_rewards: 0,
    expired_rewards: 0,
    fulfilled_bonus_rewards: 0,
    blocked_rewards: 0,
    revoked_rewards: 0
  });
  const [items, setItems] = useState([]);
  const [failedQueueItems, setFailedQueueItems] = useState([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, limit: 15, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });
  const [retryingId, setRetryingId] = useState(null);
  const [resolvingRedemptionId, setResolvingRedemptionId] = useState(null);
  const [resolveChoice, setResolveChoice] = useState('CONFIRM_REDEEMED');
  const [resolveReason, setResolveReason] = useState('');

  const loadRewards = useCallback(async (targetPage = page, filter = statusFilter) => {
    setLoading(true);
    setError('');
    try {
      const res = await api.loyalty.listRewards({
        page: targetPage,
        limit: 15,
        ...(filter ? { status: filter } : {})
      });
      const payload = res?.data || res;
      setSummary(payload?.summary || summary);
      setItems(payload?.items || []);
      setFailedQueueItems(payload?.failed_queue_items || []);
      setPagination(payload?.pagination || { page: targetPage, limit: 15, total: 0, totalPages: 1 });
    } catch (err) {
      setError(err.message || 'Failed to load issued rewards.');
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter]);

  useEffect(() => {
    loadRewards(page, statusFilter);
  }, [page, statusFilter, loadRewards]);

  const handleRetry = async (rewardId) => {
    setRetryingId(rewardId);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.loyalty.retryReward(rewardId);
      const updated = res?.data || res;
      setFeedback({
        type: updated.effective_status === 'BLOCKED' ? 'warning' : 'success',
        text: updated.effective_status === 'BLOCKED'
          ? (updated.blocked_reason || 'Reward remains blocked.')
          : `Reward issuance succeeded (${updated.effective_status}).`
      });
      await loadRewards(page, statusFilter);
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to retry reward issuance.' });
    } finally {
      setRetryingId(null);
    }
  };

  const handleRetryQueue = async (queueId) => {
    setRetryingId(queueId);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.loyalty.retryRewardQueue(queueId);
      const updated = res?.data || res;
      setFeedback({
        type: updated.effective_status === 'BLOCKED' ? 'warning' : 'success',
        text: updated.effective_status === 'BLOCKED'
          ? (updated.blocked_reason || 'Reward remains blocked.')
          : `Queue recovery succeeded (${updated.effective_status}).`
      });
      await loadRewards(page, statusFilter);
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to retry queue entry.' });
    } finally {
      setRetryingId(null);
    }
  };

  const handleResolveReconciliation = async (redemptionId) => {
    const cleanReason = resolveReason.trim();
    if (cleanReason.length < 3) {
      setFeedback({ type: 'danger', text: 'Please enter a reconciliation reason (at least 3 characters).' });
      return;
    }
    setRetryingId(redemptionId);
    setFeedback({ type: '', text: '' });
    try {
      await api.loyalty.resolveRedemptionReconciliation(redemptionId, {
        resolution: resolveChoice,
        reason: cleanReason
      });
      setResolvingRedemptionId(null);
      setResolveReason('');
      setFeedback({ type: 'success', text: `Redemption reconciliation resolved (${resolveChoice}).` });
      await loadRewards(page, statusFilter);
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to resolve redemption reconciliation.' });
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <div className="ui-card" style={{ padding: '1rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
        <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Issued Customer Rewards</h3>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <select
            aria-label="Filter issued rewards by status"
            className="form-control"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            style={{ width: 'auto', minWidth: '185px' }}
          >
            {REWARD_STATUS_FILTERS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <Button size="sm" variant="secondary" onClick={() => loadRewards(page, statusFilter)} disabled={loading}>
            <RefreshCw className="ui-icon" aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </div>

      {feedback.text && <Alert type={feedback.type || 'info'}>{feedback.text}</Alert>}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.6rem' }}>
        <div style={{ padding: '0.55rem 0.75rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
          <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Total Rewards</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{summary.total_rewards}</div>
        </div>
        <div style={{ padding: '0.55rem 0.75rem', borderRadius: '8px', background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
          <div style={{ fontSize: '0.72rem', color: '#166534' }}>Available</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem', color: '#0A3D29' }}>{summary.available_rewards}</div>
        </div>
        <div style={{ padding: '0.55rem 0.75rem', borderRadius: '8px', background: '#EFF6FF', border: '1px solid #BFDBFE' }}>
          <div style={{ fontSize: '0.72rem', color: '#1E40AF' }}>Fulfilled Bonus</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem', color: '#1E3A8A' }}>{summary.fulfilled_bonus_rewards}</div>
        </div>
        <div style={{ padding: '0.55rem 0.75rem', borderRadius: '8px', background: '#FFFBEB', border: '1px solid #FDE68A' }}>
          <div style={{ fontSize: '0.72rem', color: '#92400E' }}>Blocked</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem', color: '#B45309' }}>{summary.blocked_rewards}</div>
        </div>
        <div style={{ padding: '0.55rem 0.75rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
          <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Expired</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{summary.expired_rewards}</div>
        </div>
        <div style={{ padding: '0.55rem 0.75rem', borderRadius: '8px', background: '#FEF2F2', border: '1px solid #FECACA' }}>
          <div style={{ fontSize: '0.72rem', color: '#991B1B' }}>Revoked</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem', color: '#B91C1C' }}>{summary.revoked_rewards}</div>
        </div>
      </div>

      {loading ? (
        <div style={{ padding: '1rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>Loading issued rewards...</div>
      ) : error ? (
        <Alert type="danger">{error}</Alert>
      ) : items.length === 0 ? (
        <div style={{ padding: '1rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>No customer rewards issued yet.</div>
      ) : (
        <>
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Reward</th>
                  <th>Program Version</th>
                  <th>Issued</th>
                  <th>Expires</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {items.map((rw) => {
                  const badge = getRewardStatusBadge(rw);
                  const canRetry = canManageRewards && (rw.status === 'BLOCKED' || rw.status === 'PENDING');
                  const handleRetryQueue = async (queueId) => {
    setRetryingId(queueId);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.loyalty.retryRewardQueue(queueId);
      const updated = res?.data || res;
      setFeedback({
        type: updated.effective_status === 'BLOCKED' ? 'warning' : 'success',
        text: updated.effective_status === 'BLOCKED'
          ? (updated.blocked_reason || 'Reward remains blocked.')
          : `Queue recovery succeeded (${updated.effective_status}).`
      });
      await loadRewards(page, statusFilter);
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to retry queue entry.' });
    } finally {
      setRetryingId(null);
    }
  };

  const handleResolveReconciliation = async (redemptionId) => {
    const cleanReason = resolveReason.trim();
    if (cleanReason.length < 3) {
      setFeedback({ type: 'danger', text: 'Please enter a reconciliation reason (at least 3 characters).' });
      return;
    }
    setRetryingId(redemptionId);
    setFeedback({ type: '', text: '' });
    try {
      await api.loyalty.resolveRedemptionReconciliation(redemptionId, {
        resolution: resolveChoice,
        reason: cleanReason
      });
      setResolvingRedemptionId(null);
      setResolveReason('');
      setFeedback({ type: 'success', text: `Redemption reconciliation resolved (${resolveChoice}).` });
      await loadRewards(page, statusFilter);
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to resolve redemption reconciliation.' });
    } finally {
      setRetryingId(null);
    }
  };

  return (
                    <tr key={rw.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{rw.customer_name || 'Customer'}</div>
                        <div className="mono" style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                          {rw.customer_phone_masked || '—'}
                        </div>
                      </td>
                      <td style={{ fontWeight: 600 }}>{formatRewardValue(rw)}</td>
                      <td style={{ fontSize: '0.82rem' }}>{rw.program_name} (v{rw.version_number})</td>
                      <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{formatDateTime(rw.issued_at)}</td>
                      <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                        {rw.reward_type === 'BONUS_POINTS' ? '—' : formatDateTime(rw.expires_at)}
                      </td>
                      <td>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                        {rw.redemption_status === 'RECONCILIATION_REQUIRED' && (
                          <div style={{ fontSize: '0.72rem', color: '#B45309', marginTop: '0.2rem' }}>
                            Reconciliation Required{rw.reconciliation_reason ? `: ${rw.reconciliation_reason}` : ''}
                          </div>
                        )}
                        {rw.redeemed_at && (
                          <div style={{ fontSize: '0.72rem', color: '#4B5563', marginTop: '0.2rem' }}>
                            {rw.redeemed_invoice_number || 'Invoice'} · ₹{Number(rw.applied_benefit_amount || 0).toFixed(2)}
                          </div>
                        )}
                        {rw.blocked_reason && (
                          <div style={{ fontSize: '0.72rem', color: '#B45309', marginTop: '0.2rem' }}>{rw.blocked_reason}</div>
                        )}
                      </td>
                      <td>
                        {canRetry ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={retryingId === rw.id}
                            onClick={() => handleRetry(rw.id)}
                          >
                            {retryingId === rw.id ? 'Retrying...' : 'Retry Issuance'}
                          </Button>
                        ) : canManageRewards && rw.redemption_status === 'RECONCILIATION_REQUIRED' && rw.redemption_id ? (
                          resolvingRedemptionId === rw.redemption_id ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', minWidth: '210px' }}>
                              <select
                                className="form-control"
                                value={resolveChoice}
                                onChange={(e) => setResolveChoice(e.target.value)}
                                style={{ fontSize: '0.75rem', padding: '0.25rem 0.4rem' }}
                              >
                                <option value="CONFIRM_REDEEMED">Confirm Redeemed</option>
                                <option value="RESTORE_AVAILABLE">Restore Available</option>
                              </select>
                              <input
                                type="text"
                                className="form-control"
                                placeholder="Audit reason (min 3 chars)"
                                value={resolveReason}
                                onChange={(e) => setResolveReason(e.target.value)}
                                style={{ fontSize: '0.75rem', padding: '0.25rem 0.4rem' }}
                              />
                              <div style={{ display: 'flex', gap: '0.35rem' }}>
                                <Button
                                  size="sm"
                                  disabled={retryingId === rw.redemption_id}
                                  onClick={() => handleResolveReconciliation(rw.redemption_id)}
                                >
                                  {retryingId === rw.redemption_id ? 'Saving...' : 'Confirm'}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    setResolvingRedemptionId(null);
                                    setResolveReason('');
                                  }}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                setResolvingRedemptionId(rw.redemption_id);
                                setResolveChoice('CONFIRM_REDEEMED');
                                setResolveReason('');
                              }}
                            >
                              Resolve
                            </Button>
                          )
                        ) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScrollContainer>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.82rem' }}>
            <span>
              Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
            </span>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Previous
              </Button>
              <Button size="sm" variant="secondary" disabled={page >= pagination.totalPages} onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            </div>
          </div>
        </>
      )}
      {failedQueueItems.length > 0 && (
        <div style={{ border: '1px solid #FCA5A5', backgroundColor: '#FEF2F2', borderRadius: '0.5rem', padding: '0.75rem' }}>
          <div style={{ fontSize: '0.85rem', fontWeight: 700, color: '#991B1B', marginBottom: '0.5rem' }}>
            Issuance Recovery Failures ({failedQueueItems.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
            {failedQueueItems.map((q) => (
              <div
                key={q.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.5rem',
                  fontSize: '0.8rem',
                  backgroundColor: '#FFFFFF',
                  padding: '0.45rem 0.65rem',
                  borderRadius: '0.375rem',
                  border: '1px solid #FECACA'
                }}
              >
                <div>
                  <strong>{q.customer_name || 'Customer'}</strong> ({q.customer_phone_masked || '—'}) —{' '}
                  {q.program_name} v{q.version_number} ({q.reward_type}) ·{' '}
                  <Badge variant={q.status === 'FAILED_PERMANENT' ? 'danger' : 'warning'}>{q.status}</Badge> ·{' '}
                  Attempts: {q.attempt_count} {q.error_code ? `· ${q.error_code}` : ''}
                </div>
                {canManageRewards && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={retryingId === q.id}
                    onClick={() => handleRetryQueue(q.id)}
                  >
                    {retryingId === q.id ? 'Retrying...' : 'Retry Queue'}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
