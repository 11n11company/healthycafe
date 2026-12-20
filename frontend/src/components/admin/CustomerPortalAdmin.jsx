import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { TableScrollContainer } from '../common/PagePrimitives';
import { CustomerPortalPage } from '../public/CustomerPortalPage';
import { validatePortalSettingsPayload } from '../../utils/customerPortal';
import {
  Copy,
  Download,
  Eye,
  Power,
  Printer,
  QrCode,
  RotateCw,
  Save,
  Settings,
  ShieldCheck,
  Smartphone
} from 'lucide-react';

const TABS = [
  { id: 'settings', label: 'Portal Settings', icon: Settings },
  { id: 'security', label: 'Login & Security', icon: ShieldCheck },
  { id: 'qr_codes', label: 'Portal QR Codes', icon: QrCode },
  { id: 'preview', label: 'Customer Preview', icon: Smartphone }
];

export function CustomerPortalAdmin() {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('customer_portal:read');
  const canConfigure = hasPermission('customer_portal:configure');
  const canManageQr = hasPermission('customer_portal:manage_qr');

  const [activeTab, setActiveTab] = useState('settings');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });
  const [settings, setSettings] = useState({
    portal_enabled: false,
    portal_title: 'Loyalty & Rewards',
    welcome_message: 'Check your points, visit progress, and rewards.',
    accent_color: '#065F46',
    show_points: true,
    show_streak: true,
    show_rewards: true,
    show_purchase_history: true,
    show_group_history: true,
    show_digital_menu: true,
    identification_qr_enabled: true,
    self_registration_enabled: true
  });
  const [providerReadiness, setProviderReadiness] = useState({
    ready: false,
    mode: 'UNCONFIGURED',
    provider: 'NONE'
  });
  const [qrCodes, setQrCodes] = useState([]);
  const [newQr, setNewQr] = useState({ displayName: '', placementLabel: '' });
  const [saving, setSaving] = useState(false);
  const [busyQrId, setBusyQrId] = useState(null);
  const [confirmQrAction, setConfirmQrAction] = useState(null);
  const [qrPreviewAssets, setQrPreviewAssets] = useState(null);

  const [isDirty, setIsDirty] = useState(false);
  const isDirtyRef = useRef(false);
  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  const loadData = useCallback(async ({ silent = false } = {}) => {
    if (!canRead) return;
    if (!silent) setLoading(true);
    setError('');
    try {
      const [setRes, qrRes] = await Promise.all([
        api.customerPortalAdmin.getSettings(),
        api.customerPortalAdmin.listQrCodes()
      ]);
      const setData = setRes?.data || {};
      if (setData.settings && (!silent || !isDirtyRef.current)) {
        setSettings(setData.settings);
        setIsDirty(false);
      }
      if (setData.providerReadiness) setProviderReadiness(setData.providerReadiness);
      setQrCodes(qrRes?.data?.items || []);
    } catch (err) {
      if (!silent) setError(err?.message || 'Failed to load customer portal settings.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [canRead]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['portal', 'loyalty'],
      onEvent: () => {
        loadData({ silent: true });
      }
    });
  }, [loadData]);

  if (!canRead) {
    return <Alert type="danger">You do not have permission to view Customer Portal settings.</Alert>;
  }

  const updateSetting = (key, value) => {
    setSettings((s) => ({ ...s, [key]: value }));
    setIsDirty(true);
    setFeedback({ type: '', text: '' });
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!canConfigure) return;
    const check = validatePortalSettingsPayload(settings);
    if (!check.valid) {
      setFeedback({ type: 'danger', text: check.error });
      return;
    }
    setSaving(true);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.customerPortalAdmin.updateSettings(settings);
      if (res?.data?.settings) setSettings(res.data.settings);
      if (res?.data?.providerReadiness) setProviderReadiness(res.data.providerReadiness);
      setIsDirty(false);
      setFeedback({ type: 'success', text: 'Customer Loyalty Portal settings saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleCreateQr = async (e) => {
    e.preventDefault();
    if (!canManageQr || !newQr.displayName.trim()) return;
    setFeedback({ type: '', text: '' });
    try {
      await api.customerPortalAdmin.createQr({
        displayName: newQr.displayName.trim(),
        placementLabel: newQr.placementLabel.trim() || null
      });
      setNewQr({ displayName: '', placementLabel: '' });
      setFeedback({ type: 'success', text: 'Portal QR code created.' });
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to create QR code.' });
    }
  };

  const handleCopyQrLink = async (qr) => {
    const url = qr.public_url || `${window.location.origin}/loyalty/${qr.public_token}`;
    try {
      await navigator.clipboard.writeText(url);
      setFeedback({ type: 'success', text: `Copied link for "${qr.display_name}".` });
    } catch {
      setFeedback({ type: 'warning', text: url });
    }
  };

  const handlePreviewQr = async (qr) => {
    setBusyQrId(qr.id);
    try {
      const res = await api.customerPortalAdmin.downloadQr(qr.id);
      setQrPreviewAssets(res?.data || res);
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to load QR preview.' });
    } finally {
      setBusyQrId(null);
    }
  };

  const handleDownloadQr = async (qr, format) => {
    setBusyQrId(qr.id);
    try {
      const res = await api.customerPortalAdmin.downloadQr(qr.id);
      const assets = res?.data || res;
      const a = document.createElement('a');
      const slug = (qr.display_name || 'portal').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      if (format === 'svg') {
        a.href = URL.createObjectURL(new Blob([assets.svg], { type: 'image/svg+xml' }));
        a.download = `healthycafe-portal-qr-${slug}.svg`;
      } else {
        a.href = assets.png_data_url;
        a.download = `healthycafe-portal-qr-${slug}.png`;
      }
      a.click();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to download QR.' });
    } finally {
      setBusyQrId(null);
    }
  };

  const handlePrintQr = async (qr) => {
    setBusyQrId(qr.id);
    try {
      const res = await api.customerPortalAdmin.downloadQr(qr.id);
      const assets = res?.data || res;
      const win = window.open('', '_blank', 'width=560,height=720');
      if (!win) {
        setFeedback({ type: 'warning', text: 'Pop-up blocked. Allow pop-ups to print QR card.' });
        return;
      }
      win.document.write(`<!DOCTYPE html><html><head><title>Portal QR - ${qr.display_name}</title></head>
        <body style="font-family:system-ui,sans-serif;text-align:center;padding:40px;color:#0F172A;">
          <div style="font-size:14px;font-weight:700;letter-spacing:1px;color:#065F46;text-transform:uppercase;">HealthyCafe</div>
          <h1 style="margin:12px 0 6px;font-size:24px;">${qr.display_name}</h1>
          <p style="margin:0 auto 24px;color:#475569;font-size:14px;">Scan to view your loyalty points &amp; rewards</p>
          <img src="${assets.png_data_url}" alt="Customer Portal QR" style="width:280px;height:280px;border:1px solid #E2E8F0;padding:12px;border-radius:12px;" />
        </body></html>`);
      win.document.close();
      win.focus();
      win.print();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to print QR card.' });
    } finally {
      setBusyQrId(null);
    }
  };

  const executeConfirmedQrAction = async () => {
    if (!confirmQrAction || !canManageQr) return;
    const { type, qr } = confirmQrAction;
    setConfirmQrAction(null);
    setBusyQrId(qr.id);
    try {
      if (type === 'toggle') {
        await api.customerPortalAdmin.toggleQrStatus(qr.id, !qr.is_active);
        setFeedback({
          type: 'success',
          text: `Portal QR "${qr.display_name}" ${!qr.is_active ? 'enabled' : 'disabled'}.`
        });
      } else if (type === 'rotate') {
        await api.customerPortalAdmin.rotateQr(qr.id);
        setFeedback({
          type: 'success',
          text: `Portal QR "${qr.display_name}" rotated. Previous link is now invalid.`
        });
      }
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update Portal QR.' });
    } finally {
      setBusyQrId(null);
    }
  };

  const handleToggleQrStatus = (qr) => {
    if (qr.is_active) {
      setConfirmQrAction({ type: 'toggle', qr });
    } else {
      if (!canManageQr) return;
      setBusyQrId(qr.id);
      api.customerPortalAdmin
        .toggleQrStatus(qr.id, true)
        .then(() => {
          setFeedback({ type: 'success', text: `Portal QR "${qr.display_name}" enabled.` });
          return loadData({ silent: true });
        })
        .catch((err) => setFeedback({ type: 'danger', text: err?.message || 'Failed to enable QR.' }))
        .finally(() => setBusyQrId(null));
    }
  };

  if (loading) {
    return (
      <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>
        Loading Customer Loyalty Portal...
      </div>
    );
  }

  return (
    <div className="ui-page-stack">
      <div className="ui-card" style={{ padding: '1.1rem 1.25rem', display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.85rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
          <div style={{ width: '40px', height: '40px', borderRadius: '10px', background: 'var(--color-primary-tint)', border: '1px solid var(--color-border)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Smartphone size={20} color="var(--color-primary)" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700, color: '#0F172A' }}>Customer Loyalty Portal</h2>
              <Badge variant={settings.portal_enabled ? 'success' : 'secondary'}>
                {settings.portal_enabled ? 'Enabled' : 'Disabled'}
              </Badge>
            </div>
            <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.2rem' }}>
              Let customers sign in with their verified mobile number to view visits, points, and rewards.
            </div>
          </div>
        </div>

        {canConfigure && (activeTab === 'settings' || activeTab === 'security') && (
          <Button size="sm" variant="primary" onClick={handleSaveSettings} disabled={saving}>
            <Save className="ui-icon" aria-hidden="true" />
            {saving ? 'Saving...' : 'Save Changes'}
          </Button>
        )}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem' }}>
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <Button key={tab.id} size="sm" variant={active ? 'primary' : 'secondary'} onClick={() => setActiveTab(tab.id)}>
              <Icon className="ui-icon" aria-hidden="true" />
              {tab.label}
            </Button>
          );
        })}
      </div>

      {error && <Alert type="danger" onClose={() => setError('')}>{error}</Alert>}
      {feedback.text && <Alert type={feedback.type} onClose={() => setFeedback({ type: '', text: '' })}>{feedback.text}</Alert>}

      {/* Tab 1: Portal Settings */}
      {activeTab === 'settings' && (
        <form onSubmit={handleSaveSettings} className="ui-card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.85rem', marginBottom: '1rem' }}>
            <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.85rem', fontWeight: 600, cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(settings.portal_enabled)} disabled={!canConfigure} onChange={(e) => updateSetting('portal_enabled', e.target.checked)} />
              <span>Enable Customer Loyalty Portal</span>
            </label>

            <div>
              <label className="form-label">Portal Title</label>
              <input type="text" className="form-control" value={settings.portal_title} disabled={!canConfigure} onChange={(e) => updateSetting('portal_title', e.target.value)} />
            </div>

            <div>
              <label className="form-label">Accent Color</label>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <input type="color" value={settings.accent_color || '#065F46'} disabled={!canConfigure} onChange={(e) => updateSetting('accent_color', e.target.value)} style={{ width: '44px', height: '38px', border: '1px solid #CBD5E1', borderRadius: '8px', padding: '2px' }} />
                <input type="text" className="form-control" value={settings.accent_color || '#065F46'} disabled={!canConfigure} onChange={(e) => updateSetting('accent_color', e.target.value)} />
              </div>
            </div>

            <div style={{ gridColumn: '1 / -1' }}>
              <label className="form-label">Welcome Message</label>
              <input type="text" className="form-control" value={settings.welcome_message || ''} disabled={!canConfigure} onChange={(e) => updateSetting('welcome_message', e.target.value)} />
            </div>
          </div>

          <div style={{ borderTop: '1px solid #E2E8F0', paddingTop: '1rem' }}>
            <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '0.65rem' }}>Visible Portal Sections</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.6rem' }}>
              {[
                { key: 'show_streak', label: 'Visit Reward Card' },
                { key: 'show_points', label: 'Points Balance & History' },
                { key: 'show_rewards', label: 'Available Rewards' },
                { key: 'show_purchase_history', label: 'Purchase History' },
                { key: 'show_group_history', label: 'Group Bill Check-Ins' },
                { key: 'show_digital_menu', label: 'Digital Menu Shortcut' },
                { key: 'identification_qr_enabled', label: 'Member ID QR (Optional)' }
              ].map((opt) => (
                <label key={opt.key} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.55rem 0.7rem', borderRadius: '8px', border: '1px solid #E2E8F0', fontSize: '0.82rem', fontWeight: 500, cursor: 'pointer' }}>
                  <input type="checkbox" checked={Boolean(settings[opt.key])} disabled={!canConfigure} onChange={(e) => updateSetting(opt.key, e.target.checked)} />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
        </form>
      )}

      {/* Tab 2: Login & Security */}
      {activeTab === 'security' && (
        <div className="ui-card" style={{ padding: '1.25rem' }}>
          <Alert type={providerReadiness.ready ? 'success' : 'warning'}>
            <div>
              <strong>
                OTP Provider:{' '}
                {providerReadiness.ready
                  ? `Ready (${providerReadiness.provider})`
                  : 'Action Required — Mobile Verification Not Connected'}
              </strong>
              <div style={{ marginTop: '0.25rem', fontSize: '0.8rem' }}>
                {!providerReadiness.ready
                  ? 'Customers can open the portal landing page, but signing in on a new device requires connecting an approved SMS or WhatsApp authentication provider in your hosting configuration.'
                  : 'Mobile OTP verification is active and enforcing 6-digit single-use codes with automatic rate limiting and CSRF-protected HttpOnly sessions.'}
              </div>
            </div>
          </Alert>

          <div style={{ marginTop: '1rem' }}>
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.6rem', padding: '0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(settings.self_registration_enabled)} disabled={!canConfigure} onChange={(e) => updateSetting('self_registration_enabled', e.target.checked)} style={{ marginTop: '2px' }} />
              <div>
                <div style={{ fontSize: '0.85rem', fontWeight: 600 }}>Allow New Customer Self-Registration</div>
                <div style={{ fontSize: '0.78rem', color: '#64748B' }}>
                  New guests can verify their mobile number and join your loyalty program directly from the portal.
                </div>
              </div>
            </label>
          </div>
        </div>
      )}

      {/* Tab 3: Portal QR Codes */}
      {activeTab === 'qr_codes' && (
        <div className="ui-page-stack">
          {canManageQr && (
            <form onSubmit={handleCreateQr} className="ui-card" style={{ padding: '1.15rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.75rem', alignItems: 'end' }}>
              <div>
                <label className="form-label">QR Name</label>
                <input type="text" className="form-control" required value={newQr.displayName} onChange={(e) => setNewQr((q) => ({ ...q, displayName: e.target.value }))} placeholder="e.g. Counter Standee" />
              </div>
              <div>
                <label className="form-label">Placement (Optional)</label>
                <input type="text" className="form-control" value={newQr.placementLabel} onChange={(e) => setNewQr((q) => ({ ...q, placementLabel: e.target.value }))} placeholder="e.g. Billing Desk" />
              </div>
              <Button type="submit" size="sm" variant="primary">Create Portal QR</Button>
            </form>
          )}

          <div className="ui-card" style={{ padding: '1.25rem' }}>
            <TableScrollContainer>
              <table className="ui-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Placement</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {qrCodes.length === 0 ? (
                    <tr>
                      <td colSpan={4} style={{ textAlign: 'center', color: '#64748B', padding: '2rem' }}>No portal entry QR codes created yet.</td>
                    </tr>
                  ) : (
                    qrCodes.map((qr) => (
                      <tr key={qr.id}>
                        <td style={{ fontWeight: 600 }}>{qr.display_name}</td>
                        <td style={{ color: '#64748B' }}>{qr.placement_label || '—'}</td>
                        <td><Badge variant={qr.is_active ? 'success' : 'secondary'}>{qr.is_active ? 'Active' : 'Disabled'}</Badge></td>
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                            <Button size="sm" variant="secondary" disabled={busyQrId === qr.id} onClick={() => handlePreviewQr(qr)}><Eye className="ui-icon" /> Preview</Button>
                            <Button size="sm" variant="secondary" onClick={() => handleCopyQrLink(qr)}><Copy className="ui-icon" /> Copy Link</Button>
                            <Button size="sm" variant="secondary" disabled={busyQrId === qr.id} onClick={() => handleDownloadQr(qr, 'png')}><Download className="ui-icon" /> PNG</Button>
                            <Button size="sm" variant="secondary" disabled={busyQrId === qr.id} onClick={() => handleDownloadQr(qr, 'svg')}><Download className="ui-icon" /> SVG</Button>
                            <Button size="sm" variant="secondary" disabled={busyQrId === qr.id} onClick={() => handlePrintQr(qr)}><Printer className="ui-icon" /> Print</Button>
                            {canManageQr && (
                              <>
                                <Button size="sm" variant="secondary" disabled={busyQrId === qr.id} onClick={() => handleToggleQrStatus(qr)}><Power className="ui-icon" /> {qr.is_active ? 'Disable' : 'Enable'}</Button>
                                <Button size="sm" variant="secondary" disabled={busyQrId === qr.id} onClick={() => setConfirmQrAction({ type: 'rotate', qr })}><RotateCw className="ui-icon" /> Rotate</Button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </TableScrollContainer>
          </div>
        </div>
      )}

      {/* Tab 4: Customer Preview */}
      {activeTab === 'preview' && (
        <div className="ui-card" style={{ padding: '1.25rem', display: 'flex', justifyContent: 'center' }}>
          <div style={{ width: '100%', maxWidth: '420px', border: '1px solid #E2E8F0', borderRadius: '16px', overflow: 'hidden', boxShadow: '0 6px 24px rgba(15, 23, 42, 0.08)' }}>
            <CustomerPortalPage
              previewEntry={{
                available: true,
                portal_title: settings.portal_title,
                welcome_message: settings.welcome_message,
                accent_color: settings.accent_color,
                self_registration_enabled: settings.self_registration_enabled
              }}
            />
          </div>
        </div>
      )}

      {confirmQrAction && (
        <Modal isOpen onClose={() => setConfirmQrAction(null)} title={confirmQrAction.type === 'rotate' ? 'Rotate Permanent Portal QR?' : 'Disable Permanent Portal QR?'}>
          <div className="ui-page-stack" style={{ fontSize: '0.85rem' }}>
            <p style={{ margin: 0, color: '#475569' }}>
              {confirmQrAction.type === 'rotate'
                ? `Rotating "${confirmQrAction.qr.display_name}" will immediately invalidate any printed portal QR cards using the previous link.`
                : `Disabling "${confirmQrAction.qr.display_name}" will stop customers from opening the portal via this QR until re-enabled.`}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button size="sm" variant="secondary" onClick={() => setConfirmQrAction(null)}>Cancel</Button>
              <Button size="sm" variant="danger" onClick={executeConfirmedQrAction}>
                {confirmQrAction.type === 'rotate' ? 'Confirm Rotate' : 'Confirm Disable'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {qrPreviewAssets && (
        <Modal isOpen onClose={() => setQrPreviewAssets(null)} title="Portal Entry QR Preview">
          <div style={{ textAlign: 'center', padding: '0.5rem' }}>
            <img src={qrPreviewAssets.png_data_url} alt="Portal QR" style={{ width: '220px', height: '220px', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '8px' }} />
            <div style={{ fontSize: '0.78rem', color: '#64748B', marginTop: '0.75rem', wordBreak: 'break-all' }}>{qrPreviewAssets.public_url}</div>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default CustomerPortalAdmin;
