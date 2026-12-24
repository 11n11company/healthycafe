import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { Alert } from '../common/Alert';
import { Badge } from '../common/Badge';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { PageHeader, SearchBar, TableScrollContainer, EmptyState } from '../common/PagePrimitives';
import { Plus, Check, X, PackageCheck, Banknote, AlertTriangle, ClipboardCheck, Trash2 } from 'lucide-react';

export function InventoryStockOps({ initialSection = 'dashboard' }) {
  const { hasPermission } = useAuth();
  const canManage = hasPermission('inventory:adjust');

  const [section, setSection] = useState(initialSection);
  useEffect(() => { setSection(initialSection); }, [initialSection]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState({ type: '', text: '' });
  const [saving, setSaving] = useState(false);

  const [dashboard, setDashboard] = useState(null);
  const [locations, setLocations] = useState([]);
  const [categories, setCategories] = useState([]);
  const [uoms, setUoms] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [purchases, setPurchases] = useState([]);
  const [counts, setCounts] = useState([]);
  const [wastages, setWastages] = useState([]);
  const [reservations, setReservations] = useState([]);
  const [batchProductions, setBatchProductions] = useState([]);
  const [batchRecipes, setBatchRecipes] = useState([]);
  const [shortagePolicy, setShortagePolicy] = useState('WARNING_ONLY');
  const [showBatchModal, setShowBatchModal] = useState(false);
  const [batchForm, setBatchForm] = useState({ recipeId: '', locationId: '', batchesCount: '1', actualUsableOutput: '', wastageQuantity: '0', notes: '' });

  // Filters
  const [locationFilter, setLocationFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [search, setSearch] = useState('');

  // Modals
  const [showSupplierModal, setShowSupplierModal] = useState(false);
  const [supForm, setSupForm] = useState({ name: '', code: '', contactPerson: '', phone: '', email: '', address: '', paymentTerms: '' });
  const [supplierDetail, setSupplierDetail] = useState(null);
  const [payForm, setPayForm] = useState({ supplierId: '', purchaseId: '', amount: '', paymentMethod: 'CASH', referenceNumber: '' });
  const [showPayModal, setShowPayModal] = useState(false);

  const [showOpeningModal, setShowOpeningModal] = useState(false);
  const [openingForm, setOpeningForm] = useState({ locationId: '', inventoryItemId: '', quantity: '', uomId: '', totalCost: '', remarks: '' });

  const [showPurchaseModal, setShowPurchaseModal] = useState(false);
  const [purchForm, setPurchForm] = useState({
    supplierId: '', locationId: '', invoiceReference: '', status: 'RECEIVED',
    inventoryItemId: '', quantity: '', uomId: '', unitCost: '', batchNumber: '', expiryDate: '', notes: ''
  });

  const [showWastageModal, setShowWastageModal] = useState(false);
  const [wastageForm, setWastageForm] = useState({ locationId: '', adjustmentType: 'WASTAGE', inventoryItemId: '', quantity: '', uomId: '', reason: '' });

  const hasLoadedRef = useRef(false);
  const reqSeqRef = useRef(0);
  const loadAllRef = useRef(null);

  const loadAll = useCallback(async ({ silent = false } = {}) => {
    const reqId = ++reqSeqRef.current;
    const isInit = !hasLoadedRef.current;
    if (!silent && isInit) setLoading(true);
    if (!silent) setError('');
    try {
      const [dashRes, locRes, catRes, uomRes, supRes, purchRes, cntRes, wstRes, resRes, bpRes, setupRes] = await Promise.all([
        api.inventory.getDashboard({ ...(locationFilter ? { locationId: locationFilter } : {}), ...(categoryFilter ? { categoryId: categoryFilter } : {}), ...(search.trim() ? { search: search.trim() } : {}) }),
        api.inventory.listLocations(),
        api.inventory.listCategories(),
        api.inventory.listUoms(),
        api.inventory.listSuppliers(),
        api.inventory.listPurchases(),
        api.inventory.listStockCounts(),
        api.inventory.listWastageAdjustments(),
        api.inventory.listReservations(locationFilter ? { locationId: locationFilter } : {}).catch(() => ({ data: [] })),
        api.inventory.listBatchProductions().catch(() => ({ data: [] })),
        api.inventory.getSetupStatus().catch(() => ({ data: null }))
      ]);
      if (reqId !== reqSeqRef.current) return;
      hasLoadedRef.current = true;
      setDashboard(dashRes?.data || null);
      setLocations(Array.isArray(locRes?.data) ? locRes.data : []);
      setCategories(Array.isArray(catRes?.data) ? catRes.data : []);
      setUoms(Array.isArray(uomRes?.data) ? uomRes.data : []);
      setSuppliers(Array.isArray(supRes?.data) ? supRes.data : []);
      setPurchases(Array.isArray(purchRes?.data) ? purchRes.data : []);
      setCounts(Array.isArray(cntRes?.data) ? cntRes.data : []);
      setWastages(Array.isArray(wstRes?.data) ? wstRes.data : []);
      setReservations(Array.isArray(resRes?.data) ? resRes.data : []);
      setBatchProductions(Array.isArray(bpRes?.data) ? bpRes.data : []);
      if (setupRes?.data?.stockShortagePolicy) setShortagePolicy(setupRes.data.stockShortagePolicy);
    } catch (err) {
      if (reqId !== reqSeqRef.current) return;
      if (!silent || isInit) setError(err?.message || 'Failed to load inventory operations.');
    } finally {
      if (reqId === reqSeqRef.current) setLoading(false);
    }
  }, [locationFilter, categoryFilter, search]);

  loadAllRef.current = loadAll;
  useEffect(() => { loadAll(); }, [loadAll]);

  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['inventory'],
      onEvent: () => { loadAllRef.current?.({ silent: true }); }
    });
  }, []);

  const itemsList = dashboard?.items || [];
  const summary = dashboard?.summary || {};
  const alerts = dashboard?.alerts || [];

  const handleSaveSupplier = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.createSupplier(supForm);
      setShowSupplierModal(false);
      setSupForm({ name: '', code: '', contactPerson: '', phone: '', email: '', address: '', paymentTerms: '' });
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: 'Supplier created.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to create supplier.' });
    } finally { setSaving(false); }
  };

  const handleOpenSupplierDetail = async (supId) => {
    try {
      const res = await api.inventory.getSupplier(supId);
      setSupplierDetail(res?.data || null);
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to load supplier details.' });
    }
  };

  const handleRecordPayment = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.recordSupplierPayment(payForm.supplierId, {
        purchaseId: payForm.purchaseId || null,
        amount: payForm.amount,
        paymentMethod: payForm.paymentMethod,
        referenceNumber: payForm.referenceNumber || null
      });
      setShowPayModal(false);
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: 'Supplier payment recorded.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Payment failed.' });
    } finally { setSaving(false); }
  };

  const handleInitializeOpening = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.initializeOpeningStock({
        locationId: openingForm.locationId || null,
        items: [{
          inventoryItemId: openingForm.inventoryItemId,
          quantity: openingForm.quantity,
          uomId: openingForm.uomId || null,
          totalCost: openingForm.totalCost || null,
          remarks: openingForm.remarks || null
        }]
      });
      setShowOpeningModal(false);
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: 'Opening stock initialized.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Opening stock failed.' });
    } finally { setSaving(false); }
  };

  const handleCreatePurchase = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.createPurchase({
        supplierId: purchForm.supplierId || null,
        locationId: purchForm.locationId || null,
        invoiceReference: purchForm.invoiceReference || null,
        status: purchForm.status,
        notes: purchForm.notes || null,
        items: [{
          inventoryItemId: purchForm.inventoryItemId,
          quantity: purchForm.quantity,
          uomId: purchForm.uomId || null,
          unitCost: purchForm.unitCost !== '' ? purchForm.unitCost : null,
          batchNumber: purchForm.batchNumber || null,
          expiryDate: purchForm.expiryDate || null
        }]
      }, (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `${Date.now()}`);
      setShowPurchaseModal(false);
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: purchForm.status === 'RECEIVED' ? 'Stock purchase received.' : 'Purchase order created.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to save purchase.' });
    } finally { setSaving(false); }
  };

  const handleReceiveOrder = async (purchaseId) => {
    try {
      await api.inventory.receivePurchase(purchaseId, {});
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: 'Stock received into inventory.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Receive failed.' });
    }
  };

  const handleReviewCount = async (sessionId, decision) => {
    try {
      await api.inventory.reviewStockCount(sessionId, { decision });
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: `Stock count ${decision === 'APPROVE' ? 'approved' : 'rejected'}.` });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Review failed.' });
    }
  };

  const handleSubmitWastage = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.submitWastageAdjustment({
        locationId: wastageForm.locationId || null,
        adjustmentType: wastageForm.adjustmentType,
        reason: wastageForm.reason,
        items: [{
          inventoryItemId: wastageForm.inventoryItemId,
          quantity: wastageForm.quantity,
          uomId: wastageForm.uomId || null
        }]
      });
      setShowWastageModal(false);
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: 'Wastage / adjustment recorded.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to record adjustment.' });
    } finally { setSaving(false); }
  };

  const handleReviewAdjustment = async (adjId, decision) => {
    try {
      await api.inventory.reviewWastageAdjustment(adjId, { decision });
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: `Adjustment ${decision === 'APPROVE' ? 'approved' : 'rejected'}.` });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Review failed.' });
    }
  };

  const handlePolicyChange = async (policy) => {
    try {
      await api.inventory.updateShortagePolicy({ policy, locationId: locationFilter || null });
      setShortagePolicy(policy);
      setFeedback({ type: 'success', text: `Shortage policy updated to ${policy}.` });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to update shortage policy.' });
    }
  };

  const handleRecordBatch = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.inventory.recordBatchProduction({
        recipeId: batchForm.recipeId,
        locationId: batchForm.locationId || locations[0]?.id,
        batchesCount: Number(batchForm.batchesCount || 1),
        actualUsableOutput: Number(batchForm.actualUsableOutput),
        wastageQuantity: Number(batchForm.wastageQuantity || 0),
        notes: batchForm.notes || undefined
      });
      setShowBatchModal(false);
      setBatchForm({ recipeId: '', locationId: '', batchesCount: '1', actualUsableOutput: '', wastageQuantity: '0', notes: '' });
      await loadAll({ silent: true });
      setFeedback({ type: 'success', text: 'Batch production recorded.' });
    } catch (err) {
      setFeedback({ type: 'danger', text: err.message || 'Failed to record batch production.' });
    } finally { setSaving(false); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <PageHeader
        title={
          section === 'dashboard' ? 'Inventory Dashboard' :
          section === 'suppliers' ? 'Suppliers' :
          section === 'purchases' ? 'Stock Purchases & Opening Stock' :
          section === 'counts' ? 'Physical Stock Counts' :
          'Wastage & Stock Adjustments'
        }
        subtitle="Real-time outlet stock levels, suppliers, goods receiving, physical counts, and wastage tracking."
        actions={
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            <Button size="sm" variant={section === 'dashboard' ? 'primary' : 'secondary'} onClick={() => setSection('dashboard')}>Dashboard</Button>
            <Button size="sm" variant={section === 'reservations' ? 'primary' : 'secondary'} onClick={() => setSection('reservations')}>Reservations ({reservations.length})</Button>
            <Button size="sm" variant={section === 'batch' ? 'primary' : 'secondary'} onClick={() => setSection('batch')}>Batch Prod. ({batchProductions.length})</Button>
            <Button size="sm" variant={section === 'suppliers' ? 'primary' : 'secondary'} onClick={() => setSection('suppliers')}>Suppliers ({suppliers.length})</Button>
            <Button size="sm" variant={section === 'purchases' ? 'primary' : 'secondary'} onClick={() => setSection('purchases')}>Purchases ({purchases.length})</Button>
            <Button size="sm" variant={section === 'counts' ? 'primary' : 'secondary'} onClick={() => setSection('counts')}>
              Counts {summary.pendingCountApprovals > 0 ? `(${summary.pendingCountApprovals} pending)` : ''}
            </Button>
            <Button size="sm" variant={section === 'wastage' ? 'primary' : 'secondary'} onClick={() => setSection('wastage')}>Wastage &amp; Adj.</Button>
          </div>
        }
      />

      {feedback.text && <Alert type={feedback.type || 'info'} onClose={() => setFeedback({ type: '', text: '' })}>{feedback.text}</Alert>}
      {error && <Alert type="danger">{error}</Alert>}

      {loading ? (
        <div className="ui-card" style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>Loading inventory operations...</div>
      ) : (
        <>
          {/* 1. INVENTORY DASHBOARD */}
          {section === 'dashboard' && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.75rem' }}>
                <div className="ui-card" style={{ marginBottom: 0 }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', fontWeight: 600 }}>Total Ingredients</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 800 }}>{summary.totalIngredients || 0}</div>
                </div>
                <div className="ui-card" style={{ marginBottom: 0, background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
                  <div style={{ fontSize: '0.75rem', color: '#166534', fontWeight: 600 }}>Inventory Valuation</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#0A3D29' }}>₹{Number(summary.totalValuation || 0).toFixed(2)}</div>
                </div>
                <div className="ui-card" style={{ marginBottom: 0 }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', fontWeight: 600 }}>Low / Out of Stock</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 800, color: (summary.lowStockCount + summary.outOfStockCount) > 0 ? '#B91C1C' : '#0F6D45' }}>
                    {summary.lowStockCount || 0} / {summary.outOfStockCount || 0}
                  </div>
                </div>
                <div className="ui-card" style={{ marginBottom: 0 }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', fontWeight: 600 }}>Received Today</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 800 }}>₹{Number(summary.receivedTodayValue || 0).toFixed(2)}</div>
                </div>
                <div className="ui-card" style={{ marginBottom: 0 }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', fontWeight: 600 }}>Sales Consumed Today</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 800 }}>₹{Number(summary.consumedTodayValue || 0).toFixed(2)}</div>
                </div>
                <div className="ui-card" style={{ marginBottom: 0 }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', fontWeight: 600 }}>Batch / Wastage Today</div>
                  <div style={{ fontSize: '1.15rem', fontWeight: 800 }}>₹{Number(summary.batchTodayValue || 0).toFixed(2)} / ₹{Number(summary.wastageTodayValue || 0).toFixed(2)}</div>
                </div>
                <div className="ui-card" style={{ marginBottom: 0 }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', fontWeight: 600 }}>Active Reservations</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 800 }}>{summary.activeReservationsCount || 0}</div>
                </div>
                <div className="ui-card" style={{ marginBottom: 0 }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', fontWeight: 600 }}>Missing Recipes</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 800, color: (summary.productsMissingRecipes || 0) > 0 ? '#B45309' : '#0F6D45' }}>{summary.productsMissingRecipes || 0}</div>
                </div>
              </div>

              {alerts.length > 0 && (
                <div className="ui-card" style={{ background: '#FEF2F2', border: '1px solid #FECACA' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700, color: '#991B1B', marginBottom: '0.5rem' }}>
                    <AlertTriangle size={16} /> Low &amp; Out-of-Stock Alerts ({alerts.length})
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                    {alerts.map((a) => (
                      <Badge key={a.id} variant={a.stock_status === 'OUT_OF_STOCK' ? 'danger' : 'warning'}>
                        {a.name}: {Number(a.available_quantity).toFixed(2)} {a.uom_code} (Min {Number(a.minimum_stock)})
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              <div className="ui-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', marginBottom: '1rem' }}>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <SearchBar value={search} onChange={setSearch} placeholder="Search ingredient..." />
                    <select className="form-control" value={locationFilter} onChange={(e) => setLocationFilter(e.target.value)} style={{ width: 'auto' }}>
                      <option value="">All Locations</option>
                      {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                    </select>
                    <select className="form-control" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} style={{ width: 'auto' }}>
                      <option value="">All Categories</option>
                      {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </div>
                  {canManage && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <span style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--color-text-muted)' }}>Shortage Policy:</span>
                      <select className="form-control" value={shortagePolicy} onChange={(e) => handlePolicyChange(e.target.value)} style={{ width: 'auto' }}>
                        <option value="WARNING_ONLY">Warning Only</option>
                        <option value="BLOCK_ORDER">Block Insufficient Orders</option>
                        <option value="DISABLED">Disabled</option>
                      </select>
                    </div>
                  )}
                </div>

                {itemsList.length === 0 ? (
                  <EmptyState title="No stock balances yet" description="Create ingredients and record opening stock or purchases." />
                ) : (
                  <TableScrollContainer>
                    <table className="ui-table">
                      <thead>
                        <tr>
                          <th>Ingredient</th>
                          <th>Category</th>
                          <th>Physical</th>
                          <th>Reserved</th>
                          <th>Available</th>
                          <th>Min / Reorder</th>
                          <th>Valuation</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {itemsList.map((it) => (
                          <tr key={it.id}>
                            <td><strong>{it.name}</strong> <span className="mono" style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>({it.sku})</span></td>
                            <td>{it.category_name || '—'}</td>
                            <td className="mono">{Number(it.quantity_on_hand).toFixed(2)} {it.uom_code}</td>
                            <td className="mono">{Number(it.reserved_quantity).toFixed(2)} {it.uom_code}</td>
                            <td className="mono" style={{ fontWeight: 700 }}>{Number(it.available_quantity).toFixed(2)} {it.uom_code}</td>
                            <td className="mono">{Number(it.minimum_stock)} / {Number(it.reorder_level)}</td>
                            <td>₹{Number(it.valuation_amount || 0).toFixed(2)}</td>
                            <td>
                              <Badge variant={it.stock_status === 'NORMAL' ? 'success' : it.stock_status === 'LOW_STOCK' ? 'warning' : 'danger'}>
                                {it.stock_status.replace('_', ' ')}
                              </Badge>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableScrollContainer>
                )}
              </div>
            </>
          )}

          {/* 2. SUPPLIERS */}
          {section === 'suppliers' && (
            <div className="ui-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
                <div style={{ fontWeight: 700 }}>Authorized Suppliers &amp; Balances</div>
                {canManage && (
                  <Button size="sm" variant="primary" onClick={() => setShowSupplierModal(true)}>
                    <Plus size={14} /> Add Supplier
                  </Button>
                )}
              </div>
              {suppliers.length === 0 ? (
                <EmptyState title="No suppliers configured" description="Add suppliers to track purchases, invoices, and outstanding balances." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Supplier</th>
                        <th>Contact</th>
                        <th>Purchases</th>
                        <th>Total Purchased</th>
                        <th>Paid</th>
                        <th>Outstanding</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {suppliers.map((s) => (
                        <tr key={s.id}>
                          <td><strong>{s.name}</strong>{s.code ? <div className="mono" style={{ fontSize: '0.75rem' }}>{s.code}</div> : null}</td>
                          <td>{s.contact_person || '—'}{s.phone ? <div className="mono" style={{ fontSize: '0.75rem' }}>{s.phone}</div> : null}</td>
                          <td>{s.purchase_count || 0}</td>
                          <td>₹{Number(s.total_purchased || 0).toFixed(2)}</td>
                          <td>₹{Number(s.total_paid || 0).toFixed(2)}</td>
                          <td style={{ fontWeight: 700, color: Number(s.outstanding_balance) > 0 ? '#B45309' : '#065F46' }}>
                            ₹{Number(s.outstanding_balance || 0).toFixed(2)}
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                              {canManage && (
                                <>
                                  <Button size="sm" variant="secondary" onClick={() => handleOpenSupplierDetail(s.id)}>History</Button>
                                  <Button size="sm" variant="primary" onClick={() => { setPayForm({ supplierId: s.id, purchaseId: '', amount: '', paymentMethod: 'CASH', referenceNumber: '' }); setShowPayModal(true); }}>
                                    <Banknote size={13} /> Pay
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
              )}
            </div>
          )}

          {/* 3. STOCK PURCHASES & OPENING STOCK */}
          {section === 'purchases' && (
            <div className="ui-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '1rem' }}>
                <div style={{ fontWeight: 700 }}>Stock Purchases, Goods Receipts &amp; Opening Stock</div>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  {canManage && (
                    <Button size="sm" variant="secondary" onClick={() => { setOpeningForm({ locationId: locations[0]?.id || '', inventoryItemId: itemsList[0]?.id || '', quantity: '', uomId: '', totalCost: '', remarks: '' }); setShowOpeningModal(true); }}>
                      Initialize Opening Stock
                    </Button>
                  )}
                  <Button size="sm" variant="primary" onClick={() => { setPurchForm({ supplierId: suppliers[0]?.id || '', locationId: locations[0]?.id || '', invoiceReference: '', status: 'RECEIVED', inventoryItemId: itemsList[0]?.id || '', quantity: '', uomId: '', unitCost: '', batchNumber: '', expiryDate: '', notes: '' }); setShowPurchaseModal(true); }}>
                    <Plus size={14} /> New Purchase / Receipt
                  </Button>
                </div>
              </div>
              {purchases.length === 0 ? (
                <EmptyState title="No stock purchases recorded" description="Record incoming stock purchases or initialize opening stock." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>PO #</th>
                        <th>Date</th>
                        <th>Supplier</th>
                        <th>Invoice Ref</th>
                        <th>Total</th>
                        <th>Status</th>
                        <th>Payment</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {purchases.map((p) => (
                        <tr key={p.id}>
                          <td className="mono">{p.purchase_number}</td>
                          <td>{String(p.purchase_date).slice(0, 10)}</td>
                          <td>{p.supplier_name || 'Direct'}</td>
                          <td className="mono">{p.invoice_reference || '—'}</td>
                          <td>
                            ₹{Number(p.total_amount || 0).toFixed(2)}
                            {p.costing_incomplete && <Badge variant="warning" style={{ marginLeft: '4px' }}>Cost Missing</Badge>}
                          </td>
                          <td><Badge variant={p.status === 'RECEIVED' ? 'success' : p.status === 'PARTIAL' ? 'warning' : 'neutral'}>{p.status}</Badge></td>
                          <td><Badge variant={p.payment_status === 'PAID' ? 'success' : 'neutral'}>{p.payment_status}</Badge></td>
                          <td style={{ textAlign: 'right' }}>
                            {(p.status === 'ORDERED' || p.status === 'PARTIAL') && (
                              <Button size="sm" variant="primary" onClick={() => handleReceiveOrder(p.id)}>
                                <PackageCheck size={13} /> Receive
                              </Button>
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

          {/* 4. PHYSICAL STOCK COUNTS */}
          {section === 'counts' && (
            <div className="ui-card">
              <div style={{ fontWeight: 700, marginBottom: '1rem' }}>Physical Stock Count Sessions &amp; Approvals</div>
              {counts.length === 0 ? (
                <EmptyState title="No physical stock counts yet" description="Cashiers can submit daily stock counts from Cashier Stock Management." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Location</th>
                        <th>Counted By</th>
                        <th>Lines</th>
                        <th>Approval Status</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {counts.map((c) => (
                        <tr key={c.id}>
                          <td>{new Date(c.started_at).toLocaleString('en-IN')}</td>
                          <td>{c.location_name}</td>
                          <td>{c.started_by_name}</td>
                          <td>
                            {c.line_count} item(s)
                            {(c.lines || []).slice(0, 2).map((l) => (
                              <div key={l.id} style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                                {l.ingredient_name}: Exp {Number(l.expected_quantity)} vs Act {Number(l.counted_quantity)} (Diff {Number(l.discrepancy_quantity)})
                              </div>
                            ))}
                          </td>
                          <td><Badge variant={c.approval_status === 'PENDING_APPROVAL' ? 'warning' : c.approval_status === 'REJECTED' ? 'danger' : 'success'}>{c.approval_status}</Badge></td>
                          <td style={{ textAlign: 'right' }}>
                            {canManage && c.approval_status === 'PENDING_APPROVAL' && (
                              <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                                <Button size="sm" variant="primary" onClick={() => handleReviewCount(c.id, 'APPROVE')}><Check size={13} /> Approve</Button>
                                <Button size="sm" variant="danger" onClick={() => handleReviewCount(c.id, 'REJECT')}><X size={13} /> Reject</Button>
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

          {/* 5. WASTAGE & ADJUSTMENTS */}
          {section === 'wastage' && (
            <div className="ui-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
                <div style={{ fontWeight: 700 }}>Wastage &amp; Stock Adjustments</div>
                <Button size="sm" variant="primary" onClick={() => { setWastageForm({ locationId: locations[0]?.id || '', adjustmentType: 'WASTAGE', inventoryItemId: itemsList[0]?.id || '', quantity: '', uomId: '', reason: '' }); setShowWastageModal(true); }}>
                  <Trash2 size={13} /> Record Wastage / Adjustment
                </Button>
              </div>
              {wastages.length === 0 ? (
                <EmptyState title="No wastage or adjustment records" description="Record expired, spoiled, or damaged stock." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Type</th>
                        <th>Location</th>
                        <th>Reason &amp; Items</th>
                        <th>Recorded By</th>
                        <th>Status</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {wastages.map((w) => (
                        <tr key={w.id}>
                          <td>{new Date(w.created_at).toLocaleString('en-IN')}</td>
                          <td><Badge variant={w.adjustment_type === 'WASTAGE' ? 'danger' : 'neutral'}>{w.adjustment_type}</Badge></td>
                          <td>{w.location_name}</td>
                          <td>
                            <div style={{ fontWeight: 600 }}>{w.reason}</div>
                            {(w.items || []).map((it) => (
                              <div key={it.id} style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                                {it.ingredient_name}: {Number(it.quantity)} {it.base_uom_code}
                              </div>
                            ))}
                          </td>
                          <td>{w.created_by_name}</td>
                          <td><Badge variant={w.approval_status === 'PENDING_APPROVAL' ? 'warning' : w.approval_status === 'REJECTED' ? 'danger' : 'success'}>{w.approval_status}</Badge></td>
                          <td style={{ textAlign: 'right' }}>
                            {canManage && w.approval_status === 'PENDING_APPROVAL' && (
                              <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                                <Button size="sm" variant="primary" onClick={() => handleReviewAdjustment(w.id, 'APPROVE')}><Check size={13} /> Approve</Button>
                                <Button size="sm" variant="danger" onClick={() => handleReviewAdjustment(w.id, 'REJECT')}><X size={13} /> Reject</Button>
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

          {/* ACTIVE STOCK RESERVATIONS */}
          {section === 'reservations' && (
            <div className="ui-card">
              <div style={{ fontWeight: 700, marginBottom: '0.75rem' }}>Active Stock Reservations ({reservations.length})</div>
              {reservations.length === 0 ? (
                <EmptyState title="No active stock reservations" description="Accepted dine-in, QR, and parcel orders reserve required ingredients here until billed or cancelled." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Ingredient</th>
                        <th>Product / Source</th>
                        <th>Table / Location</th>
                        <th>Reserved Qty</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {reservations.map((r) => (
                        <tr key={r.id}>
                          <td><strong>{r.ingredient_name}</strong> <span className="mono text-xs">({r.sku})</span></td>
                          <td>{r.product_name || '—'} <span className="text-xs text-muted">({r.source_type})</span></td>
                          <td>{r.table_label || r.location_name}</td>
                          <td className="mono"><strong>{Number(r.reserved_quantity).toFixed(2)} {r.uom_code}</strong></td>
                          <td><Badge variant="warning">{r.status}</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScrollContainer>
              )}
            </div>
          )}

          {/* BATCH PRODUCTION */}
          {section === 'batch' && (
            <div className="ui-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
                <div style={{ fontWeight: 700 }}>Batch Production Runs ({batchProductions.length})</div>
                {canManage && (
                  <Button size="sm" variant="primary" onClick={async () => {
                    try {
                      const dash = await api.inventory.getRecipeDashboard({});
                      const prods = (dash?.data?.products || []).filter((p) => p.hasActiveRecipe);
                      const details = await Promise.all(prods.slice(0, 30).map((p) => api.inventory.getRecipeCosting(p.id).catch(() => null)));
                      setBatchRecipes(details.map((d) => d?.data?.recipe).filter((r) => r && r.is_batch_recipe && r.prepared_inventory_item_id));
                    } catch { setBatchRecipes([]); }
                    setShowBatchModal(true);
                  }}><Plus size={14} /> Record Batch</Button>
                )}
              </div>
              {batchProductions.length === 0 ? (
                <EmptyState title="No batch productions recorded" description="Record batch runs for prepared intermediates (e.g. brownies, sauces) to deduct raw ingredients and stock finished portions." />
              ) : (
                <TableScrollContainer>
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Batch #</th>
                        <th>Recipe / Prepared Item</th>
                        <th>Usable Output</th>
                        <th>Wastage</th>
                        <th>Total Raw Cost</th>
                        <th>Unit Cost</th>
                        <th>By</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batchProductions.map((bp) => (
                        <tr key={bp.id}>
                          <td className="mono"><strong>{bp.batch_number}</strong></td>
                          <td>{bp.product_name} {bp.prepared_item_name ? `→ ${bp.prepared_item_name}` : ''}</td>
                          <td className="mono">{Number(bp.actual_usable_output).toFixed(2)}</td>
                          <td className="mono">{Number(bp.wastage_quantity || 0).toFixed(2)}</td>
                          <td className="mono">₹{Number(bp.total_raw_cost).toFixed(2)}</td>
                          <td className="mono">₹{Number(bp.unit_cost_produced).toFixed(2)}</td>
                          <td>{bp.created_by_name}</td>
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

      {/* Batch Production Modal */}
      {showBatchModal && (
        <Modal isOpen={showBatchModal} onClose={() => setShowBatchModal(false)} title="Record Batch Production">
          <form onSubmit={handleRecordBatch} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <select className="form-control" required value={batchForm.recipeId} onChange={(e) => setBatchForm({ ...batchForm, recipeId: e.target.value })}>
              <option value="">Select Batch Recipe...</option>
              {batchRecipes.map((r) => <option key={r.id} value={r.id}>{r.recipe_name || 'Batch Recipe'} (v{r.version})</option>)}
            </select>
            <select className="form-control" value={batchForm.locationId} onChange={(e) => setBatchForm({ ...batchForm, locationId: e.target.value })}>
              <option value="">Default Location</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0.5rem' }}>
              <input className="form-control" type="number" step="0.01" placeholder="Batches" value={batchForm.batchesCount} onChange={(e) => setBatchForm({ ...batchForm, batchesCount: e.target.value })} />
              <input className="form-control" type="number" step="0.01" required placeholder="Usable Output" value={batchForm.actualUsableOutput} onChange={(e) => setBatchForm({ ...batchForm, actualUsableOutput: e.target.value })} />
              <input className="form-control" type="number" step="0.01" placeholder="Wastage" value={batchForm.wastageQuantity} onChange={(e) => setBatchForm({ ...batchForm, wastageQuantity: e.target.value })} />
            </div>
            <input className="form-control" placeholder="Notes (optional)" value={batchForm.notes} onChange={(e) => setBatchForm({ ...batchForm, notes: e.target.value })} />
            <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Recording...' : 'Record Batch Production'}</Button>
          </form>
        </Modal>
      )}

      {/* Supplier Modal */}
      {showSupplierModal && (
        <Modal isOpen={showSupplierModal} onClose={() => setShowSupplierModal(false)} title="Add Supplier">
          <form onSubmit={handleSaveSupplier} style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            <div><label className="form-label">Supplier Name *</label><input className="form-control" value={supForm.name} onChange={(e) => setSupForm({ ...supForm, name: e.target.value })} required /></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div><label className="form-label">Code</label><input className="form-control" value={supForm.code} onChange={(e) => setSupForm({ ...supForm, code: e.target.value })} /></div>
              <div><label className="form-label">Contact Person</label><input className="form-control" value={supForm.contactPerson} onChange={(e) => setSupForm({ ...supForm, contactPerson: e.target.value })} /></div>
              <div><label className="form-label">Phone</label><input className="form-control" value={supForm.phone} onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })} /></div>
              <div><label className="form-label">Payment Terms</label><input className="form-control" value={supForm.paymentTerms} onChange={(e) => setSupForm({ ...supForm, paymentTerms: e.target.value })} /></div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowSupplierModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Save Supplier'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Supplier Detail Modal */}
      {supplierDetail && (
        <Modal isOpen={Boolean(supplierDetail)} onClose={() => setSupplierDetail(null)} maxWidth="720px" title={`Supplier — ${supplierDetail.name}`}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.5rem' }}>
              <div className="ui-card" style={{ marginBottom: 0 }}>
                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>Total Purchased</div>
                <div style={{ fontWeight: 700 }}>₹{Number(supplierDetail.total_purchased || 0).toFixed(2)}</div>
              </div>
              <div className="ui-card" style={{ marginBottom: 0 }}>
                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>Total Paid</div>
                <div style={{ fontWeight: 700 }}>₹{Number(supplierDetail.total_paid || 0).toFixed(2)}</div>
              </div>
              <div className="ui-card" style={{ marginBottom: 0 }}>
                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>Outstanding</div>
                <div style={{ fontWeight: 700, color: '#B45309' }}>₹{Number(supplierDetail.outstanding_balance || 0).toFixed(2)}</div>
              </div>
            </div>
            <div style={{ fontWeight: 700 }}>Recent Purchases ({supplierDetail.purchases?.length || 0})</div>
            {(supplierDetail.purchases || []).slice(0, 5).map((p) => (
              <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', borderBottom: '1px solid #E2E8F0', paddingBottom: '0.35rem' }}>
                <span className="mono">{p.purchase_number} ({p.invoice_reference || 'No ref'})</span>
                <span>₹{Number(p.total_amount).toFixed(2)} · {p.status}</span>
              </div>
            ))}
          </div>
        </Modal>
      )}

      {/* Supplier Payment Modal */}
      {showPayModal && (
        <Modal isOpen={showPayModal} onClose={() => setShowPayModal(false)} title="Record Supplier Payment">
          <form onSubmit={handleRecordPayment} style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            <div><label className="form-label">Amount (₹) *</label><input type="number" step="0.01" min="0.01" className="form-control" value={payForm.amount} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} required /></div>
            <div><label className="form-label">Payment Method</label><select className="form-control" value={payForm.paymentMethod} onChange={(e) => setPayForm({ ...payForm, paymentMethod: e.target.value })}><option value="CASH">Cash</option><option value="BANK_TRANSFER">Bank Transfer</option><option value="UPI">UPI</option></select></div>
            <div><label className="form-label">Reference Number</label><input className="form-control" value={payForm.referenceNumber} onChange={(e) => setPayForm({ ...payForm, referenceNumber: e.target.value })} /></div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowPayModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Record Payment'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Opening Stock Modal */}
      {showOpeningModal && (
        <Modal isOpen={showOpeningModal} onClose={() => setShowOpeningModal(false)} title="Initialize Opening Stock">
          <form onSubmit={handleInitializeOpening} style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            <div><label className="form-label">Location</label><select className="form-control" value={openingForm.locationId} onChange={(e) => setOpeningForm({ ...openingForm, locationId: e.target.value })}>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
            <div><label className="form-label">Ingredient *</label><select className="form-control" value={openingForm.inventoryItemId} onChange={(e) => setOpeningForm({ ...openingForm, inventoryItemId: e.target.value })} required><option value="">Select ingredient...</option>{itemsList.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.uom_code})</option>)}</select></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div><label className="form-label">Quantity *</label><input type="number" step="0.0001" min="0" className="form-control" value={openingForm.quantity} onChange={(e) => setOpeningForm({ ...openingForm, quantity: e.target.value })} required /></div>
              <div><label className="form-label">Unit</label><select className="form-control" value={openingForm.uomId} onChange={(e) => setOpeningForm({ ...openingForm, uomId: e.target.value })}><option value="">Base Unit</option>{uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}</select></div>
            </div>
            <div><label className="form-label">Total Valuation (₹, optional)</label><input type="number" step="0.01" min="0" className="form-control" value={openingForm.totalCost} onChange={(e) => setOpeningForm({ ...openingForm, totalCost: e.target.value })} /></div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowOpeningModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Initialize'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* New Purchase / Receipt Modal */}
      {showPurchaseModal && (
        <Modal isOpen={showPurchaseModal} onClose={() => setShowPurchaseModal(false)} maxWidth="640px" title="New Stock Purchase / Receipt">
          <form onSubmit={handleCreatePurchase} style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div><label className="form-label">Supplier</label><select className="form-control" value={purchForm.supplierId} onChange={(e) => setPurchForm({ ...purchForm, supplierId: e.target.value })}><option value="">Select supplier...</option>{suppliers.filter((s) => s.is_active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
              <div><label className="form-label">Location</label><select className="form-control" value={purchForm.locationId} onChange={(e) => setPurchForm({ ...purchForm, locationId: e.target.value })}>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
              <div><label className="form-label">Supplier Invoice Ref</label><input className="form-control" value={purchForm.invoiceReference} onChange={(e) => setPurchForm({ ...purchForm, invoiceReference: e.target.value })} /></div>
              <div><label className="form-label">Status</label><select className="form-control" value={purchForm.status} onChange={(e) => setPurchForm({ ...purchForm, status: e.target.value })}><option value="RECEIVED">Receive Immediately</option><option value="ORDERED">Ordered (Receive Later)</option></select></div>
              <div><label className="form-label">Ingredient *</label><select className="form-control" value={purchForm.inventoryItemId} onChange={(e) => setPurchForm({ ...purchForm, inventoryItemId: e.target.value })} required><option value="">Select ingredient...</option>{itemsList.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.uom_code})</option>)}</select></div>
              <div><label className="form-label">Quantity *</label><input type="number" step="0.0001" min="0.0001" className="form-control" value={purchForm.quantity} onChange={(e) => setPurchForm({ ...purchForm, quantity: e.target.value })} required /></div>
              <div><label className="form-label">Purchase Unit</label><select className="form-control" value={purchForm.uomId} onChange={(e) => setPurchForm({ ...purchForm, uomId: e.target.value })}><option value="">Base Unit</option>{uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}</select></div>
              <div><label className="form-label">Unit Cost (₹)</label><input type="number" step="0.01" min="0" className="form-control" value={purchForm.unitCost} onChange={(e) => setPurchForm({ ...purchForm, unitCost: e.target.value })} /></div>
              <div><label className="form-label">Batch #</label><input className="form-control" value={purchForm.batchNumber} onChange={(e) => setPurchForm({ ...purchForm, batchNumber: e.target.value })} /></div>
              <div><label className="form-label">Expiry Date</label><input type="date" className="form-control" value={purchForm.expiryDate} onChange={(e) => setPurchForm({ ...purchForm, expiryDate: e.target.value })} /></div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowPurchaseModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Save Purchase'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Wastage / Adjustment Modal */}
      {showWastageModal && (
        <Modal isOpen={showWastageModal} onClose={() => setShowWastageModal(false)} title="Record Wastage / Stock Adjustment">
          <form onSubmit={handleSubmitWastage} style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div><label className="form-label">Type</label><select className="form-control" value={wastageForm.adjustmentType} onChange={(e) => setWastageForm({ ...wastageForm, adjustmentType: e.target.value })}><option value="WASTAGE">Wastage / Spoilage</option><option value="DECREASE">Decrease</option><option value="INCREASE">Increase</option><option value="RETURN_RESTOCK">Return Restock</option></select></div>
              <div><label className="form-label">Location</label><select className="form-control" value={wastageForm.locationId} onChange={(e) => setWastageForm({ ...wastageForm, locationId: e.target.value })}>{locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
            </div>
            <div><label className="form-label">Ingredient *</label><select className="form-control" value={wastageForm.inventoryItemId} onChange={(e) => setWastageForm({ ...wastageForm, inventoryItemId: e.target.value })} required><option value="">Select ingredient...</option>{itemsList.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.uom_code})</option>)}</select></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <div><label className="form-label">Quantity *</label><input type="number" step="0.0001" min="0.0001" className="form-control" value={wastageForm.quantity} onChange={(e) => setWastageForm({ ...wastageForm, quantity: e.target.value })} required /></div>
              <div><label className="form-label">Unit</label><select className="form-control" value={wastageForm.uomId} onChange={(e) => setWastageForm({ ...wastageForm, uomId: e.target.value })}><option value="">Base Unit</option>{uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}</select></div>
            </div>
            <div><label className="form-label">Reason *</label><input className="form-control" placeholder="e.g. Expired milk, spilled, damaged" value={wastageForm.reason} onChange={(e) => setWastageForm({ ...wastageForm, reason: e.target.value })} required /></div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <Button type="button" variant="secondary" onClick={() => setShowWastageModal(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving...' : 'Submit'}</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
