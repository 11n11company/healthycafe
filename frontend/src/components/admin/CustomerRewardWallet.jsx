import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { TableScrollContainer } from '../common/PagePrimitives';
import {
  REWARD_STATUS_FILTERS,
  formatRewardValue,
  getRewardStatusBadge
} from '../../utils/loyaltyRewards';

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

export function CustomerRewardWallet({ customer }) {
  const [rewards, setRewards] = useState([]);
  const [availableCount, setAvailableCount] = useState(0);
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, limit: 10, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [selectedReward, setSelectedReward] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const loadRewards = useCallback(async (targetPage = page, filter = statusFilter) => {
    if (!customer?.id) return;
    setLoading(true);
    setError('');
    try {
      const res = await api.customers.getLoyaltyRewards(customer.id, {
        page: targetPage,
        limit: 10,
        ...(filter ? { status: filter } : {})
      });
      const payload = res?.data || res;
      setRewards(payload?.items || []);
      setAvailableCount(Number(payload?.available_count || 0));
      setPagination(payload?.pagination || { page: targetPage, limit: 10, total: 0, totalPages: 1 });
    } catch (err) {
      setError(err.message || 'Failed to load customer rewards.');
    } finally {
      setLoading(false);
    }
  }, [customer?.id, page, statusFilter]);

  useEffect(() => {
    setPage(1);
    setStatusFilter('');
    setSelectedReward(null);
  }, [customer?.id]);

  useEffect(() => {
    loadRewards(page, statusFilter);
  }, [page, statusFilter, loadRewards]);

  const handleViewLifecycle = async (rewardId) => {
    if (!customer?.id) return;
    setLoadingDetail(true);
    try {
      const res = await api.customers.getLoyaltyRewardDetail(customer.id, rewardId);
      setSelectedReward(res?.data || res);
    } catch (err) {
      setError(err.message || 'Failed to load reward lifecycle details.');
    } finally {
      setLoadingDetail(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.65rem'
        }}
      >
        <div style={{ padding: '0.6rem 0.9rem', borderRadius: '8px', background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
          <span style={{ fontSize: '0.78rem', color: '#166534' }}>Available Rewards: </span>
          <strong data-testid="customer-available-rewards-count" style={{ color: '#0A3D29' }}>
            {availableCount}
          </strong>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <label htmlFor="crm-rewards-status-filter" className="form-label" style={{ margin: 0, fontSize: '0.8rem' }}>
            Status:
          </label>
          <select
            id="crm-rewards-status-filter"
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
        </div>
      </div>

      {loading ? (
        <div style={{ padding: '1rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
          Loading customer rewards...
        </div>
      ) : error ? (
        <Alert type="danger">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
            <span>{error}</span>
            <Button size="sm" variant="secondary" onClick={() => loadRewards(page, statusFilter)}>
              Retry
            </Button>
          </div>
        </Alert>
      ) : rewards.length === 0 ? (
        <div style={{ padding: '1.25rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
          No rewards recorded for this filter.
        </div>
      ) : (
        <>
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Reward</th>
                  <th>Program &amp; Version</th>
                  <th>Earned</th>
                  <th>Issued</th>
                  <th>Expires</th>
                  <th>Status</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {rewards.map((rw) => {
                  const badge = getRewardStatusBadge(rw);
                  return (
                    <tr key={rw.id}>
                      <td style={{ fontWeight: 600 }}>{formatRewardValue(rw)}</td>
                      <td style={{ fontSize: '0.82rem' }}>
                        {rw.program_name || 'Loyalty Program'} (v{rw.version_number || 1})
                      </td>
                      <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{formatDateTime(rw.achievement_completed_at)}</td>
                      <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{formatDateTime(rw.issued_at)}</td>
                      <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                        {rw.reward_type === 'BONUS_POINTS' ? 'Does not expire' : formatDateTime(rw.expires_at)}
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
                            Redeemed {formatDateTime(rw.redeemed_at)}
                            {rw.redeemed_invoice_number ? ` · ${rw.redeemed_invoice_number}` : ''}
                            {rw.applied_benefit_amount ? ` (₹${Number(rw.applied_benefit_amount).toFixed(2)})` : ''}
                          </div>
                        )}
                        {rw.blocked_reason && (
                          <div style={{ fontSize: '0.72rem', color: '#B45309', marginTop: '0.2rem' }}>{rw.blocked_reason}</div>
                        )}
                        {rw.revoked_reason && (
                          <div style={{ fontSize: '0.72rem', color: '#B91C1C', marginTop: '0.2rem' }}>{rw.revoked_reason}</div>
                        )}
                      </td>
                      <td>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={loadingDetail}
                          onClick={() => handleViewLifecycle(rw.id)}
                        >
                          History
                        </Button>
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

      {selectedReward && (
        <div style={{ padding: '0.85rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
            <strong style={{ fontSize: '0.88rem' }}>
              Lifecycle History — {formatRewardValue(selectedReward)}
            </strong>
            <Button size="sm" variant="secondary" onClick={() => setSelectedReward(null)}>
              Close
            </Button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.8rem' }}>
            {(selectedReward.events || []).map((ev) => (
              <div key={ev.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', borderBottom: '1px solid #E2E8F0', paddingBottom: '0.25rem' }}>
                <div>
                  <Badge variant="neutral">{ev.event_type}</Badge>{' '}
                  <span>{ev.reason || '—'}</span>
                </div>
                <span style={{ whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                  {formatDateTime(ev.created_at)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
