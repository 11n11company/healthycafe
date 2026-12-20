import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { TableScrollContainer } from '../common/PagePrimitives';
import { PublicDigitalMenuPage } from '../public/PublicDigitalMenuPage';
import { validateDigitalMenuSettings, formatMenuPrice } from '../../utils/digitalMenu';
import { validateQrOrderingSettingsPayload } from '../../utils/qrOrdering';
import {
  Copy,
  Download,
  Eye,
  FolderOpen,
  Palette,
  Power,
  Printer,
  QrCode,
  RotateCw,
  Save,
  Search,
  Settings,
  ShoppingBag,
  Star
} from 'lucide-react';

const TABS = [
  { id: 'items', label: 'Menu Items', icon: ShoppingBag },
  { id: 'categories', label: 'Categories', icon: FolderOpen },
  { id: 'qr_codes', label: 'Table QR Codes', icon: QrCode },
  { id: 'ordering', label: 'Ordering Settings', icon: Settings },
  { id: 'appearance', label: 'Appearance', icon: Palette }
];

export function DigitalMenuAdmin() {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('digital_menu:read');
  const canConfigure = hasPermission('digital_menu:configure');
  const canManageQr = hasPermission('digital_menu:manage_qr');
  const canReadOrdering = hasPermission('qr_ordering:read');
  const canConfigureOrdering = hasPermission('qr_ordering:configure');

  const [activeTab, setActiveTab] = useState('items');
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
  const [quickSaveState, setQuickSaveState] = useState({});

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

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [visibilityFilter, setVisibilityFilter] = useState('ALL');
  const [availabilityFilter, setAvailabilityFilter] = useState('ALL');

  const [newQr, setNewQr] = useState({
    qrType: 'TABLE_MENU',
    tableId: '',
    label: ''
  });
  const [creatingQr, setCreatingQr] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [confirmQrAction, setConfirmQrAction] = useState(null);

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState(null);

  const isDirtyRef = useRef(false);
  const [isDirty, setIsDirty] = useState(false);
  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  const loadData = useCallback(async ({ silent = false } = {}) => {
    if (!canRead) return;
    if (!silent) setLoading(true);
    setError('');
    try {
      const [catRes, qrRes, tblRes, ordSetRes] = await Promise.all([
        api.digitalMenu.getCatalog(),
        api.digitalMenu.listQrCodes(),
        api.tables?.list ? api.tables.list().catch(() => ({ data: [] })) : Promise.resolve({ data: [] }),
        canReadOrdering ? api.qrOrdering.getSettings().catch(() => null) : Promise.resolve(null)
      ]);
      const catPayload = catRes?.data || catRes;
      if (!silent || !isDirtyRef.current) {
        if (catPayload?.settings) setSettings(catPayload.settings);
        if (ordSetRes?.data) setOrderingSettings(ordSetRes.data);
        setCategories(catPayload?.categories || []);
        setProducts(catPayload?.products || []);
        setIsDirty(false);
      }
      setQrCodes((qrRes?.data || qrRes)?.items || []);
      const tblList = Array.isArray(tblRes?.data) ? tblRes.data : (tblRes?.data?.tables || []);
      setTables(tblList.filter((t) => t.is_active !== false && t.isActive !== false));
    } catch (err) {
      if (!silent) setError(err?.message || 'Failed to load digital menu configuration.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [canRead, canReadOrdering]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['menu', 'product', 'inventory', 'tables'],
      onEvent: () => {
        loadData({ silent: true });
      }
    });
  }, [loadData]);

  const filteredProducts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return products.filter((p) => {
      if (q) {
        const name = String(p.name || '').toLowerCase();
        const sku = String(p.sku || '').toLowerCase();
        if (!name.includes(q) && !sku.includes(q)) return false;
      }
      if (categoryFilter !== 'ALL' && p.category_id !== categoryFilter) return false;
      if (visibilityFilter === 'VISIBLE' && !p.is_visible) return false;
      if (visibilityFilter === 'HIDDEN' && p.is_visible) return false;
      const effectiveAvailable =
        p.effective_available !== undefined
          ? Boolean(p.effective_available)
          : !p.manual_sold_out && p.inventory_available !== false;
      if (availabilityFilter === 'AVAILABLE' && !effectiveAvailable) return false;
      if (availabilityFilter === 'SOLD_OUT' && effectiveAvailable) return false;
      return true;
    });
  }, [products, searchQuery, categoryFilter, visibilityFilter, availabilityFilter]);

  if (!canRead) {
    return <Alert type="danger">You do not have permission to view Digital Menu settings.</Alert>;
  }

  const updateProductField = (productId, key, value) => {
    setProducts((prev) => prev.map((p) => (p.id === productId ? { ...p, [key]: value } : p)));
    setIsDirty(true);
  };

  const updateCategoryField = (categoryId, key, value) => {
    setCategories((prev) => prev.map((c) => (c.id === categoryId ? { ...c, [key]: value } : c)));
    setIsDirty(true);
  };

  const handleQuickProductToggle = async (product, field, nextValue) => {
    if (!canConfigure) return;
    setQuickSaveState((prev) => ({ ...prev, [product.id]: 'saving' }));
    const nextProducts = products.map((p) => (p.id === product.id ? { ...p, [field]: nextValue } : p));
    setProducts(nextProducts);
    try {
      await api.digitalMenu.saveCatalog({
        categories: categories.map((c) => ({
          categoryId: c.id,
          isVisible: Boolean(c.is_visible),
          displayName: c.display_name || null,
          displayOrder: Number(c.display_order || 0)
        })),
        products: nextProducts.map((p) => ({
          productId: p.id,
          isVisible: Boolean(p.is_visible),
          publicDescription: p.public_description || null,
          displayOrder: Number(p.display_order || 0),
          isFeatured: Boolean(p.is_featured),
          manualSoldOut: Boolean(p.manual_sold_out)
        }))
      });
      setQuickSaveState((prev) => ({ ...prev, [product.id]: 'saved' }));
      setTimeout(() => {
        setQuickSaveState((prev) => {
          const copy = { ...prev };
          if (copy[product.id] === 'saved') delete copy[product.id];
          return copy;
        });
      }, 1800);
    } catch (err) {
      setProducts(products);
      setQuickSaveState((prev) => ({ ...prev, [product.id]: 'failed' }));
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update product availability.' });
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
      setIsDirty(false);
      setFeedback({ type: 'success', text: 'Menu categories and products published.' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to publish menu catalog.' });
    } finally {
      setSavingCatalog(false);
    }
  };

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
      setIsDirty(false);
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
      setIsDirty(false);
      setFeedback({ type: 'success', text: 'QR self-ordering settings saved.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to save QR self-ordering settings.' });
    } finally {
      setSavingOrderingSettings(false);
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
      setNewQr({ qrType: 'TABLE_MENU', tableId: '', label: '' });
      setFeedback({ type: 'success', text: 'Digital menu QR code created.' });
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to create QR code.' });
    } finally {
      setCreatingQr(false);
    }
  };

  const executeConfirmedQrAction = async () => {
    if (!confirmQrAction || !canManageQr) return;
    const { type, qr } = confirmQrAction;
    setConfirmQrAction(null);
    setBusyId(qr.id);
    try {
      if (type === 'toggle') {
        await api.digitalMenu.toggleQrStatus(qr.id, !qr.is_active);
        setFeedback({ type: 'success', text: `QR "${qr.label}" ${!qr.is_active ? 'activated' : 'deactivated'}.` });
      } else if (type === 'rotate') {
        await api.digitalMenu.rotateQr(qr.id);
        setFeedback({ type: 'success', text: `QR token rotated for "${qr.label}". Previous link is now invalid.` });
      }
      await loadData();
    } catch (err) {
      setFeedback({ type: 'danger', text: err?.message || 'Failed to update QR code.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleQrStatus = (qr) => {
    if (qr.is_active) {
      setConfirmQrAction({ type: 'toggle', qr });
    } else {
      if (!canManageQr) return;
      setBusyId(qr.id);
      api.digitalMenu
        .toggleQrStatus(qr.id, true)
        .then(() => {
          setFeedback({ type: 'success', text: `QR "${qr.label}" activated.` });
          return loadData();
        })
        .catch((err) => setFeedback({ type: 'danger', text: err?.message || 'Failed to activate QR.' }))
        .finally(() => setBusyId(null));
    }
  };

  const handleRotateQr = (qr) => {
    setConfirmQrAction({ type: 'rotate', qr });
  };

  const handleCopyQrLink = async (qr) => {
    const url = qr.public_url || `${window.location.origin}/menu/${qr.public_token}`;
    try {
      await navigator.clipboard.writeText(url);
      setFeedback({ type: 'success', text: `Copied link for "${qr.label}".` });
    } catch {
      setFeedback({ type: 'warning', text: url });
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
      const subtitle =
        assets.qr_type === 'TABLE_MENU'
          ? assets.table_name
            ? `${assets.table_name} (Table ${assets.table_number})`
            : `Table ${assets.table_number}`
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

  if (loading) {
    return (
      <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', fontSize: '0.85rem', color: '#64748B' }}>
        Loading Digital Menu...
      </div>
    );
  }

  return (
    <div className="ui-page-stack">
      <div className="ui-card" style={{ padding: '1.1rem 1.25rem', display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.85rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
          <div style={{ width: '40px', height: '40px', borderRadius: '10px', background: 'var(--color-primary-tint)', border: '1px solid var(--color-border)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <QrCode size={20} color="var(--color-primary)" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 700, color: '#0F172A' }}>Digital Menu</h2>
              <Badge variant={settings.digital_menu_enabled ? 'success' : 'secondary'}>
                {settings.digital_menu_enabled ? 'Live' : 'Hidden'}
              </Badge>
              {orderingSettings.qr_ordering_enabled && <Badge variant="success">Table Ordering On</Badge>}
            </div>
            <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.2rem' }}>
              Synced directly with your POS product catalog and pricing.
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <Button size="sm" variant="secondary" onClick={handleOpenPreview}>
            <Eye className="ui-icon" aria-hidden="true" />
            Preview Menu
          </Button>
          {canConfigure && (activeTab === 'items' || activeTab === 'categories') && (
            <Button size="sm" variant="primary" onClick={handleSaveCatalog} disabled={savingCatalog}>
              <Save className="ui-icon" aria-hidden="true" />
              {savingCatalog ? 'Publishing...' : 'Publish Menu Changes'}
            </Button>
          )}
        </div>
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

      {/* Tab 1: Menu Items */}
      {activeTab === 'items' && (
        <div className="ui-card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', marginBottom: '1rem' }}>
            <div style={{ position: 'relative', flex: '1 1 220px', maxWidth: '320px' }}>
              <Search size={14} color="#94A3B8" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }} />
              <input
                type="text"
                className="form-control"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search menu items..."
                style={{ paddingLeft: '30px' }}
              />
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
              <select className="form-control" style={{ width: 'auto' }} value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
                <option value="ALL">All Categories</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.display_name || c.name}</option>
                ))}
              </select>
              <select className="form-control" style={{ width: 'auto' }} value={visibilityFilter} onChange={(e) => setVisibilityFilter(e.target.value)}>
                <option value="ALL">All Visibility</option>
                <option value="VISIBLE">Visible on Menu</option>
                <option value="HIDDEN">Hidden</option>
              </select>
              <select className="form-control" style={{ width: 'auto' }} value={availabilityFilter} onChange={(e) => setAvailabilityFilter(e.target.value)}>
                <option value="ALL">All Stock</option>
                <option value="AVAILABLE">Available</option>
                <option value="SOLD_OUT">Sold Out</option>
              </select>
            </div>
          </div>

          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>POS Price</th>
                  <th>Stock</th>
                  <th>Menu Visible</th>
                  <th>Featured</th>
                  <th>Quick Availability</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {filteredProducts.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ textAlign: 'center', color: '#64748B', padding: '2rem' }}>
                      No products match your search or filters.
                    </td>
                  </tr>
                ) : (
                  filteredProducts.map((p) => {
                    const saveStatus = quickSaveState[p.id];
                    const invOk = p.inventory_available !== false;
                    return (
                      <tr key={p.id}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                            {p.image_url ? (
                              <img src={p.image_url} alt={p.name} loading="lazy" style={{ width: '36px', height: '36px', borderRadius: '8px', objectFit: 'cover', border: '1px solid #E2E8F0' }} />
                            ) : (
                              <div style={{ width: '36px', height: '36px', borderRadius: '8px', background: '#F1F5F9', border: '1px solid #E2E8F0', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.65rem', color: '#94A3B8' }}>
                                No Img
                              </div>
                            )}
                            <div>
                              <div style={{ fontWeight: 600 }}>{p.name}</div>
                              <div style={{ fontSize: '0.75rem', color: '#64748B' }}>{p.category_name || 'Uncategorized'}</div>
                            </div>
                          </div>
                        </td>
                        <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{formatMenuPrice(p.price)}</td>
                        <td>
                          <Badge variant={invOk ? 'success' : 'danger'}>{invOk ? 'In Stock' : 'Out of Stock'}</Badge>
                        </td>
                        <td>
                          <input
                            type="checkbox"
                            checked={Boolean(p.is_visible)}
                            disabled={!canConfigure}
                            onChange={(e) => handleQuickProductToggle(p, 'is_visible', e.target.checked)}
                          />
                        </td>
                        <td>
                          <button
                            type="button"
                            disabled={!canConfigure}
                            onClick={() => updateProductField(p.id, 'is_featured', !p.is_featured)}
                            style={{ background: 'none', border: 'none', cursor: 'pointer', color: p.is_featured ? '#F59E0B' : '#CBD5E1' }}
                            title="Featured item"
                          >
                            <Star size={16} fill="currentColor" />
                          </button>
                        </td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                            <Button
                              size="sm"
                              variant={p.manual_sold_out ? 'danger' : 'secondary'}
                              disabled={!canConfigure}
                              onClick={() => handleQuickProductToggle(p, 'manual_sold_out', !p.manual_sold_out)}
                            >
                              {p.manual_sold_out ? 'Sold Out' : 'Available'}
                            </Button>
                            {saveStatus === 'saving' && <span style={{ fontSize: '0.72rem', color: '#64748B' }}>Saving...</span>}
                            {saveStatus === 'saved' && <span style={{ fontSize: '0.72rem', color: '#065F46', fontWeight: 700 }}>Saved</span>}
                            {saveStatus === 'failed' && <span style={{ fontSize: '0.72rem', color: '#B91C1C', fontWeight: 700 }}>Failed</span>}
                          </div>
                        </td>
                        <td style={{ minWidth: '170px' }}>
                          <input
                            type="text"
                            className="form-control"
                            value={p.public_description || ''}
                            disabled={!canConfigure}
                            onChange={(e) => updateProductField(p.id, 'public_description', e.target.value)}
                            placeholder="Optional menu note..."
                          />
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* Tab 2: Categories */}
      {activeTab === 'categories' && (
        <div className="ui-card" style={{ padding: '1.25rem' }}>
          <TableScrollContainer>
            <table className="ui-table">
              <thead>
                <tr>
                  <th>POS Category</th>
                  <th>Menu Display Name</th>
                  <th>Sort Order</th>
                  <th>Visible on Menu</th>
                </tr>
              </thead>
              <tbody>
                {categories.map((c) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 600 }}>{c.name}</td>
                    <td>
                      <input type="text" className="form-control" value={c.display_name || ''} disabled={!canConfigure} onChange={(e) => updateCategoryField(c.id, 'display_name', e.target.value)} placeholder={c.name} />
                    </td>
                    <td>
                      <input type="number" className="form-control" style={{ width: '90px' }} value={c.display_order ?? 0} disabled={!canConfigure} onChange={(e) => updateCategoryField(c.id, 'display_order', e.target.value)} />
                    </td>
                    <td>
                      <input type="checkbox" checked={Boolean(c.is_visible)} disabled={!canConfigure} onChange={(e) => updateCategoryField(c.id, 'is_visible', e.target.checked)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* Tab 3: Table QR Codes */}
      {activeTab === 'qr_codes' && (
        <div className="ui-page-stack">
          {canManageQr && (
            <form onSubmit={handleCreateQr} className="ui-card" style={{ padding: '1.15rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem', alignItems: 'end' }}>
              <div>
                <label className="form-label">QR Type</label>
                <select className="form-control" value={newQr.qrType} onChange={(e) => setNewQr((prev) => ({ ...prev, qrType: e.target.value }))}>
                  <option value="TABLE_MENU">Permanent Table QR</option>
                  <option value="GENERAL_MENU">General Café Menu QR</option>
                </select>
              </div>
              {newQr.qrType === 'TABLE_MENU' ? (
                <div>
                  <label className="form-label">Table</label>
                  <select className="form-control" value={newQr.tableId} onChange={(e) => setNewQr((prev) => ({ ...prev, tableId: e.target.value }))} required>
                    <option value="">Select Table...</option>
                    {tables.map((t) => {
                      const num = t.tableNumber ?? t.table_number;
                      const name = t.name ? ` — ${t.name}` : '';
                      return <option key={t.id} value={t.id}>Table {num}{name}</option>;
                    })}
                  </select>
                </div>
              ) : (
                <div style={{ fontSize: '0.8rem', color: '#64748B', paddingBottom: '0.5rem' }}>
                  View-only menu QR (no table attached).
                </div>
              )}
              <div>
                <label className="form-label">QR Label</label>
                <input type="text" className="form-control" required value={newQr.label} onChange={(e) => setNewQr((prev) => ({ ...prev, label: e.target.value }))} placeholder="e.g. Table 1 Stand" />
              </div>
              <Button type="submit" size="sm" variant="primary" disabled={creatingQr}>
                {creatingQr ? 'Creating...' : 'Create QR Code'}
              </Button>
            </form>
          )}

          <div className="ui-card" style={{ padding: '1.25rem' }}>
            <TableScrollContainer>
              <table className="ui-table">
                <thead>
                  <tr>
                    <th>Label</th>
                    <th>Type / Table</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {qrCodes.length === 0 ? (
                    <tr>
                      <td colSpan={4} style={{ textAlign: 'center', color: '#64748B', padding: '2rem' }}>No QR codes created yet.</td>
                    </tr>
                  ) : (
                    qrCodes.map((qr) => (
                      <tr key={qr.id}>
                        <td style={{ fontWeight: 600 }}>{qr.label}</td>
                        <td>{qr.qr_type === 'TABLE_MENU' ? `Table ${qr.table_number ?? '—'}` : 'General Café Menu'}</td>
                        <td><Badge variant={qr.is_active ? 'success' : 'secondary'}>{qr.is_active ? 'Active' : 'Disabled'}</Badge></td>
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                            <Button size="sm" variant="secondary" onClick={() => handleCopyQrLink(qr)}><Copy className="ui-icon" /> Copy</Button>
                            <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleDownloadQr(qr, 'png')}><Download className="ui-icon" /> PNG</Button>
                            <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleDownloadQr(qr, 'svg')}><Download className="ui-icon" /> SVG</Button>
                            <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handlePrintCard(qr)}><Printer className="ui-icon" /> Print</Button>
                            {canManageQr && (
                              <>
                                <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleToggleQrStatus(qr)}><Power className="ui-icon" /> {qr.is_active ? 'Disable' : 'Enable'}</Button>
                                <Button size="sm" variant="secondary" disabled={busyId === qr.id} onClick={() => handleRotateQr(qr)}><RotateCw className="ui-icon" /> Rotate</Button>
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

      {/* Tab 4: Ordering Settings */}
      {activeTab === 'ordering' && (
        <form onSubmit={handleSaveOrderingSettings} className="ui-card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', paddingBottom: '0.85rem', borderBottom: '1px solid #E2E8F0', marginBottom: '1rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>Table QR Self-Ordering Settings</h3>
              <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.15rem' }}>Applies only to permanent Table QR codes. Staff approval is always enforced.</div>
            </div>
            {canConfigureOrdering && (
              <Button type="submit" size="sm" variant="primary" disabled={savingOrderingSettings}>
                <Save className="ui-icon" aria-hidden="true" />
                {savingOrderingSettings ? 'Saving...' : 'Save Ordering Settings'}
              </Button>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(orderingSettings.qr_ordering_enabled)} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, qr_ordering_enabled: e.target.checked })); setIsDirty(true); }} />
              <span>Enable Table QR Self-Ordering</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(orderingSettings.notification_sound_enabled)} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, notification_sound_enabled: e.target.checked })); setIsDirty(true); }} />
              <span>Cashier Notification Sound</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(orderingSettings.customer_tracking_enabled)} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, customer_tracking_enabled: e.target.checked })); setIsDirty(true); }} />
              <span>Customer Live Order Tracking</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(orderingSettings.special_instructions_enabled)} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, special_instructions_enabled: e.target.checked })); setIsDirty(true); }} />
              <span>Allow Special Instructions</span>
            </label>
            <div>
              <label className="form-label">Fulfillment Mode</label>
              <select className="form-control" value={orderingSettings.fulfillment_mode} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, fulfillment_mode: e.target.value })); setIsDirty(true); }}>
                <option value="CASHIER_ONLY">Cashier Only (No Kitchen Print)</option>
                <option value="CASHIER_KOT">Cashier + Kitchen KOT Print</option>
              </select>
            </div>
            <div>
              <label className="form-label">Pending Expiry (Mins)</label>
              <input type="number" min={1} max={120} className="form-control" value={orderingSettings.pending_expiry_minutes} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, pending_expiry_minutes: Number(e.target.value) })); setIsDirty(true); }} />
            </div>
            <div>
              <label className="form-label">Max Qty / Item</label>
              <input type="number" min={1} max={50} className="form-control" value={orderingSettings.max_qty_per_item} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, max_qty_per_item: Number(e.target.value) })); setIsDirty(true); }} />
            </div>
            <div>
              <label className="form-label">Max Pending / Table</label>
              <input type="number" min={1} max={20} className="form-control" value={orderingSettings.max_pending_orders_per_table} disabled={!canConfigureOrdering} onChange={(e) => { setOrderingSettings((s) => ({ ...s, max_pending_orders_per_table: Number(e.target.value) })); setIsDirty(true); }} />
            </div>
          </div>
        </form>
      )}

      {/* Tab 5: Appearance */}
      {activeTab === 'appearance' && (
        <form onSubmit={handleSaveSettings} className="ui-card" style={{ padding: '1.25rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', paddingBottom: '0.85rem', borderBottom: '1px solid #E2E8F0', marginBottom: '1rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 700 }}>Menu Appearance &amp; Visibility</h3>
              <div style={{ fontSize: '0.8rem', color: '#64748B', marginTop: '0.15rem' }}>Customize public menu branding and sold-out display behavior.</div>
            </div>
            {canConfigure && (
              <Button type="submit" size="sm" variant="primary" disabled={savingSettings}>
                <Save className="ui-icon" aria-hidden="true" />
                {savingSettings ? 'Saving...' : 'Save Appearance'}
              </Button>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.85rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(settings.digital_menu_enabled)} disabled={!canConfigure} onChange={(e) => { setSettings((s) => ({ ...s, digital_menu_enabled: e.target.checked })); setIsDirty(true); }} />
              <span>Enable Public Digital Menu</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.65rem 0.75rem', borderRadius: '8px', border: '1px solid #E2E8F0', background: '#F8FAFC', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}>
              <input type="checkbox" checked={Boolean(settings.show_sold_out_items)} disabled={!canConfigure} onChange={(e) => { setSettings((s) => ({ ...s, show_sold_out_items: e.target.checked })); setIsDirty(true); }} />
              <span>Show Sold-Out Items (Badged)</span>
            </label>
            <div>
              <label className="form-label">Menu Title</label>
              <input type="text" className="form-control" value={settings.menu_title} disabled={!canConfigure} onChange={(e) => { setSettings((s) => ({ ...s, menu_title: e.target.value })); setIsDirty(true); }} />
            </div>
            <div>
              <label className="form-label">Accent Color</label>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <input type="color" value={settings.accent_color || '#065F46'} disabled={!canConfigure} onChange={(e) => { setSettings((s) => ({ ...s, accent_color: e.target.value })); setIsDirty(true); }} style={{ width: '44px', height: '38px', border: '1px solid #CBD5E1', borderRadius: '8px', padding: '2px' }} />
                <input type="text" className="form-control" value={settings.accent_color || '#065F46'} disabled={!canConfigure} onChange={(e) => { setSettings((s) => ({ ...s, accent_color: e.target.value })); setIsDirty(true); }} />
              </div>
            </div>
            <div style={{ gridColumn: '1 / -1' }}>
              <label className="form-label">Welcome Message</label>
              <input type="text" className="form-control" value={settings.welcome_message || ''} disabled={!canConfigure} onChange={(e) => { setSettings((s) => ({ ...s, welcome_message: e.target.value })); setIsDirty(true); }} placeholder="Freshly brewed coffee & wholesome bowls" />
            </div>
          </div>
        </form>
      )}

      {confirmQrAction && (
        <Modal isOpen onClose={() => setConfirmQrAction(null)} title={confirmQrAction.type === 'rotate' ? 'Rotate Permanent QR Code?' : 'Disable Permanent QR Code?'}>
          <div className="ui-page-stack" style={{ fontSize: '0.85rem' }}>
            <p style={{ margin: 0, color: '#475569' }}>
              {confirmQrAction.type === 'rotate'
                ? `Rotating "${confirmQrAction.qr.label}" will immediately invalidate any printed QR cards using the old code.`
                : `Disabling "${confirmQrAction.qr.label}" will stop customers from scanning this QR code until re-enabled.`}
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

      {previewOpen && previewData && (
        <Modal isOpen onClose={() => setPreviewOpen(false)} title="Public Digital Menu Preview" size="lg">
          <div style={{ maxHeight: '75vh', overflowY: 'auto', borderRadius: '12px', border: '1px solid #E2E8F0' }}>
            <PublicDigitalMenuPage previewData={previewData} />
          </div>
        </Modal>
      )}
    </div>
  );
}

export default DigitalMenuAdmin;
