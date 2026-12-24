import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { PageHeader, SearchBar, TableScrollContainer, EmptyState } from '../common/PagePrimitives';
import { CheckCircle2, Circle, Sparkles, Plus, Pencil, Trash2, ArrowRight, Calculator, Power, RefreshCw } from 'lucide-react';

const UOM_DIMENSIONS = ['WEIGHT', 'VOLUME', 'QUANTITY', 'PACKAGING', 'KITCHEN', 'CUSTOM'];
const ITEM_TYPES = [
  { value: 'RAW_MATERIAL', label: 'Raw Material' },
  { value: 'INGREDIENT', label: 'Ingredient' },
  { value: 'PACKAGING', label: 'Packaging' },
  { value: 'PACKAGED_GOOD', label: 'Ready-to-Sell Product' },
  { value: 'INTERMEDIATE', label: 'Prepared Intermediate' }
];

export function InventorySetupAndMasters({ initialSection = 'setup', onNavigateTab = null }) {
  const { hasPermission } = useAuth();
  const canEdit = hasPermission('inventory:adjust');

  const [section, setSection] = useState(initialSection);
  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });

  const [setupStatus, setSetupStatus] = useState(null);
  const [uoms, setUoms] = useState([]);
  const [categories, setCategories] = useState([]);
  const [locations, setLocations] = useState([]);
  const [items, setItems] = useState([]);

  // Filters
  const [itemSearch, setItemSearch] = useState('');
  const [itemCatFilter, setItemCatFilter] = useState('');
  const [uomDimFilter, setUomDimFilter] = useState('');

  // Modals / Forms
  const [showCatModal, setShowCatModal] = useState(false);
  const [editingCat, setEditingCat] = useState(null);
  const [catForm, setCatForm] = useState({ name: '', code: '', description: '', parentId: '' });

  const [showUomModal, setShowUomModal] = useState(false);
  const [editingUom, setEditingUom] = useState(null);
  const [uomForm, setUomForm] = useState({ name: '', code: '', symbol: '', dimension: 'WEIGHT', baseUnitId: '', conversionFactor: '1' });

  const [showItemModal, setShowItemModal] = useState(false);
  const [editingItem, setEditingItem] = useState(null);
  const [itemForm, setItemForm] = useState({
    sku: '', name: '', categoryId: '', itemType: 'INGREDIENT',
    uomId: '', purchaseUomId: '', recipeUomId: '', defaultLocationId: '',
    currentCost: '0.00', minimumStock: '0', reorderLevel: '0', reorderQuantity: '0',
    trackExpiry: false, allowNegativeStock: false, description: ''
  });

  // Conversions Drawer / Modal
  const [convItem, setConvItem] = useState(null);
  const [conversions, setConversions] = useState([]);
  const [convLoading, setConvLoading] = useState(false);
  const [convForm, setConvForm] = useState({
    fromUomId: '', toUomId: '', toConversionId: '', conversionFactor: '', label: '',
    isPurchaseDefault: false, isRecipeDefault: false
  });
  const [convPreviewQty, setConvPreviewQty] = useState('1');
  const [convPreviewResult, setConvPreviewResult] = useState(null);

  const [saving, setSaving] = useState(false);
  const hasLoadedRef = useRef(false);
  const reqSeqRef = useRef(0);
  const loadAllRef = useRef(null);

  const loadAll = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++reqSeqRef.current;
    const isInit = !hasLoadedRef.current;
    if (!silent && isInit) setLoading(true);
    if (!silent) setError('');
    try {
      const [setupRes, uomRes, catRes, locRes, itemRes] = await Promise.all([
        api.inventory.getSetupStatus(),
        api.inventory.listUoms(),
        api.inventory.listCategories(),
        api.inventory.listLocations(),
        api.inventory.listItems({ limit: 100 })
      ]);
      if (reqId !== reqSeqRef.current) return;
      hasLoadedRef.current = true;
      setSetupStatus(setupRes?.data || null);
      setUoms(Array.isArray(uomRes?.data) ? uomRes.data : []);
      setCategories(Array.isArray(catRes?.data) ? catRes.data : []);
      setLocations(Array.isArray(locRes?.data) ? locRes.data : []);
      setItems(Array.isArray(itemRes?.data?.items) ? itemRes.data.items : []);
    } catch (err) {
      if (reqId !== reqSeqRef.current) return;
      if (!silent || isInit) setError(err?.message || 'Failed to load inventory configuration.');
    } finally {
      if (reqId === reqSeqRef.current) setLoading(false);
    }
  }, []);

  loadAllRef.current = loadAll;

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['inventory'],
      onEvent: () => {
        loadAllRef.current?.({ silent: true });
      }
    });
  }, []);

  const showToast = (type, text) => setFeedback({ type, text });

  const handleSeedUoms = async () => {
    setSaving(true);
    try {
      await api.inventory.seedStarterUoms();
      await loadAll({ silent: true });
      showToast('success', 'Starter measurement units imported.');
    } catch (err) {
      showToast('danger', err.message || 'Failed to import starter units.');
    } finally {
      setSaving(false);
    }
  };

  const handleSeedCategories = async () => {
    setSaving(true);
    try {
      await api.inventory.seedStarterCategories();
      await loadAll({ silent: true });
      showToast('success', 'Starter ingredient categories imported.');
    } catch (err) {
      showToast('danger', err.message || 'Failed to import starter categories.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleTracking = async (enabled) => {
    setSaving(true);
    try {
      await api.inventory.activateTracking(enabled);
      await loadAll({ silent: true });
      showToast('success', enabled ? 'Automatic inventory tracking activated.' : 'Inventory tracking paused.');
    } catch (err) {
      showToast('danger', err.message || 'Could not update inventory tracking status.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveCategory = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = {
        name: catForm.name.trim(),
        code: catForm.code.trim(),
        description: catForm.description.trim() || null,
        parentId: catForm.parentId || null
      };
      if (editingCat) {
        await api.inventory.updateCategory(editingCat.id, payload);
        showToast('success', 'Ingredient category updated.');
      } else {
        await api.inventory.createCategory(payload);
        showToast('success', 'Ingredient category created.');
      }
      setShowCatModal(false);
      await loadAll({ silent: true });
    } catch (err) {
      showToast('danger', err.message || 'Failed to save category.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleCategoryActive = async (cat) => {
    try {
      await api.inventory.updateCategory(cat.id, { isActive: !cat.is_active });
      await loadAll({ silent: true });
    } catch (err) {
      showToast('danger', err.message || 'Failed to update category status.');
    }
  };

  const handleDeleteCategory = async (cat) => {
    try {
      await api.inventory.deleteCategory(cat.id);
      await loadAll({ silent: true });
      showToast('success', `Deleted category "${cat.name}".`);
    } catch (err) {
      showToast('danger', err.message || 'Failed to delete category.');
    }
  };

  const handleSaveUom = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = {
        name: uomForm.name.trim(),
        code: uomForm.code.trim(),
        symbol: uomForm.symbol.trim() || uomForm.code.trim(),
        dimension: uomForm.dimension,
        baseUnitId: uomForm.baseUnitId || null,
        conversionFactor: uomForm.conversionFactor || '1'
      };
      if (editingUom) {
        await api.inventory.updateUom(editingUom.id, payload);
        showToast('success', 'Measurement unit updated.');
      } else {
        await api.inventory.createUom(payload);
        showToast('success', 'Measurement unit created.');
      }
      setShowUomModal(false);
      await loadAll({ silent: true });
    } catch (err) {
      showToast('danger', err.message || 'Failed to save measurement unit.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleUomActive = async (u) => {
    try {
      await api.inventory.updateUom(u.id, { isActive: !u.is_active });
      await loadAll({ silent: true });
    } catch (err) {
      showToast('danger', err.message || 'Failed to update unit status.');
    }
  };

  const handleDeleteUom = async (u) => {
    try {
      await api.inventory.deleteUom(u.id);
      await loadAll({ silent: true });
      showToast('success', `Deleted unit "${u.name}".`);
    } catch (err) {
      showToast('danger', err.message || 'Failed to delete unit.');
    }
  };

  const handleSaveItem = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = {
        sku: itemForm.sku.trim(),
        name: itemForm.name.trim(),
        categoryId: itemForm.categoryId || null,
        itemType: itemForm.itemType,
        uomId: itemForm.uomId,
        purchaseUomId: itemForm.purchaseUomId || null,
        recipeUomId: itemForm.recipeUomId || null,
        defaultLocationId: itemForm.defaultLocationId || null,
        currentCost: itemForm.currentCost || '0',
        minimumStock: itemForm.minimumStock || '0',
        reorderLevel: itemForm.reorderLevel || '0',
        reorderQuantity: itemForm.reorderQuantity || '0',
        trackExpiry: Boolean(itemForm.trackExpiry),
        allowNegativeStock: Boolean(itemForm.allowNegativeStock),
        description: itemForm.description.trim() || null
      };
      if (editingItem) {
        await api.inventory.updateItem(editingItem.id, payload);
        showToast('success', 'Ingredient updated.');
      } else {
        await api.inventory.createItem(payload);
        showToast('success', 'Ingredient created.');
      }
      setShowItemModal(false);
      await loadAll({ silent: true });
    } catch (err) {
      showToast('danger', err.message || 'Failed to save ingredient.');
    } finally {
      setSaving(false);
    }
  };

  const openConversionsModal = async (item) => {
    setConvItem(item);
    setConvLoading(true);
    setConvPreviewResult(null);
    setConvForm({
      fromUomId: '', toUomId: item.uom_id || '', toConversionId: '',
      conversionFactor: '', label: '', isPurchaseDefault: false, isRecipeDefault: false
    });
    try {
      const res = await api.inventory.listConversions(item.id);
      setConversions(Array.isArray(res?.data) ? res.data : []);
    } catch (err) {
      showToast('danger', err.message || 'Failed to load conversions.');
    } finally {
      setConvLoading(false);
    }
  };

  const handleCreateConversion = async (e) => {
    e.preventDefault();
    if (!convItem) return;
    setSaving(true);
    try {
      await api.inventory.createConversion(convItem.id, {
        fromUomId: convForm.fromUomId,
        toUomId: convForm.toConversionId ? null : convForm.toUomId,
        toConversionId: convForm.toConversionId || null,
        conversionFactor: convForm.conversionFactor,
        label: convForm.label.trim() || null,
        isPurchaseDefault: convForm.isPurchaseDefault,
        isRecipeDefault: convForm.isRecipeDefault
      });
      const res = await api.inventory.listConversions(convItem.id);
      setConversions(Array.isArray(res?.data) ? res.data : []);
      setConvForm({
        fromUomId: '', toUomId: convItem.uom_id || '', toConversionId: '',
        conversionFactor: '', label: '', isPurchaseDefault: false, isRecipeDefault: false
      });
      await loadAll({ silent: true });
      showToast('success', 'Ingredient conversion saved.');
    } catch (err) {
      showToast('danger', err.message || 'Failed to save conversion.');
    } finally {
      setSaving(false);
    }
  };

  const handlePreviewConversion = async (conversionId) => {
    if (!convItem) return;
    try {
      const res = await api.inventory.previewConversion(convItem.id, {
        quantity: convPreviewQty || 1,
        conversionId
      });
      setConvPreviewResult(res?.data || null);
    } catch (err) {
      showToast('danger', err.message || 'Preview failed.');
    }
  };

  const handleDeleteConversion = async (conversionId) => {
    if (!convItem) return;
    try {
      await api.inventory.deleteConversion(conversionId);
      const res = await api.inventory.listConversions(convItem.id);
      setConversions(Array.isArray(res?.data) ? res.data : []);
      await loadAll({ silent: true });
    } catch (err) {
      showToast('danger', err.message || 'Failed to delete conversion.');
    }
  };

  const filteredItems = items.filter((it) => {
    if (itemCatFilter && it.category_id !== itemCatFilter) return false;
    if (itemSearch.trim()) {
      const q = itemSearch.trim().toLowerCase();
      return (it.name || '').toLowerCase().includes(q) || (it.sku || '').toLowerCase().includes(q);
    }
    return true;
  });

  const filteredUoms = uoms.filter((u) => !uomDimFilter || u.dimension === uomDimFilter);

  const stepTargetMap = {
    measurement_units: () => setSection('units'),
    ingredient_categories: () => setSection('categories'),
    stock_locations: () => onNavigateTab?.('inventory'),
    ingredients: () => setSection('items'),
    packaging_conversions: () => setSection('items'),
    suppliers: () => onNavigateTab?.('inv_suppliers'),
    opening_stock: () => onNavigateTab?.('inv_purchases'),
    product_recipes: () => onNavigateTab?.('inv_recipes'),
    low_stock_levels: () => setSection('items')
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <PageHeader
        title={
          section === 'setup' ? 'Inventory Setup Wizard' :
          section === 'categories' ? 'Ingredient Categories' :
          section === 'units' ? 'Measurement Units' :
          'Ingredients & Conversions'
        }
        subtitle="Configure dynamic measurement units, ingredient categories, master items, and nested packaging conversions."
        actions={
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <Button size="sm" variant={section === 'setup' ? 'primary' : 'secondary'} onClick={() => setSection('setup')}>
              Setup Wizard
            </Button>
            <Button size="sm" variant={section === 'categories' ? 'primary' : 'secondary'} onClick={() => setSection('categories')}>
              Categories ({categories.length})
            </Button>
            <Button size="sm" variant={section === 'units' ? 'primary' : 'secondary'} onClick={() => setSection('units')}>
              Units ({uoms.length})
            </Button>
            <Button size="sm" variant={section === 'items' ? 'primary' : 'secondary'} onClick={() => setSection('items')}>
              Ingredients ({items.length})
            </Button>
          </div>
        }
      />

      {feedback.text && (
        <Alert type={feedback.type || 'info'} onClose={() => setFeedback({ type: '', text: '' })}>
          {feedback.text}
        </Alert>
      )}
      {error && <Alert type="danger">{error}</Alert>}

      {loading ? (
        <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
          Loading inventory setup &amp; masters...
        </div>
      ) : (
        <>
          {/* 1. SETUP WIZARD */}
          {section === 'setup' && setupStatus && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div className="ui-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', background: 'linear-gradient(135deg, #F0FDF4 0%, #FFFFFF 100%)', border: '1px solid #BBF7D0' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <span style={{ fontSize: '1.1rem', fontWeight: 800, color: '#0A3D29' }}>
                      Setup Progress: {setupStatus.completedSteps} / {setupStatus.totalSteps} ({setupStatus.progressPercent}%)
                    </span>
                    <Badge variant={setupStatus.inventoryTrackingEnabled ? 'success' : 'neutral'}>
                      {setupStatus.inventoryTrackingEnabled ? 'TRACKING ACTIVE' : 'TRACKING DISABLED'}
                    </Badge>
                  </div>
                  <div style={{ fontSize: '0.84rem', color: '#475569', marginTop: '0.25rem' }}>
                    POS billing continues uninterrupted while setup is incomplete. Enable automatic tracking when ready.
                  </div>
                  <div style={{ width: '280px', maxWidth: '100%', height: '8px', background: '#E2E8F0', borderRadius: '999px', marginTop: '0.55rem', overflow: 'hidden' }}>
                    <div style={{ width: `${setupStatus.progressPercent}%`, height: '100%', background: '#0F6D45', borderRadius: '999px' }} />
                  </div>
                </div>
                {canEdit && (
                  <Button
                    variant={setupStatus.inventoryTrackingEnabled ? 'secondary' : 'primary'}
                    disabled={saving || (!setupStatus.inventoryTrackingEnabled && !setupStatus.readyToActivate)}
                    onClick={() => handleToggleTracking(!setupStatus.inventoryTrackingEnabled)}
                  >
                    <Power className="ui-icon" aria-hidden="true" />
                    {setupStatus.inventoryTrackingEnabled ? 'Pause Inventory Tracking' : 'Activate Inventory Tracking'}
                  </Button>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.75rem' }}>
                {setupStatus.steps.map((st) => (
                  <div key={st.key} className="ui-card" style={{ marginBottom: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem' }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.6rem' }}>
                      {st.completed ? (
                        <CheckCircle2 size={20} color="#0F6D45" style={{ flexShrink: 0, marginTop: '2px' }} />
                      ) : (
                        <Circle size={20} color="#94A3B8" style={{ flexShrink: 0, marginTop: '2px' }} />
                      )}
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '0.9rem' }}>
                          {st.step}. {st.title}
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--color-text-muted)' }}>
                          {st.count} configured {st.requiredForActivation ? '· Required' : '· Optional'}
                        </div>
                      </div>
                    </div>
                    {stepTargetMap[st.key] && (
                      <Button size="sm" variant="secondary" onClick={stepTargetMap[st.key]}>
                        Open <ArrowRight size={13} />
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 2. INGREDIENT CATEGORIES */}
          {section === 'categories' && (
            <div className="ui-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '1rem' }}>
                <div style={{ fontWeight: 700 }}>Ingredient Categories &amp; Subcategories</div>
                {canEdit && (
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <Button size="sm" variant="secondary" disabled={saving} onClick={handleSeedCategories}>
                      <Sparkles className="ui-icon" aria-hidden="true" /> Import Starter Categories
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        setEditingCat(null);
                        setCatForm({ name: '', code: '', description: '', parentId: '' });
                        setShowCatModal(true);
                      }}
                    >
                      <Plus className="ui-icon" aria-hidden="true" /> Add Category
                    </Button>
                  </div>
                )}
              </div>

              {categories.length === 0 ? (
                <EmptyState
                  title="No ingredient categories yet"
                  description="Create your own categories or import optional starter categories."
                />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Code</th>
                        <th>Parent Category</th>
                        <th>Status</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {categories.map((c) => (
                        <tr key={c.id}>
                          <td>
                            <div style={{ fontWeight: 600 }}>{c.name}</div>
                            {c.description && <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>{c.description}</div>}
                          </td>
                          <td className="mono">{c.code}</td>
                          <td>{c.parent_name || '—'}</td>
                          <td>
                            <Badge variant={c.is_active ? 'success' : 'danger'}>
                              {c.is_active ? 'Active' : 'Inactive'}
                            </Badge>
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            {canEdit && (
                              <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    setEditingCat(c);
                                    setCatForm({ name: c.name, code: c.code, description: c.description || '', parentId: c.parent_id || '' });
                                    setShowCatModal(true);
                                  }}
                                >
                                  <Pencil size={13} />
                                </Button>
                                <Button size="sm" variant="ghost" onClick={() => handleToggleCategoryActive(c)}>
                                  {c.is_active ? 'Deactivate' : 'Activate'}
                                </Button>
                                <Button size="sm" variant="danger" onClick={() => handleDeleteCategory(c)}>
                                  <Trash2 size={13} />
                                </Button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}
            </div>
          )}

          {/* 3. MEASUREMENT UNITS */}
          {section === 'units' && (
            <div className="ui-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '1rem' }}>
                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700 }}>Measurement Units</span>
                  <select className="form-control" value={uomDimFilter} onChange={(e) => setUomDimFilter(e.target.value)} style={{ width: 'auto' }}>
                    <option value="">All Dimensions</option>
                    {UOM_DIMENSIONS.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </div>
                {canEdit && (
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <Button size="sm" variant="secondary" disabled={saving} onClick={handleSeedUoms}>
                      <Sparkles className="ui-icon" aria-hidden="true" /> Import Starter Units
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        setEditingUom(null);
                        setUomForm({ name: '', code: '', symbol: '', dimension: 'WEIGHT', baseUnitId: '', conversionFactor: '1' });
                        setShowUomModal(true);
                      }}
                    >
                      <Plus className="ui-icon" aria-hidden="true" /> Add Unit
                    </Button>
                  </div>
                )}
              </div>

              {filteredUoms.length === 0 ? (
                <EmptyState title="No measurement units found" description="Create custom units or import starter weight, volume, packaging, and kitchen units." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Code / Symbol</th>
                        <th>Dimension</th>
                        <th>Base Factor</th>
                        <th>Status</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredUoms.map((u) => (
                        <tr key={u.id}>
                          <td style={{ fontWeight: 600 }}>{u.name}</td>
                          <td className="mono">{u.code} ({u.symbol || u.code})</td>
                          <td><Badge variant="neutral">{u.dimension || 'CUSTOM'}</Badge></td>
                          <td className="mono">{Number(u.conversion_factor || 1)}</td>
                          <td><Badge variant={u.is_active ? 'success' : 'danger'}>{u.is_active ? 'Active' : 'Inactive'}</Badge></td>
                          <td style={{ textAlign: 'right' }}>
                            {canEdit && (
                              <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    setEditingUom(u);
                                    setUomForm({
                                      name: u.name, code: u.code, symbol: u.symbol || u.code,
                                      dimension: u.dimension || 'CUSTOM', baseUnitId: u.base_unit_id || '',
                                      conversionFactor: String(u.conversion_factor || '1')
                                    });
                                    setShowUomModal(true);
                                  }}
                                >
                                  <Pencil size={13} />
                                </Button>
                                <Button size="sm" variant="ghost" onClick={() => handleToggleUomActive(u)}>
                                  {u.is_active ? 'Deactivate' : 'Activate'}
                                </Button>
                                <Button size="sm" variant="danger" onClick={() => handleDeleteUom(u)}>
                                  <Trash2 size={13} />
                                </Button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}
            </div>
          )}

          {/* 4. INGREDIENT MASTER & CONVERSIONS */}
          {section === 'items' && (
            <div className="ui-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', marginBottom: '1rem' }}>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <SearchBar value={itemSearch} onChange={setItemSearch} placeholder="Search ingredient or SKU..." />
                  <select className="form-control" value={itemCatFilter} onChange={(e) => setItemCatFilter(e.target.value)} style={{ width: 'auto' }}>
                    <option value="">All Categories</option>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                {canEdit && (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setEditingItem(null);
                      setItemForm({
                        sku: '', name: '', categoryId: '', itemType: 'INGREDIENT',
                        uomId: uoms[0]?.id || '', purchaseUomId: '', recipeUomId: '',
                        defaultLocationId: locations[0]?.id || '', currentCost: '0.00',
                        minimumStock: '0', reorderLevel: '0', reorderQuantity: '0',
                        trackExpiry: false, allowNegativeStock: false, description: ''
                      });
                      setShowItemModal(true);
                    }}
                  >
                    <Plus className="ui-icon" aria-hidden="true" /> Add Ingredient
                  </Button>
                )}
              </div>

              {filteredItems.length === 0 ? (
                <EmptyState title="No ingredients found" description="Create ingredients with base, purchase, and recipe units." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Ingredient</th>
                        <th>Category</th>
                        <th>Base / Purchase / Recipe UOM</th>
                        <th>On Hand</th>
                        <th>Min / Reorder</th>
                        <th>Cost</th>
                        <th>Status</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredItems.map((it) => (
                        <tr key={it.id}>
                          <td>
                            <div style={{ fontWeight: 600 }}>{it.name}</div>
                            <div className="mono" style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                              {it.sku} · {it.item_type}
                            </div>
                          </td>
                          <td>{it.category_name || '—'}</td>
                          <td className="mono" style={{ fontSize: '0.8rem' }}>
                            {it.uom_code} / {it.purchase_uom_code || it.uom_code} / {it.recipe_uom_code || it.uom_code}
                          </td>
                          <td className="mono" style={{ fontWeight: 600 }}>
                            {Number(it.total_on_hand || 0).toFixed(2)} {it.uom_code}
                          </td>
                          <td className="mono" style={{ fontSize: '0.8rem' }}>
                            {Number(it.minimum_stock || 0)} / {Number(it.reorder_level || 0)}
                          </td>
                          <td>₹{Number(it.current_cost || 0).toFixed(2)}</td>
                          <td>
                            <Badge variant={it.is_active ? 'success' : 'danger'}>
                              {it.is_active ? 'Active' : 'Inactive'}
                            </Badge>
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                              <Button size="sm" variant="secondary" onClick={() => openConversionsModal(it)}>
                                <Calculator size={13} /> Conversions
                              </Button>
                              {canEdit && (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    setEditingItem(it);
                                    setItemForm({
                                      sku: it.sku, name: it.name, categoryId: it.category_id || '',
                                      itemType: it.item_type, uomId: it.uom_id,
                                      purchaseUomId: it.purchase_uom_id || '', recipeUomId: it.recipe_uom_id || '',
                                      defaultLocationId: it.default_location_id || '',
                                      currentCost: String(it.current_cost || '0'),
                                      minimumStock: String(it.minimum_stock || '0'),
                                      reorderLevel: String(it.reorder_level || '0'),
                                      reorderQuantity: String(it.reorder_quantity || '0'),
                                      trackExpiry: Boolean(it.track_expiry),
                                      allowNegativeStock: Boolean(it.allow_negative_stock),
                                      description: it.description || ''
                                    });
                                    setShowItemModal(true);
                                  }}
                                >
                                  <Pencil size={13} />
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}
            </div>
          )}
        </>
      )}

      {/* Category Modal */}
      {showCatModal && (
        <Modal isOpen={showCatModal} onClose={() => setShowCatModal(false)} title={editingCat ? 'Edit Category' : 'Add Ingredient Category'}>
          <form onSubmit={handleSaveCategory} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div>
              <label className="form-label">Name *</label>
              <input className="form-control" value={catForm.name} onChange={(e) => setCatForm({ ...catForm, name: e.target.value })} required />
            </div>
            <div>
              <label className="form-label">Code *</label>
              <input className="form-control" value={catForm.code} onChange={(e) => setCatForm({ ...catForm, code: e.target.value })} disabled={Boolean(editingCat)} required />
            </div>
            <div>
              <label className="form-label">Parent Category (Optional)</label>
              <select className="form-control" value={catForm.parentId} onChange={(e) => setCatForm({ ...catForm, parentId: e.target.value })}>
                <option value="">None (Top-Level)</option>
                {categories.filter((c) => !editingCat || c.id !== editingCat.id).map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="form-label">Description</label>
              <input className="form-control" value={catForm.description} onChange={(e) => setCatForm({ ...catForm, description: e.target.value })} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowCatModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Save'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* UOM Modal */}
      {showUomModal && (
        <Modal isOpen={showUomModal} onClose={() => setShowUomModal(false)} title={editingUom ? 'Edit Measurement Unit' : 'Add Measurement Unit'}>
          <form onSubmit={handleSaveUom} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div>
              <label className="form-label">Unit Name *</label>
              <input className="form-control" value={uomForm.name} onChange={(e) => setUomForm({ ...uomForm, name: e.target.value })} required />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div>
                <label className="form-label">Code *</label>
                <input className="form-control" value={uomForm.code} onChange={(e) => setUomForm({ ...uomForm, code: e.target.value })} disabled={Boolean(editingUom)} required />
              </div>
              <div>
                <label className="form-label">Symbol</label>
                <input className="form-control" value={uomForm.symbol} onChange={(e) => setUomForm({ ...uomForm, symbol: e.target.value })} />
              </div>
            </div>
            <div>
              <label className="form-label">Dimension</label>
              <select className="form-control" value={uomForm.dimension} onChange={(e) => setUomForm({ ...uomForm, dimension: e.target.value })}>
                {UOM_DIMENSIONS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div>
                <label className="form-label">Base Unit (Optional)</label>
                <select className="form-control" value={uomForm.baseUnitId} onChange={(e) => setUomForm({ ...uomForm, baseUnitId: e.target.value })}>
                  <option value="">None (Root Unit)</option>
                  {uoms.filter((u) => !editingUom || u.id !== editingUom.id).map((u) => (
                    <option key={u.id} value={u.id}>{u.name} ({u.code})</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="form-label">Factor to Base</label>
                <input type="number" step="0.000001" min="0.000001" className="form-control" value={uomForm.conversionFactor} onChange={(e) => setUomForm({ ...uomForm, conversionFactor: e.target.value })} />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowUomModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Save'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Ingredient Modal */}
      {showItemModal && (
        <Modal isOpen={showItemModal} onClose={() => setShowItemModal(false)} maxWidth="720px" title={editingItem ? `Edit Ingredient — ${editingItem.name}` : 'Add Ingredient'}>
          <form onSubmit={handleSaveItem} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.65rem' }}>
              <div>
                <label className="form-label">Ingredient Name *</label>
                <input className="form-control" value={itemForm.name} onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })} required />
              </div>
              <div>
                <label className="form-label">Ingredient Code (SKU) *</label>
                <input className="form-control" value={itemForm.sku} onChange={(e) => setItemForm({ ...itemForm, sku: e.target.value })} disabled={Boolean(editingItem)} required />
              </div>
              <div>
                <label className="form-label">Category</label>
                <select className="form-control" value={itemForm.categoryId} onChange={(e) => setItemForm({ ...itemForm, categoryId: e.target.value })}>
                  <option value="">Uncategorized</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <label className="form-label">Item Type *</label>
                <select className="form-control" value={itemForm.itemType} onChange={(e) => setItemForm({ ...itemForm, itemType: e.target.value })} disabled={Boolean(editingItem)}>
                  {ITEM_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                </select>
              </div>
              <div>
                <label className="form-label">Base Measurement Unit *</label>
                <select className="form-control" value={itemForm.uomId} onChange={(e) => setItemForm({ ...itemForm, uomId: e.target.value })} disabled={Boolean(editingItem)} required>
                  <option value="">Select unit...</option>
                  {uoms.filter((u) => u.is_active).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                </select>
              </div>
              <div>
                <label className="form-label">Purchase Unit</label>
                <select className="form-control" value={itemForm.purchaseUomId} onChange={(e) => setItemForm({ ...itemForm, purchaseUomId: e.target.value })}>
                  <option value="">Same as Base Unit</option>
                  {uoms.filter((u) => u.is_active).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                </select>
              </div>
              <div>
                <label className="form-label">Recipe Unit</label>
                <select className="form-control" value={itemForm.recipeUomId} onChange={(e) => setItemForm({ ...itemForm, recipeUomId: e.target.value })}>
                  <option value="">Same as Base Unit</option>
                  {uoms.filter((u) => u.is_active).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                </select>
              </div>
              <div>
                <label className="form-label">Default Stock Location</label>
                <select className="form-control" value={itemForm.defaultLocationId} onChange={(e) => setItemForm({ ...itemForm, defaultLocationId: e.target.value })}>
                  <option value="">Default Store</option>
                  {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </div>
              <div>
                <label className="form-label">Purchase Cost (₹)</label>
                <input type="number" step="0.01" min="0" className="form-control" value={itemForm.currentCost} onChange={(e) => setItemForm({ ...itemForm, currentCost: e.target.value })} />
              </div>
              <div>
                <label className="form-label">Minimum Stock Threshold</label>
                <input type="number" step="0.01" min="0" className="form-control" value={itemForm.minimumStock} onChange={(e) => setItemForm({ ...itemForm, minimumStock: e.target.value })} />
              </div>
              <div>
                <label className="form-label">Reorder Threshold</label>
                <input type="number" step="0.01" min="0" className="form-control" value={itemForm.reorderLevel} onChange={(e) => setItemForm({ ...itemForm, reorderLevel: e.target.value })} />
              </div>
              <div>
                <label className="form-label">Reorder Quantity</label>
                <input type="number" step="0.01" min="0" className="form-control" value={itemForm.reorderQuantity} onChange={(e) => setItemForm({ ...itemForm, reorderQuantity: e.target.value })} />
              </div>
            </div>
            <div style={{ display: 'flex', gap: '1.25rem', flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.85rem' }}>
                <input type="checkbox" checked={itemForm.trackExpiry} onChange={(e) => setItemForm({ ...itemForm, trackExpiry: e.target.checked })} />
                Track Expiry Dates
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.85rem' }}>
                <input type="checkbox" checked={itemForm.allowNegativeStock} onChange={(e) => setItemForm({ ...itemForm, allowNegativeStock: e.target.checked })} />
                Allow Negative Stock
              </label>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowItemModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Save Ingredient'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Ingredient-Specific Conversions Modal */}
      {convItem && (
        <Modal isOpen={Boolean(convItem)} onClose={() => setConvItem(null)} maxWidth="780px" title={`Unit Conversions — ${convItem.name} (Base: ${convItem.uom_code})`}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {convLoading ? (
              <div style={{ padding: '1rem', textAlign: 'center' }}>Loading conversions...</div>
            ) : (
              <>
                {conversions.length === 0 ? (
                  <div style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)' }}>
                    No ingredient-specific conversions configured yet. Add package or kitchen conversions (e.g., 1 Small Packet = 500 ml, 1 Crate = 20 Small Packets).
                  </div>
                ) : (
                  <TableScrollContainer>
                    <table className="ui-table">
                      <thead>
                        <tr>
                          <th>From Unit / Package</th>
                          <th>Equals</th>
                          <th>Target</th>
                          <th>Resolved Base</th>
                          <th style={{ textAlign: 'right' }}>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {conversions.map((c) => (
                          <tr key={c.id}>
                            <td>
                              <strong>{c.label || c.from_uom_name}</strong>{' '}
                              <span className="mono" style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>({c.from_uom_code})</span>
                            </td>
                            <td className="mono">{Number(c.conversion_factor)}</td>
                            <td>{c.to_conversion_label || `${c.to_uom_name} (${c.to_uom_code})`}</td>
                            <td className="mono">
                              {c.resolved_base_factor ? `${Number(c.resolved_base_factor)} ${c.base_uom_code}` : '—'}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                                <Button size="sm" variant="secondary" onClick={() => handlePreviewConversion(c.id)}>Preview</Button>
                                {canEdit && (
                                  <Button size="sm" variant="danger" onClick={() => handleDeleteConversion(c.id)}>
                                    <Trash2 size={13} />
                                  </Button>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableScrollContainer>
                )}

                {convPreviewResult && (
                  <Alert type="info">
                    Preview: <strong>{Number(convPreviewResult.inputQuantity)}</strong> ({convPreviewResult.label || 'unit'}) = <strong>{Number(convPreviewResult.baseQuantity)} {convPreviewResult.baseUomCode}</strong>
                  </Alert>
                )}

                {canEdit && (
                  <form onSubmit={handleCreateConversion} style={{ borderTop: '1px solid #E2E8F0', paddingTop: '0.85rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                    <div style={{ fontWeight: 700, fontSize: '0.9rem' }}>Add Conversion Rule</div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.5rem' }}>
                      <div>
                        <label className="form-label">From Unit *</label>
                        <select className="form-control" value={convForm.fromUomId} onChange={(e) => setConvForm({ ...convForm, fromUomId: e.target.value })} required>
                          <option value="">Select unit...</option>
                          {uoms.filter((u) => u.is_active).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="form-label">Package Label</label>
                        <input className="form-control" placeholder="e.g. Small Packet" value={convForm.label} onChange={(e) => setConvForm({ ...convForm, label: e.target.value })} />
                      </div>
                      <div>
                        <label className="form-label">Quantity Factor *</label>
                        <input type="number" step="0.000001" min="0.000001" className="form-control" value={convForm.conversionFactor} onChange={(e) => setConvForm({ ...convForm, conversionFactor: e.target.value })} required />
                      </div>
                      <div>
                        <label className="form-label">Target Conversion (Nested)</label>
                        <select className="form-control" value={convForm.toConversionId} onChange={(e) => setConvForm({ ...convForm, toConversionId: e.target.value })}>
                          <option value="">Direct to UOM below</option>
                          {conversions.filter((c) => c.is_active).map((c) => (
                            <option key={c.id} value={c.id}>{c.label || c.from_uom_name} ({c.from_uom_code})</option>
                          ))}
                        </select>
                      </div>
                      {!convForm.toConversionId && (
                        <div>
                          <label className="form-label">Target Unit *</label>
                          <select className="form-control" value={convForm.toUomId} onChange={(e) => setConvForm({ ...convForm, toUomId: e.target.value })} required>
                            {uoms.filter((u) => u.is_active).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                          </select>
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                      <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Add Conversion'}</Button>
                    </div>
                  </form>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
