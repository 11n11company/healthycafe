import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  MoreVertical,
  Plus,
  Power,
  Printer,
  QrCode,
  RotateCw,
  Settings,
  Sliders
} from 'lucide-react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { TableScrollContainer } from '../common/PagePrimitives';

const DEFAULT_PRIVACY_NOTICE =
  'Your name and mobile number are used to register your HealthyCafe loyalty account. Promotional WhatsApp updates are optional.';

function formatDateTime(iso) {
  if (!iso) return 'Permanent';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function toLocalDateTimeInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function CustomerRegistrationQrSection() {
  const { hasPermission } = useAuth();
  const canManage = hasPermission('customer_registration:manage');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [settings, setSettings] = useState({
    public_registration_enabled: false,
    default_heading: 'Join HealthyCafe Rewards',
    default_welcome_message: 'Register with your mobile number to collect visits and rewards.',
    privacy_notice: DEFAULT_PRIVACY_NOTICE,
    privacy_notice_version: 'v1.0'
  });
  const [metrics, setMetrics] = useState({
    total_qr_codes: 0,
    active_qr_codes: 0,
    total_qr_registrations: 0
  });
  const [qrCodes, setQrCodes] = useState([]);

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showAdvancedCreate, setShowAdvancedCreate] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [creatingQr, setCreatingQr] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const [newQr, setNewQr] = useState({ name: '', placementLabel: '', expiresAt: '' });
  const [viewQrAssets, setViewQrAssets] = useState(null);
  const [confirmRotateQr, setConfirmRotateQr] = useState(null);
  const [expiryEditQr, setExpiryEditQr] = useState(null);
  const [expiryValue, setExpiryValue] = useState('');
  const [openMenuId, setOpenMenuId] = useState(null);

  const settingsDirtyRef = useRef(false);

  const loadData = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const res = await api.customers.registrationQr.list();
      const data = res?.data || res || {};
      if (data.settings && (!silent || !settingsDirtyRef.current)) {
        setSettings({
          ...data.settings,
          privacy_notice:
            !data.settings.privacy_notice || /HealthyCafe CRM/i.test(data.settings.privacy_notice)
              ? DEFAULT_PRIVACY_NOTICE
              : data.settings.privacy_notice,
          privacy_notice_version:
            !data.settings.privacy_notice_version || /-dev$/i.test(data.settings.privacy_notice_version)
              ? 'v1.0'
              : data.settings.privacy_notice_version
        });
      }
      if (data.metrics) setMetrics(data.metrics);
      setQrCodes(Array.isArray(data.items) ? data.items : []);
    } catch (err) {
      if (!silent) setError(err?.message || 'Failed to load registration QR codes.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Real-time SSE sync for registrations, QR counts, and status updates
  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['customer'],
      onEvent: () => {
        loadData({ silent: true });
      }
    });
  }, [loadData]);

  // Close actions dropdown on outside click
  useEffect(() => {
    if (!openMenuId) return undefined;
    const handleOutside = () => setOpenMenuId(null);
    window.addEventListener('click', handleOutside);
    return () => window.removeEventListener('click', handleOutside);
  }, [openMenuId]);

  const handleTogglePublicRegistration = async () => {
    if (!canManage || savingSettings) return;
    setSavingSettings(true);
    setFeedback({ type: '', text: '' });
    try {
      const nextEnabled = !settings.public_registration_enabled;
      const res = await api.customers.registrationQr.updateSettings({
        publicRegistrationEnabled: nextEnabled,
        defaultHeading: settings.default_heading,
        defaultWelcomeMessage: settings.default_welcome_message,
        privacyNotice: settings.privacy_notice,
        privacyNoticeVersion: settings.privacy_notice_version
      });
      if (res?.data) setSettings(res.data);
      setFeedback({
        type: 'success',
        text: nextEnabled ? 'Public registration enabled.' : 'Public registration paused.'
      });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update registration status.' });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!canManage || savingSettings) return;
    setSavingSettings(true);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.customers.registrationQr.updateSettings({
        publicRegistrationEnabled: Boolean(settings.public_registration_enabled),
        defaultHeading: settings.default_heading,
        defaultWelcomeMessage: settings.default_welcome_message,
        privacyNotice: settings.privacy_notice,
        privacyNoticeVersion: settings.privacy_notice_version || 'v1.0'
      });
      if (res?.data) setSettings(res.data);
      settingsDirtyRef.current = false;
      setShowSettingsModal(false);
      setFeedback({ type: 'success', text: 'Registration copy & privacy notice saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save settings.' });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleCreateQr = async (e) => {
    e.preventDefault();
    if (!canManage || creatingQr || !newQr.name.trim()) return;
    setCreatingQr(true);
    setFeedback({ type: '', text: '' });
    try {
      await api.customers.registrationQr.create({
        name: newQr.name.trim(),
        placementLabel: newQr.placementLabel.trim() || null,
        expiresAt: newQr.expiresAt ? new Date(newQr.expiresAt).toISOString() : null
      });
      setNewQr({ name: '', placementLabel: '', expiresAt: '' });
      setShowAdvancedCreate(false);
      setShowCreateModal(false);
      setFeedback({ type: 'success', text: 'Registration QR created.' });
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to create QR.' });
    } finally {
      setCreatingQr(false);
    }
  };

  const handleToggleStatus = async (qr) => {
    if (!canManage || busyId) return;
    setBusyId(qr.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.customers.registrationQr.toggleStatus(qr.id, !qr.is_active);
      setFeedback({
        type: 'success',
        text: `QR "${qr.name}" ${!qr.is_active ? 'enabled' : 'disabled'}.`
      });
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update QR status.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmRotate = async () => {
    if (!confirmRotateQr || !canManage || busyId) return;
    const target = confirmRotateQr;
    setConfirmRotateQr(null);
    setBusyId(target.id);
    setFeedback({ type: '', text: '' });
    try {
      await api.customers.registrationQr.rotate(target.id);
      setFeedback({
        type: 'success',
        text: `QR token rotated for "${target.name}". Previous printed code is now invalid.`
      });
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to rotate QR token.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveExpiry = async (e) => {
    e.preventDefault();
    if (!expiryEditQr || !canManage || busyId) return;
    setBusyId(expiryEditQr.id);
    try {
      await api.customers.registrationQr.update(expiryEditQr.id, {
        name: expiryEditQr.name,
        placementLabel: expiryEditQr.placement_label,
        expiresAt: expiryValue ? new Date(expiryValue).toISOString() : null
      });
      setExpiryEditQr(null);
      setFeedback({ type: 'success', text: 'QR expiration updated.' });
      await loadData({ silent: true });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update expiration.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleViewQr = async (qr) => {
    setBusyId(qr.id);
    try {
      const res = await api.customers.registrationQr.download(qr.id);
      setViewQrAssets(res?.data || res);
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to load QR image.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyLink = async (qr) => {
    const url = qr.registration_url || `${window.location.origin}/register/${qr.public_token}`;
    try {
      await navigator.clipboard.writeText(url);
      setFeedback({ type: 'success', text: `Copied link for "${qr.name}".` });
    } catch {
      setFeedback({ type: 'warning', text: url });
    }
  };

  const handleDownloadQr = async (qr, format) => {
    setBusyId(qr.id);
    try {
      const res = await api.customers.registrationQr.download(qr.id);
      const assets = res?.data || res;
      const a = document.createElement('a');
      const slug = (qr.name || 'qr').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      if (format === 'svg') {
        a.href = URL.createObjectURL(new Blob([assets.svg], { type: 'image/svg+xml' }));
        a.download = `healthycafe-register-${slug}.svg`;
      } else {
        a.href = assets.png_data_url;
        a.download = `healthycafe-register-${slug}.png`;
      }
      a.click();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to download QR.' });
    } finally {
      setBusyId(null);
    }
  };

  const handlePrintQr = async (qr) => {
    setBusyId(qr.id);
    try {
      const res = await api.customers.registrationQr.download(qr.id);
      const assets = res?.data || res;
      const win = window.open('', '_blank', 'width=560,height=720');
      if (!win) {
        setFeedback({ type: 'warning', text: 'Pop-up blocked. Allow pop-ups to print QR card.' });
        return;
      }
      win.document.write(`<!DOCTYPE html><html><head><title>${qr.name}</title></head>
        <body style="font-family:system-ui,sans-serif;text-align:center;padding:40px;color:#0F172A;">
          <div style="font-size:14px;font-weight:700;letter-spacing:1px;color:#065F46;text-transform:uppercase;">HealthyCafe</div>
          <h1 style="margin:12px 0 6px;font-size:24px;">${settings.default_heading || qr.name}</h1>
          <p style="margin:0 auto 24px;color:#475569;font-size:14px;">Scan to join HealthyCafe Rewards</p>
          <img src="${assets.png_data_url}" alt="Registration QR" style="width:280px;height:280px;border:1px solid #E2E8F0;padding:12px;border-radius:12px;" />
        </body></html>`);
      win.document.close();
      win.focus();
      win.print();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to print QR card.' });
    } finally {
      setBusyId(null);
    }
  };

  if (loading) {
    return (
      <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>
        Loading Registration QR Codes...
      </div>
    );
  }

  return (
    <div className="ui-page-stack">
      {/* Compact Header Bar */}
      <div className="ui-card" style={{ padding: '1rem 1.25rem', display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.85rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
          <Badge variant={settings.public_registration_enabled ? 'success' : 'secondary'}>
            {settings.public_registration_enabled ? 'Registration Active' : 'Registration Paused'}
          </Badge>
          <span style={{ fontSize: '0.82rem', color: '#475569' }}>
            <strong>{metrics.active_qr_codes}</strong> active QRs · <strong>{metrics.total_qr_registrations}</strong> registrations
          </span>
        </div>

        {canManage && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
            <Button size="sm" variant="secondary" onClick={handleTogglePublicRegistration} disabled={savingSettings}>
              <Power className="ui-icon" aria-hidden="true" />
              {settings.public_registration_enabled ? 'Pause Registration' : 'Enable Registration'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setShowSettingsModal(true)}>
              <Settings className="ui-icon" aria-hidden="true" />
              Copy &amp; Privacy
            </Button>
            <Button size="sm" variant="primary" onClick={() => setShowCreateModal(true)}>
              <Plus className="ui-icon" aria-hidden="true" />
              Create QR
            </Button>
          </div>
        )}
      </div>

      {error && <Alert type="danger" onClose={() => setError('')}>{error}</Alert>}
      {feedback.text && <Alert type={feedback.type} onClose={() => setFeedback({ type: '', text: '' })}>{feedback.text}</Alert>}

      {/* Clean QR Directory */}
      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <TableScrollContainer>
          <table className="ui-table">
            <thead>
              <tr>
                <th>QR Name</th>
                <th>Placement</th>
                <th>Status</th>
                <th>Registrations</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {qrCodes.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', color: '#64748B', padding: '2rem' }}>
                    No registration QR codes created yet. Click <strong>Create QR</strong> to get started.
                  </td>
                </tr>
              ) : (
                qrCodes.map((qr) => {
                  const isExpired = qr.expires_at && new Date(qr.expires_at).getTime() <= Date.now();
                  return (
                    <tr key={qr.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{qr.name}</div>
                        {qr.expires_at && (
                          <div style={{ fontSize: '0.72rem', color: isExpired ? '#B91C1C' : '#64748B' }}>
                            {isExpired ? 'Expired' : `Expires ${formatDateTime(qr.expires_at)}`}
                          </div>
                        )}
                      </td>
                      <td style={{ color: '#64748B' }}>{qr.placement_label || '—'}</td>
                      <td>
                        <Badge variant={qr.is_active && !isExpired ? 'success' : 'secondary'}>
                          {isExpired ? 'Expired' : qr.is_active ? 'Active' : 'Disabled'}
                        </Badge>
                      </td>
                      <td style={{ fontWeight: 700 }}>{qr.successful_registrations ?? 0}</td>
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center', position: 'relative' }}>
                          <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleViewQr(qr)}>
                            <Eye className="ui-icon" /> View QR
                          </Button>
                          <Button size="sm" variant="secondary" onClick={() => handleCopyLink(qr)}>
                            <Copy className="ui-icon" /> Copy Link
                          </Button>
                          <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleDownloadQr(qr, 'png')}>
                            <Download className="ui-icon" /> PNG
                          </Button>
                          <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handlePrintQr(qr)}>
                            <Printer className="ui-icon" /> Print
                          </Button>
                          {canManage && (
                            <>
                              <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleToggleStatus(qr)}>
                                <Power className="ui-icon" /> {qr.is_active ? 'Disable' : 'Enable'}
                              </Button>
                              <div style={{ position: 'relative' }} onClick={(e) => e.stopPropagation()}>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  aria-label="More actions"
                                  onClick={() => setOpenMenuId((cur) => (cur === qr.id ? null : qr.id))}
                                >
                                  <MoreVertical className="ui-icon" />
                                </Button>
                                {openMenuId === qr.id && (
                                  <div
                                    style={{
                                      position: 'absolute',
                                      right: 0,
                                      top: '100%',
                                      marginTop: '4px',
                                      zIndex: 30,
                                      background: '#FFFFFF',
                                      border: '1px solid #E2E8F0',
                                      borderRadius: '10px',
                                      boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)',
                                      minWidth: '165px',
                                      padding: '4px',
                                      display: 'flex',
                                      flexDirection: 'column',
                                      gap: '2px'
                                    }}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenMenuId(null);
                                        handleDownloadQr(qr, 'svg');
                                      }}
                                      style={{ textAlign: 'left', padding: '7px 10px', background: 'transparent', border: 'none', borderRadius: '6px', fontSize: '0.8rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}
                                    >
                                      <Download size={13} /> Download SVG
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenMenuId(null);
                                        setExpiryEditQr(qr);
                                        setExpiryValue(toLocalDateTimeInput(qr.expires_at));
                                      }}
                                      style={{ textAlign: 'left', padding: '7px 10px', background: 'transparent', border: 'none', borderRadius: '6px', fontSize: '0.8rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}
                                    >
                                      <Sliders size={13} /> Expiration
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenMenuId(null);
                                        setConfirmRotateQr(qr);
                                      }}
                                      style={{ textAlign: 'left', padding: '7px 10px', background: 'transparent', border: 'none', borderRadius: '6px', fontSize: '0.8rem', cursor: 'pointer', color: '#B45309', display: 'flex', alignItems: 'center', gap: '6px' }}
                                    >
                                      <RotateCw size={13} /> Rotate Token
                                    </button>
                                  </div>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* Create QR Modal */}
      {showCreateModal && (
        <Modal isOpen onClose={() => setShowCreateModal(false)} title="Create Registration QR">
          <form onSubmit={handleCreateQr} className="ui-page-stack" style={{ fontSize: '0.85rem' }}>
            <div>
              <label className="form-label">QR Name *</label>
              <input
                type="text"
                required
                className="form-control"
                value={newQr.name}
                onChange={(e) => setNewQr((q) => ({ ...q, name: e.target.value }))}
                placeholder="e.g. Counter Standee"
              />
            </div>
            <div>
              <label className="form-label">Placement (Optional)</label>
              <input
                type="text"
                className="form-control"
                value={newQr.placementLabel}
                onChange={(e) => setNewQr((q) => ({ ...q, placementLabel: e.target.value }))}
                placeholder="e.g. Front Billing Desk"
              />
            </div>

            <div>
              <button
                type="button"
                onClick={() => setShowAdvancedCreate((v) => !v)}
                style={{ background: 'none', border: 'none', padding: 0, display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.8rem', fontWeight: 700, color: '#475569', cursor: 'pointer' }}
              >
                {showAdvancedCreate ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                <span>Advanced Settings</span>
              </button>
              {showAdvancedCreate && (
                <div style={{ marginTop: '0.6rem', padding: '0.75rem', borderRadius: '8px', background: '#F8FAFC', border: '1px solid #E2E8F0' }}>
                  <label className="form-label">Expiration (Leave blank for permanent QR)</label>
                  <input
                    type="datetime-local"
                    className="form-control"
                    value={newQr.expiresAt}
                    onChange={(e) => setNewQr((q) => ({ ...q, expiresAt: e.target.value }))}
                  />
                </div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" size="sm" variant="secondary" onClick={() => setShowCreateModal(false)}>Cancel</Button>
              <Button type="submit" size="sm" variant="primary" disabled={creatingQr}>
                {creatingQr ? 'Creating...' : 'Create QR'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Default Copy & Privacy Notice Modal */}
      {showSettingsModal && (
        <Modal isOpen onClose={() => setShowSettingsModal(false)} title="Registration Copy & Privacy Notice">
          <form onSubmit={handleSaveSettings} className="ui-page-stack" style={{ fontSize: '0.85rem' }}>
            <div>
              <label className="form-label">Default Headline</label>
              <input
                type="text"
                className="form-control"
                value={settings.default_heading || ''}
                onChange={(e) => {
                  settingsDirtyRef.current = true;
                  setSettings((s) => ({ ...s, default_heading: e.target.value }));
                }}
              />
            </div>
            <div>
              <label className="form-label">Welcome Message</label>
              <input
                type="text"
                className="form-control"
                value={settings.default_welcome_message || ''}
                onChange={(e) => {
                  settingsDirtyRef.current = true;
                  setSettings((s) => ({ ...s, default_welcome_message: e.target.value }));
                }}
              />
            </div>
            <div>
              <label className="form-label">Privacy Notice</label>
              <textarea
                rows={3}
                className="form-control"
                value={settings.privacy_notice || ''}
                onChange={(e) => {
                  settingsDirtyRef.current = true;
                  setSettings((s) => ({ ...s, privacy_notice: e.target.value }));
                }}
              />
            </div>
            <div>
              <label className="form-label">Consent Notice Version</label>
              <input
                type="text"
                className="form-control"
                value={settings.privacy_notice_version || 'v1.0'}
                onChange={(e) => {
                  settingsDirtyRef.current = true;
                  setSettings((s) => ({ ...s, privacy_notice_version: e.target.value }));
                }}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" size="sm" variant="secondary" onClick={() => setShowSettingsModal(false)}>Cancel</Button>
              <Button type="submit" size="sm" variant="primary" disabled={savingSettings}>
                {savingSettings ? 'Saving...' : 'Save Settings'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* View QR Modal */}
      {viewQrAssets && (
        <Modal isOpen onClose={() => setViewQrAssets(null)} title={viewQrAssets.name || 'Registration QR'}>
          <div style={{ textAlign: 'center', padding: '0.5rem' }}>
            <img src={viewQrAssets.png_data_url} alt="Registration QR" style={{ width: '220px', height: '220px', border: '1px solid #E2E8F0', borderRadius: '12px', padding: '8px' }} />
            <div style={{ fontSize: '0.78rem', color: '#64748B', marginTop: '0.75rem', wordBreak: 'break-all' }}>{viewQrAssets.registration_url}</div>
          </div>
        </Modal>
      )}

      {/* Expiration Modal */}
      {expiryEditQr && (
        <Modal isOpen onClose={() => setExpiryEditQr(null)} title={`Expiration — ${expiryEditQr.name}`}>
          <form onSubmit={handleSaveExpiry} className="ui-page-stack" style={{ fontSize: '0.85rem' }}>
            <div>
              <label className="form-label">Expires At (Clear for permanent QR)</label>
              <input type="datetime-local" className="form-control" value={expiryValue} onChange={(e) => setExpiryValue(e.target.value)} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" size="sm" variant="secondary" onClick={() => setExpiryValue('')}>Make Permanent</Button>
              <Button type="submit" size="sm" variant="primary" disabled={busyId === expiryEditQr.id}>Save</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Confirm Rotate Modal */}
      {confirmRotateQr && (
        <Modal isOpen onClose={() => setConfirmRotateQr(null)} title="Rotate Registration QR Token?">
          <div className="ui-page-stack" style={{ fontSize: '0.85rem' }}>
            <p style={{ margin: 0, color: '#475569' }}>
              Rotating <strong>{confirmRotateQr.name}</strong> will immediately invalidate any printed QR cards using the previous link.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button size="sm" variant="secondary" onClick={() => setConfirmRotateQr(null)}>Cancel</Button>
              <Button size="sm" variant="danger" onClick={handleConfirmRotate}>Confirm Rotate</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default CustomerRegistrationQrSection;
