import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { TableScrollContainer } from '../common/PagePrimitives';
import {
  POINT_TX_FILTER_OPTIONS,
  formatPointsDelta,
  getPointsTransactionBadge,
  mapLoyaltyAccountOverview,
  validateManualAdjustmentForm
} from '../../utils/customerPointsLedger';
import { getAchievementRewardStatusPresentation } from '../../utils/loyaltyRewards';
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

export function CustomerPointsSection({
  customer,
  mode = 'ledger',
  canViewInvoiceDetails = false,
  onOpenInvoice = null
}) {
  const { hasPermission } = useAuth();
  const canAdjustPoints = hasPermission('loyalty:adjust_points');

  const [overview, setOverview] = useState(null);
  const [streakStatus, setStreakStatus] = useState(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState('');

  const [transactions, setTransactions] = useState([]);
  const [txPage, setTxPage] = useState(1);
  const [txType, setTxType] = useState('');
  const [txPagination, setTxPagination] = useState({ page: 1, limit: 10, total: 0, totalPages: 1 });
  const [loadingTx, setLoadingTx] = useState(false);
  const [txError, setTxError] = useState('');

  const [showAdjustForm, setShowAdjustForm] = useState(false);
  const [adjustForm, setAdjustForm] = useState({ pointsDelta: '', reason: '' });
  const [adjustError, setAdjustError] = useState('');
  const [adjustSuccess, setAdjustSuccess] = useState('');
  const [savingAdjust, setSavingAdjust] = useState(false);
  const adjustLockRef = useRef(false);

  const loadOverview = useCallback(async () => {
    if (!customer?.id) return;
    setLoadingOverview(true);
    setOverviewError('');
    try {
      const [loyRes, streakRes] = await Promise.all([
        api.customers.getLoyalty(customer.id),
        api.customers.getLoyaltyStreak(customer.id)
      ]);
      setOverview(loyRes?.data || loyRes);
      setStreakStatus(streakRes?.data || streakRes);
    } catch (err) {
      setOverviewError(err.message || 'Failed to load loyalty points summary.');
    } finally {
      setLoadingOverview(false);
    }
  }, [customer?.id]);

  const loadTransactions = useCallback(async (targetPage = txPage, filterType = txType) => {
    if (!customer?.id || mode !== 'ledger') return;
    setLoadingTx(true);
    setTxError('');
    try {
      const res = await api.customers.getLoyaltyTransactions(customer.id, {
        page: targetPage,
        limit: 10,
        ...(filterType ? { type: filterType } : {})
      });
      const payload = res?.data || res;
      setTransactions(payload?.items || []);
      setTxPagination(payload?.pagination || { page: targetPage, limit: 10, total: 0, totalPages: 1 });
    } catch (err) {
      setTxError(err.message || 'Failed to load loyalty points ledger.');
    } finally {
      setLoadingTx(false);
    }
  }, [customer?.id, mode, txPage, txType]);

  useEffect(() => {
    setTxPage(1);
    setTxType('');
    setShowAdjustForm(false);
    setAdjustError('');
    setAdjustSuccess('');
    loadOverview();
  }, [customer?.id, loadOverview]);

  useEffect(() => {
    if (mode === 'ledger') {
      loadTransactions(txPage, txType);
    }
  }, [mode, txPage, txType, loadTransactions]);

  const handleAdjustSubmit = async (e) => {
    e.preventDefault();
    if (adjustLockRef.current || !customer?.id) return;

    const validation = validateManualAdjustmentForm(adjustForm);
    if (!validation.valid) {
      setAdjustError(validation.error);
      return;
    }

    adjustLockRef.current = true;
    setSavingAdjust(true);
    setAdjustError('');
    setAdjustSuccess('');
    try {
      const idemKey = `ui-${customer.id}-${Date.now()}`;
      const res = await api.customers.adjustLoyaltyPoints(
        customer.id,
        { pointsDelta: validation.delta, reason: validation.reason },
        idemKey
      );
      const data = res?.data || res;
      setAdjustSuccess(
        `Adjusted ${formatPointsDelta(data.points_delta)} points. New balance: ${data.balance_after} pts.`
      );
      setAdjustForm({ pointsDelta: '', reason: '' });
      setShowAdjustForm(false);
      await loadOverview();
      await loadTransactions(1, txType);
      setTxPage(1);
    } catch (err) {
      setAdjustError(err.message || 'Failed to adjust loyalty points.');
    } finally {
      adjustLockRef.current = false;
      setSavingAdjust(false);
    }
  };

  const mapped = mapLoyaltyAccountOverview(overview);

  if (mode === 'summary') {
    return (
      <div style={{ borderTop: '1px solid var(--color-border, #e2e8f0)', paddingTop: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
          <div style={{ fontWeight: 600 }}>Loyalty Points Balance</div>
          {overviewError && (
            <Button size="sm" variant="secondary" onClick={loadOverview}>
              <RefreshCw className="ui-icon" aria-hidden="true" />
              Retry
            </Button>
          )}
        </div>
        {loadingOverview ? (
          <div style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)' }}>Loading points balance...</div>
        ) : overviewError ? (
          <Alert type="danger">{overviewError}</Alert>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
              gap: '0.65rem'
            }}
          >
            <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
              <div style={{ fontSize: '0.72rem', color: '#166534' }}>Current Balance</div>
              <div data-testid="customer-points-balance" style={{ fontWeight: 700, fontSize: '1.1rem', color: '#0A3D29' }}>
                {mapped.balance.toLocaleString('en-IN')} pts
              </div>
            </div>
            <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Lifetime Earned</div>
              <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{mapped.lifetimeEarned.toLocaleString('en-IN')} pts</div>
            </div>
            <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Reversed / Debited</div>
              <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{mapped.lifetimeReversed.toLocaleString('en-IN')} pts</div>
            </div>
            <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#EFF6FF', border: '1px solid #BFDBFE' }}>
              <div style={{ fontSize: '0.72rem', color: '#1E40AF' }}>Daily Streak Progress</div>
              <div data-testid="customer-streak-progress" style={{ fontWeight: 700, fontSize: '1.05rem', color: '#1E3A8A' }}>
                {streakStatus?.active_cycle
                  ? `${streakStatus.active_cycle.effective_completed_days ?? streakStatus.active_cycle.completed_days} / ${streakStatus.active_cycle.required_streak_days} days`
                  : '0 active days'}
              </div>
              <div style={{ fontSize: '0.7rem', color: '#1E40AF' }}>
                {streakStatus?.active_cycle?.is_expired
                  ? 'Streak expired (resets on next purchase) • '
                  : streakStatus?.active_cycle?.in_grace_window
                    ? 'Grace day active today • '
                    : ''}
                {Number(streakStatus?.recorded_achievements_count || 0)} streak achievement(s) recorded
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: '0.65rem'
        }}
      >
        <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
          <div style={{ fontSize: '0.72rem', color: '#166534' }}>Available Balance</div>
          <div style={{ fontWeight: 700, fontSize: '1.15rem', color: '#0A3D29' }}>
            {mapped.balance.toLocaleString('en-IN')} pts
          </div>
        </div>
        <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
          <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Total Earned</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{mapped.lifetimeEarned.toLocaleString('en-IN')} pts</div>
        </div>
        <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
          <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Total Reversed</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>{mapped.lifetimeReversed.toLocaleString('en-IN')} pts</div>
        </div>
        <div style={{ padding: '0.65rem', borderRadius: '8px', background: '#EFF6FF', border: '1px solid #BFDBFE' }}>
          <div style={{ fontSize: '0.72rem', color: '#1E40AF' }}>Active Daily Streak</div>
          <div style={{ fontWeight: 700, fontSize: '1.05rem', color: '#1E3A8A' }}>
            {streakStatus?.active_cycle
              ? `${streakStatus.active_cycle.effective_completed_days ?? streakStatus.active_cycle.completed_days} / ${streakStatus.active_cycle.required_streak_days} days (${streakStatus.active_cycle.remaining_days} left)`
              : 'No active cycle'}
          </div>
          <div style={{ fontSize: '0.72rem', color: '#1E40AF' }}>
            Today&apos;s spend: ₹{streakStatus?.today_qualifying_spend || '0.00'}
            {streakStatus?.active_cycle ? ` • Min ₹${streakStatus.active_cycle.min_qualifying_spend}` : ''}
          </div>
        </div>
      </div>

      {streakStatus?.active_cycle && (
        <div style={{ padding: '0.75rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0', fontSize: '0.82rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem' }}>
            <div>
              <strong>{streakStatus.active_cycle.program_name}</strong> (v{streakStatus.active_cycle.version_number}) •{' '}
              {streakStatus.active_cycle.spend_evaluation_basis} • {streakStatus.active_cycle.missed_day_policy}
            </div>
            <div>
              Last Qualifying Date: <strong>{streakStatus.active_cycle.last_qualifying_date || '—'}</strong>
              {streakStatus.active_cycle.in_grace_window && <Badge variant="warning">Grace Day Active</Badge>}
              {streakStatus.active_cycle.is_expired && <Badge variant="danger">Expired</Badge>}
            </div>
          </div>
        </div>
      )}

      {(streakStatus?.achievements?.length > 0 || streakStatus?.cycle_history?.length > 0) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          {streakStatus?.achievements?.length > 0 && (
            <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#FFFFFF' }}>
              <div style={{ fontWeight: 600, fontSize: '0.85rem', marginBottom: '0.4rem' }}>
                Streak Achievements
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.8rem' }}>
                {streakStatus.achievements.map((ach) => {
                  const achBadge = getAchievementRewardStatusPresentation(ach);
                  return (
                    <div key={ach.id} style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem', borderBottom: '1px solid #F1F5F9', paddingBottom: '0.3rem' }}>
                      <div>
                        <strong>{ach.program_name}</strong> v{ach.version_number} ({ach.required_streak_days} days on {ach.achieved_business_date_str || ach.achieved_business_date}) • Reward: {ach.reward_type}
                      </div>
                      <Badge variant={achBadge.variant}>
                        {achBadge.label}
                      </Badge>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {!mapped.loyaltyConsent && (
        <Alert type="warning">
          Customer has not granted loyalty participation consent. Automatic points earning is disabled until consent is granted.
        </Alert>
      )}

      {adjustSuccess && <Alert type="success">{adjustSuccess}</Alert>}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <label htmlFor="crm-points-type-filter" className="form-label" style={{ margin: 0, fontSize: '0.8rem' }}>
            Filter:
          </label>
          <select
            id="crm-points-type-filter"
            className="form-control"
            value={txType}
            onChange={(e) => {
              setTxType(e.target.value);
              setTxPage(1);
            }}
            style={{ width: 'auto', minWidth: '180px' }}
          >
            {POINT_TX_FILTER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>

        {canAdjustPoints && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => {
              setShowAdjustForm((prev) => !prev);
              setAdjustError('');
            }}
          >
            {showAdjustForm ? 'Cancel Adjustment' : 'Adjust Points'}
          </Button>
        )}
      </div>

      {showAdjustForm && canAdjustPoints && (
        <form
          onSubmit={handleAdjustSubmit}
          style={{
            padding: '0.85rem',
            borderRadius: '8px',
            border: '1px solid var(--color-border, #e2e8f0)',
            background: '#F8FAFC',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.65rem'
          }}
        >
          <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>Manual Auditable Points Adjustment</div>
          {adjustError && <Alert type="danger">{adjustError}</Alert>}
          <div style={{ display: 'grid', gridTemplateColumns: '180px 1fr', gap: '0.65rem' }}>
            <div>
              <label htmlFor="crm-adjust-delta" className="form-label" style={{ fontSize: '0.78rem' }}>
                Points (+/-)
              </label>
              <input
                id="crm-adjust-delta"
                type="number"
                step="1"
                className="form-control"
                placeholder="e.g. 20 or -10"
                value={adjustForm.pointsDelta}
                onChange={(e) => setAdjustForm({ ...adjustForm, pointsDelta: e.target.value })}
                required
              />
            </div>
            <div>
              <label htmlFor="crm-adjust-reason" className="form-label" style={{ fontSize: '0.78rem' }}>
                Audit Reason
              </label>
              <input
                id="crm-adjust-reason"
                type="text"
                maxLength={300}
                className="form-control"
                placeholder="Mandatory audit reason (min 3 characters)"
                value={adjustForm.reason}
                onChange={(e) => setAdjustForm({ ...adjustForm, reason: e.target.value })}
                required
              />
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
            <Button type="submit" size="sm" variant="primary" disabled={savingAdjust}>
              {savingAdjust ? 'Applying...' : 'Apply Points Adjustment'}
            </Button>
          </div>
        </form>
      )}

      {loadingTx ? (
        <div style={{ padding: '1rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
          Loading points ledger...
        </div>
      ) : txError ? (
        <Alert type="danger">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
            <span>{txError}</span>
            <Button size="sm" variant="secondary" onClick={() => loadTransactions(txPage, txType)}>
              Retry
            </Button>
          </div>
        </Alert>
      ) : transactions.length === 0 ? (
        <div style={{ padding: '1.25rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
          No loyalty point transactions recorded yet.
        </div>
      ) : (
        <>
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Date &amp; Time</th>
                  <th>Type</th>
                  <th style={{ textAlign: 'right' }}>Delta</th>
                  <th style={{ textAlign: 'right' }}>Balance</th>
                  <th>Reference / Rule</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map((tx) => {
                  const badge = getPointsTransactionBadge(tx.transaction_type);
                  return (
                    <tr key={tx.id}>
                      <td style={{ whiteSpace: 'nowrap', fontSize: '0.82rem' }}>{formatDateTime(tx.created_at)}</td>
                      <td>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                      </td>
                      <td
                        className="mono"
                        style={{
                          textAlign: 'right',
                          fontWeight: 700,
                          color: tx.points_delta > 0 ? '#15803D' : '#B91C1C'
                        }}
                      >
                        {formatPointsDelta(tx.points_delta)}
                      </td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                        {Number(tx.balance_after).toLocaleString('en-IN')}
                      </td>
                      <td style={{ fontSize: '0.82rem' }}>
                        {tx.invoice_id && tx.invoice_number ? (
                          canViewInvoiceDetails && onOpenInvoice ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() => onOpenInvoice(tx.invoice_id)}
                            >
                              {tx.invoice_number}
                            </Button>
                          ) : (
                            <span className="mono">{tx.invoice_number}</span>
                          )
                        ) : (
                          '—'
                        )}
                        {tx.version_number ? (
                          <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>
                            v{tx.version_number}{tx.program_name ? ` • ${tx.program_name}` : ''}
                          </div>
                        ) : null}
                      </td>
                      <td style={{ fontSize: '0.82rem', maxWidth: '220px' }}>{tx.reason || '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScrollContainer>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.82rem' }}>
            <span>
              Page {txPagination.page} of {txPagination.totalPages} ({txPagination.total} total)
            </span>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <Button
                size="sm"
                variant="secondary"
                disabled={txPage <= 1}
                onClick={() => setTxPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={txPage >= txPagination.totalPages}
                onClick={() => setTxPage((p) => p + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
