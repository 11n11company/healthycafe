import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  ChevronDown,
  ChevronRight,
  Clock,
  Coffee,
  Coins,
  Gift,
  History,
  Power,
  QrCode,
  RefreshCw,
  Save,
  Send,
  Settings,
  Sliders,
  Sparkles
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import {
  DEFAULT_LOYALTY_FORM,
  buildLoyaltyOfferPreview,
  buildLoyaltySavePayload,
  computeLoyaltyConfigDiff,
  describeReward,
  mapVersionToForm,
  validateLoyaltyForm
} from '../../utils/loyaltyConfig';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { TableScrollContainer } from '../common/PagePrimitives';
import { LoyaltyRewardsMonitor } from './LoyaltyRewardsMonitor';
import { GroupCheckinAdminSection } from './GroupCheckinAdminSection';

const TABS = [
  { id: 'settings', label: 'Loyalty Settings', icon: Settings },
  { id: 'points', label: 'Purchase Points', icon: Coins },
  { id: 'rewards', label: 'Customer Rewards', icon: Gift },
  { id: 'bill_qr', label: 'Bill QR', icon: QrCode },
  { id: 'history', label: 'Configuration History', icon: History }
];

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

function StampCardPreview({ form, products }) {
  const visits = Math.max(1, Math.min(12, Number(form.requiredStreakDays) || 4));
  const rewardSummary = describeReward(form, products);
  const minSpend = Number(form.minQualifyingSpend || 0);
  const validity = Number(form.rewardValidityDays || 30);

  return (
    <div
      style={{
        position: 'relative',
        overflow: 'hidden',
        background: 'radial-gradient(circle at 98% 100%, rgba(220, 236, 224, 0.7) 0%, transparent 38%), #FFFFFF',
        border: '1px solid var(--color-border)',
        borderLeft: '4px solid var(--color-primary)',
        borderRadius: '14px',
        padding: '0.85rem 1.15rem',
        boxShadow: 'var(--shadow-card)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '1rem',
        flexWrap: 'wrap'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', minWidth: 0 }}>
        <div
          style={{
            width: '36px',
            height: '36px',
            borderRadius: '10px',
            background: 'var(--color-primary-tint)',
            color: 'var(--color-primary)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0
          }}
        >
          <Coffee size={18} />
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.68rem', textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--color-primary)', fontWeight: 700 }}>
              Stamp Card Preview
            </span>
            <span style={{ fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px', fontWeight: 600, background: form.streakEnabled ? 'var(--color-primary-soft)' : 'var(--color-surface-muted)', color: 'var(--color-heading)' }}>
              {form.streakEnabled ? 'Active in Draft' : 'Paused in Draft'}
            </span>
          </div>
          <div style={{ fontSize: '0.92rem', fontWeight: 700, color: 'var(--color-heading)', marginTop: '2px' }}>
            {visits} {visits === 1 ? 'visit' : 'visits'} → {rewardSummary}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', fontSize: '0.74rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
            <span>{minSpend > 0 ? `Min. ₹${minSpend.toFixed(0)}` : 'Any amount'}</span>
            <span>·</span>
            <span>{form.missedDayPolicy === 'NEVER_RESET' ? 'Non-consecutive' : 'Consecutive'}</span>
            <span>·</span>
            <span>{form.isRepeatable ? 'Repeatable' : 'One-time'}</span>
            <span>·</span>
            <span>{validity}d validity</span>
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
        {Array.from({ length: Math.min(visits, 8) }).map((_, idx) => (
          <div
            key={idx}
            title={`Qualifying Visit ${idx + 1}`}
            style={{
              width: '28px',
              height: '28px',
              borderRadius: '999px',
              background: 'var(--color-primary-tint)',
              border: '1px solid var(--color-border-strong)',
              color: 'var(--color-primary)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            <Coffee size={13} />
          </div>
        ))}
        {visits > 8 && (
          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--color-text-muted)' }}>+{visits - 8}</span>
        )}
        <span style={{ color: 'var(--color-primary)', fontWeight: 700, fontSize: '0.85rem', margin: '0 2px' }}>→</span>
        <div
          style={{
            padding: '0 10px',
            height: '28px',
            borderRadius: '999px',
            background: 'var(--color-primary)',
            color: '#FFFFFF',
            fontWeight: 700,
            fontSize: '0.74rem',
            display: 'flex',
            alignItems: 'center',
            gap: '5px'
          }}
        >
          <Gift size={13} />
          <span>Free Reward</span>
        </div>
      </div>
    </div>
  );
}

export function LoyaltyAdmin() {
  const { hasPermission } = useAuth();
  const canConfigure = hasPermission('loyalty:configure');
  const canPublish = hasPermission('loyalty:publish');

  const [activeTab, setActiveTab] = useState('settings');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [bgSyncNotice, setBgSyncNotice] = useState('');

  const [settings, setSettings] = useState(null);
  const [publishedVersion, setPublishedVersion] = useState(null);
  const [products, setProducts] = useState([]);
  const [form, setForm] = useState(DEFAULT_LOYALTY_FORM);
  const [loadedUpdatedAt, setLoadedUpdatedAt] = useState(null);
  const [isDirty, setIsDirty] = useState(false);

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showPublishModal, setShowPublishModal] = useState(false);
  const [enableOnPublish, setEnableOnPublish] = useState(true);

  const [versions, setVersions] = useState([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsLoaded, setVersionsLoaded] = useState(false);

  const publishLockRef = useRef(false);
  const isDirtyRef = useRef(false);
  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  const settingsLoadedRef = useRef(false);
  const productsLoadedRef = useRef(false);
  const settingsReqSeqRef = useRef(0);
  const activeProgramIdRef = useRef(null);
  const versionsLoadedRef = useRef(false);
  const loadSettingsRef = useRef(null);
  const loadVersionsRef = useRef(null);

  activeProgramIdRef.current = settings?.active_program_id || null;
  versionsLoadedRef.current = versionsLoaded;

  const applyServerSettings = useCallback((data, { preserveDraft = false } = {}) => {
    setSettings(data || null);
    setPublishedVersion(data?.published_version || null);
    const activeSource = data?.draft_version || data?.published_version || null;
    setLoadedUpdatedAt(activeSource?.updated_at || data?.updated_at || null);
    if (!preserveDraft) {
      setForm(mapVersionToForm(activeSource));
      setIsDirty(false);
      setEnableOnPublish(data?.is_loyalty_enabled ?? true);
    }
  }, []);

  const loadSettings = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++settingsReqSeqRef.current;
    const isInitialLoad = !settingsLoadedRef.current;
    if (!silent && isInitialLoad) setLoading(true);
    if (!silent) setError('');
    try {
      const [settingsRes, prodRes] = await Promise.all([
        api.loyalty.getSettings(),
        productsLoadedRef.current ? Promise.resolve(null) : api.products.list({ limit: 500 })
      ]);
      if (reqId !== settingsReqSeqRef.current) return;
      const data = settingsRes?.data || settingsRes || null;
      settingsLoadedRef.current = true;
      applyServerSettings(data, { preserveDraft: silent && isDirtyRef.current });

      if (prodRes) {
        const list = prodRes?.data?.products || prodRes?.products || prodRes?.data || [];
        productsLoadedRef.current = true;
        setProducts(Array.isArray(list) ? list : []);
      }
    } catch (err) {
      if (reqId !== settingsReqSeqRef.current) return;
      if (!silent || isInitialLoad) {
        setError(err?.message || 'Failed to load loyalty settings.');
      }
    } finally {
      if (reqId === settingsReqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [applyServerSettings]);

  const loadVersions = useCallback(async (programId, { silent = false } = {}) => {
    const pid = programId || activeProgramIdRef.current;
    if (!pid) {
      setVersions([]);
      setVersionsLoaded(true);
      return;
    }
    if (!silent) setVersionsLoading(true);
    try {
      const res = await api.loyalty.listVersions(pid);
      const list = res?.data?.versions || res?.versions || res?.data || [];
      setVersions(Array.isArray(list) ? list : []);
      setVersionsLoaded(true);
    } catch (err) {
      if (!silent) setError(err?.message || 'Failed to load configuration history.');
    } finally {
      if (!silent) setVersionsLoading(false);
    }
  }, []);

  loadSettingsRef.current = loadSettings;
  loadVersionsRef.current = loadVersions;

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (activeTab === 'history' && !versionsLoaded && !loading) {
      loadVersions(settings?.active_program_id);
    }
  }, [activeTab, versionsLoaded, loading, loadVersions, settings?.active_program_id]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['loyalty'],
      onEvent: (evt) => {
        if (!evt?.eventType) return;
        if (
          evt.eventType === 'LOYALTY_SETTINGS_UPDATED' ||
          evt.eventType === 'LOYALTY_PROGRAM_PUBLISHED'
        ) {
          if (isDirtyRef.current) {
            setBgSyncNotice('Live loyalty settings were updated elsewhere. Your unsaved draft edits are preserved.');
          }
          loadSettingsRef.current?.({ silent: true });
          if (versionsLoadedRef.current && activeProgramIdRef.current) {
            loadVersionsRef.current?.(activeProgramIdRef.current, { silent: true });
          }
        }
      }
    });
  }, []);

  const updateField = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setIsDirty(true);
    setSuccess('');
    setBgSyncNotice('');
  };

  const offerPreview = useMemo(() => buildLoyaltyOfferPreview(form, products), [form, products]);
  const pendingDiffs = useMemo(
    () => computeLoyaltyConfigDiff(form, publishedVersion, products),
    [form, publishedVersion, products]
  );

  const handleSaveDraft = async () => {
    if (!canConfigure || saving) return;
    const validationErrors = validateLoyaltyForm(form);
    if (validationErrors.length > 0) {
      setError(validationErrors[0]);
      return;
    }
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const payload = buildLoyaltySavePayload(form, loadedUpdatedAt);
      let res;
      if (settings?.active_program_id) {
        res = await api.loyalty.saveDraft(settings.active_program_id, payload);
      } else {
        res = await api.loyalty.createProgram(payload);
      }
      const updated = res?.data || res;
      if (updated) {
        await loadSettings({ silent: true });
      }
      setIsDirty(false);
      setSuccess('Draft settings saved.');
      if (versionsLoaded) {
        loadVersions(updated?.program_id || settings?.active_program_id, { silent: true });
      }
    } catch (err) {
      setError(err?.message || 'Failed to save draft.');
    } finally {
      setSaving(false);
    }
  };

  const handleOpenPublishModal = () => {
    const validationErrors = validateLoyaltyForm(form);
    if (validationErrors.length > 0) {
      setError(validationErrors[0]);
      return;
    }
    setError('');
    setShowPublishModal(true);
  };

  const handleConfirmPublish = async () => {
    if (!canPublish || publishLockRef.current) return;
    publishLockRef.current = true;
    setPublishing(true);
    setError('');
    setSuccess('');
    try {
      const payload = buildLoyaltySavePayload(form, loadedUpdatedAt);
      let programId = settings?.active_program_id;
      const draftRes = programId
        ? await api.loyalty.saveDraft(programId, payload)
        : await api.loyalty.createProgram(payload);
      programId = programId || draftRes?.data?.program_id || draftRes?.program_id;

      if (!programId) {
        throw new Error('Could not determine loyalty program ID to publish.');
      }

      await api.loyalty.publishProgram(programId, { enableProgram: enableOnPublish });
      setShowPublishModal(false);
      setIsDirty(false);
      await loadSettings({ silent: true });
      if (versionsLoaded) {
        await loadVersions(programId, { silent: true });
      }
      setSuccess(
        form.effectiveFrom
          ? 'Changes scheduled for publishing.'
          : 'Loyalty configuration published successfully.'
      );
    } catch (err) {
      setError(err?.message || 'Failed to publish loyalty configuration.');
    } finally {
      setPublishing(false);
      publishLockRef.current = false;
    }
  };

  const handleToggleProgram = async () => {
    if (!canPublish || !publishedVersion || toggling) return;
    setToggling(true);
    setError('');
    setSuccess('');
    try {
      const nextEnabled = !settings?.is_loyalty_enabled;
      await api.loyalty.updateSettings({ isLoyaltyEnabled: nextEnabled });
      await loadSettings({ silent: true });
      setSuccess(nextEnabled ? 'Loyalty program enabled.' : 'Loyalty program disabled.');
    } catch (err) {
      setError(err?.message || 'Failed to update program status.');
    } finally {
      setToggling(false);
    }
  };

  if (loading) {
    return (
      <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', color: '#64748B', fontSize: '0.875rem' }}>
        Loading loyalty settings...
      </div>
    );
  }

  const isProgramActive = Boolean(settings?.is_loyalty_enabled && publishedVersion);
  const pointsSpend = Math.max(1, Number(form.pointsSpendAmount || 100));
  const pointsEarned = Math.max(1, Number(form.pointsEarnedPerUnit || 10));

  return (
    <div className="ui-page-stack">
      {/* Header & Status Bar */}
      <div className="ui-card" style={{ padding: '1.1rem 1.25rem', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '1rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
          <div style={{ width: '40px', height: '40px', borderRadius: '10px', background: 'var(--color-primary-tint)', border: '1px solid var(--color-border)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Award size={20} color="var(--color-primary)" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700, color: '#0F172A' }}>Loyalty &amp; Rewards</h2>
              {!publishedVersion ? (
                <Badge variant="warning">Not Published Yet</Badge>
              ) : isProgramActive ? (
                <Badge variant="success">Active (v{publishedVersion.version_number})</Badge>
              ) : (
                <Badge variant="secondary">Disabled (v{publishedVersion.version_number})</Badge>
              )}
              {settings?.scheduled_version && (
                <Badge
                  variant="info"
                  title="Current active rules remain in effect with no earning gap until scheduled activation."
                >
                  v{settings.scheduled_version.version_number} SCHEDULED ({formatDateTime(settings.scheduled_version.effective_from)}) · no earning gap
                </Badge>
              )}
            </div>
            <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.2rem' }}>
              {!publishedVersion
                ? 'Configure your stamp card below and click Publish Changes to go live.'
                : isProgramActive
                ? 'Customers are earning visits and rewards on settled bills.'
                : 'Program is currently paused. Existing customer balances and rewards remain safe.'}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          {canPublish && publishedVersion && (
            <Button size="sm" variant="secondary" onClick={handleToggleProgram} disabled={toggling}>
              <Power className="ui-icon" aria-hidden="true" />
              {toggling ? 'Updating...' : isProgramActive ? 'Disable Program' : 'Enable Program'}
            </Button>
          )}
          {canConfigure && (activeTab === 'settings' || activeTab === 'points') && (
            <>
              <Button size="sm" variant="secondary" onClick={handleSaveDraft} disabled={saving}>
                <Save className="ui-icon" aria-hidden="true" />
                {saving ? 'Saving...' : 'Save Draft'}
              </Button>
              {canPublish && (
                <Button size="sm" variant="primary" onClick={handleOpenPublishModal} disabled={publishing}>
                  <Send className="ui-icon" aria-hidden="true" />
                  Publish Changes
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {/* 5-Tab Bar */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem' }}>
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <Button
              key={tab.id}
              size="sm"
              variant={active ? 'primary' : 'secondary'}
              onClick={() => setActiveTab(tab.id)}
            >
              <Icon className="ui-icon" aria-hidden="true" />
              {tab.label}
            </Button>
          );
        })}
      </div>

      {error && <Alert type="danger" onClose={() => setError('')}>{error}</Alert>}
      {success && <Alert type="success" onClose={() => setSuccess('')}>{success}</Alert>}
      {bgSyncNotice && (
        <Alert type="info">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', width: '100%' }}>
            <span>{bgSyncNotice}</span>
            <Button size="sm" variant="secondary" onClick={() => { setBgSyncNotice(''); loadSettings(); }}>
              Reload Latest
            </Button>
          </div>
        </Alert>
      )}

      {/* Tab 1: Loyalty Settings */}
      {activeTab === 'settings' && (
        <div className="ui-page-stack">
          <StampCardPreview form={form} products={products} />

          <div className="ui-card" style={{ padding: '1.25rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', paddingBottom: '0.85rem', borderBottom: '1px solid #E2E8F0', marginBottom: '1rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700, color: '#0F172A' }}>Visit &amp; Stamp Card Rules</h3>
                <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.15rem' }}>{offerPreview.summary}</div>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', fontWeight: 600, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={Boolean(form.streakEnabled)}
                  onChange={(e) => updateField('streakEnabled', e.target.checked)}
                  disabled={!canConfigure}
                />
                <span>Enable Visit Rewards</span>
              </label>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.9rem' }}>
              <div>
                <label className="form-label">Required Visits</label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  className="form-control"
                  value={form.requiredStreakDays}
                  onChange={(e) => updateField('requiredStreakDays', e.target.value)}
                  disabled={!canConfigure}
                />
              </div>

              <div>
                <label className="form-label">Free Reward Product</label>
                <select
                  className="form-control"
                  value={form.rewardProductId}
                  onChange={(e) => updateField('rewardProductId', e.target.value)}
                  disabled={!canConfigure || form.rewardType !== 'FREE_PRODUCT'}
                >
                  <option value="">Select a product...</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} (₹{Number(p.price || 0).toFixed(0)})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="form-label">Reward Quantity</label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  className="form-control"
                  value={form.rewardQuantity}
                  onChange={(e) => updateField('rewardQuantity', e.target.value)}
                  disabled={!canConfigure}
                />
              </div>

              <div>
                <label className="form-label">Minimum Purchase (₹)</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  className="form-control"
                  value={form.minQualifyingSpend}
                  onChange={(e) => updateField('minQualifyingSpend', e.target.value)}
                  disabled={!canConfigure}
                />
              </div>

              <div>
                <label className="form-label">Reward Validity (Days)</label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  className="form-control"
                  value={form.rewardValidityDays}
                  onChange={(e) => updateField('rewardValidityDays', e.target.value)}
                  disabled={!canConfigure}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', gap: '0.5rem', paddingBottom: '0.35rem' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', fontWeight: 500, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={form.missedDayPolicy === 'NEVER_RESET'}
                    onChange={(e) =>
                      updateField('missedDayPolicy', e.target.checked ? 'NEVER_RESET' : 'RESET_ON_MISSED_DAY')
                    }
                    disabled={!canConfigure}
                  />
                  <span>Non-Consecutive Visits</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', fontWeight: 500, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(form.isRepeatable)}
                    onChange={(e) => updateField('isRepeatable', e.target.checked)}
                    disabled={!canConfigure}
                  />
                  <span>Repeatable Rewards</span>
                </label>
              </div>
            </div>

            <div style={{ borderTop: '1px solid #E2E8F0', marginTop: '1.15rem', paddingTop: '0.9rem' }}>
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
                <div style={{ marginTop: '0.9rem', padding: '1rem', borderRadius: '10px', background: '#F8FAFC', border: '1px solid #E2E8F0', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.9rem' }}>
                  <div>
                    <label className="form-label">Program Name</label>
                    <input
                      type="text"
                      className="form-control"
                      value={form.programName}
                      onChange={(e) => updateField('programName', e.target.value)}
                      disabled={!canConfigure}
                    />
                  </div>
                  <div>
                    <label className="form-label">Spend Evaluation Basis</label>
                    <select
                      className="form-control"
                      value={form.spendEvaluationBasis}
                      onChange={(e) => updateField('spendEvaluationBasis', e.target.value)}
                      disabled={!canConfigure}
                    >
                      <option value="PER_INVOICE">Per Bill / Invoice</option>
                      <option value="DAILY_CUMULATIVE">Daily Cumulative Spend</option>
                    </select>
                  </div>
                  <div>
                    <label className="form-label">Effective From (Optional Schedule)</label>
                    <input
                      type="datetime-local"
                      className="form-control"
                      value={form.effectiveFrom}
                      onChange={(e) => updateField('effectiveFrom', e.target.value)}
                      disabled={!canConfigure}
                    />
                  </div>
                  <div>
                    <label className="form-label">Reward Type</label>
                    <select
                      className="form-control"
                      value={form.rewardType}
                      onChange={(e) => updateField('rewardType', e.target.value)}
                      disabled={!canConfigure}
                    >
                      <option value="FREE_PRODUCT">Free Product</option>
                      <option value="PERCENT_DISCOUNT">Percent Discount</option>
                      <option value="FLAT_DISCOUNT">Flat Discount</option>
                      <option value="BONUS_POINTS">Bonus Points</option>
                    </select>
                  </div>
                  {form.rewardType === 'PERCENT_DISCOUNT' && (
                    <div>
                      <label className="form-label">Discount (%)</label>
                      <input type="number" min={1} max={100} className="form-control" value={form.rewardDiscountPercent} onChange={(e) => updateField('rewardDiscountPercent', e.target.value)} disabled={!canConfigure} />
                    </div>
                  )}
                  {form.rewardType === 'FLAT_DISCOUNT' && (
                    <div>
                      <label className="form-label">Discount Amount (₹)</label>
                      <input type="number" min={1} className="form-control" value={form.rewardDiscountAmount} onChange={(e) => updateField('rewardDiscountAmount', e.target.value)} disabled={!canConfigure} />
                    </div>
                  )}
                  {form.rewardType === 'BONUS_POINTS' && (
                    <div>
                      <label className="form-label">Bonus Points</label>
                      <input type="number" min={1} className="form-control" value={form.rewardBonusPoints} onChange={(e) => updateField('rewardBonusPoints', e.target.value)} disabled={!canConfigure} />
                    </div>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', paddingTop: '1.2rem' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', fontWeight: 500, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(form.allowQrCheckinExtension)}
                        onChange={(e) => updateField('allowQrCheckinExtension', e.target.checked)}
                        disabled={!canConfigure}
                      />
                      <span>Allow Bill QR Check-In Visits</span>
                    </label>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Tab 2: Purchase Points */}
      {activeTab === 'points' && (
        <div className="ui-card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', paddingBottom: '0.85rem', borderBottom: '1px solid #E2E8F0', marginBottom: '1rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700, color: '#0F172A' }}>Purchase Points</h3>
              <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.15rem' }}>
                Award points based on bill spend, independent of visit stamp rewards.
              </div>
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={Boolean(form.pointsEnabled)}
                onChange={(e) => updateField('pointsEnabled', e.target.checked)}
                disabled={!canConfigure}
              />
              <span>Enable Purchase Points</span>
            </label>
          </div>

          {!form.pointsEnabled ? (
            <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '10px', padding: '1rem', fontSize: '0.82rem', color: '#475569', display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
              <Coins size={18} color="#94A3B8" />
              <span>Purchase points are disabled. Existing customer point balances and transaction history remain preserved.</span>
            </div>
          ) : (
            <div className="ui-page-stack">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.9rem' }}>
                <div>
                  <label className="form-label">Spend Amount (₹)</label>
                  <input
                    type="number"
                    min={1}
                    step="0.01"
                    className="form-control"
                    value={form.pointsSpendAmount}
                    onChange={(e) => updateField('pointsSpendAmount', e.target.value)}
                    disabled={!canConfigure}
                  />
                </div>
                <div>
                  <label className="form-label">Points Earned</label>
                  <input
                    type="number"
                    min={1}
                    className="form-control"
                    value={form.pointsEarnedPerUnit}
                    onChange={(e) => updateField('pointsEarnedPerUnit', e.target.value)}
                    disabled={!canConfigure}
                  />
                </div>
                <div>
                  <label className="form-label">Rounding Policy</label>
                  <select
                    className="form-control"
                    value={form.pointsRoundingMode}
                    onChange={(e) => updateField('pointsRoundingMode', e.target.value)}
                    disabled={!canConfigure}
                  >
                    <option value="FLOOR">Round Down (Floor)</option>
                    <option value="ROUND">Nearest Whole Point</option>
                    <option value="CEIL">Round Up (Ceil)</option>
                  </select>
                </div>
              </div>
              <div style={{ background: 'var(--color-primary-tint)', border: '1px solid var(--color-border)', borderRadius: '10px', padding: '0.85rem 1rem', fontSize: '0.82rem', color: 'var(--color-heading)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Sparkles size={16} color="var(--color-primary)" />
                <span>
                  Preview: Spending <strong>₹{pointsSpend.toFixed(0)}</strong> earns{' '}
                  <strong>{pointsEarned} pts</strong> ({form.pointsRoundingMode.toLowerCase()} rounding).
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Customer Rewards */}
      {activeTab === 'rewards' && <LoyaltyRewardsMonitor />}

      {/* Tab 4: Bill QR */}
      {activeTab === 'bill_qr' && <GroupCheckinAdminSection />}

      {/* Tab 5: Configuration History */}
      {activeTab === 'history' && (
        <div className="ui-card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', marginBottom: '1rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700, color: '#0F172A' }}>Configuration History</h3>
              <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.15rem' }}>
                Published and draft loyalty rule versions. Historical versions remain immutable.
              </div>
            </div>
            <Button size="sm" variant="secondary" onClick={() => loadVersions(settings?.active_program_id)} disabled={versionsLoading}>
              <RefreshCw className="ui-icon" aria-hidden="true" />
              Refresh
            </Button>
          </div>

          {versionsLoading ? (
            <div style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>Loading version history...</div>
          ) : versions.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>No loyalty configuration versions created yet.</div>
          ) : (
            <TableScrollContainer>
              <table className="ui-table">
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Status</th>
                    <th>Visit Rule</th>
                    <th>Points</th>
                    <th>Effective / Published</th>
                  </tr>
                </thead>
                <tbody>
                  {versions.map((v) => (
                    <tr key={v.id}>
                      <td style={{ fontWeight: 700 }}>v{v.version_number}</td>
                      <td>
                        <Badge variant={v.status === 'PUBLISHED' ? 'success' : v.status === 'SCHEDULED' ? 'info' : 'secondary'}>
                          {v.status}
                        </Badge>
                      </td>
                      <td>
                        {v.streak_enabled
                          ? `${v.required_streak_days} visits (min ₹${Number(v.min_qualifying_spend || 0).toFixed(0)})`
                          : 'Disabled'}
                      </td>
                      <td>
                        {v.points_enabled
                          ? `${v.points_earned_per_unit} pts / ₹${Number(v.points_spend_amount || 0).toFixed(0)}`
                          : 'Disabled'}
                      </td>
                      <td style={{ color: '#64748B', whiteSpace: 'nowrap' }}>
                        <Clock size={12} style={{ marginRight: '4px', verticalAlign: 'middle' }} />
                        {formatDateTime(v.effective_from || v.published_at || v.updated_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          )}
        </div>
      )}

      {/* Publish Confirmation Modal */}
      {showPublishModal && (
        <Modal isOpen onClose={() => setShowPublishModal(false)} title="Publish Loyalty Configuration">
          <div className="ui-page-stack" style={{ fontSize: '0.85rem' }}>
            {pendingDiffs.length > 0 ? (
              <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '10px', padding: '0.85rem', maxHeight: '220px', overflowY: 'auto' }}>
                <div style={{ fontWeight: 700, marginBottom: '0.5rem', color: '#334155' }}>Pending Differences</div>
                {pendingDiffs.map((diff, idx) => (
                  <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', padding: '0.3rem 0', borderBottom: '1px solid #E2E8F0' }}>
                    <span style={{ color: '#475569' }}>{diff.field || diff.label}</span>
                    <span>
                      {String(diff.from ?? '—')} → <strong style={{ color: 'var(--color-primary)' }}>{String(diff.to ?? '—')}</strong>
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p style={{ margin: 0, color: '#475569' }}>
                Ready to publish your loyalty configuration as a new active version.
              </p>
            )}

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={enableOnPublish}
                onChange={(e) => setEnableOnPublish(e.target.checked)}
              />
              <span>Enable loyalty program immediately upon publishing</span>
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button size="sm" variant="secondary" onClick={() => setShowPublishModal(false)} disabled={publishing}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={handleConfirmPublish} disabled={publishing}>
                {publishing ? 'Publishing...' : 'Confirm Publish'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default LoyaltyAdmin;
