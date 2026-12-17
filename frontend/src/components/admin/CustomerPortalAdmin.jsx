import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { PageHeader, TableScrollContainer } from '../common/PagePrimitives';
import { validatePortalSettingsPayload } from '../../utils/customerPortal';
import { QrCode, Save, RotateCw, Power, Download, RefreshCw, Copy } from 'lucide-react';

export function CustomerPortalAdmin() {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('customer_portal:read');
  const canConfigure = hasPermission('customer_portal:configure');
  const canManageQr = hasPermission('customer_portal:manage_qr');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });
  const [settings, setSettings] = useState({
    portal_enabled: false,
    portal_title: 'Loyalty & Rewards',
    welcome_message: 'Check your points, streak progress, and rewards.',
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
  const [providerReadiness, setProviderReadiness] = useState({ ready: false, mode: 'UNCONFIGURED', provider: 'NONE' });
  const [qrCodes, setQrCodes] = useState([]);
  const [newQr, setNewQr] = useState({ displayName: '', placementLabel: '' });
  const [saving, setSaving] = useState(false);
  const [busyQrId, setBusyQrId] = useState(null);

  const loadData = useCallback(async () => {
    if (!canRead) return;
    setLoading(true);
    setError('');
    try {
      const [setRes, qrRes] = await Promise.all([
        api.customerPortalAdmin.getSettings(),
        api.customerPortalAdmin.listQrCodes()
      ]);
      const setData = setRes?.data || {};
      if (setData.settings) setSettings(setData.settings);
      if (setData.providerReadiness) setProviderReadiness(setData.providerReadiness);
      setQrCodes(qrRes?.data?.items || []);
    } catch (err) {
      setError(err?.message || 'Failed to load customer portal settings.');
    } finally {
      setLoading(false);
    }
  }, [canRead]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  if (!canRead) {
    return <Alert type="danger">You do not have permission to view Customer Portal settings.</Alert>;
  }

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
    try {
      await api.customerPortalAdmin.createQr({
        displayName: newQr.displayName.trim(),
        placementLabel: newQr.placementLabel.trim() || null
      });
      setNewQr({ displayName: '', placementLabel: '' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to create portal QR.' });
    }
  };

  const handleDownloadQr = async (qrId) => {
    try {
      const res = await api.customerPortalAdmin.downloadQr(qrId);
      const data = res?.data;
      if (!data?.png_data_url) return;
      const a = document.createElement('a');
      a.href = data.png_data_url;
      a.download = `loyalty-portal-qr-${qrId.slice(0, 8)}.png`;
      a.click();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to download QR.' });
    }
  };

  const handleCopyPortalLink = async (qr) => {
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const fullUrl = `${origin}/loyalty/${encodeURIComponent(qr.public_token)}`;
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(fullUrl);
        setFeedback({ type: 'success', text: `Copied portal link for "${qr.display_name}".` });
      }
    } catch {
      setFeedback({ type: 'danger', text: 'Failed to copy portal link to clipboard.' });
    }
  };

  const handleToggleQrStatus = async (qr) => {
    if (!canManageQr) return;
    setBusyQrId(qr.id);
    setFeedback({ type: '', text: '' });
    try {
      const nextActive = !qr.is_active;
      await api.customerPortalAdmin.toggleQrStatus(qr.id, nextActive);
      setFeedback({
        type: nextActive ? 'success' : 'info',
        text: nextActive
          ? `Portal QR "${qr.display_name}" enabled.`
          : `Portal QR "${qr.display_name}" deactivated — scanned links will show unavailable until re-enabled.`
      });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update QR status.' });
    } finally {
      setBusyQrId(null);
    }
  };

  const handleRotateQr = async (qr) => {
    if (!canManageQr) return;
    setBusyQrId(qr.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.customerPortalAdmin.rotateQr(qr.id);
      setFeedback({
        type: 'info',
        text: `Portal QR token rotated for "${qr.display_name}". Download the new QR code — previous QR images are now invalid.`
      });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to rotate QR token.' });
    } finally {
      setBusyQrId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <PageHeader
        title="Customer Loyalty Portal"
        subtitle="Configure verified mobile login, customer dashboard sections, and public portal entry QRs."
        actions={
          <Button variant="secondary" onClick={loadData} disabled={loading}>
            <RefreshCw size={15} style={{ marginRight: '6px' }} /> Refresh
          </Button>
        }
      />

      {error && <Alert type="danger">{error}</Alert>}
      {feedback.text && <Alert type={feedback.type}>{feedback.text}</Alert>}

      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Portal Configuration</h3>
            <Badge variant={settings.portal_enabled ? 'success' : 'secondary'}>
              {settings.portal_enabled ? 'Enabled' : 'Disabled'}
            </Badge>
            <Badge variant={providerReadiness.ready ? 'info' : 'warning'}>
              OTP Provider: {providerReadiness.mode}
            </Badge>
          </div>
        </div>

        {!providerReadiness.ready && (
          <Alert type="warning" style={{ marginBottom: '1rem' }}>
            Mobile OTP provider is not configured (mode: <strong>{providerReadiness.mode}</strong>). Customers can open the portal page when enabled, but OTP sign-in requires configuring <code>OTP_SMS_PROVIDER_URL</code> or <code>OTP_WHATSAPP_PROVIDER_URL</code>.
          </Alert>
        )}

        <form onSubmit={handleSaveSettings} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
          {[
            ['portal_enabled', 'Enable Customer Loyalty Portal'],
            ['self_registration_enabled', 'Allow Verified Self-Registration'],
            ['show_points', 'Show Loyalty Points'],
            ['show_streak', 'Show Daily Streak Progress'],
            ['show_rewards', 'Show Reward Wallet'],
            ['show_purchase_history', 'Show Purchase History'],
            ['show_group_history', 'Show Group Participation'],
            ['show_digital_menu', 'Show General Digital Menu Link'],
            ['identification_qr_enabled', 'Enable My Loyalty QR']
          ].map(([key, label]) => (
            <label key={key} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: key === 'portal_enabled' ? 700 : 500 }}>
              <input
                type="checkbox"
                disabled={!canConfigure}
                checked={Boolean(settings[key])}
                onChange={(e) => setSettings((s) => ({ ...s, [key]: e.target.checked }))}
              />
              {label}
            </label>
          ))}

          <div>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Portal Title</label>
            <input
              type="text"
              disabled={!canConfigure}
              value={settings.portal_title || ''}
              onChange={(e) => setSettings((s) => ({ ...s, portal_title: e.target.value }))}
              style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Accent Color</label>
            <input
              type="text"
              disabled={!canConfigure}
              value={settings.accent_color || '#065F46'}
              onChange={(e) => setSettings((s) => ({ ...s, accent_color: e.target.value }))}
              style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            />
          </div>

          {canConfigure && (
            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <Button type="submit" variant="primary" disabled={saving}>
                <Save size={15} style={{ marginRight: '6px' }} /> Save Portal Settings
              </Button>
            </div>
          )}
        </form>
      </div>

      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <h3 style={{ margin: '0 0 0.85rem', fontSize: '1.05rem' }}>Portal Entry QR Codes</h3>
        {canManageQr && (
          <form onSubmit={handleCreateQr} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
            <input
              type="text"
              required
              placeholder="QR Display Name (e.g. Counter Standee)"
              value={newQr.displayName}
              onChange={(e) => setNewQr((q) => ({ ...q, displayName: e.target.value }))}
              style={{ flex: 1, minWidth: '180px', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            />
            <input
              type="text"
              placeholder="Placement Label (optional)"
              value={newQr.placementLabel}
              onChange={(e) => setNewQr((q) => ({ ...q, placementLabel: e.target.value }))}
              style={{ flex: 1, minWidth: '160px', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            />
            <Button type="submit" variant="primary">
              <QrCode size={15} style={{ marginRight: '6px' }} /> Create Portal QR
            </Button>
          </form>
        )}

        <TableScrollContainer>
          <table className="ui-table" style={{ width: '100%', fontSize: '0.82rem' }}>
            <thead>
              <tr>
                <th>Name</th>
                <th>Placement</th>
                <th>Status</th>
                <th>URL</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {qrCodes.map((qr) => (
                <tr key={qr.id}>
                  <td>{qr.display_name}</td>
                  <td>{qr.placement_label || '—'}</td>
                  <td><Badge variant={qr.is_active ? 'success' : 'secondary'}>{qr.is_active ? 'Active' : 'Inactive'}</Badge></td>
                  <td><code>/loyalty/{qr.public_token}</code></td>
                  <td style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                    <Button size="sm" variant="secondary" title="Copy portal URL" onClick={() => handleCopyPortalLink(qr)}>
                      <Copy size={13} style={{ marginRight: '4px' }} /> Copy Link
                    </Button>
                    <Button size="sm" variant="secondary" title="Download QR PNG" onClick={() => handleDownloadQr(qr.id)}>
                      <Download size={13} style={{ marginRight: '4px' }} /> Download
                    </Button>
                    {canManageQr && (
                      <>
                        <Button
                          size="sm"
                          variant={qr.is_active ? 'secondary' : 'primary'}
                          disabled={busyQrId === qr.id}
                          title={qr.is_active ? 'Deactivate QR' : 'Enable QR'}
                          onClick={() => handleToggleQrStatus(qr)}
                        >
                          <Power size={13} style={{ marginRight: '4px' }} /> {qr.is_active ? 'Disable' : 'Enable'}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busyQrId === qr.id}
                          title="Rotate token (invalidates old QR)"
                          onClick={() => handleRotateQr(qr)}
                        >
                          <RotateCw size={13} style={{ marginRight: '4px' }} /> Rotate
                        </Button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>
    </div>
  );
}
