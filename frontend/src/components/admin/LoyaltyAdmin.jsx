import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { PageHeader, TableScrollContainer, EmptyState } from '../common/PagePrimitives';
import {
  DEFAULT_LOYALTY_FORM,
  mapVersionToForm,
  validateLoyaltyForm,
  buildLoyaltySavePayload,
  buildLoyaltyOfferPreview,
  computeLoyaltyConfigDiff
} from '../../utils/loyaltyConfig';
import { LoyaltyRewardsMonitor } from './LoyaltyRewardsMonitor';
import { GroupCheckinAdminSection } from './GroupCheckinAdminSection';
import { Gift, Save, CheckCircle2, Power, History, RefreshCw } from 'lucide-react';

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

export function LoyaltyAdmin() {
  const { hasPermission } = useAuth();
  const canConfigure = hasPermission('loyalty:configure');
  const canPublish = hasPermission('loyalty:publish');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [settings, setSettings] = useState(null);
  const [versions, setVersions] = useState([]);
  const [products, setProducts] = useState([]);

  const [form, setForm] = useState({ ...DEFAULT_LOYALTY_FORM });
  const [savedFormSnapshot, setSavedFormSnapshot] = useState(JSON.stringify(DEFAULT_LOYALTY_FORM));
  const [savingDraft, setSavingDraft] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [togglingGlobal, setTogglingGlobal] = useState(false);
  const [showPublishModal, setShowPublishModal] = useState(false);
  const [enableOnPublish, setEnableOnPublish] = useState(false);
  const [loadedUpdatedAt, setLoadedUpdatedAt] = useState(null);

  const publishLockRef = useRef(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [settingsRes, prodRes] = await Promise.all([
        api.loyalty.getSettings(),
        api.products.list({ isActive: true, limit: 100 }).catch(() => ({ data: [] }))
      ]);
      const data = settingsRes?.data || settingsRes;
      setSettings(data);

      const prodList = Array.isArray(prodRes?.data) ? prodRes.data : (Array.isArray(prodRes) ? prodRes : []);
      setProducts(prodList);

      const activeVersion = data?.draft_version || data?.published_version || null;
      const mapped = mapVersionToForm(activeVersion);
      setForm(mapped);
      setSavedFormSnapshot(JSON.stringify(mapped));
      setLoadedUpdatedAt(activeVersion?.updated_at || null);
      setEnableOnPublish(Boolean(data?.is_loyalty_enabled));

      if (data?.active_program_id) {
        const verRes = await api.loyalty.listVersions(data.active_program_id);
        setVersions(Array.isArray(verRes?.data) ? verRes.data : (Array.isArray(verRes) ? verRes : []));
      } else {
        setVersions([]);
      }
    } catch (err) {
      setError(err.message || 'Failed to load loyalty configuration.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const isDirty = useMemo(() => JSON.stringify(form) !== savedFormSnapshot, [form, savedFormSnapshot]);

  const offerPreview = useMemo(() => buildLoyaltyOfferPreview(form, products), [form, products]);

  const publishedDiffs = useMemo(
    () => computeLoyaltyConfigDiff(form, settings?.published_version || null),
    [form, settings?.published_version]
  );

  const handleField = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setFeedback({ type: '', text: '' });
  };

  const handleSaveDraft = async () => {
    if (!canConfigure) return;
    const validation = validateLoyaltyForm(form);
    if (!validation.valid) {
      setFeedback({ type: 'danger', text: validation.errors[0] });
      return null;
    }

    setSavingDraft(true);
    setFeedback({ type: '', text: '' });
    try {
      const payload = buildLoyaltySavePayload(form, loadedUpdatedAt);
      let res;
      if (settings?.active_program_id) {
        res = await api.loyalty.saveDraft(settings.active_program_id, payload);
      } else {
        res = await api.loyalty.createProgram(payload);
      }
      setFeedback({ type: 'success', text: 'Draft configuration saved. Publish to activate changes.' });
      await loadData();
      return res?.data || res;
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to save draft configuration.' });
      return null;
    } finally {
      setSavingDraft(false);
    }
  };

  const handleConfirmPublish = async () => {
    if (!canPublish || publishLockRef.current || publishing) return;
    const validation = validateLoyaltyForm(form);
    if (!validation.valid) {
      setShowPublishModal(false);
      setFeedback({ type: 'danger', text: validation.errors[0] });
      return;
    }

    publishLockRef.current = true;
    setPublishing(true);
    setFeedback({ type: '', text: '' });
    try {
      let programId = settings?.active_program_id || null;
      const needsDraftSave = isDirty || !settings?.draft_version || !programId;

      if (needsDraftSave) {
        const payload = buildLoyaltySavePayload(form, loadedUpdatedAt);
        const savedRes = programId
          ? await api.loyalty.saveDraft(programId, payload)
          : await api.loyalty.createProgram(payload);
        const savedProg = savedRes?.data || savedRes;
        programId = savedProg?.id || programId;
      }

      if (!programId) {
        throw new Error('Unable to resolve loyalty program for publication.');
      }

      await api.loyalty.publishProgram(programId, { enableProgram: enableOnPublish });
      setShowPublishModal(false);
      setFeedback({
        type: 'success',
        text: enableOnPublish
          ? 'Loyalty configuration published and enabled.'
          : 'Loyalty configuration published (program remains disabled until enabled).'
      });
      await loadData();
    } catch (err) {
      setShowPublishModal(false);
      setFeedback({ type: 'danger', text: err.message || 'Failed to publish loyalty configuration.' });
    } finally {
      publishLockRef.current = false;
      setPublishing(false);
    }
  };

  const handleToggleGlobal = async () => {
    if (!canPublish || togglingGlobal) return;
    const nextEnabled = !settings?.is_loyalty_enabled;
    setTogglingGlobal(true);
    setFeedback({ type: '', text: '' });
    try {
      await api.loyalty.updateSettings({
        isLoyaltyEnabled: nextEnabled,
        ...(settings?.active_program_id ? { activeProgramId: settings.active_program_id } : {})
      });
      setFeedback({
        type: 'success',
        text: nextEnabled ? 'Loyalty program enabled.' : 'Loyalty program disabled.'
      });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to update loyalty activation status.' });
    } finally {
      setTogglingGlobal(false);
    }
  };

  if (loading) {
    return (
      <div className="ui-page-stack">
        <PageHeader title="Loyalty & Rewards" subtitle="Loading loyalty program configuration..." />
        <div className="ui-card" style={{ padding: '2rem', textAlign: 'center' }}>Loading loyalty settings...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="ui-page-stack">
        <PageHeader title="Loyalty & Rewards" subtitle="Configure streak rewards and loyalty points." />
        <Alert type="danger">{error}</Alert>
        <div>
          <Button variant="secondary" onClick={loadData}>
            <RefreshCw className="ui-icon" aria-hidden="true" />
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const publishedVer = settings?.published_version || null;
  const draftVer = settings?.draft_version || null;
  const hasPublishableState = Boolean(draftVer || isDirty || !settings?.active_program_id);

  return (
    <div className="ui-page-stack">
      <PageHeader
        title="Loyalty & Rewards"
        subtitle="Customize consecutive-day streaks, reward products, validity periods, and purchase points."
        actions={
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {canPublish && publishedVer && (
              <Button
                variant={settings?.is_loyalty_enabled ? 'danger' : 'secondary'}
                disabled={togglingGlobal}
                onClick={handleToggleGlobal}
              >
                <Power className="ui-icon" aria-hidden="true" />
                {settings?.is_loyalty_enabled ? 'Disable Program' : 'Enable Program'}
              </Button>
            )}
            {canConfigure && (
              <Button variant="secondary" disabled={savingDraft || !isDirty} onClick={handleSaveDraft}>
                <Save className="ui-icon" aria-hidden="true" />
                {savingDraft ? 'Saving Draft...' : 'Save Draft'}
              </Button>
            )}
            {canPublish && (
              <Button
                variant="primary"
                disabled={publishing || !hasPublishableState}
                onClick={() => {
                  setEnableOnPublish(Boolean(settings?.is_loyalty_enabled));
                  setShowPublishModal(true);
                }}
              >
                <CheckCircle2 className="ui-icon" aria-hidden="true" />
                {publishing ? 'Publishing...' : 'Publish Changes'}
              </Button>
            )}
          </div>
        }
      />

      {!canConfigure && (
        <Alert type="info">
          You have read-only access to loyalty configuration. Contact an Administrator to save drafts or publish changes.
        </Alert>
      )}

      {feedback.text && <Alert type={feedback.type || 'info'}>{feedback.text}</Alert>}

      {(isDirty || draftVer) && (
        <Alert type="warning">
          {isDirty
            ? 'You have unsaved draft edits. Save Draft or Publish Changes to persist them.'
            : `Draft v${draftVer.version_number} is saved and awaiting publication. Customers will only see the published configuration.`}
        </Alert>
      )}

      {settings?.scheduled_version && (
        <Alert type="info">
          Upcoming v{settings.scheduled_version.version_number} is scheduled for{' '}
          {formatDateTime(settings.scheduled_version.effective_from)}.
          {publishedVer
            ? ` Current published v${publishedVer.version_number} remains active with no earning gap until that time.`
            : ''}
        </Alert>
      )}

      {/* Program Settings Summary */}
      <div className="ui-card" style={{ padding: '1rem 1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Program Settings</h3>
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            <Badge variant={settings?.is_loyalty_enabled ? (settings?.effective_status === 'SCHEDULED' ? 'warning' : 'success') : 'neutral'}>
              {settings?.effective_status === 'SCHEDULED'
                ? 'Scheduled'
                : (settings?.is_loyalty_enabled ? 'Enabled' : 'Disabled')}
            </Badge>
            <Badge variant={publishedVer ? 'success' : 'warning'}>
              {publishedVer ? `Published v${publishedVer.version_number}` : 'Unpublished'}
            </Badge>
            {draftVer && <Badge variant="warning">Draft v{draftVer.version_number}</Badge>}
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
          <div>
            <label className="form-label" htmlFor="loyalty-program-name">Program Name</label>
            <input
              id="loyalty-program-name"
              type="text"
              className="form-control"
              disabled={!canConfigure}
              value={form.programName}
              onChange={(e) => handleField('programName', e.target.value)}
            />
          </div>
          <div>
            <label className="form-label" htmlFor="loyalty-effective-from">Effective Start Date &amp; Time (Optional)</label>
            <input
              id="loyalty-effective-from"
              type="datetime-local"
              className="form-control"
              disabled={!canConfigure}
              value={form.effectiveFrom}
              onChange={(e) => handleField('effectiveFrom', e.target.value)}
            />
          </div>
          <div>
            <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)', marginBottom: '0.25rem' }}>Current Published Version</div>
            <div style={{ fontWeight: 600 }}>
              {publishedVer ? `v${publishedVer.version_number} (${formatDateTime(publishedVer.published_at)})` : 'Not published yet'}
            </div>
          </div>
        </div>
      </div>

      {/* Live Offer Preview */}
      <div
        className="ui-card"
        style={{
          padding: '1rem 1.25rem',
          backgroundColor: '#EBF8EE',
          border: '1px solid #86EFAC'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#0A3D29', fontWeight: 700, marginBottom: '0.35rem' }}>
          <Gift size={18} aria-hidden="true" />
          <span>Offer Preview</span>
        </div>
        <div data-testid="loyalty-offer-preview" style={{ color: '#14532D', fontSize: '0.95rem', fontWeight: 500 }}>
          {offerPreview}
        </div>
      </div>

      {/* Daily Streak & Reward Settings Grid */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '1rem' }}>
        {/* Daily Streak Settings */}
        <div className="ui-card" style={{ padding: '1rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Daily Streak Settings</h3>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                disabled={!canConfigure}
                checked={form.streakEnabled}
                onChange={(e) => handleField('streakEnabled', e.target.checked)}
              />
              Enable Streak Rewards
            </label>
          </div>

          <div>
            <label className="form-label" htmlFor="loyalty-streak-days">Required Qualifying Visits (2–365)</label>
            <input
              id="loyalty-streak-days"
              type="number"
              min="2"
              max="365"
              className="form-control"
              disabled={!canConfigure}
              value={form.requiredStreakDays}
              onChange={(e) => handleField('requiredStreakDays', e.target.value === '' ? '' : Number(e.target.value))}
            />
            <div style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)', marginTop: '0.2rem' }}>
              Example: 4 qualifying visits unlock the reward for the 5th visit.
            </div>
          </div>

          <div>
            <label className="form-label" htmlFor="loyalty-min-spend">Minimum Qualifying Spend (₹)</label>
            <input
              id="loyalty-min-spend"
              type="number"
              min="0"
              step="0.01"
              className="form-control"
              disabled={!canConfigure}
              value={form.minQualifyingSpend}
              onChange={(e) => handleField('minQualifyingSpend', e.target.value)}
            />
            <div style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)', marginTop: '0.2rem' }}>
              0.00 means any valid paid purchase qualifies (unpaid or zero-value orders never qualify).
            </div>
          </div>

          <div>
            <label className="form-label" htmlFor="loyalty-spend-basis">Spending Evaluation Basis</label>
            <select
              id="loyalty-spend-basis"
              className="form-control"
              disabled={!canConfigure}
              value={form.spendEvaluationBasis}
              onChange={(e) => handleField('spendEvaluationBasis', e.target.value)}
            >
              <option value="PER_INVOICE">Per Qualifying Invoice</option>
              <option value="DAILY_CUMULATIVE">Cumulative Daily Spend</option>
            </select>
          </div>

          <div>
            <label className="form-label" htmlFor="loyalty-missed-policy">Missed-Day Policy</label>
            <select
              id="loyalty-missed-policy"
              className="form-control"
              disabled={!canConfigure}
              value={form.missedDayPolicy}
              onChange={(e) => handleField('missedDayPolicy', e.target.value)}
            >
              <option value="NEVER_RESET">Non-Consecutive Visits (Never Reset on Missed Days)</option>
              <option value="RESET_STREAK">Reset Streak on Missed Day</option>
              <option value="GRACE_1_DAY">Allow 1-Day Grace Window</option>
            </select>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem' }}>
            <input
              type="checkbox"
              disabled={!canConfigure}
              checked={form.isRepeatable}
              onChange={(e) => handleField('isRepeatable', e.target.checked)}
            />
            Repeatable (customers can earn again after completing a streak)
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem' }}>
            <input
              id="loyalty-allow-qr-extension"
              type="checkbox"
              disabled={!canConfigure}
              checked={Boolean(form.allowQrCheckinExtension)}
              onChange={(e) => handleField('allowQrCheckinExtension', e.target.checked)}
            />
            Allow verified Bill QR check-ins to advance visit streak (allowQrCheckinExtension)
          </label>
        </div>

        {/* Reward Configuration */}
        <div className="ui-card" style={{ padding: '1rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Reward Configuration</h3>

          <div>
            <label className="form-label" htmlFor="loyalty-reward-type">Reward Type</label>
            <select
              id="loyalty-reward-type"
              className="form-control"
              disabled={!canConfigure}
              value={form.rewardType}
              onChange={(e) => handleField('rewardType', e.target.value)}
            >
              <option value="FREE_PRODUCT">Free Product</option>
              <option value="PERCENT_DISCOUNT">Percentage Discount</option>
              <option value="FIXED_DISCOUNT">Fixed Amount Discount</option>
              <option value="BONUS_POINTS">Bonus Loyalty Points</option>
            </select>
          </div>

          {form.rewardType === 'FREE_PRODUCT' && (
            <div>
              <label className="form-label" htmlFor="loyalty-reward-product">Reward Product</label>
              <select
                id="loyalty-reward-product"
                className="form-control"
                disabled={!canConfigure}
                value={form.rewardProductId}
                onChange={(e) => handleField('rewardProductId', e.target.value)}
              >
                <option value="">Select an active product...</option>
                {form.rewardProductId && !products.some((p) => p.id === form.rewardProductId) && (
                  <option value={form.rewardProductId}>
                    {(draftVer?.reward_product_id === form.rewardProductId ? draftVer.reward_product_name : publishedVer?.reward_product_name) || 'Historical Product'} (Inactive)
                  </option>
                )}
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} (₹{Number(p.base_price || 0).toFixed(2)})
                  </option>
                ))}
              </select>
              {form.rewardProductId && !products.some((p) => p.id === form.rewardProductId) && (
                <div style={{ fontSize: '0.76rem', color: '#B45309', marginTop: '0.25rem' }}>
                  The selected historical product is currently inactive. Choose an active catalog product before publishing updates.
                </div>
              )}
            </div>
          )}

          {form.rewardType === 'PERCENT_DISCOUNT' && (
            <div>
              <label className="form-label" htmlFor="loyalty-discount-pct">Discount Percentage (1–100%)</label>
              <input
                id="loyalty-discount-pct"
                type="number"
                min="0.01"
                max="100"
                step="0.01"
                className="form-control"
                disabled={!canConfigure}
                value={form.rewardDiscountPercent}
                onChange={(e) => handleField('rewardDiscountPercent', e.target.value)}
              />
            </div>
          )}

          {form.rewardType === 'FIXED_DISCOUNT' && (
            <div>
              <label className="form-label" htmlFor="loyalty-discount-amt">Fixed Discount Amount (₹)</label>
              <input
                id="loyalty-discount-amt"
                type="number"
                min="0.01"
                step="0.01"
                className="form-control"
                disabled={!canConfigure}
                value={form.rewardDiscountAmount}
                onChange={(e) => handleField('rewardDiscountAmount', e.target.value)}
              />
            </div>
          )}

          {form.rewardType === 'BONUS_POINTS' && (
            <div>
              <label className="form-label" htmlFor="loyalty-bonus-pts">Bonus Points</label>
              <input
                id="loyalty-bonus-pts"
                type="number"
                min="1"
                className="form-control"
                disabled={!canConfigure}
                value={form.rewardBonusPoints}
                onChange={(e) => handleField('rewardBonusPoints', e.target.value)}
              />
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <div>
              <label className="form-label" htmlFor="loyalty-reward-qty">Reward Quantity</label>
              <input
                id="loyalty-reward-qty"
                type="number"
                min="1"
                max="100"
                className="form-control"
                disabled={!canConfigure}
                value={form.rewardQuantity}
                onChange={(e) => handleField('rewardQuantity', e.target.value === '' ? '' : Number(e.target.value))}
              />
            </div>
            <div>
              <label className="form-label" htmlFor="loyalty-reward-validity">Validity (Days, 1–365)</label>
              <input
                id="loyalty-reward-validity"
                type="number"
                min="1"
                max="365"
                className="form-control"
                disabled={!canConfigure}
                value={form.rewardValidityDays}
                onChange={(e) => handleField('rewardValidityDays', e.target.value === '' ? '' : Number(e.target.value))}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Purchase Points Settings */}
      <div className="ui-card" style={{ padding: '1rem 1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
          <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Purchase Points Settings</h3>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem', fontWeight: 600 }}>
            <input
              type="checkbox"
              disabled={!canConfigure}
              checked={form.pointsEnabled}
              onChange={(e) => handleField('pointsEnabled', e.target.checked)}
            />
            Enable Purchase Points
          </label>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.85rem' }}>
          <div>
            <label className="form-label" htmlFor="loyalty-points-spend">Spend Amount Unit (₹)</label>
            <input
              id="loyalty-points-spend"
              type="number"
              min="0.01"
              step="0.01"
              className="form-control"
              disabled={!canConfigure}
              value={form.pointsSpendAmount}
              onChange={(e) => handleField('pointsSpendAmount', e.target.value)}
            />
          </div>
          <div>
            <label className="form-label" htmlFor="loyalty-points-earned">Points Earned Per Unit</label>
            <input
              id="loyalty-points-earned"
              type="number"
              min="1"
              className="form-control"
              disabled={!canConfigure}
              value={form.pointsEarnedPerUnit}
              onChange={(e) => handleField('pointsEarnedPerUnit', e.target.value === '' ? '' : Number(e.target.value))}
            />
          </div>
          <div>
            <label className="form-label" htmlFor="loyalty-points-rounding">Points Rounding Mode</label>
            <select
              id="loyalty-points-rounding"
              className="form-control"
              disabled={!canConfigure}
              value={form.pointsRoundingMode}
              onChange={(e) => handleField('pointsRoundingMode', e.target.value)}
            >
              <option value="FLOOR">Round Down (Floor)</option>
              <option value="ROUND_HALF_UP">Round Half Up</option>
              <option value="CEIL">Round Up (Ceil)</option>
            </select>
          </div>
        </div>
      </div>

      {/* Draft vs Published Differences */}
      {publishedDiffs.length > 0 && (
        <div className="ui-card" style={{ padding: '1rem 1.25rem' }}>
          <h3 style={{ margin: '0 0 0.65rem 0', fontSize: '0.95rem', fontWeight: 700 }}>
            Pending Differences (Draft vs Published v{publishedVer?.version_number})
          </h3>
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Setting</th>
                  <th>Published</th>
                  <th>Draft</th>
                </tr>
              </thead>
              <tbody>
                {publishedDiffs.map((d) => (
                  <tr key={d.field}>
                    <td style={{ fontWeight: 600 }}>{d.label}</td>
                    <td>{d.publishedValue}</td>
                    <td style={{ fontWeight: 600, color: '#0A3D29' }}>{d.draftValue}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* Configuration Version History */}
      <div className="ui-card" style={{ padding: '1rem 1.25rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.75rem' }}>
          <History size={17} aria-hidden="true" />
          <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Configuration History</h3>
        </div>
        {versions.length === 0 ? (
          <EmptyState
            title="No loyalty configuration versions"
            description="Save your first draft configuration above to create version 1."
          />
        ) : (
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Version</th>
                  <th>Status</th>
                  <th>Streak Days</th>
                  <th>Min Spend</th>
                  <th>Reward</th>
                  <th>Validity</th>
                  <th>Published At</th>
                  <th>Published By</th>
                </tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.id}>
                    <td className="mono">v{v.version_number}</td>
                    <td>
                      <Badge variant={v.status === 'PUBLISHED' ? 'success' : v.status === 'DRAFT' ? 'warning' : 'neutral'}>
                        {v.status}
                      </Badge>
                    </td>
                    <td>{v.streak_enabled ? `${v.required_streak_days} days` : 'Off'}</td>
                    <td>₹{Number(v.min_qualifying_spend || 0).toFixed(2)}</td>
                    <td>
                      {v.reward_type === 'FREE_PRODUCT'
                        ? `${v.reward_quantity} × ${v.reward_product_name || 'Product'}`
                        : v.reward_type}
                    </td>
                    <td>{v.reward_validity_days} days</td>
                    <td>{formatDateTime(v.published_at)}</td>
                    <td>{v.published_by_name || v.created_by_name || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        )}
      </div>

      {/* Issued Customer Rewards Overview (Feature 07) */}
      <LoyaltyRewardsMonitor />

      {/* Group Bill Check-In Settings & Sessions (Feature 10) */}
      <GroupCheckinAdminSection />

      {/* Publish Confirmation Modal */}
      {showPublishModal && (
        <Modal
          isOpen={showPublishModal}
          onClose={() => !publishing && setShowPublishModal(false)}
          title="Publish Loyalty Configuration"
          footer={
            <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', width: '100%' }}>
              <Button variant="secondary" disabled={publishing} onClick={() => setShowPublishModal(false)}>
                Cancel
              </Button>
              <Button variant="primary" disabled={publishing} onClick={handleConfirmPublish}>
                {publishing ? 'Publishing...' : 'Confirm & Publish'}
              </Button>
            </div>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', fontSize: '0.9rem' }}>
            <p style={{ margin: 0 }}>
              Publishing creates an immutable active configuration version for your shop.
            </p>
            <div style={{ padding: '0.75rem', borderRadius: '8px', background: '#EBF8EE', color: '#0A3D29', fontWeight: 500 }}>
              {offerPreview}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.88rem', fontWeight: 600 }}>
              <input
                type="checkbox"
                disabled={publishing}
                checked={enableOnPublish}
                onChange={(e) => setEnableOnPublish(e.target.checked)}
              />
              Enable loyalty program immediately upon publishing
            </label>
          </div>
        </Modal>
      )}
    </div>
  );
}
