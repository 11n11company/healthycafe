import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { TableScrollContainer } from '../common/PagePrimitives';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';

export function ProductRecipeManager({ initialProductId = null } = {}) {
  const [dashboard, setDashboard] = useState(null);
  const [locations, setLocations] = useState([]);
  const [categories, setCategories] = useState([]);
  const [items, setItems] = useState([]);
  const [uoms, setUoms] = useState([]);
  const [selectedLocation, setSelectedLocation] = useState('');
  const [search, setSearch] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  // Selected Product Recipe Editor state
  const [editingProduct, setEditingProduct] = useState(null);
  const [costingDetail, setCostingDetail] = useState(null);
  const [versions, setVersions] = useState([]);
  const [previewOrderType, setPreviewOrderType] = useState('DINE_IN');
  const [editorForm, setEditorForm] = useState({
    recipeName: '',
    prepTimeMinutes: '5',
    servingSizeLabel: '1 Serving',
    instructions: '',
    isBatchRecipe: false,
    batchOutputQuantity: '1',
    batchOutputUomId: '',
    servingsPerBatch: '1',
    yieldLossPercent: '0',
    preparedInventoryItemId: '',
    components: [{ inventoryItemId: '', quantity: '1', uomId: '', componentRole: 'INGREDIENT', orderTypeScope: 'ALL', variantName: '', notes: '' }],
    modifiers: []
  });

  const loadDashboard = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [dashRes, locRes, catRes, itemRes, uomRes] = await Promise.all([
        api.inventory.getRecipeDashboard({
          ...(selectedLocation ? { locationId: selectedLocation } : {}),
          ...(search ? { search } : {}),
          ...(categoryId ? { categoryId } : {})
        }),
        api.inventory.listLocations().catch(() => ({ data: [] })),
        api.categories.list().catch(() => ({ data: [] })),
        api.inventory.listItems({ limit: 100 }).catch(() => ({ data: [] })),
        api.inventory.listUoms().catch(() => ({ data: [] }))
      ]);
      setDashboard(dashRes?.data || null);
      setLocations(locRes?.data || []);
      setCategories(catRes?.data || []);
      setItems(itemRes?.data || []);
      setUoms(uomRes?.data || []);
    } catch (err) {
      setError(err.message || 'Failed to load recipe dashboard');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [selectedLocation, search, categoryId]);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['inventory'],
      onEvent: () => {
        loadDashboard({ silent: true });
      }
    });
  }, [loadDashboard]);

  const openEditor = useCallback(async (productId, orderType = previewOrderType) => {
    setError(null);
    try {
      const [costRes, verRes] = await Promise.all([
        api.inventory.getRecipeCosting(productId, {
          orderType,
          ...(selectedLocation ? { locationId: selectedLocation } : {})
        }),
        api.inventory.listRecipeVersions(productId)
      ]);
      const data = costRes?.data;
      setCostingDetail(data);
      setVersions(verRes?.data || []);
      setEditingProduct(data.product);

      const rec = data.recipe;
      if (rec) {
        setEditorForm({
          recipeName: rec.recipe_name || `${data.product.name} SOP`,
          prepTimeMinutes: String(rec.prep_time_minutes || 0),
          servingSizeLabel: rec.serving_size_label || '1 Serving',
          instructions: rec.instructions || '',
          isBatchRecipe: Boolean(rec.is_batch_recipe),
          batchOutputQuantity: String(rec.batch_output_quantity || rec.yield_quantity || '1'),
          batchOutputUomId: rec.batch_output_uom_id || '',
          servingsPerBatch: String(rec.servings_per_batch || rec.yield_quantity || '1'),
          yieldLossPercent: String(rec.yield_loss_percent || '0'),
          preparedInventoryItemId: rec.prepared_inventory_item_id || '',
          components: (data.components || []).length > 0
            ? data.components.map((c) => ({
                inventoryItemId: c.inventory_item_id,
                quantity: String(Number(c.quantity)),
                uomId: c.uom_id,
                componentRole: c.component_role || 'INGREDIENT',
                orderTypeScope: c.order_type_scope || 'ALL',
                variantName: c.variant_name || '',
                notes: c.notes || ''
              }))
            : [{ inventoryItemId: items[0]?.id || '', quantity: '1', uomId: items[0]?.uom_id || '', componentRole: 'INGREDIENT', orderTypeScope: 'ALL', variantName: '', notes: '' }],
          modifiers: (data.modifiers || []).map((m) => ({
            modifierName: m.modifier_name,
            modifierAction: m.modifier_action,
            inventoryItemId: m.inventory_item_id,
            quantity: String(Number(m.quantity)),
            uomId: m.uom_id,
            priceDelta: String(m.price_delta || '0')
          }))
        });
      } else {
        setEditorForm({
          recipeName: `${data.product.name} SOP`,
          prepTimeMinutes: '5',
          servingSizeLabel: '1 Serving',
          instructions: '',
          isBatchRecipe: false,
          batchOutputQuantity: '1',
          batchOutputUomId: '',
          servingsPerBatch: '1',
          yieldLossPercent: '0',
          preparedInventoryItemId: '',
          components: [{ inventoryItemId: items[0]?.id || '', quantity: '1', uomId: items[0]?.uom_id || '', componentRole: 'INGREDIENT', orderTypeScope: 'ALL', variantName: '', notes: '' }],
          modifiers: []
        });
      }
    } catch (err) {
      setError(err.message || 'Failed to load product recipe');
    }
  }, [items, previewOrderType, selectedLocation]);

  useEffect(() => {
    if (initialProductId) {
      openEditor(initialProductId);
    }
  }, [initialProductId, openEditor]);

  const handleSaveRecipe = async () => {
    if (!editingProduct) return;
    if (editorForm.components.some((c) => !c.inventoryItemId || !c.quantity || Number(c.quantity) <= 0)) {
      setError('Every ingredient line requires an ingredient and positive quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.saveRecipe({
        productId: editingProduct.id,
        recipeName: editorForm.recipeName,
        prepTimeMinutes: Number(editorForm.prepTimeMinutes || 0),
        servingSizeLabel: editorForm.servingSizeLabel,
        instructions: editorForm.instructions,
        isBatchRecipe: editorForm.isBatchRecipe,
        yieldQuantity: editorForm.isBatchRecipe ? Number(editorForm.servingsPerBatch || 1) : 1,
        batchOutputQuantity: editorForm.isBatchRecipe ? Number(editorForm.batchOutputQuantity || 1) : null,
        batchOutputUomId: editorForm.batchOutputUomId || null,
        servingsPerBatch: editorForm.isBatchRecipe ? Number(editorForm.servingsPerBatch || 1) : 1,
        yieldLossPercent: editorForm.isBatchRecipe ? Number(editorForm.yieldLossPercent || 0) : 0,
        preparedInventoryItemId: editorForm.preparedInventoryItemId || null,
        activateImmediately: true,
        components: editorForm.components,
        modifiers: editorForm.modifiers
      });
      setNotice(`Saved & activated new recipe version for ${editingProduct.name}.`);
      await openEditor(editingProduct.id, previewOrderType);
      await loadDashboard({ silent: true });
    } catch (err) {
      setError(err.message || 'Failed to save recipe');
    } finally {
      setSubmitting(false);
    }
  };

  const handleActivateVersion = async (recipeId) => {
    setSubmitting(true);
    try {
      await api.inventory.activateRecipeVersion(recipeId);
      setNotice('Activated selected recipe version for future orders.');
      await openEditor(editingProduct.id, previewOrderType);
      await loadDashboard({ silent: true });
    } catch (err) {
      setError(err.message || 'Failed to activate recipe version');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDuplicate = async (recipeId) => {
    setSubmitting(true);
    try {
      await api.inventory.duplicateRecipe(recipeId, editingProduct.id);
      setNotice('Recipe duplicated as a new editable version.');
      await openEditor(editingProduct.id, previewOrderType);
      await loadDashboard({ silent: true });
    } catch (err) {
      setError(err.message || 'Failed to duplicate recipe');
    } finally {
      setSubmitting(false);
    }
  };

  const summary = dashboard?.summary || {};
  const products = dashboard?.products || [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {error && <Alert type="danger" message={error} onClose={() => setError(null)} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} />}

      {/* Summary Cards */}
      <div className="stat-card-row">
        <div className="stat-card">
          <span className="stat-card-title">Total Products</span>
          <span className="stat-card-val mono">{summary.totalProducts ?? 0}</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">With Recipes / SOP</span>
          <span className="stat-card-val mono" style={{ color: 'var(--color-success)' }}>{summary.productsWithRecipes ?? 0}</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Direct Stock Mapping</span>
          <span className="stat-card-val mono">{summary.productsWithDirectMapping ?? 0}</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Without Recipes</span>
          <span className="stat-card-val mono">{summary.productsWithoutRecipes ?? 0}</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Cost Incomplete</span>
          <span className="stat-card-val mono" style={{ color: 'var(--color-warning)' }}>{summary.productsWithIncompleteCosts ?? 0}</span>
        </div>
        <div className="stat-card">
          <span className="stat-card-title">Inactive Recipes</span>
          <span className="stat-card-val mono">{summary.productsWithInactiveRecipes ?? 0}</span>
        </div>
      </div>

      {/* Filters */}
      <div className="card" style={{ padding: '16px' }}>
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '12px' }}>
          <input
            className="input"
            style={{ width: '220px', padding: '6px 10px' }}
            placeholder="Search product or SKU..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select className="input" style={{ width: 'auto', padding: '6px 10px' }} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">All Categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select className="input" style={{ width: 'auto', padding: '6px 10px' }} value={selectedLocation} onChange={(e) => setSelectedLocation(e.target.value)}>
            <option value="">All Outlets (Consolidated)</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          {loading && <span className="text-xs text-muted">Loading...</span>}
        </div>

        <TableScrollContainer>
          <table className="table">
            <thead>
              <tr>
                <th>Product</th>
                <th>Category</th>
                <th>Configuration</th>
                <th>Net Price (Excl. GST)</th>
                <th>Est. Recipe Cost</th>
                <th>Food Cost %</th>
                <th>Gross Margin %</th>
                <th>Max Servings</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {products.length === 0 ? (
                <tr><td colSpan="9" className="text-muted text-center">No active products found.</td></tr>
              ) : products.map((p) => (
                <tr key={p.id}>
                  <td style={{ fontWeight: 600 }}>{p.name} <span className="text-xs text-muted">({p.sku})</span></td>
                  <td className="text-xs">{p.categoryName || '—'}</td>
                  <td>
                    {p.hasActiveRecipe ? (
                      <Badge variant="success">Recipe Active</Badge>
                    ) : p.hasDirectMapping ? (
                      <Badge variant="secondary">Direct Stock Mapping</Badge>
                    ) : p.hasInactiveRecipe ? (
                      <Badge variant="warning">Inactive Recipe</Badge>
                    ) : (
                      <Badge variant="secondary">No Recipe</Badge>
                    )}
                    {p.costIncomplete && <Badge variant="warning" style={{ marginLeft: '4px' }}>Cost Incomplete</Badge>}
                  </td>
                  <td className="mono">₹{Number(p.netSellingPrice || 0).toFixed(2)}</td>
                  <td className="mono">{p.totalRecipeCost !== null ? `₹${Number(p.totalRecipeCost).toFixed(2)}` : '—'}</td>
                  <td className="mono">{p.foodCostPercentage !== null ? `${Number(p.foodCostPercentage).toFixed(2)}%` : '—'}</td>
                  <td className="mono" style={{ color: 'var(--color-success)' }}>
                    {p.estimatedGrossMarginPercentage !== null ? `${Number(p.estimatedGrossMarginPercentage).toFixed(2)}%` : '—'}
                  </td>
                  <td className="mono">{p.maxServingsAvailable !== null ? p.maxServingsAvailable : '—'}</td>
                  <td style={{ textAlign: 'right' }}>
                    <Button size="sm" variant="primary" onClick={() => openEditor(p.id)}>
                      {p.hasActiveRecipe ? 'Edit Recipe / SOP' : 'Configure Recipe'}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* RECIPE / SOP EDITOR MODAL */}
      <Modal
        isOpen={Boolean(editingProduct)}
        onClose={() => setEditingProduct(null)}
        title={editingProduct ? `Recipe / SOP & Costing — ${editingProduct.name}` : 'Recipe Editor'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditingProduct(null)}>Close</Button>
            <Button variant="primary" disabled={submitting} onClick={handleSaveRecipe}>
              {submitting ? 'Saving...' : 'Save & Activate New Version'}
            </Button>
          </>
        }
      >
        {editingProduct && costingDetail && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', maxHeight: '72vh', overflowY: 'auto', paddingRight: '4px' }}>
            {/* Costing Preview Banner */}
            <div style={{ border: '1px solid var(--border-color, #e5e7eb)', borderRadius: '8px', padding: '12px', background: 'rgba(15, 118, 110, 0.04)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                <strong style={{ fontSize: '0.88rem' }}>
                  Costing Preview (Estimated) {costingDetail.costing.costIncomplete && <Badge variant="warning">Cost Incomplete</Badge>}
                </strong>
                <select
                  className="input"
                  style={{ width: 'auto', padding: '4px 8px', fontSize: '0.8rem' }}
                  value={previewOrderType}
                  onChange={(e) => {
                    setPreviewOrderType(e.target.value);
                    openEditor(editingProduct.id, e.target.value);
                  }}
                >
                  <option value="DINE_IN">Preview: Dine-In</option>
                  <option value="TAKEAWAY">Preview: Takeaway / Parcel</option>
                </select>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '8px', fontSize: '0.8rem' }}>
                <div>Food Cost: <strong>₹{costingDetail.costing.foodIngredientCost.toFixed(2)}</strong></div>
                <div>Packaging: <strong>₹{costingDetail.costing.packagingCost.toFixed(2)}</strong></div>
                <div>Total Cost: <strong>₹{costingDetail.costing.totalRecipeCost.toFixed(2)}</strong></div>
                <div>Net Price: <strong>₹{costingDetail.costing.netSellingPrice.toFixed(2)}</strong></div>
                <div>Food Cost %: <strong>{costingDetail.costing.foodCostPercentage.toFixed(2)}%</strong></div>
                <div>Gross Margin: <strong style={{ color: 'var(--color-success)' }}>{costingDetail.costing.estimatedGrossMarginPercentage.toFixed(2)}%</strong></div>
              </div>
              {costingDetail.costing.batchCost !== null && (
                <div className="text-xs" style={{ marginTop: '6px' }}>
                  Estimated Batch Cost: <strong>₹{costingDetail.costing.batchCost.toFixed(2)}</strong>
                </div>
              )}
            </div>

            {/* SOP Metadata */}
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: '8px' }}>
              <div>
                <label className="text-xs font-bold">Recipe / SOP Name</label>
                <input className="input" value={editorForm.recipeName} onChange={(e) => setEditorForm({ ...editorForm, recipeName: e.target.value })} />
              </div>
              <div>
                <label className="text-xs font-bold">Prep Time (min)</label>
                <input className="input" type="number" value={editorForm.prepTimeMinutes} onChange={(e) => setEditorForm({ ...editorForm, prepTimeMinutes: e.target.value })} />
              </div>
              <div>
                <label className="text-xs font-bold">Serving Size</label>
                <input className="input" value={editorForm.servingSizeLabel} onChange={(e) => setEditorForm({ ...editorForm, servingSizeLabel: e.target.value })} />
              </div>
            </div>

            {/* Batch Preparation Toggle */}
            <div style={{ border: '1px solid var(--border-color, #e5e7eb)', borderRadius: '8px', padding: '10px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.84rem', fontWeight: 600 }}>
                <input type="checkbox" checked={editorForm.isBatchRecipe} onChange={(e) => setEditorForm({ ...editorForm, isBatchRecipe: e.target.checked })} />
                <span>Batch Preparation Recipe (e.g., Cake / Sauce / Brownie tray)</span>
              </label>
              {editorForm.isBatchRecipe && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px', marginTop: '8px' }}>
                  <div>
                    <label className="text-xs">Batch Output Qty</label>
                    <input className="input" type="number" step="0.01" value={editorForm.batchOutputQuantity} onChange={(e) => setEditorForm({ ...editorForm, batchOutputQuantity: e.target.value })} />
                  </div>
                  <div>
                    <label className="text-xs">Output Unit</label>
                    <select className="input" value={editorForm.batchOutputUomId} onChange={(e) => setEditorForm({ ...editorForm, batchOutputUomId: e.target.value })}>
                      <option value="">Select Unit...</option>
                      {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-xs">Servings / Batch</label>
                    <input className="input" type="number" step="0.01" value={editorForm.servingsPerBatch} onChange={(e) => setEditorForm({ ...editorForm, servingsPerBatch: e.target.value })} />
                  </div>
                  <div>
                    <label className="text-xs">Loss %</label>
                    <input className="input" type="number" step="0.01" value={editorForm.yieldLossPercent} onChange={(e) => setEditorForm({ ...editorForm, yieldLossPercent: e.target.value })} />
                  </div>
                </div>
              )}
            </div>

            {/* Ingredients & Packaging Lines */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <strong className="text-xs">Ingredients &amp; Packaging</strong>
                <Button size="sm" variant="secondary" onClick={() => setEditorForm({
                  ...editorForm,
                  components: [...editorForm.components, { inventoryItemId: items[0]?.id || '', quantity: '1', uomId: items[0]?.uom_id || '', componentRole: 'INGREDIENT', orderTypeScope: 'ALL', variantName: '', notes: '' }]
                })}>+ Add Line</Button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {editorForm.components.map((c, idx) => (
                  <div key={idx} style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr 1fr auto', gap: '6px', alignItems: 'center' }}>
                    <select className="input" value={c.inventoryItemId} onChange={(e) => {
                      const next = [...editorForm.components];
                      const it = items.find((x) => x.id === e.target.value);
                      next[idx].inventoryItemId = e.target.value;
                      if (it && !next[idx].uomId) next[idx].uomId = it.recipe_uom_id || it.uom_id;
                      setEditorForm({ ...editorForm, components: next });
                    }}>
                      <option value="">Ingredient...</option>
                      {items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
                    </select>
                    <input className="input" type="number" step="0.0001" placeholder="Qty" value={c.quantity} onChange={(e) => {
                      const next = [...editorForm.components];
                      next[idx].quantity = e.target.value;
                      setEditorForm({ ...editorForm, components: next });
                    }} />
                    <select className="input" value={c.uomId} onChange={(e) => {
                      const next = [...editorForm.components];
                      next[idx].uomId = e.target.value;
                      setEditorForm({ ...editorForm, components: next });
                    }}>
                      <option value="">Unit</option>
                      {uoms.map((u) => <option key={u.id} value={u.id}>{u.code}</option>)}
                    </select>
                    <select className="input" value={c.componentRole} onChange={(e) => {
                      const next = [...editorForm.components];
                      next[idx].componentRole = e.target.value;
                      setEditorForm({ ...editorForm, components: next });
                    }}>
                      <option value="INGREDIENT">Ingredient</option>
                      <option value="PACKAGING">Packaging</option>
                      <option value="GARNISH">Garnish</option>
                    </select>
                    <select className="input" value={c.orderTypeScope} onChange={(e) => {
                      const next = [...editorForm.components];
                      next[idx].orderTypeScope = e.target.value;
                      setEditorForm({ ...editorForm, components: next });
                    }}>
                      <option value="ALL">All Orders</option>
                      <option value="DINE_IN">Dine-In Only</option>
                      <option value="TAKEAWAY">Takeaway / Parcel</option>
                    </select>
                    <Button size="sm" variant="secondary" onClick={() => {
                      if (editorForm.components.length <= 1) return;
                      setEditorForm({ ...editorForm, components: editorForm.components.filter((_, i) => i !== idx) });
                    }}>×</Button>
                  </div>
                ))}
              </div>
            </div>

            {/* Preparation SOP Instructions */}
            <div>
              <label className="text-xs font-bold">Preparation Instructions (SOP)</label>
              <textarea
                className="input"
                style={{ width: '100%', minHeight: '64px' }}
                placeholder="Step-by-step preparation instructions for kitchen & barista staff..."
                value={editorForm.instructions}
                onChange={(e) => setEditorForm({ ...editorForm, instructions: e.target.value })}
              />
            </div>

            {/* Version History */}
            {versions.length > 0 && (
              <div>
                <strong className="text-xs">Recipe Version History</strong>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' }}>
                  {versions.map((v) => (
                    <div key={v.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem', padding: '6px 8px', border: '1px solid var(--border-color, #e5e7eb)', borderRadius: '6px' }}>
                      <span>
                        <strong>v{v.version}</strong> — {v.recipe_name || 'SOP'} ({v.created_by_name || 'Admin'})
                        {v.is_active && <Badge variant="success" style={{ marginLeft: '6px' }}>Active</Badge>}
                      </span>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        {!v.is_active && (
                          <Button size="sm" variant="secondary" onClick={() => handleActivateVersion(v.id)}>Activate</Button>
                        )}
                        <Button size="sm" variant="secondary" onClick={() => handleDuplicate(v.id)}>Duplicate</Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
