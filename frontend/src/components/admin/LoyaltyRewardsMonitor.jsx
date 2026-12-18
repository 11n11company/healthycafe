import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Gift, RefreshCw, Search } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { TableScrollContainer } from '../common/PagePrimitives';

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

function formatRewardLabel(rw) {
  if (!rw) return 'Reward';
  if (rw.reward_type === 'FREE_PRODUCT') {
    return `${Number(rw.reward_quantity || 1)} × ${rw.reward_product_name || 'Free Item'}`;
  }
  if (rw.reward_type === 'PERCENT_DISCOUNT') {
    return `${Number(rw.reward_discount_percent || 0)}% Off`;
  }
  if (rw.reward_type === 'FLAT_DISCOUNT' || rw.reward_type === 'FIXED_DISCOUNT') {
    return `₹${Number(rw.reward_discount_amount || 0).toFixed(0)} Off`;
  }
  if (rw.reward_type === 'BONUS_POINTS') {
    return `+${Number(rw.reward_bonus_points || 0)} pts`;
  }
  return rw.reward_type || 'Reward';
}

export function LoyaltyRewardsMonitor() {
  const { hasPermission } = useAuth();
  const canManageRewards = hasPermission('loyalty:manage_rewards');

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [actionMessage, setActionMessage] = useState('');

  const [summary, setSummary] = useState({
    total_rewards: 0,
    available_rewards: 0,
    redeemed_rewards: 0,
    expired_rewards: 0,
    blocked_rewards: 0,
    revoked_rewards: 0,
    fulfilled_bonus_rewards: 0
  });
  const [rewards, setRewards] = useState([]);
  const [failedQueue, setFailedQueue] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 15, total: 0, totalPages: 1 });

  const [statusFilter, setStatusFilter] = useState('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(1);

  const [retryingId, setRetryingId] = useState(null);
  const [resolvingRedemptionId, setResolvingRedemptionId] = useState(null);
  const [resolutionAction, setResolutionAction] = useState('CONFIRM_REDEEMED');
  const [resolutionNotes, setResolutionNotes] = useState('');

  useEffect(() => {
    const t = setTimeout(() => {
      setSearchQuery(searchInput.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [searchInput]);

  const hasLoadedRewardsRef = useRef(false);
  const reqSeqRef = useRef(0);
  const loadRewardsRef = useRef(null);

  const loadRewards = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++reqSeqRef.current;
    const isInitialLoad = !hasLoadedRewardsRef.current;
    if (!silent) {
      setLoading(isInitialLoad);
      setRefreshing(!isInitialLoad);
    }
    setError('');
    try {
      const params = { page, limit: 15 };
      if (statusFilter !== 'ALL') params.status = statusFilter;
      if (searchQuery) params.search = searchQuery;

      const res = await api.loyalty.listRewards(params);
      if (reqId !== reqSeqRef.current) return;
      const data = res?.data || res || {};
      hasLoadedRewardsRef.current = true;
      if (data.summary) setSummary(data.summary);
      setRewards(Array.isArray(data.rewards) ? data.rewards : []);
      setFailedQueue(Array.isArray(data.failed_queue) ? data.failed_queue : []);
      if (data.pagination) setPagination(data.pagination);
    } catch (err) {
      if (reqId !== reqSeqRef.current) return;
      if (!silent || isInitialLoad) setError(err?.message || 'Failed to load customer rewards.');
    } finally {
      if (reqId === reqSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [page, statusFilter, searchQuery]);

  loadRewardsRef.current = loadRewards;

  useEffect(() => {
    loadRewards();
  }, [loadRewards]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['loyalty', 'invoice'],
      onEvent: () => {
        loadRewardsRef.current?.({ silent: true });
      }
    });
  }, []);

  const handleRetry = async (rewardId) => {
    if (!canManageRewards || retryingId) return;
    setRetryingId(rewardId);
    setError('');
    setActionMessage('');
    try {
      await api.loyalty.retryReward(rewardId);
      setActionMessage('Reward issuance retried.');
      await loadRewards({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to retry reward issuance.');
    } finally {
      setRetryingId(null);
    }
  };

  const handleRetryQueue = async (queueId) => {
    if (!canManageRewards || retryingId) return;
    setRetryingId(queueId);
    setError('');
    setActionMessage('');
    try {
      await api.loyalty.retryRewardQueue(queueId);
      setActionMessage('Queue entry retried.');
      await loadRewards({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to retry queue entry.');
    } finally {
      setRetryingId(null);
    }
  };

  const handleResolveReconciliation = async (redemptionId) => {
    if (!canManageRewards || retryingId) return;
    setRetryingId(redemptionId);
    setError('');
    setActionMessage('');
    try {
      await api.loyalty.resolveRedemptionReconciliation(redemptionId, {
        action: resolutionAction,
        notes: resolutionNotes.trim() || undefined
      });
      setResolvingRedemptionId(null);
      setResolutionNotes('');
      setActionMessage('Redemption reconciliation resolved.');
      await loadRewards({ silent: true });
    } catch (err) {
      setError(err?.message || 'Failed to resolve reconciliation.');
    } finally {
      setRetryingId(null);
    }
  };

  const summaryCards = [
    { label: 'Total', value: summary.total_rewards ?? 0, color: '#0F172A' },
    { label: 'Available', value: summary.available_rewards ?? 0, color: '#065F46' },
    { label: 'Redeemed', value: summary.redeemed_rewards ?? 0, color: '#1D4ED8' },
    { label: 'Expired', value: summary.expired_rewards ?? 0, color: '#475569' },
    { label: 'Blocked / Revoked', value: Number(summary.blocked_rewards || 0) + Number(summary.revoked_rewards || 0), color: '#B45309' }
  ];

  return (
    <div className="ui-page-stack">
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.75rem' }}>
        {summaryCards.map((card) => (
          <div key={card.label} className="ui-card" style={{ padding: '0.9rem 1rem' }}>
            <div style={{ fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', color: '#64748B' }}>{card.label}</div>
            <div style={{ fontSize: '1.35rem', fontWeight: 800, color: card.color, marginTop: '0.2rem' }}>{card.value}</div>
          </div>
        ))}
      </div>

      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', marginBottom: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Gift size={18} color="#065F46" />
            <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>Customer Rewards</h3>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
            <div style={{ position: 'relative' }}>
              <Search size={14} color="#94A3B8" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }} />
              <input
                type="text"
                className="form-control"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search customer or phone..."
                style={{ paddingLeft: '30px', width: '210px' }}
              />
            </div>

            <select
              className="form-control"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              style={{ width: 'auto' }}
            >
              <option value="ALL">All Statuses</option>
              <option value="AVAILABLE">Available</option>
              <option value="REDEEMED">Redeemed</option>
              <option value="EXPIRED">Expired</option>
              <option value="BLOCKED">Blocked</option>
              <option value="REVOKED">Revoked</option>
              <option value="FULFILLED_BONUS">Bonus Points</option>
            </select>

            <Button size="sm" variant="secondary" onClick={() => loadRewards()} disabled={refreshing}>
              <RefreshCw className="ui-icon" aria-hidden="true" />
              Refresh
            </Button>
          </div>
        </div>

        {error && <Alert type="danger" onClose={() => setError('')}>{error}</Alert>}
        {actionMessage && <Alert type="success" onClose={() => setActionMessage('')}>{actionMessage}</Alert>}

        {loading ? (
          <div style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>Loading customer rewards...</div>
        ) : rewards.length === 0 ? (
          <div style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>No customer rewards match the selected filters.</div>
        ) : (
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Reward</th>
                  <th>Status</th>
                  <th>Issued</th>
                  <th>Expires</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {rewards.map((rw) => {
                  const canRetry = canManageRewards && (rw.status === 'BLOCKED' || rw.status === 'PENDING');
                  return (
                    <tr key={rw.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{rw.customer_name || 'Customer'}</div>
                        <div style={{ fontSize: '0.75rem', color: '#64748B' }}>{rw.customer_phone_masked || '—'}</div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{formatRewardLabel(rw)}</div>
                        <div style={{ fontSize: '0.75rem', color: '#64748B' }}>{rw.program_name} (v{rw.version_number})</div>
                      </td>
                      <td>
                        <Badge variant={rw.status === 'AVAILABLE' ? 'success' : rw.status === 'REDEEMED' ? 'info' : rw.status === 'BLOCKED' ? 'warning' : 'secondary'}>
                          {rw.status}
                        </Badge>
                        {rw.redemption_status === 'RECONCILIATION_REQUIRED' && (
                          <div style={{ fontSize: '0.75rem', color: '#B45309', marginTop: '0.2rem' }}>
                            Reconciliation Required{rw.reconciliation_reason ? `: ${rw.reconciliation_reason}` : ''}
                          </div>
                        )}
                        {rw.redeemed_at && (
                          <div style={{ fontSize: '0.75rem', color: '#64748B', marginTop: '0.2rem' }}>
                            {rw.redeemed_invoice_number || 'Invoice'} · ₹{Number(rw.applied_benefit_amount || 0).toFixed(2)}
                          </div>
                        )}
                        {rw.blocked_reason && (
                          <div style={{ fontSize: '0.75rem', color: '#B45309', marginTop: '0.2rem' }}>{rw.blocked_reason}</div>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{formatDateTime(rw.issued_at)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{rw.reward_type === 'BONUS_POINTS' ? '—' : formatDateTime(rw.expires_at)}</td>
                      <td>
                        {canRetry ? (
                          <Button size="sm" variant="primary" disabled={retryingId === rw.id} onClick={() => handleRetry(rw.id)}>
                            {retryingId === rw.id ? 'Retrying...' : 'Retry Issuance'}
                          </Button>
                        ) : canManageRewards && rw.redemption_status === 'RECONCILIATION_REQUIRED' && rw.redemption_id ? (
                          resolvingRedemptionId === rw.redemption_id ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', minWidth: '190px' }}>
                              <select className="form-control" value={resolutionAction} onChange={(e) => setResolutionAction(e.target.value)}>
                                <option value="CONFIRM_REDEEMED">Confirm Redeemed</option>
                                <option value="RELEASE_REWARD">Release Reward</option>
                              </select>
                              <input type="text" className="form-control" value={resolutionNotes} onChange={(e) => setResolutionNotes(e.target.value)} placeholder="Resolution note..." />
                              <div style={{ display: 'flex', gap: '0.35rem' }}>
                                <Button size="sm" variant="primary" disabled={retryingId === rw.redemption_id} onClick={() => handleResolveReconciliation(rw.redemption_id)}>
                                  {retryingId === rw.redemption_id ? 'Saving...' : 'Confirm'}
                                </Button>
                                <Button size="sm" variant="secondary" onClick={() => setResolvingRedemptionId(null)}>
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
                                setResolutionAction('CONFIRM_REDEEMED');
                              }}
                            >
                              Resolve
                            </Button>
                          )
                        ) : (
                          '—'
                        )}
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

      {failedQueue.length > 0 && (
        <div className="ui-card" style={{ padding: '1rem', borderColor: '#FDE68A', background: '#FFFBEB' }}>
          <div style={{ fontWeight: 700, fontSize: '0.85rem', color: '#92400E', marginBottom: '0.5rem' }}>
            Pending Issuance Queue ({failedQueue.length})
          </div>
          <div className="ui-page-stack">
            {failedQueue.map((q) => (
              <div key={q.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#FFFFFF', padding: '0.6rem 0.85rem', borderRadius: '8px', border: '1px solid #FDE68A', fontSize: '0.8rem' }}>
                <div>
                  <strong>{q.customer_name || 'Customer'}</strong>
                  <span style={{ color: '#64748B', marginLeft: '0.5rem' }}>{q.last_error || q.status}</span>
                </div>
                {canManageRewards && (
                  <Button size="sm" variant="secondary" disabled={retryingId === q.id} onClick={() => handleRetryQueue(q.id)}>
                    Retry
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

export default LoyaltyRewardsMonitor;
