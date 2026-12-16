import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { TableScrollContainer } from '../common/PagePrimitives';
import { QrCode, Copy, Download, Printer, RefreshCw, RotateCw, Power } from 'lucide-react';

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

export function CustomerRegistrationQrSection() {
  const { hasPermission } = useAuth();
  const canManage = hasPermission('customer_registration:manage');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [settings, setSettings] = useState({
    public_registration_enabled: false,
    default_heading: '',
    default_welcome_message: '',
    privacy_notice: '',
    privacy_notice_version: 'v1.0-dev'
  });
  const [metrics, setMetrics] = useState({
    total_qr_codes: 0,
    active_qr_codes: 0,
    total_qr_customers: 0,
    first_registration_at: null,
    last_registration_at: null
  });
  const [qrCodes, setQrCodes] = useState([]);
  const [savingSettings, setSavingSettings] = useState(false);

  const [newQr, setNewQr] = useState({
    name: '',
    placementLabel: '',
    heading: '',
    welcomeMessage: '',
    expiresAt: ''
  });
  const [creatingQr, setCreatingQr] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [confirmRotateId, setConfirmRotateId] = useState(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.customers.registrationQr.list();
      const payload = res?.data || res;
      if (payload?.settings) {
        setSettings(payload.settings);
        setNewQr((prev) => ({
          ...prev,
          heading: prev.heading || payload.settings.default_heading || '',
          welcomeMessage: prev.welcomeMessage || payload.settings.default_welcome_message || ''
        }));
      }
      setMetrics(payload?.metrics || {});
      setQrCodes(payload?.items || []);
    } catch (err) {
      setError(err?.message || 'Failed to load QR registration configuration.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleToggleGlobal = async () => {
    if (!canManage) return;
    setSavingSettings(true);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.customers.registrationQr.updateSettings({
        publicRegistrationEnabled: !settings.public_registration_enabled
      });
      setSettings(res?.data || res);
      setFeedback({
        type: 'success',
        text: `Public QR registration ${!settings.public_registration_enabled ? 'enabled' : 'disabled'}.`
      });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update registration setting.' });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!canManage) return;
    setSavingSettings(true);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.customers.registrationQr.updateSettings({
        publicRegistrationEnabled: settings.public_registration_enabled,
        defaultHeading: settings.default_heading,
        defaultWelcomeMessage: settings.default_welcome_message,
        privacyNotice: settings.privacy_notice,
        privacyNoticeVersion: settings.privacy_notice_version
      });
      setSettings(res?.data || res);
      setFeedback({ type: 'success', text: 'Registration defaults and privacy notice saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save registration settings.' });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleCreateQr = async (e) => {
    e.preventDefault();
    if (!canManage) return;
    setCreatingQr(true);
    setFeedback({ type: '', text: '' });
    try {
      await api.customers.registrationQr.create({
        name: newQr.name.trim(),
        placementLabel: newQr.placementLabel.trim() || null,
        heading: newQr.heading.trim(),
        welcomeMessage: newQr.welcomeMessage.trim(),
        expiresAt: newQr.expiresAt ? new Date(newQr.expiresAt).toISOString() : null
      });
      setNewQr({
        name: '',
        placementLabel: '',
        heading: settings.default_heading || '',
        welcomeMessage: settings.default_welcome_message || '',
        expiresAt: ''
      });
      setFeedback({ type: 'success', text: 'Registration QR code created.' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to create registration QR.' });
    } finally {
      setCreatingQr(false);
    }
  };

  const handleToggleQrStatus = async (qr) => {
    if (!canManage) return;
    setBusyId(qr.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.customers.registrationQr.toggleStatus(qr.id, !qr.is_active);
      setFeedback({ type: 'success', text: `QR "${qr.name}" ${!qr.is_active ? 'activated' : 'deactivated'}.` });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update QR status.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRotateToken = async (qr) => {
    if (!canManage) return;
    setBusyId(qr.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.customers.registrationQr.rotate(qr.id);
      setConfirmRotateId(null);
      setFeedback({ type: 'success', text: `QR token rotated for "${qr.name}". Previous QR link is now invalid.` });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to rotate QR token.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyUrl = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback({ type: 'success', text: 'Registration URL copied to clipboard.' });
    } catch {
      setFeedback({ type: 'info', text: `Registration URL: ${url}` });
    }
  };

  const handleDownload = async (qr, format) => {
    setBusyId(qr.id);
    try {
      const res = await api.customers.registrationQr.download(qr.id);
      const assets = res?.data || res;
      const a = document.createElement('a');
      if (format === 'svg') {
        const blob = new Blob([assets.svg], { type: 'image/svg+xml' });
        a.href = URL.createObjectURL(blob);
        a.download = `healthycafe-qr-${qr.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.svg`;
      } else {
        a.href = assets.png_data_url;
        a.download = `healthycafe-qr-${qr.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`;
      }
      a.click();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to download QR image.' });
    } finally {
      setBusyId(null);
    }
  };

  const handlePrintPoster = async (qr) => {
    setBusyId(qr.id);
    try {
      const res = await api.customers.registrationQr.download(qr.id);
      const assets = res?.data || res;
      const win = window.open('', '_blank', 'width=640,height=820');
      if (!win) {
        setFeedback({ type: 'warning', text: 'Pop-up blocked. Please allow pop-ups to print QR poster.' });
        return;
      }
      win.document.write(`<!DOCTYPE html><html><head><title>QR Registration Poster - ${assets.name}</title></head>
        <body style="font-family:system-ui,sans-serif;text-align:center;padding:40px;color:#0F172A;">
          <div style="font-size:14px;font-weight:700;letter-spacing:1px;color:#065F46;text-transform:uppercase;">${assets.company_name}</div>
          <h1 style="margin:12px 0 8px;font-size:28px;">${assets.heading}</h1>
          <p style="margin:0 auto 24px;max-width:420px;color:#475569;font-size:15px;">${assets.welcome_message}</p>
          <img src="${assets.png_data_url}" alt="Registration QR" style="width:320px;height:320px;border:1px solid #E2E8F0;padding:12px;border-radius:12px;" />
          ${assets.placement_label ? `<div style="margin-top:16px;font-size:13px;color:#64748B;">Placement: ${assets.placement_label}</div>` : ''}
          <div style="margin-top:20px;font-size:12px;color:#94A3B8;">Scan with your phone camera to register</div>
        </body></html>`);
      win.document.close();
      win.focus();
      win.print();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to prepare printable QR poster.' });
    } finally {
      setBusyId(null);
    }
  };

  if (loading) {
    return (
      <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
        Loading QR registration management...
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      {error && <Alert type="danger">{error}</Alert>}
      {feedback.text && (
        <Alert type={feedback.type || 'info'} onClose={() => setFeedback({ type: '', text: '' })}>
          {feedback.text}
        </Alert>
      )}

      {/* Summary Metrics & Global Switch */}
      <div className="ui-card" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Public QR Customer Registration</h3>
            <div style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)' }}>
              Global switch overrides all individual QR codes. Disabled by default.
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <Badge variant={settings.public_registration_enabled ? 'success' : 'danger'}>
              {settings.public_registration_enabled ? 'Public Registration Enabled' : 'Public Registration Disabled'}
            </Badge>
            {canManage && (
              <Button
                size="sm"
                variant={settings.public_registration_enabled ? 'secondary' : 'primary'}
                disabled={savingSettings}
                onClick={handleToggleGlobal}
              >
                <Power className="ui-icon" aria-hidden="true" />
                {settings.public_registration_enabled ? 'Disable Globally' : 'Enable Globally'}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={loadData}>
              <RefreshCw className="ui-icon" aria-hidden="true" />
              Refresh
            </Button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.75rem' }}>
          <div style={{ padding: '0.75rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>Total QR Codes</div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700 }}>{metrics.total_qr_codes}</div>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>Active QR Codes</div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700 }}>{metrics.active_qr_codes}</div>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
            <div style={{ fontSize: '0.75rem', color: '#065F46' }}>QR-Registered Customers</div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700, color: '#065F46' }}>{metrics.total_qr_customers}</div>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>Latest QR Registration</div>
            <div style={{ fontSize: '0.82rem', fontWeight: 600 }}>{formatDateTime(metrics.last_registration_at)}</div>
          </div>
        </div>
      </div>

      {/* Create QR & Default Settings */}
      {canManage && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
          <form className="ui-card" onSubmit={handleCreateQr} style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>Create Registration QR Code</h4>
            <input
              type="text"
              className="form-control"
              required
              placeholder="Internal QR Name (e.g. Counter Standee)"
              value={newQr.name}
              onChange={(e) => setNewQr((q) => ({ ...q, name: e.target.value }))}
            />
            <input
              type="text"
              className="form-control"
              placeholder="Placement Label (Optional, e.g. Front Counter)"
              value={newQr.placementLabel}
              onChange={(e) => setNewQr((q) => ({ ...q, placementLabel: e.target.value }))}
            />
            <input
              type="text"
              className="form-control"
              required
              placeholder="Customer-Facing Heading"
              value={newQr.heading}
              onChange={(e) => setNewQr((q) => ({ ...q, heading: e.target.value }))}
            />
            <textarea
              className="form-control"
              rows={2}
              required
              placeholder="Welcome Message"
              value={newQr.welcomeMessage}
              onChange={(e) => setNewQr((q) => ({ ...q, welcomeMessage: e.target.value }))}
            />
            <div>
              <label style={{ fontSize: '0.76rem', color: 'var(--color-text-muted)', display: 'block', marginBottom: '0.2rem' }}>
                Optional Expiration (leave blank for permanent QR)
              </label>
              <input
                type="datetime-local"
                className="form-control"
                value={newQr.expiresAt}
                onChange={(e) => setNewQr((q) => ({ ...q, expiresAt: e.target.value }))}
              />
            </div>
            <Button type="submit" variant="primary" disabled={creatingQr}>
              <QrCode className="ui-icon" aria-hidden="true" />
              {creatingQr ? 'Creating QR...' : 'Create Registration QR'}
            </Button>
          </form>

          <form className="ui-card" onSubmit={handleSaveSettings} style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>Default Copy &amp; Privacy Notice</h4>
            <input
              type="text"
              className="form-control"
              required
              placeholder="Default Heading"
              value={settings.default_heading || ''}
              onChange={(e) => setSettings((s) => ({ ...s, default_heading: e.target.value }))}
            />
            <textarea
              className="form-control"
              rows={2}
              required
              placeholder="Default Welcome Message"
              value={settings.default_welcome_message || ''}
              onChange={(e) => setSettings((s) => ({ ...s, default_welcome_message: e.target.value }))}
            />
            <textarea
              className="form-control"
              rows={3}
              required
              placeholder="Privacy Notice"
              value={settings.privacy_notice || ''}
              onChange={(e) => setSettings((s) => ({ ...s, privacy_notice: e.target.value }))}
            />
            <input
              type="text"
              className="form-control"
              required
              placeholder="Privacy Notice Version (e.g. v1.0-dev)"
              value={settings.privacy_notice_version || ''}
              onChange={(e) => setSettings((s) => ({ ...s, privacy_notice_version: e.target.value }))}
            />
            <Button type="submit" variant="secondary" disabled={savingSettings}>
              {savingSettings ? 'Saving...' : 'Save Defaults'}
            </Button>
          </form>
        </div>
      )}

      {/* QR List Table */}
      <div className="ui-card">
        <h4 style={{ margin: '0 0 0.75rem', fontSize: '0.95rem', fontWeight: 700 }}>Configured Registration QR Codes</h4>
        {qrCodes.length === 0 ? (
          <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
            No registration QR codes created yet.
          </div>
        ) : (
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>QR Name &amp; Placement</th>
                  <th>Status</th>
                  <th>New Customers</th>
                  <th>Created / Expires</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {qrCodes.map((qr) => {
                  const isExpired = qr.expires_at && new Date(qr.expires_at) <= new Date();
                  return (
                    <tr key={qr.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{qr.name}</div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                          {qr.placement_label || 'General'} · {qr.heading}
                        </div>
                      </td>
                      <td>
                        <Badge variant={!qr.is_active ? 'danger' : (isExpired ? 'warning' : 'success')}>
                          {!qr.is_active ? 'Inactive' : (isExpired ? 'Expired' : 'Active')}
                        </Badge>
                      </td>
                      <td style={{ fontWeight: 700 }}>{qr.successful_registrations}</td>
                      <td style={{ fontSize: '0.78rem' }}>
                        <div>Created: {formatDateTime(qr.created_at)}</div>
                        <div>Expires: {qr.expires_at ? formatDateTime(qr.expires_at) : 'Permanent'}</div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.35rem', justifyContent: 'flex-end' }}>
                          <Button size="sm" variant="ghost" onClick={() => handleCopyUrl(qr.registration_url)}>
                            <Copy className="ui-icon" aria-hidden="true" />
                            Copy URL
                          </Button>
                          <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleDownload(qr, 'png')}>
                            <Download className="ui-icon" aria-hidden="true" />
                            PNG
                          </Button>
                          <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleDownload(qr, 'svg')}>
                            SVG
                          </Button>
                          <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handlePrintPoster(qr)}>
                            <Printer className="ui-icon" aria-hidden="true" />
                            Print
                          </Button>
                          {canManage && (
                            <>
                              <Button
                                size="sm"
                                variant={qr.is_active ? 'ghost' : 'secondary'}
                                disabled={busyId === qr.id}
                                onClick={() => handleToggleQrStatus(qr)}
                              >
                                {qr.is_active ? 'Deactivate' : 'Activate'}
                              </Button>
                              {confirmRotateId === qr.id ? (
                                <Button size="sm" variant="danger" disabled={busyId === qr.id} onClick={() => handleRotateToken(qr)}>
                                  Confirm Rotate
                                </Button>
                              ) : (
                                <Button size="sm" variant="ghost" disabled={busyId === qr.id} onClick={() => setConfirmRotateId(qr.id)}>
                                  <RotateCw className="ui-icon" aria-hidden="true" />
                                  Rotate
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScrollContainer>
        )}
      </div>
    </div>
  );
}
