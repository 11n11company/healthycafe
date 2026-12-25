import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { SearchBar, TableScrollContainer, EmptyState } from '../common/PagePrimitives';
import { Package, PackagePlus, ClipboardCheck, Trash2, AlertTriangle } from 'lucide-react';

export function CashierStockManagement() {
  const [tab, setTab] = useState('stock');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });
  const [saving, setSaving] = useState(false);

  const [ctx, setCtx] = useState({ items: [], alerts: [], locations: [], suppliers: [], uoms: [], recentCounts: [], recentWastages: [] });
  const [search, setSearch] = useState('');

  // Receive Stock Form
  const [recForm, setRecForm] = useState({
    supplierId: '', locationId: '', invoiceReference: '',
    inventoryItemId: '', quantity: '', uomId: '', unitCost: '', batchNumber: '', expiryDate: ''
  });

  // Physical Count Form
  const [countForm, setCountForm] = useState({ locationId: '', inventoryItemId: '', countedQuantity: '', uomId: '', reason: '' });

  // Wastage Form
  const [wasteForm, setWasteForm] = useState({ locationId: '', inventoryItemId: '', quantity: '', uomId: '', reason: '' });

  const hasLoadedRef = useRef(false);
  const reqSeqRef = useRef(0);
  const loadCtxRef = useRef(null);

  const loadCtx = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++reqSeqRef.current;
    const isInit = !hasLoadedRef.current;
    if (!silent && isInit) setLoading(true);
    if (!silent) setError('');
    try {
      const res = await api.inventory.getCashierContext({});
      if (reqId !== reqSeqRef.current) return;
      hasLoadedRef.current = true;
      const data = res?.data || {};
      setCtx(data);
      setRecForm((f) => ({
        ...f,
        supplierId: f.supplierId || data.suppliers?.[0]?.id || '',
        locationId: f.locationId || data.locations?.[0]?.id || '',
        inventoryItemId: f.inventoryItemId || data.items?.[0]?.id || ''
      }));
      setCountForm((f) => ({
        ...f,
        locationId: f.locationId || data.locations?.[0]?.id || '',
        inventoryItemId: f.inventoryItemId || data.items?.[0]?.id || ''
      }));
      setWasteForm((f) => ({
        ...f,
        locationId: f.locationId || data.locations?.[0]?.id || '',
        inventoryItemId: f.inventoryItemId || data.items?.[0]?.id || ''
      }));
    } catch (err) {
      if (reqId !== reqSeqRef.current) return;
      if (!silent || isInit) setError(err?.message || 'Failed to load stock management.');
    } finally {
      if (reqId === reqSeqRef.current) setLoading(false);
    }
  }, []);

  loadCtxRef.current = loadCtx;
  useEffect(() => { loadCtx(); }, [loadCtx]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['inventory'],
      onEvent: () => { loadCtxRef.current?.({ silent: true }); }
    });
  }, []);

  const handleReceiveStock = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.createPurchase({
        supplierId: recForm.supplierId,
        locationId: recForm.locationId || null,
        invoiceReference: recForm.invoiceReference || null,
        status: 'RECEIVED',
        items: [{
          inventoryItemId: recForm.inventoryItemId,
          quantity: recForm.quantity,
          uomId: recForm.uomId || null,
          unitCost: recForm.unitCost !== '' ? recForm.unitCost : null,
          batchNumber: recForm.batchNumber || null,
          expiryDate: recForm.expiryDate || null
        }]
      }, (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `${Date.now()}`);
      setRecForm((f) => ({ ...f, invoiceReference: '', quantity: '', unitCost: '', batchNumber: '', expiryDate: '' }));
      await loadCtx({ silent: true });
      setFeedback({ type: 'success', text: 'Incoming stock received and synchronized.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to record stock receipt.' });
    } finally { setSaving(false); }
  };

  const handleSubmitCount = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await api.inventory.submitStockCount({
        locationId: countForm.locationId || null,
        countType: 'DAILY',
        lines: [{
          inventoryItemId: countForm.inventoryItemId,
          countedQuantity: countForm.countedQuantity,
          uomId: countForm.uomId || null,
          reason: countForm.reason || 'Daily physical count'
        }]
      });
      setCountForm((f) => ({ ...f, countedQuantity: '', reason: '' }));
      await loadCtx({ silent: true });
      const status = res?.data?.approval_status;
      setFeedback({
        type: 'success',
        text: status === 'PENDING_APPROVAL'
          ? 'Stock count discrepancy submitted for Administrator approval.'
          : 'Physical stock count recorded (no discrepancy).'
      });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to submit stock count.' });
    } finally { setSaving(false); }
  };

  const handleRecordWastage = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.submitWastageAdjustment({
        locationId: wasteForm.locationId || null,
        adjustmentType: 'WASTAGE',
        reason: wasteForm.reason,
        items: [{
          inventoryItemId: wasteForm.inventoryItemId,
          quantity: wasteForm.quantity,
          uomId: wasteForm.uomId || null
        }]
      });
      setWasteForm((f) => ({ ...f, quantity: '', reason: '' }));
      await loadCtx({ silent: true });
      setFeedback({ type: 'success', text: 'Wastage recorded and stock updated.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to record wastage.' });
    } finally { setSaving(false); }
  };

  const filteredItems = (ctx.items || []).filter((it) => {
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return (it.name || '').toLowerCase().includes(q) || (it.sku || '').toLowerCase().includes(q);
  });

  return (
    <div style={{ padding: '1rem 1.25rem', maxWidth: '1160px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 800, color: '#0A3D29' }}>Cashier Stock Management</h2>
          <div style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)' }}>Daily stock receiving, physical counts, wastage &amp; low-stock alerts.</div>
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <Button size="sm" variant={tab === 'stock' ? 'primary' : 'secondary'} onClick={() => setTab('stock')}><Package size={14} /> Current Stock ({ctx.items?.length || 0})</Button>
          <Button size="sm" variant={tab === 'receive' ? 'primary' : 'secondary'} onClick={() => setTab('receive')}><PackagePlus size={14} /> Receive Stock</Button>
          <Button size="sm" variant={tab === 'count' ? 'primary' : 'secondary'} onClick={() => setTab('count')}><ClipboardCheck size={14} /> Physical Count</Button>
          <Button size="sm" variant={tab === 'wastage' ? 'primary' : 'secondary'} onClick={() => setTab('wastage')}><Trash2 size={14} /> Record Wastage</Button>
          <Button size="sm" variant={tab === 'alerts' ? 'primary' : 'secondary'} onClick={() => setTab('alerts')}><AlertTriangle size={14} /> Low Stock ({ctx.alerts?.length || 0})</Button>
        </div>
      </div>

      {feedback.text && <Alert type={feedback.type || 'info'} onClose={() => setFeedback({ type: '', text: '' })}>{feedback.text}</Alert>}
      {error && <Alert type="danger">{error}</Alert>}

      {loading ? (
        <div className="ui-card" style={{ padding: '2rem', textAlign: 'center' }}>Loading stock data...</div>
      ) : (
        <>
          {tab === 'stock' && (
            <div className="ui-card">
              <div style={{ marginBottom: '0.85rem' }}>
                <SearchBar value={search} onChange={setSearch} placeholder="Search ingredient or SKU..." />
              </div>
              {filteredItems.length === 0 ? (
                <EmptyState title="No ingredients found" description="Ask your administrator to configure ingredients." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Ingredient</th>
                        <th>Physical</th>
                        <th>Reserved</th>
                        <th>Available</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredItems.map((it) => (
                        <tr key={it.id}>
                          <td><strong>{it.name}</strong> <span className="mono" style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>({it.sku})</span></td>
                          <td className="mono">{Number(it.quantity_on_hand).toFixed(2)} {it.uom_code}</td>
                          <td className="mono">{Number(it.reserved_quantity).toFixed(2)} {it.uom_code}</td>
                          <td className="mono" style={{ fontWeight: 700 }}>{Number(it.available_quantity).toFixed(2)} {it.uom_code}</td>
                          <td><Badge variant={it.stock_status === 'NORMAL' ? 'success' : it.stock_status === 'LOW_STOCK' ? 'warning' : 'danger'}>{it.stock_status.replace('_', ' ')}</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}
            </div>
          )}

          {tab === 'receive' && (
            <div className="ui-card">
              <h3 style={{ marginTop: 0, fontSize: '1rem', fontWeight: 700 }}>Record Incoming Stock</h3>
              <form onSubmit={handleReceiveStock} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.75rem' }}>
                <div><label className="form-label">Supplier *</label><select className="form-control" value={recForm.supplierId} onChange={(e) => setRecForm({ ...recForm, supplierId: e.target.value })} required><option value="">Select supplier...</option>{(ctx.suppliers || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
                <div><label className="form-label">Location</label><select className="form-control" value={recForm.locationId} onChange={(e) => setRecForm({ ...recForm, locationId: e.target.value })}>{(ctx.locations || []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
                <div><label className="form-label">Ingredient *</label><select className="form-control" value={recForm.inventoryItemId} onChange={(e) => setRecForm({ ...recForm, inventoryItemId: e.target.value })} required><option value="">Select ingredient...</option>{(ctx.items || []).map((i) => <option key={i.id} value={i.id}>{i.name} ({i.uom_code})</option>)}</select></div>
                <div><label className="form-label">Quantity *</label><input type="number" step="0.0001" min="0.0001" className="form-control" value={recForm.quantity} onChange={(e) => setRecForm({ ...recForm, quantity: e.target.value })} required /></div>
                <div><label className="form-label">Unit</label><select className="form-control" value={recForm.uomId} onChange={(e) => setRecForm({ ...recForm, uomId: e.target.value })}><option value="">Base Unit</option>{(ctx.uoms || []).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}</select></div>
                <div><label className="form-label">Supplier Invoice Ref</label><input className="form-control" value={recForm.invoiceReference} onChange={(e) => setRecForm({ ...recForm, invoiceReference: e.target.value })} /></div>
                <div><label className="form-label">Batch #</label><input className="form-control" value={recForm.batchNumber} onChange={(e) => setRecForm({ ...recForm, batchNumber: e.target.value })} /></div>
                <div><label className="form-label">Expiry Date</label><input type="date" className="form-control" value={recForm.expiryDate} onChange={(e) => setRecForm({ ...recForm, expiryDate: e.target.value })} /></div>
                <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                  <Button type="submit" variant="primary" disabled={saving} style={{ width: '100%' }}>{saving ? 'Receiving...' : 'Receive Stock'}</Button>
                </div>
              </form>
            </div>
          )}

          {tab === 'count' && (
            <div className="ui-card">
              <h3 style={{ marginTop: 0, fontSize: '1rem', fontWeight: 700 }}>Submit Physical Stock Count</h3>
              <form onSubmit={handleSubmitCount} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.75rem' }}>
                <div><label className="form-label">Location</label><select className="form-control" value={countForm.locationId} onChange={(e) => setCountForm({ ...countForm, locationId: e.target.value })}>{(ctx.locations || []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
                <div><label className="form-label">Ingredient *</label><select className="form-control" value={countForm.inventoryItemId} onChange={(e) => setCountForm({ ...countForm, inventoryItemId: e.target.value })} required>{(ctx.items || []).map((i) => <option key={i.id} value={i.id}>{i.name} (Sys: {Number(i.quantity_on_hand).toFixed(2)} {i.uom_code})</option>)}</select></div>
                <div><label className="form-label">Actual Counted Qty *</label><input type="number" step="0.0001" min="0" className="form-control" value={countForm.countedQuantity} onChange={(e) => setCountForm({ ...countForm, countedQuantity: e.target.value })} required /></div>
                <div><label className="form-label">Unit</label><select className="form-control" value={countForm.uomId} onChange={(e) => setCountForm({ ...countForm, uomId: e.target.value })}><option value="">Base Unit</option>{(ctx.uoms || []).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}</select></div>
                <div><label className="form-label">Discrepancy Reason</label><input className="form-control" placeholder="e.g. Daily closing count" value={countForm.reason} onChange={(e) => setCountForm({ ...countForm, reason: e.target.value })} /></div>
                <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                  <Button type="submit" variant="primary" disabled={saving} style={{ width: '100%' }}>{saving ? 'Submitting...' : 'Submit Count'}</Button>
                </div>
              </form>
            </div>
          )}

          {tab === 'wastage' && (
            <div className="ui-card">
              <h3 style={{ marginTop: 0, fontSize: '1rem', fontWeight: 700 }}>Record Wastage / Spoilage</h3>
              <form onSubmit={handleRecordWastage} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.75rem' }}>
                <div><label className="form-label">Location</label><select className="form-control" value={wasteForm.locationId} onChange={(e) => setWasteForm({ ...wasteForm, locationId: e.target.value })}>{(ctx.locations || []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
                <div><label className="form-label">Ingredient *</label><select className="form-control" value={wasteForm.inventoryItemId} onChange={(e) => setWasteForm({ ...wasteForm, inventoryItemId: e.target.value })} required>{(ctx.items || []).map((i) => <option key={i.id} value={i.id}>{i.name} ({i.uom_code})</option>)}</select></div>
                <div><label className="form-label">Wasted Quantity *</label><input type="number" step="0.0001" min="0.0001" className="form-control" value={wasteForm.quantity} onChange={(e) => setWasteForm({ ...wasteForm, quantity: e.target.value })} required /></div>
                <div><label className="form-label">Unit</label><select className="form-control" value={wasteForm.uomId} onChange={(e) => setWasteForm({ ...wasteForm, uomId: e.target.value })}><option value="">Base Unit</option>{(ctx.uoms || []).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}</select></div>
                <div><label className="form-label">Reason *</label><input className="form-control" placeholder="e.g. Expired, spilled, damaged" value={wasteForm.reason} onChange={(e) => setWasteForm({ ...wasteForm, reason: e.target.value })} required /></div>
                <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                  <Button type="submit" variant="primary" disabled={saving} style={{ width: '100%' }}>{saving ? 'Saving...' : 'Record Wastage'}</Button>
                </div>
              </form>
            </div>
          )}

          {tab === 'alerts' && (
            <div className="ui-card">
              <h3 style={{ marginTop: 0, fontSize: '1rem', fontWeight: 700 }}>Low-Stock &amp; Out-of-Stock Alerts</h3>
              {(ctx.alerts || []).length === 0 ? (
                <EmptyState title="All stock levels are healthy" description="No ingredients are currently below their minimum or reorder thresholds." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr><th>Ingredient</th><th>Available</th><th>Minimum</th><th>Status</th></tr>
                    </thead>
                    <tbody>
                      {ctx.alerts.map((a) => (
                        <tr key={a.id}>
                          <td><strong>{a.name}</strong></td>
                          <td className="mono">{Number(a.available_quantity).toFixed(2)} {a.uom_code}</td>
                          <td className="mono">{Number(a.minimum_stock).toFixed(2)} {a.uom_code}</td>
                          <td><Badge variant={a.stock_status === 'OUT_OF_STOCK' ? 'danger' : 'warning'}>{a.stock_status.replace('_', ' ')}</Badge></td>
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
    </div>
  );
}
