import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { PageHeader, TableScrollContainer } from '../common/PagePrimitives';
import {
  WHATSAPP_EVENT_TYPES,
  ALLOWED_TEMPLATE_VARIABLES,
  validateWhatsAppSettingsInput,
  validateWhatsAppTemplateInput,
  formatWhatsAppStatusBadge
} from '../../utils/whatsappAutomation';
import { MessageSquare, Save, RefreshCw, Play, RotateCw, XCircle, Eye, ShieldCheck } from 'lucide-react';

export function WhatsAppAutomationAdmin() {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('whatsapp:read');
  const canConfigure = hasPermission('whatsapp:configure');
  const canManageTemplates = hasPermission('whatsapp:manage_templates');
  const canManageRules = hasPermission('whatsapp:manage_rules');
  const canMonitor = hasPermission('whatsapp:monitor');
  const canRetry = hasPermission('whatsapp:retry');
  const canCancel = hasPermission('whatsapp:cancel');

  const [subTab, setSubTab] = useState('settings');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [settings, setSettings] = useState({
    enabled: false,
    business_phone_number_id: '',
    display_phone_number: '',
    default_language: 'en_US',
    timezone: 'Asia/Kolkata',
    quiet_hours_start: '22:00:00',
    quiet_hours_end: '08:00:00',
    max_messages_per_customer_per_day: 2,
    max_messages_per_customer_per_week: 5,
    tenant_daily_cap: 500,
    tenant_monthly_cap: 10000,
    max_retry_attempts: 3,
    retry_base_delay_seconds: 60,
    unused_reward_reminder_days: 7
  });
  const [savedSettingsJson, setSavedSettingsJson] = useState('');
  const [providerReadiness, setProviderReadiness] = useState({ ready: false, mode: 'UNCONFIGURED', graphApiVersion: 'v22.0' });
  const [templates, setTemplates] = useState([]);
  const [rules, setRules] = useState([]);
  const [previewResult, setPreviewResult] = useState(null);

  const [newTemplate, setNewTemplate] = useState({
    event_type: 'CUSTOMER_WELCOME',
    meta_template_name: '',
    language_code: 'en_US',
    category: 'MARKETING',
    provider_approval_status: 'APPROVED',
    parameter_schema: [{ name: 'first_name', maxLength: 40 }, { name: 'cafe_name', maxLength: 60 }],
    button_link_type: ''
  });

  const [outboxItems, setOutboxItems] = useState([]);
  const [outboxSummary, setOutboxSummary] = useState({});
  const [outboxPagination, setOutboxPagination] = useState({ page: 1, totalPages: 1, total: 0 });
  const [outboxFilter, setOutboxFilter] = useState({ status: 'ALL', event_type: 'ALL', page: 1 });
  const [saving, setSaving] = useState(false);

  const isSettingsDirty = savedSettingsJson !== '' && JSON.stringify(settings) !== savedSettingsJson;

  const loadAll = useCallback(async () => {
    if (!canRead) return;
    setLoading(true);
    setError('');
    try {
      const [setRes, tplRes, ruleRes] = await Promise.all([
        api.whatsappAutomation.getSettings(),
        api.whatsappAutomation.listTemplates(),
        api.whatsappAutomation.listRules()
      ]);
      const setData = setRes?.data || {};
      if (setData.settings) {
        const normalized = {
          ...setData.settings,
          business_phone_number_id: setData.settings.business_phone_number_id || '',
          display_phone_number: setData.settings.display_phone_number || '',
          quick_message_near_streak_template: setData.settings.quick_message_near_streak_template || '',
          quick_message_general_template: setData.settings.quick_message_general_template || ''
        };
        setSettings(normalized);
        setSavedSettingsJson(JSON.stringify(normalized));
      }
      if (setData.providerReadiness) setProviderReadiness(setData.providerReadiness);
      setTemplates(tplRes?.data?.items || []);
      setRules(ruleRes?.data?.items || []);
    } catch (err) {
      setError(err?.message || 'Failed to load WhatsApp automation configuration.');
    } finally {
      setLoading(false);
    }
  }, [canRead]);

  const loadOutbox = useCallback(async () => {
    if (!canMonitor) return;
    try {
      const res = await api.whatsappAutomation.listOutbox({ ...outboxFilter, limit: 20 });
      const data = res?.data || {};
      setOutboxItems(data.items || []);
      setOutboxSummary(data.summary || {});
      setOutboxPagination(data.pagination || { page: 1, totalPages: 1, total: 0 });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to load delivery monitor.' });
    }
  }, [canMonitor, outboxFilter]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (subTab === 'monitor' && canMonitor) {
      loadOutbox();
    }
  }, [subTab, canMonitor, loadOutbox]);

  if (!canRead) {
    return <Alert type="danger">You do not have permission to view WhatsApp Automation settings.</Alert>;
  }

  async function handleSaveSettings(e) {
    e.preventDefault();
    setFeedback({ type: '', text: '' });
    const validationErr = validateWhatsAppSettingsInput(settings);
    if (validationErr) {
      setFeedback({ type: 'danger', text: validationErr });
      return;
    }
    setSaving(true);
    try {
      const res = await api.whatsappAutomation.updateSettings({
        ...settings,
        business_phone_number_id: settings.business_phone_number_id?.trim() || null,
        display_phone_number: settings.display_phone_number?.trim() || null
      });
      const updated = res?.data?.settings;
      if (updated) {
        const normalized = {
          ...updated,
          business_phone_number_id: updated.business_phone_number_id || '',
          display_phone_number: updated.display_phone_number || ''
        };
        setSettings(normalized);
        setSavedSettingsJson(JSON.stringify(normalized));
      }
      if (res?.data?.providerReadiness) setProviderReadiness(res.data.providerReadiness);
      setFeedback({ type: 'success', text: 'WhatsApp automation settings saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Unable to save WhatsApp settings.' });
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveTemplate(e) {
    e.preventDefault();
    setFeedback({ type: '', text: '' });
    const errMsg = validateWhatsAppTemplateInput(newTemplate);
    if (errMsg) {
      setFeedback({ type: 'danger', text: errMsg });
      return;
    }
    setSaving(true);
    try {
      await api.whatsappAutomation.saveTemplate({
        ...newTemplate,
        button_link_type: newTemplate.button_link_type || null
      });
      setNewTemplate((prev) => ({ ...prev, meta_template_name: '' }));
      await loadAll();
      setFeedback({ type: 'success', text: 'Message template registered.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save template.' });
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveQuickTemplates(e) {
    e.preventDefault();
    setFeedback({ type: '', text: '' });
    setSaving(true);
    try {
      await api.whatsappAutomation.saveQuickTemplates({
        quick_message_near_streak_template: settings.quick_message_near_streak_template,
        quick_message_general_template: settings.quick_message_general_template
      });
      await loadAll();
      setFeedback({ type: 'success', text: 'Click-to-WhatsApp quick message templates saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save quick templates.' });
    } finally {
      setSaving(false);
    }
  }

  async function handlePreviewTemplate(templateId) {
    try {
      const res = await api.whatsappAutomation.previewTemplate(templateId);
      setPreviewResult(res?.data?.preview || null);
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to generate synthetic preview.' });
    }
  }

  async function handleSaveRule(rule) {
    setFeedback({ type: '', text: '' });
    setSaving(true);
    try {
      await api.whatsappAutomation.updateRule(rule.event_type, {
        is_enabled: Boolean(rule.is_enabled),
        template_id: rule.template_id || null,
        trigger_config: rule.trigger_config || {},
        min_interval_minutes: Number(rule.min_interval_minutes || 0)
      });
      await loadAll();
      setFeedback({ type: 'success', text: `Rule saved for ${rule.event_type}.` });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update rule.' });
    } finally {
      setSaving(false);
    }
  }

  function updateLocalRule(eventType, patch) {
    setRules((prev) => prev.map((r) => (r.event_type === eventType ? { ...r, ...patch } : r)));
  }

  function addVariableToNewTemplate(varName) {
    if (newTemplate.parameter_schema.length >= 10) return;
    setNewTemplate((prev) => ({
      ...prev,
      parameter_schema: [...prev.parameter_schema, { name: varName, maxLength: 60 }]
    }));
  }

  async function handleVerifyTemplate(templateId) {
    setFeedback({ type: '', text: '' });
    setSaving(true);
    try {
      const res = await api.whatsappAutomation.verifyTemplate(templateId);
      const v = res?.data?.verification;
      await loadAll();
      setFeedback({
        type: v?.compatible === false ? 'danger' : 'success',
        text: `Template verified (${v?.verificationSource || 'SYNCED'}: ${v?.providerApprovalStatus || 'UPDATED'}${v?.safeErrorCode ? ` — ${v.safeErrorCode}` : ''}).`
      });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to verify template with provider.' });
    } finally {
      setSaving(false);
    }
  }

  async function handleRetryOutbox(msg) {
    const isPermanent = msg?.status === 'FAILED_PERMANENT';
    if (isPermanent && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      const ok = window.confirm('This message previously failed permanently. Confirm manual retry?');
      if (!ok) return;
    }
    try {
      await api.whatsappAutomation.retryOutbox(msg.id, isPermanent);
      setFeedback({ type: 'success', text: 'Message re-queued for delivery.' });
      await loadOutbox();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Retry failed.' });
    }
  }

  async function handleCancelOutbox(messageId) {
    try {
      await api.whatsappAutomation.cancelOutbox(messageId);
      setFeedback({ type: 'success', text: 'Queued message cancelled.' });
      await loadOutbox();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Cancellation failed.' });
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <PageHeader
        title="WhatsApp Automation"
        subtitle="Configure consent-gated Meta WhatsApp Cloud API loyalty notifications, approved templates, quiet hours, and delivery monitoring."
        icon={<MessageSquare className="ui-icon" aria-hidden="true" />}
        actions={
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <Badge variant={providerReadiness.ready ? 'success' : 'warning'}>
              Provider: {providerReadiness.mode} ({providerReadiness.graphApiVersion})
            </Badge>
            <Button variant="outline" size="sm" onClick={loadAll} disabled={loading}>
              <RefreshCw className="ui-icon" aria-hidden="true" /> Refresh
            </Button>
          </div>
        }
      />

      {error && <Alert type="danger">{error}</Alert>}
      {feedback.text && <Alert type={feedback.type === 'success' ? 'success' : 'danger'}>{feedback.text}</Alert>}
      {isSettingsDirty && (
        <Alert type="warning">You have unsaved global WhatsApp automation settings changes.</Alert>
      )}

      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', borderBottom: '1px solid var(--color-border)', paddingBottom: '10px' }}>
        <Button variant={subTab === 'settings' ? 'primary' : 'outline'} size="sm" onClick={() => setSubTab('settings')}>
          Global Controls
        </Button>
        <Button variant={subTab === 'rules' ? 'primary' : 'outline'} size="sm" onClick={() => setSubTab('rules')}>
          Automation Rules ({rules.filter((r) => r.is_enabled).length} Active)
        </Button>
        <Button variant={subTab === 'templates' ? 'primary' : 'outline'} size="sm" onClick={() => setSubTab('templates')}>
          Templates ({templates.length})
        </Button>
        {canMonitor && (
          <Button variant={subTab === 'monitor' ? 'primary' : 'outline'} size="sm" onClick={() => setSubTab('monitor')}>
            Delivery Monitor
          </Button>
        )}
      </div>

      {subTab === 'settings' && (
        <form onSubmit={handleSaveSettings} style={{ background: 'var(--color-surface)', padding: '20px', borderRadius: '12px', border: '1px solid var(--color-border)', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '16px' }}>
          <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px', background: 'var(--color-surface-muted)', borderRadius: '8px' }}>
            <div>
              <strong>Master WhatsApp Automation Switch</strong>
              <p className="text-xs text-muted">Disabled by default. Requires verified mobile ownership and active promotional WhatsApp consent per recipient.</p>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={Boolean(settings.enabled)}
                disabled={!canConfigure}
                onChange={(e) => setSettings((s) => ({ ...s, enabled: e.target.checked }))}
              />
              {settings.enabled ? 'Enabled' : 'Disabled'}
            </label>
          </div>

          <label className="ui-field">
            <span className="ui-label">Meta Business Phone Number ID</span>
            <input className="ui-input" value={settings.business_phone_number_id} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, business_phone_number_id: e.target.value }))} placeholder="e.g. 1049582910394" />
          </label>
          <label className="ui-field">
            <span className="ui-label">Display WhatsApp Number</span>
            <input className="ui-input" value={settings.display_phone_number} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, display_phone_number: e.target.value }))} placeholder="e.g. +91 98765 43210" />
          </label>
          <label className="ui-field">
            <span className="ui-label">Default Language Code</span>
            <input className="ui-input" value={settings.default_language} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, default_language: e.target.value }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Store Timezone</span>
            <input className="ui-input" value={settings.timezone} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, timezone: e.target.value }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Quiet Hours Start (Local)</span>
            <input className="ui-input" value={settings.quiet_hours_start} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, quiet_hours_start: e.target.value }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Quiet Hours End (Local)</span>
            <input className="ui-input" value={settings.quiet_hours_end} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, quiet_hours_end: e.target.value }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Max Messages / Customer / Day</span>
            <input type="number" min="1" max="10" className="ui-input" value={settings.max_messages_per_customer_per_day} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, max_messages_per_customer_per_day: Number(e.target.value) }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Max Messages / Customer / Week</span>
            <input type="number" min="1" max="30" className="ui-input" value={settings.max_messages_per_customer_per_week} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, max_messages_per_customer_per_week: Number(e.target.value) }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Tenant Daily Cap</span>
            <input type="number" min="1" max="100000" className="ui-input" value={settings.tenant_daily_cap || ''} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, tenant_daily_cap: e.target.value ? Number(e.target.value) : null }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Tenant Monthly Cap</span>
            <input type="number" min="1" max="1000000" className="ui-input" value={settings.tenant_monthly_cap || ''} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, tenant_monthly_cap: e.target.value ? Number(e.target.value) : null }))} />
          </label>
          <label className="ui-field">
            <span className="ui-label">Unused Reward Reminder After (Days)</span>
            <input type="number" min="1" max="90" className="ui-input" value={settings.unused_reward_reminder_days ?? 7} disabled={!canConfigure} onChange={(e) => setSettings((s) => ({ ...s, unused_reward_reminder_days: e.target.value ? Number(e.target.value) : 7 }))} />
          </label>

          <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <span className="text-xs text-muted">Meta Cloud API access tokens and webhook secrets are managed strictly via server environment secrets.</span>
            {canConfigure && (
              <Button type="submit" disabled={saving}>
                <Save className="ui-icon" aria-hidden="true" /> {saving ? 'Saving...' : 'Save Settings'}
              </Button>
            )}
          </div>
        </form>
      )}

      {subTab === 'rules' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {rules.map((rule) => {
            const meta = WHATSAPP_EVENT_TYPES.find((e) => e.value === rule.event_type) || { label: rule.event_type, desc: '' };
            const compatibleTemplates = templates.filter((t) => t.event_type === rule.event_type && t.is_active);
            return (
              <div key={rule.event_type} style={{ background: 'var(--color-surface)', padding: '16px', borderRadius: '12px', border: '1px solid var(--color-border)', display: 'grid', gridTemplateColumns: '1.5fr 1fr 1fr auto', gap: '12px', alignItems: 'center' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <strong>{meta.label}</strong>
                    <Badge variant={rule.is_enabled ? 'success' : 'neutral'}>{rule.is_enabled ? 'Enabled' : 'Disabled'}</Badge>
                  </div>
                  <p className="text-xs text-muted">{meta.desc}</p>
                </div>

                <label className="ui-field">
                  <span className="ui-label">Approved Template</span>
                  <select
                    className="ui-input"
                    value={rule.template_id || ''}
                    disabled={!canManageRules}
                    onChange={(e) => updateLocalRule(rule.event_type, { template_id: e.target.value || null })}
                  >
                    <option value="">-- Select Template --</option>
                    {compatibleTemplates.map((t) => (
                      <option key={t.id} value={t.id}>{t.meta_template_name} ({t.language_code} · {t.provider_approval_status})</option>
                    ))}
                  </select>
                </label>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  {rule.event_type === 'STREAK_NEAR_REWARD' && (
                    <label className="ui-field" style={{ width: '120px' }}>
                      <span className="ui-label">Remaining Days</span>
                      <input type="number" min="1" max="30" className="ui-input" disabled={!canManageRules} value={rule.trigger_config?.remainingDays ?? 1} onChange={(e) => updateLocalRule(rule.event_type, { trigger_config: { ...(rule.trigger_config || {}), remainingDays: Number(e.target.value) } })} />
                    </label>
                  )}
                  {rule.event_type === 'REWARD_EXPIRY_REMINDER' && (
                    <>
                      <label className="ui-field" style={{ width: '110px' }}>
                        <span className="ui-label">Unused (Days)</span>
                        <input type="number" min="1" max="90" className="ui-input" disabled={!canManageRules} value={rule.trigger_config?.unusedDays ?? settings.unused_reward_reminder_days ?? 7} onChange={(e) => updateLocalRule(rule.event_type, { trigger_config: { ...(rule.trigger_config || {}), unusedDays: Number(e.target.value) } })} />
                      </label>
                      <label className="ui-field" style={{ width: '110px' }}>
                        <span className="ui-label">Expiry (Days)</span>
                        <input type="number" min="1" max="60" className="ui-input" disabled={!canManageRules} value={rule.trigger_config?.offsetDays ?? 2} onChange={(e) => updateLocalRule(rule.event_type, { trigger_config: { ...(rule.trigger_config || {}), offsetDays: Number(e.target.value) } })} />
                      </label>
                    </>
                  )}
                  {rule.event_type === 'CUSTOMER_REENGAGEMENT' && (
                    <label className="ui-field" style={{ width: '120px' }}>
                      <span className="ui-label">Inactive Days</span>
                      <input type="number" min="3" max="365" className="ui-input" disabled={!canManageRules} value={rule.trigger_config?.inactivityDays ?? 14} onChange={(e) => updateLocalRule(rule.event_type, { trigger_config: { ...(rule.trigger_config || {}), inactivityDays: Number(e.target.value) } })} />
                    </label>
                  )}
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.85rem' }}>
                    <input type="checkbox" checked={Boolean(rule.is_enabled)} disabled={!canManageRules} onChange={(e) => updateLocalRule(rule.event_type, { is_enabled: e.target.checked })} />
                    Active
                  </label>
                </div>

                {canManageRules && (
                  <Button size="sm" onClick={() => handleSaveRule(rule)} disabled={saving}>
                    <Save className="ui-icon" aria-hidden="true" /> Save
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {subTab === 'templates' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {canManageTemplates && (
            <form onSubmit={handleSaveQuickTemplates} style={{ background: 'var(--color-surface)', padding: '16px', borderRadius: '12px', border: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <strong>Quick Click-to-WhatsApp Message Templates (Customers Directory Action)</strong>
                <p className="text-xs text-muted">
                  Used when clicking the WhatsApp icon in Customers. Variables: {'{{name}}'}, {'{{first_name}}'}, {'{{remaining_visits}}'}, {'{{visit_word}}'}, {'{{completed_visits}}'}, {'{{required_visits}}'}, {'{{reward_text}}'}, {'{{cafe_name}}'}.
                </p>
              </div>
              <label className="ui-field">
                <span className="ui-label">Near-Streak Reminder Template</span>
                <textarea
                  rows={2}
                  className="ui-input"
                  value={settings.quick_message_near_streak_template || ''}
                  onChange={(e) => setSettings((s) => ({ ...s, quick_message_near_streak_template: e.target.value }))}
                />
              </label>
              <label className="ui-field">
                <span className="ui-label">General Customer Message Template</span>
                <textarea
                  rows={2}
                  className="ui-input"
                  value={settings.quick_message_general_template || ''}
                  onChange={(e) => setSettings((s) => ({ ...s, quick_message_general_template: e.target.value }))}
                />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <Button type="submit" disabled={saving}>
                  <Save className="ui-icon" aria-hidden="true" /> Save Quick Templates
                </Button>
              </div>
            </form>
          )}
          {canManageTemplates && (
            <form onSubmit={handleSaveTemplate} style={{ background: 'var(--color-surface)', padding: '16px', borderRadius: '12px', border: '1px solid var(--color-border)', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
              <label className="ui-field">
                <span className="ui-label">Event Type</span>
                <select className="ui-input" value={newTemplate.event_type} onChange={(e) => setNewTemplate((t) => ({ ...t, event_type: e.target.value }))}>
                  {WHATSAPP_EVENT_TYPES.map((ev) => <option key={ev.value} value={ev.value}>{ev.label}</option>)}
                </select>
              </label>
              <label className="ui-field">
                <span className="ui-label">Meta Template Name</span>
                <input className="ui-input" placeholder="e.g. healthycafe_welcome_v1" value={newTemplate.meta_template_name} onChange={(e) => setNewTemplate((t) => ({ ...t, meta_template_name: e.target.value }))} />
              </label>
              <label className="ui-field">
                <span className="ui-label">Language</span>
                <input className="ui-input" value={newTemplate.language_code} onChange={(e) => setNewTemplate((t) => ({ ...t, language_code: e.target.value }))} />
              </label>
              <label className="ui-field">
                <span className="ui-label">Approval Status</span>
                <select className="ui-input" value={newTemplate.provider_approval_status} onChange={(e) => setNewTemplate((t) => ({ ...t, provider_approval_status: e.target.value }))}>
                  <option value="APPROVED">APPROVED</option>
                  <option value="PENDING">PENDING</option>
                  <option value="UNVERIFIED">UNVERIFIED</option>
                </select>
              </label>
              <div style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <span className="ui-label">Ordered Body Variables ({newTemplate.parameter_schema.length}/10): {newTemplate.parameter_schema.map((p) => p.name).join(', ') || 'None'}</span>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {ALLOWED_TEMPLATE_VARIABLES.map((v) => (
                    <button key={v} type="button" className="ui-btn ui-btn--outline ui-btn--sm" onClick={() => addVariableToNewTemplate(v)}>
                      + {v}
                    </button>
                  ))}
                  <button type="button" className="ui-btn ui-btn--outline ui-btn--sm" onClick={() => setNewTemplate((t) => ({ ...t, parameter_schema: [] }))}>
                    Clear Vars
                  </button>
                </div>
              </div>
              <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'flex-end' }}>
                <Button type="submit" disabled={saving}>Save Template</Button>
              </div>
            </form>
          )}

          {previewResult && (
            <Alert type="info">
              <strong>Synthetic Preview ({previewResult.meta_template_name} · ZERO live sends):</strong>{' '}
              <code>{JSON.stringify(previewResult.components)}</code>
            </Alert>
          )}

          <TableScrollContainer style={{ background: 'var(--color-surface)', borderRadius: '12px', border: '1px solid var(--color-border)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ background: 'var(--color-surface-muted)', borderBottom: '1px solid var(--color-border)', textAlign: 'left' }}>
                  <th style={{ padding: '10px 14px' }}>Template Name</th>
                  <th style={{ padding: '10px 14px' }}>Event</th>
                  <th style={{ padding: '10px 14px' }}>Approval / Source</th>
                  <th style={{ padding: '10px 14px' }}>Variables</th>
                  <th style={{ padding: '10px 14px' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {templates.length === 0 ? (
                  <tr><td colSpan="5" style={{ padding: '20px', textAlign: 'center' }} className="text-muted">No Meta WhatsApp templates registered yet.</td></tr>
                ) : templates.map((tpl) => (
                  <tr key={tpl.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                    <td style={{ padding: '10px 14px', fontWeight: 600 }} className="mono">{tpl.meta_template_name} ({tpl.language_code})</td>
                    <td style={{ padding: '10px 14px' }}>{tpl.event_type}</td>
                    <td style={{ padding: '10px 14px', display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <Badge variant={tpl.provider_approval_status === 'APPROVED' ? 'success' : 'warning'}>{tpl.provider_approval_status}</Badge>
                      <Badge variant={tpl.verification_source === 'META_API_VERIFIED' ? 'success' : 'neutral'}>{tpl.verification_source || 'ADMIN_DECLARED'}</Badge>
                      {tpl.last_sync_error && <span className="text-xs text-muted">{tpl.last_sync_error}</span>}
                    </td>
                    <td style={{ padding: '10px 14px' }}>{(tpl.parameter_schema || []).map((p) => p.name).join(', ') || '—'}</td>
                    <td style={{ padding: '10px 14px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <Button size="sm" variant="outline" onClick={() => handlePreviewTemplate(tpl.id)}>
                        <Eye className="ui-icon" aria-hidden="true" /> Preview
                      </Button>
                      {canManageTemplates && (
                        <Button size="sm" variant="outline" disabled={saving} onClick={() => handleVerifyTemplate(tpl.id)}>
                          <ShieldCheck className="ui-icon" aria-hidden="true" /> Verify
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {subTab === 'monitor' && canMonitor && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '10px' }}>
            {[
              ['Queued', outboxSummary.queued || 0],
              ['Sent / Accepted', outboxSummary.accepted_or_sent || 0],
              ['Delivered / Read', (outboxSummary.delivered || 0) + (outboxSummary.read || 0)],
              ['Suppressed', outboxSummary.suppressed || 0],
              ['Failed / Unknown', (outboxSummary.failed || 0) + (outboxSummary.delivery_unknown || 0)],
              ['Provider Attempts', outboxSummary.provider_attempts || 0]
            ].map(([label, val]) => (
              <div key={label} style={{ background: 'var(--color-surface)', padding: '12px', borderRadius: '10px', border: '1px solid var(--color-border)' }}>
                <div className="text-xs text-muted">{label}</div>
                <div style={{ fontSize: '1.25rem', fontWeight: 700 }}>{val}</div>
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
            <select className="ui-input" style={{ width: '180px' }} value={outboxFilter.status} onChange={(e) => setOutboxFilter((f) => ({ ...f, status: e.target.value, page: 1 }))}>
              <option value="ALL">All Statuses</option>
              {['QUEUED', 'RETRY_SCHEDULED', 'PROVIDER_ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'SUPPRESSED', 'FAILED_PERMANENT', 'DELIVERY_UNKNOWN', 'CANCELLED'].map((st) => (
                <option key={st} value={st}>{st}</option>
              ))}
            </select>
            <select className="ui-input" style={{ width: '210px' }} value={outboxFilter.event_type} onChange={(e) => setOutboxFilter((f) => ({ ...f, event_type: e.target.value, page: 1 }))}>
              <option value="ALL">All Event Types</option>
              {WHATSAPP_EVENT_TYPES.map((ev) => <option key={ev.value} value={ev.value}>{ev.label}</option>)}
            </select>
            <Button size="sm" variant="outline" onClick={loadOutbox}><RefreshCw className="ui-icon" aria-hidden="true" /> Reload</Button>
          </div>

          <TableScrollContainer style={{ background: 'var(--color-surface)', borderRadius: '12px', border: '1px solid var(--color-border)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <thead>
                <tr style={{ background: 'var(--color-surface-muted)', borderBottom: '1px solid var(--color-border)', textAlign: 'left' }}>
                  <th style={{ padding: '10px 14px' }}>Event</th>
                  <th style={{ padding: '10px 14px' }}>Recipient (Masked)</th>
                  <th style={{ padding: '10px 14px' }}>Status</th>
                  <th style={{ padding: '10px 14px' }}>Attempts</th>
                  <th style={{ padding: '10px 14px' }}>Reason / Safe Code</th>
                  <th style={{ padding: '10px 14px' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {outboxItems.length === 0 ? (
                  <tr><td colSpan="6" style={{ padding: '20px', textAlign: 'center' }} className="text-muted">No WhatsApp messages match the selected filter.</td></tr>
                ) : outboxItems.map((m) => (
                  <tr key={m.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                    <td style={{ padding: '10px 14px', fontWeight: 600 }}>{m.event_type}</td>
                    <td style={{ padding: '10px 14px' }} className="mono">{m.recipient_masked}</td>
                    <td style={{ padding: '10px 14px' }}><span className={`ui-badge ${formatWhatsAppStatusBadge(m.status)}`}>{m.status}</span></td>
                    <td style={{ padding: '10px 14px' }}>{m.attempt_count}</td>
                    <td style={{ padding: '10px 14px' }} className="text-muted">{m.suppression_reason || m.safe_error_code || '—'}</td>
                    <td style={{ padding: '10px 14px', display: 'flex', gap: '6px' }}>
                      {canRetry && ['FAILED_PERMANENT', 'RETRY_SCHEDULED', 'SUPPRESSED'].includes(m.status) && (
                        <Button size="sm" variant="outline" onClick={() => handleRetryOutbox(m)}>
                          <RotateCw className="ui-icon" aria-hidden="true" /> Retry
                        </Button>
                      )}
                      {canCancel && ['QUEUED', 'RETRY_SCHEDULED', 'SUPPRESSED'].includes(m.status) && (
                        <Button size="sm" variant="outline" onClick={() => handleCancelOutbox(m.id)}>
                          <XCircle className="ui-icon" aria-hidden="true" /> Cancel
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="text-xs text-muted">Page {outboxPagination.page} of {outboxPagination.totalPages} ({outboxPagination.total} total)</span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button size="sm" variant="outline" disabled={outboxPagination.page <= 1} onClick={() => setOutboxFilter((f) => ({ ...f, page: f.page - 1 }))}>Prev</Button>
              <Button size="sm" variant="outline" disabled={outboxPagination.page >= outboxPagination.totalPages} onClick={() => setOutboxFilter((f) => ({ ...f, page: f.page + 1 }))}>Next</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
