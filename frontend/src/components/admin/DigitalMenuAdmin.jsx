import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { PageHeader, TableScrollContainer } from '../common/PagePrimitives';
import { PublicDigitalMenuPage } from '../public/PublicDigitalMenuPage';
import { validateDigitalMenuSettings, formatMenuPrice } from '../../utils/digitalMenu';
import { validateQrOrderingSettingsPayload } from '../../utils/qrOrdering';
import { QrCode, Eye, Save, Copy, Download, Printer, RotateCw, Power, RefreshCw } from 'lucide-react';

export function DigitalMenuAdmin() {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('digital_menu:read');
  const canConfigure = hasPermission('digital_menu:configure');
  const canManageQr = hasPermission('digital_menu:manage_qr');
  const canReadOrdering = hasPermission('qr_ordering:read');
  const canConfigureOrdering = hasPermission('qr_ordering:configure');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [settings, setSettings] = useState({
    digital_menu_enabled: false,
    menu_title: 'Our Menu',
    welcome_message: '',
    accent_color: '#065F46',
    show_sold_out_items: true,
    menu_revision: 1
  });
  const [categories, setCategories] = useState([]);
  const [products, setProducts] = useState([]);
  const [qrCodes, setQrCodes] = useState([]);
  const [tables, setTables] = useState([]);

  const [savingSettings, setSavingSettings] = useState(false);
  const [savingCatalog, setSavingCatalog] = useState(false);
  const [savingOrderingSettings, setSavingOrderingSettings] = useState(false);
  const [orderingSettings, setOrderingSettings] = useState({
    qr_ordering_enabled: false,
    fulfillment_mode: 'CASHIER_ONLY',
    require_staff_approval: true,
    notification_sound_enabled: true,
    customer_tracking_enabled: true,
    special_instructions_enabled: true,
    max_qty_per_item: 10,
    max_distinct_items_per_order: 20,
    max_total_units_per_order: 40,
    max_pending_orders_per_table: 5,
    pending_expiry_minutes: 15
  });

  const [newQr, setNewQr] = useState({
    qrType: 'GENERAL_MENU',
    tableId: '',
    label: ''
  });
  const [creatingQr, setCreatingQr] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState(null);

  const loadData = useCallback(async () => {
    if (!canRead) return;
    setLoading(true);
    setError('');
    try {
      const [catRes, qrRes, tblRes, ordSetRes] = await Promise.all([
        api.digitalMenu.getCatalog(),
        api.digitalMenu.listQrCodes(),
        api.tables?.list ? api.tables.list().catch(() => ({ data: [] })) : Promise.resolve({ data: [] }),
        canReadOrdering ? api.qrOrdering.getSettings().catch(() => null) : Promise.resolve(null)
      ]);
      const catPayload = catRes?.data || catRes;
      if (catPayload?.settings) setSettings(catPayload.settings);
      if (ordSetRes?.data) setOrderingSettings(ordSetRes.data);
      setCategories(catPayload?.categories || []);
      setProducts(catPayload?.products || []);
      setQrCodes((qrRes?.data || qrRes)?.items || []);
      const tblList = Array.isArray(tblRes?.data) ? tblRes.data : (tblRes?.data?.tables || []);
      setTables(tblList.filter((t) => t.is_active !== false && t.isActive !== false));
    } catch (err) {
      setError(err?.message || 'Failed to load digital menu configuration.');
    } finally {
      setLoading(false);
    }
  }, [canRead]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  if (!canRead) {
    return <Alert type="danger">You do not have permission to view Digital Menu settings.</Alert>;
  }

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    if (!canConfigure) return;
    const check = validateDigitalMenuSettings(settings);
    if (!check.valid) {
      setFeedback({ type: 'danger', text: check.errors[0] });
      return;
    }
    setSavingSettings(true);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.digitalMenu.updateSettings({
        digitalMenuEnabled: Boolean(settings.digital_menu_enabled),
        menuTitle: settings.menu_title.trim(),
        welcomeMessage: settings.welcome_message.trim(),
        accentColor: settings.accent_color.trim(),
        showSoldOutItems: Boolean(settings.show_sold_out_items)
      });
      setSettings(res?.data || res);
      setFeedback({ type: 'success', text: 'Digital menu settings saved and published.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save digital menu settings.' });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveOrderingSettings = async (e) => {
    e.preventDefault();
    if (!canConfigureOrdering) return;
    const errMsg = validateQrOrderingSettingsPayload(orderingSettings);
    if (errMsg) {
      setFeedback({ type: 'danger', text: errMsg });
      return;
    }
    setSavingOrderingSettings(true);
    setFeedback({ type: '', text: '' });
    try {
      const res = await api.qrOrdering.updateSettings(orderingSettings);
      if (res?.data) setOrderingSettings(res.data);
      setFeedback({ type: 'success', text: 'QR self-ordering settings saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save QR self-ordering settings.' });
    } finally {
      setSavingOrderingSettings(false);
    }
  };

  const handleSaveCatalog = async () => {
    if (!canConfigure) return;
    setSavingCatalog(true);
    setFeedback({ type: '', text: '' });
    try {
      await api.digitalMenu.saveCatalog({
        categories: categories.map((c) => ({
          categoryId: c.id,
          isVisible: Boolean(c.is_visible),
          displayName: c.display_name || null,
          displayOrder: Number(c.display_order || 0)
        })),
        products: products.map((p) => ({
          productId: p.id,
          isVisible: Boolean(p.is_visible),
          publicDescription: p.public_description || null,
          displayOrder: Number(p.display_order || 0),
          isFeatured: Boolean(p.is_featured),
          manualSoldOut: Boolean(p.manual_sold_out)
        }))
      });
      setFeedback({ type: 'success', text: 'Menu categories and products published.' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to publish menu catalog.' });
    } finally {
      setSavingCatalog(false);
    }
  };

  const handleOpenPreview = async () => {
    try {
      const res = await api.digitalMenu.getPreview();
      setPreviewData(res?.data || res);
      setPreviewOpen(true);
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to load menu preview.' });
    }
  };

  const handleCreateQr = async (e) => {
    e.preventDefault();
    if (!canManageQr) return;
    setCreatingQr(true);
    setFeedback({ type: '', text: '' });
    try {
      await api.digitalMenu.createQr({
        qrType: newQr.qrType,
        tableId: newQr.qrType === 'TABLE_MENU' ? newQr.tableId : null,
        label: newQr.label.trim()
      });
      setNewQr({ qrType: 'GENERAL_MENU', tableId: '', label: '' });
      setFeedback({ type: 'success', text: 'Digital menu QR code created.' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to create QR code.' });
    } finally {
      setCreatingQr(false);
    }
  };

  const handleToggleQrStatus = async (qr) => {
    if (!canManageQr) return;
    setBusyId(qr.id);
    try {
      await api.digitalMenu.toggleQrStatus(qr.id, !qr.is_active);
      setFeedback({ type: 'success', text: `QR "${qr.label}" ${!qr.is_active ? 'activated' : 'deactivated'}.` });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update QR status.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRotateQr = async (qr) => {
    if (!canManageQr) return;
    setBusyId(qr.id);
    try {
      await api.digitalMenu.rotateQr(qr.id);
      setFeedback({ type: 'success', text: `QR token rotated for "${qr.label}". Previous link is now invalid.` });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to rotate QR token.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleDownloadQr = async (qr, format) => {
    setBusyId(qr.id);
    try {
      const res = await api.digitalMenu.downloadQr(qr.id);
      const assets = res?.data || res;
      const a = document.createElement('a');
      const slug = qr.label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      if (format === 'svg') {
        a.href = URL.createObjectURL(new Blob([assets.svg], { type: 'image/svg+xml' }));
        a.download = `healthycafe-menu-qr-${slug}.svg`;
      } else {
        a.href = assets.png_data_url;
        a.download = `healthycafe-menu-qr-${slug}.png`;
      }
      a.click();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to download QR image.' });
    } finally {
      setBusyId(null);
    }
  };

  const handlePrintCard = async (qr) => {
    setBusyId(qr.id);
    try {
      const res = await api.digitalMenu.downloadQr(qr.id);
      const assets = res?.data || res;
      const win = window.open('', '_blank', 'width=600,height=780');
      if (!win) {
        setFeedback({ type: 'warning', text: 'Pop-up blocked. Please allow pop-ups to print QR card.' });
        return;
      }
      const subtitle = assets.qr_type === 'TABLE_MENU'
        ? (assets.table_name ? `${assets.table_name} (Table ${assets.table_number})` : `Table ${assets.table_number}`)
        : 'Café Digital Menu';
      win.document.write(`<!DOCTYPE html><html><head><title>Menu QR - ${assets.label}</title></head>
        <body style="font-family:system-ui,sans-serif;text-align:center;padding:40px;color:#0F172A;">
          <div style="font-size:14px;font-weight:700;letter-spacing:1px;color:#065F46;text-transform:uppercase;">${assets.company_name}</div>
          <h1 style="margin:12px 0 6px;font-size:26px;">${subtitle}</h1>
          <p style="margin:0 auto 24px;color:#475569;font-size:15px;">Scan to view our menu</p>
          <img src="${assets.png_data_url}" alt="Digital Menu QR" style="width:300px;height:300px;border:1px solid #E2E8F0;padding:12px;border-radius:12px;" />
          <div style="margin-top:24px;font-size:11px;color:#94A3B8;">Powered by 11n11 company</div>
        </body></html>`);
      win.document.close();
      win.focus();
      win.print();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to prepare printable QR card.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyUrl = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback({ type: 'success', text: 'Menu URL copied to clipboard.' });
    } catch {
      setFeedback({ type: 'info', text: `Menu URL: ${url}` });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <PageHeader
        title="Digital Menu & Table QRs"
        subtitle="Configure public QR menu visibility, branding, and reusable table or general café menu QR codes."
        actions={
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <Button variant="secondary" onClick={handleOpenPreview}>
              <Eye size={15} style={{ marginRight: '6px' }} /> Preview Menu
            </Button>
            <Button variant="secondary" onClick={loadData} disabled={loading}>
              <RefreshCw size={15} style={{ marginRight: '6px' }} /> Refresh
            </Button>
          </div>
        }
      />

      {error && <Alert type="danger">{error}</Alert>}
      {feedback.text && <Alert type={feedback.type}>{feedback.text}</Alert>}

      {/* Settings Card */}
      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Public Digital Menu Settings</h3>
            <Badge variant={settings.digital_menu_enabled ? 'success' : 'secondary'}>
              {settings.digital_menu_enabled ? 'Enabled' : 'Disabled'}
            </Badge>
            <Badge variant="info">Rev {settings.menu_revision || 1}</Badge>
          </div>
        </div>

        <form onSubmit={handleSaveSettings} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
            <input
              type="checkbox"
              disabled={!canConfigure}
              checked={Boolean(settings.digital_menu_enabled)}
              onChange={(e) => setSettings((s) => ({ ...s, digital_menu_enabled: e.target.checked }))}
            />
            Enable Public Digital Menu
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <input
              type="checkbox"
              disabled={!canConfigure}
              checked={Boolean(settings.show_sold_out_items)}
              onChange={(e) => setSettings((s) => ({ ...s, show_sold_out_items: e.target.checked }))}
            />
            Show Sold-Out Items (Badged)
          </label>

          <div>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Menu Title</label>
            <input
              type="text"
              disabled={!canConfigure}
              value={settings.menu_title || ''}
              onChange={(e) => setSettings((s) => ({ ...s, menu_title: e.target.value }))}
              style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Accent Color</label>
            <input
              type="color"
              disabled={!canConfigure}
              value={settings.accent_color || '#065F46'}
              onChange={(e) => setSettings((s) => ({ ...s, accent_color: e.target.value }))}
              style={{ width: '70px', height: '34px', padding: '2px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            />
          </div>

          <div style={{ gridColumn: '1 / -1' }}>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Welcome Message</label>
            <input
              type="text"
              disabled={!canConfigure}
              value={settings.welcome_message || ''}
              onChange={(e) => setSettings((s) => ({ ...s, welcome_message: e.target.value }))}
              style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            />
          </div>

          {canConfigure && (
            <div style={{ gridColumn: '1 / -1' }}>
              <Button type="submit" variant="primary" disabled={savingSettings}>
                <Save size={14} style={{ marginRight: '6px' }} /> Save & Publish Settings
              </Button>
            </div>
          )}
        </form>
      </div>

      {/* QR Self-Ordering Settings Card (Feature 12) */}
      {canReadOrdering && (
        <div className="ui-card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Table QR Self-Ordering Settings</h3>
              <Badge variant={orderingSettings.qr_ordering_enabled ? 'success' : 'secondary'}>
                {orderingSettings.qr_ordering_enabled ? 'Ordering Enabled' : 'Disabled'}
              </Badge>
              <Badge variant="info">{orderingSettings.fulfillment_mode}</Badge>
            </div>
          </div>
          <p style={{ margin: '0 0 0.85rem', fontSize: '0.82rem', color: '#475569' }}>
            Applies only to Table Menu QR codes. All customer submissions require staff acceptance before entering table billing.
          </p>
          <form onSubmit={handleSaveOrderingSettings} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.85rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
              <input
                type="checkbox"
                disabled={!canConfigureOrdering}
                checked={Boolean(orderingSettings.qr_ordering_enabled)}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, qr_ordering_enabled: e.target.checked }))}
              />
              Enable Table QR Self-Ordering
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="checkbox"
                disabled={!canConfigureOrdering}
                checked={Boolean(orderingSettings.notification_sound_enabled)}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, notification_sound_enabled: e.target.checked }))}
              />
              Cashier Notification Sound
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="checkbox"
                disabled={!canConfigureOrdering}
                checked={Boolean(orderingSettings.customer_tracking_enabled)}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, customer_tracking_enabled: e.target.checked }))}
              />
              Customer Live Order Tracking
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="checkbox"
                disabled={!canConfigureOrdering}
                checked={Boolean(orderingSettings.special_instructions_enabled)}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, special_instructions_enabled: e.target.checked }))}
              />
              Allow Special Instructions
            </label>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Fulfillment Mode</label>
              <select
                disabled={!canConfigureOrdering}
                value={orderingSettings.fulfillment_mode}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, fulfillment_mode: e.target.value }))}
                style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
              >
                <option value="CASHIER_ONLY">Cashier Only (No Kitchen Printer)</option>
                <option value="CASHIER_KOT">Cashier + KOT Dispatch</option>
              </select>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Pending Expiry (mins)</label>
              <input
                type="number"
                min={1}
                max={120}
                disabled={!canConfigureOrdering}
                value={orderingSettings.pending_expiry_minutes}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, pending_expiry_minutes: Number(e.target.value) }))}
                style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Max Pending / Table</label>
              <input
                type="number"
                min={1}
                max={20}
                disabled={!canConfigureOrdering}
                value={orderingSettings.max_pending_orders_per_table}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, max_pending_orders_per_table: Number(e.target.value) }))}
                style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '4px' }}>Max Qty / Item</label>
              <input
                type="number"
                min={1}
                max={50}
                disabled={!canConfigureOrdering}
                value={orderingSettings.max_qty_per_item}
                onChange={(e) => setOrderingSettings((s) => ({ ...s, max_qty_per_item: Number(e.target.value) }))}
                style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
              />
            </div>

            {canConfigureOrdering && (
              <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                <Button type="submit" variant="primary" disabled={savingOrderingSettings}>
                  <Save size={15} style={{ marginRight: '6px' }} /> Save Self-Ordering
                </Button>
              </div>
            )}
          </form>
        </div>
      )}

      {/* Category & Product Visibility */}
      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
          <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Category & Product Visibility</h3>
          {canConfigure && (
            <Button variant="primary" size="sm" onClick={handleSaveCatalog} disabled={savingCatalog}>
              <Save size={14} style={{ marginRight: '6px' }} /> Publish Catalog Changes
            </Button>
          )}
        </div>

        <h4 style={{ margin: '0.5rem 0', fontSize: '0.9rem', color: '#475569' }}>Categories</h4>
        <TableScrollContainer>
          <table className="ui-table" style={{ width: '100%', fontSize: '0.82rem', marginBottom: '1rem' }}>
            <thead>
              <tr>
                <th>Category</th>
                <th>POS Active</th>
                <th>Visible on Menu</th>
                <th>Order</th>
              </tr>
            </thead>
            <tbody>
              {categories.map((cat) => (
                <tr key={cat.id}>
                  <td>{cat.name}</td>
                  <td><Badge variant={cat.pos_active ? 'success' : 'secondary'}>{cat.pos_active ? 'Active' : 'Inactive'}</Badge></td>
                  <td>
                    <input
                      type="checkbox"
                      disabled={!canConfigure}
                      checked={Boolean(cat.is_visible)}
                      onChange={(e) => setCategories((list) => list.map((x) => x.id === cat.id ? { ...x, is_visible: e.target.checked } : x))}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      disabled={!canConfigure}
                      value={cat.display_order}
                      onChange={(e) => setCategories((list) => list.map((x) => x.id === cat.id ? { ...x, display_order: e.target.value } : x))}
                      style={{ width: '70px', padding: '4px 6px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollContainer>

        <h4 style={{ margin: '0.5rem 0', fontSize: '0.9rem', color: '#475569' }}>Products (Authoritative POS Prices)</h4>
        <TableScrollContainer>
          <table className="ui-table" style={{ width: '100%', fontSize: '0.82rem' }}>
            <thead>
              <tr>
                <th>Product</th>
                <th>POS Price</th>
                <th>Visible</th>
                <th>Featured</th>
                <th>Sold Out</th>
                <th>Public Description</th>
                <th>Order</th>
              </tr>
            </thead>
            <tbody>
              {products.map((prod) => (
                <tr key={prod.id}>
                  <td>
                    <div><strong>{prod.name}</strong></div>
                    {!prod.pos_active && <Badge variant="danger">POS Inactive</Badge>}
                  </td>
                  <td>{formatMenuPrice(prod.display_price)}</td>
                  <td>
                    <input
                      type="checkbox"
                      disabled={!canConfigure}
                      checked={Boolean(prod.is_visible)}
                      onChange={(e) => setProducts((list) => list.map((x) => x.id === prod.id ? { ...x, is_visible: e.target.checked } : x))}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      disabled={!canConfigure}
                      checked={Boolean(prod.is_featured)}
                      onChange={(e) => setProducts((list) => list.map((x) => x.id === prod.id ? { ...x, is_featured: e.target.checked } : x))}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      disabled={!canConfigure}
                      checked={Boolean(prod.manual_sold_out)}
                      onChange={(e) => setProducts((list) => list.map((x) => x.id === prod.id ? { ...x, manual_sold_out: e.target.checked } : x))}
                    />
                  </td>
                  <td>
                    <input
                      type="text"
                      disabled={!canConfigure}
                      placeholder={prod.pos_description || 'Customer description'}
                      value={prod.public_description || ''}
                      onChange={(e) => setProducts((list) => list.map((x) => x.id === prod.id ? { ...x, public_description: e.target.value } : x))}
                      style={{ width: '180px', padding: '4px 6px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      disabled={!canConfigure}
                      value={prod.display_order}
                      onChange={(e) => setProducts((list) => list.map((x) => x.id === prod.id ? { ...x, display_order: e.target.value } : x))}
                      style={{ width: '65px', padding: '4px 6px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* QR Code Management */}
      <div className="ui-card" style={{ padding: '1.25rem' }}>
        <h3 style={{ margin: '0 0 0.85rem', fontSize: '1.05rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <QrCode size={18} /> Menu QR Codes (General & Table-Specific)
        </h3>

        {canManageQr && (
          <form onSubmit={handleCreateQr} style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1rem' }}>
            <select
              value={newQr.qrType}
              onChange={(e) => setNewQr((q) => ({ ...q, qrType: e.target.value, tableId: '' }))}
              style={{ padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
            >
              <option value="GENERAL_MENU">General Café Menu QR</option>
              <option value="TABLE_MENU">Table-Specific Menu QR</option>
            </select>

            {newQr.qrType === 'TABLE_MENU' && (
              <select
                value={newQr.tableId}
                onChange={(e) => setNewQr((q) => ({ ...q, tableId: e.target.value }))}
                style={{ padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
              >
                <option value="">Select Table...</option>
                {tables.map((t) => {
                  const tblNum = t.tableNumber ?? t.table_number;
                  return (
                    <option key={t.id} value={t.id}>
                      {t.name ? `${t.name} (Table ${tblNum})` : `Table ${tblNum}`}
                    </option>
                  );
                })}
              </select>
            )}

            <input
              type="text"
              placeholder="QR Label (e.g. Table 1 Stand)"
              value={newQr.label}
              onChange={(e) => setNewQr((q) => ({ ...q, label: e.target.value }))}
              style={{ padding: '6px 10px', borderRadius: '6px', border: '1px solid #CBD5E1', minWidth: '200px' }}
            />

            <Button type="submit" variant="primary" size="sm" disabled={creatingQr || !newQr.label.trim() || (newQr.qrType === 'TABLE_MENU' && !newQr.tableId)}>
              Create QR
            </Button>
          </form>
        )}

        <TableScrollContainer>
          <table className="ui-table" style={{ width: '100%', fontSize: '0.82rem' }}>
            <thead>
              <tr>
                <th>Label</th>
                <th>Type / Table</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {qrCodes.map((qr) => (
                <tr key={qr.id}>
                  <td><strong>{qr.label}</strong></td>
                  <td>
                    {qr.qr_type === 'TABLE_MENU'
                      ? (qr.table_name ? `${qr.table_name} (Table ${qr.table_number})` : `Table ${qr.table_number}`)
                      : 'General Café Menu'}
                  </td>
                  <td><Badge variant={qr.is_active ? 'success' : 'secondary'}>{qr.is_active ? 'Active' : 'Inactive'}</Badge></td>
                  <td>
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                      <Button size="sm" variant="secondary" onClick={() => handleCopyUrl(qr.menu_url)}><Copy size={12} /></Button>
                      <Button size="sm" variant="secondary" onClick={() => handleDownloadQr(qr, 'png')} disabled={busyId === qr.id}><Download size={12} /> PNG</Button>
                      <Button size="sm" variant="secondary" onClick={() => handleDownloadQr(qr, 'svg')} disabled={busyId === qr.id}>SVG</Button>
                      <Button size="sm" variant="secondary" onClick={() => handlePrintCard(qr)} disabled={busyId === qr.id}><Printer size={12} /></Button>
                      {canManageQr && (
                        <>
                          <Button size="sm" variant="secondary" onClick={() => handleRotateQr(qr)} disabled={busyId === qr.id}><RotateCw size={12} /> Rotate</Button>
                          <Button size="sm" variant="secondary" onClick={() => handleToggleQrStatus(qr)} disabled={busyId === qr.id}>
                            <Power size={12} /> {qr.is_active ? 'Disable' : 'Enable'}
                          </Button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* Admin Menu Preview Modal */}
      {previewOpen && previewData && (
        <Modal isOpen={previewOpen} onClose={() => setPreviewOpen(false)} title="Public Digital Menu Preview" maxWidth="540px">
          <PublicDigitalMenuPage previewData={previewData} />
        </Modal>
      )}
    </div>
  );
}
