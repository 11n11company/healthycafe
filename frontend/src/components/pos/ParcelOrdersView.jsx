import React, { useState, useEffect, useCallback } from 'react';
import { Package, RotateCcw, XCircle, Eye, Plus, Minus, ArrowLeft, Printer } from 'lucide-react';
import { Button } from '../common/Button';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { Modal } from '../common/Modal';
import { SearchBar, ResponsiveTabs, TableScrollContainer, EmptyState } from '../common/PagePrimitives';
import { useAuth } from '../../context/AuthContext';
import { api, generateUUID } from '../../services/api';

function formatMoney(val) {
  return `₹${Number(val || 0).toFixed(2)}`;
}

export function ParcelOrdersView({ onBack, onLoadIntoPos = null }) {
  const { hasRole, hasPermission } = useAuth();
  const isAdminOrManager = hasRole('ADMIN', 'STORE_MANAGER');
  const canReopen = hasRole('ADMIN', 'STORE_MANAGER', 'CASHIER') || hasPermission('orders:parcel_reopen');
  const canCancelOrder = hasRole('ADMIN', 'STORE_MANAGER', 'CASHIER') || hasPermission('orders:cancel_parcel');
  const canCancelItems = hasRole('ADMIN', 'STORE_MANAGER', 'CASHIER') || hasPermission('orders:cancel_items');

  const [tab, setTab] = useState('active'); // 'active' | 'completed'
  const [preset, setPreset] = useState('today');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [search, setSearch] = useState('');

  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [printingOrderId, setPrintingOrderId] = useState(null);

  // Selected Order Detail / Reopen Modal
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Reopen / Add Items state
  const [reopenModalOpen, setReopenModalOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [catalogProducts, setCatalogProducts] = useState([]);
  const [productSearch, setProductSearch] = useState('');
  const [editItems, setEditItems] = useState([]);
  const [submittingUpdate, setSubmittingUpdate] = useState(false);

  // Cancel Modal state (full or partial)
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [cancelTargetOrder, setCancelTargetOrder] = useState(null);
  const [cancelScope, setCancelScope] = useState('FULL_ORDER'); // 'FULL_ORDER' | 'PARTIAL_ITEMS'
  const [cancelItemQtys, setCancelItemQtys] = useState({});
  const [cancelReason, setCancelReason] = useState('');
  const [submittingCancel, setSubmittingCancel] = useState(false);

  const loadOrders = useCallback(async () => {
    if (preset === 'custom' && (!startDate || !endDate)) return;
    setLoading(true);
    setError(null);
    try {
      const params = { tab, preset, search: search.trim() || undefined };
      if (preset === 'custom') {
        params.startDate = startDate;
        params.endDate = endDate;
      }
      const res = await api.parcelOrders.list(params);
      setOrders(res?.data || []);
    } catch (err) {
      setError(err.message || 'Failed to load parcel orders.');
    } finally {
      setLoading(false);
    }
  }, [tab, preset, startDate, endDate, search]);

  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  useEffect(() => {
    api.products.list({ is_active: true, limit: 150 })
      .then((res) => setCatalogProducts(res?.data || []))
      .catch(() => {});
  }, []);

  const openOrderDetail = async (order) => {
    setDetailLoading(true);
    setSelectedOrder(order);
    try {
      const res = await api.parcelOrders.get(order.id);
      if (res?.data) setSelectedOrder(res.data);
    } catch {
      // keep summary order
    } finally {
      setDetailLoading(false);
    }
  };

  const handleReopenAndEdit = async (order) => {
    setFeedback(null);
    setError(null);
    try {
      if (order.status !== 'REOPENED') {
        await api.parcelOrders.reopen(
          order.id,
          reopenReason.trim() || 'Cashier reopened parcel order for updates',
          generateUUID()
        );
      }
      const res = await api.parcelOrders.get(order.id);
      const fresh = res?.data || order;
      setSelectedOrder(fresh);
      setEditItems(
        (fresh.items || [])
          .filter((it) => it.kot_status !== 'CANCELLED' && it.quantity > 0)
          .map((it) => ({
            productId: it.product_id,
            productName: it.product_name_snapshot,
            brandName: it.brand_name_snapshot,
            unitPrice: Number(it.unit_price),
            originalQty: it.quantity,
            sentQty: it.sent_quantity || 0,
            quantity: it.quantity,
            isKitchenItem: Boolean(it.is_kitchen_item),
            notes: it.notes || ''
          }))
      );
      setReopenReason('');
      setReopenModalOpen(true);
      await loadOrders();
    } catch (err) {
      setError(err.message || 'Failed to reopen parcel order.');
    }
  };

  const handleAddCatalogProduct = (prod) => {
    setEditItems((prev) => {
      const idx = prev.findIndex((p) => p.productId === prod.id);
      if (idx >= 0) {
        return prev.map((p, i) => (i === idx ? { ...p, quantity: p.quantity + 1 } : p));
      }
      return [
        ...prev,
        {
          productId: prod.id,
          productName: prod.name,
          brandName: prod.brand_name || 'HealthyCafe',
          unitPrice: Number(prod.selling_price || prod.base_price || 0),
          originalQty: 0,
          sentQty: 0,
          quantity: 1,
          isKitchenItem: Boolean(prod.is_kitchen_item),
          notes: ''
        }
      ];
    });
  };

  const handleSaveReopenedOrder = async (sendKot = true) => {
    if (!selectedOrder) return;
    setSubmittingUpdate(true);
    setError(null);
    try {
      const res = await api.parcelOrders.update(
        selectedOrder.id,
        {
          items: editItems.map((it) => ({
            productId: it.productId,
            quantity: it.quantity,
            notes: it.notes || null
          })),
          sendKot
        },
        generateUUID()
      );
      setFeedback({ type: 'success', message: res?.data?.message || 'Parcel order updated and incremental KOT dispatched.' });
      setReopenModalOpen(false);
      await loadOrders();
      await openOrderDetail(selectedOrder);
    } catch (err) {
      alert(err.message || 'Failed to update parcel order.');
    } finally {
      setSubmittingUpdate(false);
    }
  };

  const handlePrintBill = async (ord) => {
    if (!ord) return;
    setError(null);
    setFeedback(null);

    if (ord.invoice_id && ord.invoice_payment_status === 'PAID') {
      setPrintingOrderId(ord.id);
      try {
        await api.billing.printReceipt(ord.invoice_id);
        setFeedback({
          type: 'success',
          message: `Receipt print job sent for ${ord.invoice_number || ord.parcel_order_number}.`
        });
      } catch (err) {
        setError(err.message || 'Failed to print receipt.');
      } finally {
        setPrintingOrderId(null);
      }
      return;
    }

    if (onLoadIntoPos) {
      setPrintingOrderId(ord.id);
      try {
        let orderToLoad = ord;
        if (!Array.isArray(orderToLoad.items) || orderToLoad.items.length === 0) {
          const res = await api.parcelOrders.get(orderToLoad.id);
          if (res?.data) orderToLoad = res.data;
        }
        onLoadIntoPos(orderToLoad);
        setSelectedOrder(null);
      } catch (err) {
        setError(err.message || 'Failed to load parcel order into POS billing.');
      } finally {
        setPrintingOrderId(null);
      }
    }
  };

  const openCancelModal = (order) => {
    const activeItems = (order.items || []).filter((it) => it.kot_status !== 'CANCELLED' && it.quantity > 0);
    const initQtys = {};
    activeItems.forEach((it) => {
      initQtys[it.id] = 0;
    });
    setCancelTargetOrder(order);
    setCancelScope('FULL_ORDER');
    setCancelItemQtys(initQtys);
    setCancelReason('');
    setCancelModalOpen(true);
  };

  const handleConfirmCancel = async () => {
    if (!cancelTargetOrder) return;
    if (!cancelReason.trim()) {
      alert('Please enter a cancellation reason.');
      return;
    }

    let itemsPayload = null;
    if (cancelScope === 'PARTIAL_ITEMS') {
      itemsPayload = Object.entries(cancelItemQtys)
        .filter(([, qty]) => Number(qty) > 0)
        .map(([itemId, quantity]) => ({ itemId, quantity: Number(quantity) }));
      if (itemsPayload.length === 0) {
        alert('Select at least one item quantity to cancel.');
        return;
      }
    }

    setSubmittingCancel(true);
    try {
      const res = await api.parcelOrders.cancel(
        cancelTargetOrder.id,
        {
          reason: cancelReason.trim(),
          items: itemsPayload
        },
        generateUUID()
      );
      setCancelModalOpen(false);
      setFeedback({ type: 'success', message: res?.data?.message || 'Cancellation processed and kitchen notified.' });
      await loadOrders();
      if (selectedOrder?.id === cancelTargetOrder.id) {
        await openOrderDetail(cancelTargetOrder);
      }
    } catch (err) {
      alert(err.message || 'Failed to cancel parcel order.');
    } finally {
      setSubmittingCancel(false);
    }
  };

  const filteredCatalog = catalogProducts.filter((p) => {
    if (!productSearch.trim()) return true;
    const q = productSearch.trim().toLowerCase();
    return (p.name || '').toLowerCase().includes(q) || (p.item_code || p.sku || '').toLowerCase().includes(q);
  }).slice(0, 12);

  const previouslySentItems = editItems.filter((it) => it.sentQty > 0);
  const newlyAddedOrIncreased = editItems.filter((it) => it.quantity > it.sentQty);
  const updatedOrderTotal = editItems.reduce((sum, it) => sum + it.unitPrice * it.quantity, 0);

  return (
    <section className="invoice-history-page" role="region" aria-label="Parcel Orders">
      <div className="invoice-history-page__inner">
        <div className="ui-page-header" style={{ marginBottom: 0 }}>
          <div>
            <h1 className="ui-page-title">Parcel Orders</h1>
            <p className="ui-page-desc">Track active parcel orders, reopen orders for additional items, or issue cancellations.</p>
          </div>
          {onBack && (
            <Button variant="secondary" onClick={onBack}>
              <ArrowLeft className="ui-icon" aria-hidden="true" />
              Back to POS
            </Button>
          )}
        </div>

        {error && <Alert type="error" message={error} />}
        {feedback && <Alert type={feedback.type} message={feedback.message} />}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
          <ResponsiveTabs
            tabs={[
              { id: 'active', label: 'Active Parcel Orders' },
              { id: 'completed', label: 'Completed / Previous Parcel Orders' }
            ]}
            activeId={tab}
            onSelect={setTab}
          />

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <SearchBar
              value={search}
              onChange={setSearch}
              onClear={() => setSearch('')}
              placeholder="Search parcel ref, customer, phone..."
            />

            <select
              className="form-control"
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
              aria-label="Date filter"
              style={{ width: '160px', height: '38px' }}
            >
              <option value="today">Today</option>
              <option value="yesterday">Yesterday</option>
              <option value="this_week">This Week</option>
              <option value="this_month">This Month</option>
              <option value="custom">Custom Range</option>
            </select>

            {preset === 'custom' && (
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                <input type="date" className="form-control" value={startDate} onChange={(e) => setStartDate(e.target.value)} style={{ width: '140px', height: '38px' }} />
                <input type="date" className="form-control" value={endDate} onChange={(e) => setEndDate(e.target.value)} style={{ width: '140px', height: '38px' }} />
              </div>
            )}
          </div>
        </div>

        {/* Parcel Orders Table */}
        <div className="admin-table-card">
          <TableScrollContainer>
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Parcel Ref</th>
                  <th>Customer</th>
                  <th>Date &amp; Time</th>
                  <th>Original Items</th>
                  <th className="text-right">Current Total</th>
                  <th>Order Status</th>
                  <th>Cashier</th>
                  <th>KOT Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan="9" style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>
                      Loading parcel orders...
                    </td>
                  </tr>
                ) : orders.length === 0 ? (
                  <tr>
                    <td colSpan="9" style={{ padding: '16px' }}>
                      <EmptyState
                        icon={<Package className="ui-icon" aria-hidden="true" />}
                        title="No Parcel Orders"
                        description="No parcel orders match the selected tab and date range."
                      />
                    </td>
                  </tr>
                ) : (
                  orders.map((ord) => {
                    const activeItems = (ord.items || []).filter((i) => i.kot_status !== 'CANCELLED' && i.quantity > 0);
                    const isEligibleForReopen = canReopen && ord.status !== 'CANCELLED' && ord.invoice_payment_status !== 'VOIDED';
                    const isEligibleForCancel = (canCancelOrder || canCancelItems) && ord.status !== 'CANCELLED' && (isAdminOrManager || ord.invoice_payment_status !== 'PAID');

                    return (
                      <tr key={ord.id}>
                        <td className="mono font-bold" style={{ color: 'var(--color-primary)' }}>
                          {ord.parcel_order_number}
                          {ord.revision_number > 1 && (
                            <span className="text-xs text-muted" style={{ marginLeft: '6px' }}>
                              (Rev {ord.revision_number})
                            </span>
                          )}
                        </td>
                        <td className="text-sm">
                          {ord.customer_name || 'Walk-in'}
                          {ord.customer_phone && <div className="text-xs text-muted mono">{ord.customer_phone}</div>}
                        </td>
                        <td className="text-xs text-secondary">
                          {new Date(ord.created_at).toLocaleString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                            hour12: true
                          })}
                        </td>
                        <td className="text-xs">
                          {activeItems.slice(0, 2).map((it) => `${it.quantity}x ${it.product_name_snapshot}`).join(', ')}
                          {activeItems.length > 2 && ` +${activeItems.length - 2} more`}
                        </td>
                        <td className="text-right mono font-bold">{formatMoney(ord.total_amount)}</td>
                        <td><Badge status={ord.status} /></td>
                        <td className="text-sm">{ord.cashier_name_snapshot}</td>
                        <td><Badge status={ord.kot_status} /></td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: '6px' }}>
                            <Button variant="outline" size="sm" onClick={() => openOrderDetail(ord)}>
                              <Eye className="ui-icon" aria-hidden="true" />
                              <span>Details</span>
                            </Button>
                            {ord.status !== 'CANCELLED' &&
                              ord.invoice_payment_status !== 'VOIDED' &&
                              ((ord.invoice_id && ord.invoice_payment_status === 'PAID') ||
                                (onLoadIntoPos && ord.invoice_payment_status !== 'PAID')) && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={printingOrderId === ord.id}
                                  onClick={() => handlePrintBill(ord)}
                                >
                                  <Printer className="ui-icon" aria-hidden="true" />
                                  <span>{printingOrderId === ord.id ? 'Printing...' : 'Print Bill'}</span>
                                </Button>
                              )}
                            {isEligibleForReopen && (
                              <Button variant="primary" size="sm" onClick={() => handleReopenAndEdit(ord)}>
                                <RotateCcw className="ui-icon" aria-hidden="true" />
                                <span>Reopen Order</span>
                              </Button>
                            )}
                            {isEligibleForCancel && (
                              <Button variant="danger" size="sm" onClick={() => openCancelModal(ord)}>
                                <XCircle className="ui-icon" aria-hidden="true" />
                                <span>Cancel</span>
                              </Button>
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

        {/* Order Details Modal */}
        {selectedOrder && !reopenModalOpen && (
          <Modal
            isOpen={!!selectedOrder}
            onClose={() => setSelectedOrder(null)}
            title={`Parcel Order: ${selectedOrder.parcel_order_number}`}
            subtitle={`Status: ${selectedOrder.status} • Revision #${selectedOrder.revision_number || 1}`}
            maxWidth="760px"
            footer={
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap', width: '100%' }}>
                {selectedOrder.status !== 'CANCELLED' &&
                  selectedOrder.invoice_payment_status !== 'VOIDED' &&
                  ((selectedOrder.invoice_id && selectedOrder.invoice_payment_status === 'PAID') ||
                    (onLoadIntoPos && selectedOrder.invoice_payment_status !== 'PAID')) && (
                    <Button
                      variant="secondary"
                      disabled={printingOrderId === selectedOrder.id}
                      onClick={() => handlePrintBill(selectedOrder)}
                    >
                      <Printer className="ui-icon" aria-hidden="true" />
                      <span>{printingOrderId === selectedOrder.id ? 'Printing...' : 'Print Bill'}</span>
                    </Button>
                  )}
                {canReopen && selectedOrder.status !== 'CANCELLED' && selectedOrder.invoice_payment_status !== 'VOIDED' && (
                  <Button variant="primary" onClick={() => handleReopenAndEdit(selectedOrder)}>
                    <RotateCcw className="ui-icon" aria-hidden="true" />
                    <span>Reopen Order</span>
                  </Button>
                )}
                {(canCancelOrder || canCancelItems) && selectedOrder.status !== 'CANCELLED' && selectedOrder.invoice_payment_status !== 'PAID' && (
                  <Button variant="danger" onClick={() => openCancelModal(selectedOrder)}>
                    <XCircle className="ui-icon" aria-hidden="true" />
                    <span>Cancel Parcel Order</span>
                  </Button>
                )}
                <Button variant="outline" onClick={() => setSelectedOrder(null)}>
                  Close
                </Button>
              </div>
            }
          >
            {detailLoading ? (
              <div style={{ padding: '20px', textAlign: 'center' }}>Loading order history...</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px', padding: '12px', background: 'var(--color-surface-muted)', borderRadius: '8px' }}>
                  <div>
                    <div className="text-xs text-muted">Customer</div>
                    <div className="font-bold">{selectedOrder.customer_name || 'Walk-in'}</div>
                    {selectedOrder.customer_phone && <div className="text-xs mono">{selectedOrder.customer_phone}</div>}
                  </div>
                  <div>
                    <div className="text-xs text-muted">Cashier</div>
                    <div className="font-bold">{selectedOrder.cashier_name_snapshot}</div>
                  </div>
                  <div>
                    <div className="text-xs text-muted">Invoice</div>
                    <div className="mono font-bold">{selectedOrder.invoice_number || 'Unbilled'}</div>
                    {selectedOrder.invoice_payment_status && <Badge status={selectedOrder.invoice_payment_status} />}
                  </div>
                  <div>
                    <div className="text-xs text-muted">Current Total</div>
                    <div className="mono font-bold" style={{ color: 'var(--color-primary)' }}>
                      {formatMoney(selectedOrder.total_amount)}
                    </div>
                  </div>
                </div>

                <div>
                  <h4 style={{ margin: '0 0 8px 0', fontSize: '0.9rem' }}>Order Items</h4>
                  <TableScrollContainer>
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>Item</th>
                          <th className="text-right">Qty</th>
                          <th className="text-right">Sent to Kitchen</th>
                          <th className="text-right">Cancelled</th>
                          <th>Status</th>
                          <th className="text-right">Line Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(selectedOrder.items || []).map((it) => (
                          <tr key={it.id}>
                            <td className="font-bold">{it.product_name_snapshot}</td>
                            <td className="text-right mono">{it.quantity}</td>
                            <td className="text-right mono">{it.sent_quantity || 0}</td>
                            <td className="text-right mono">{it.cancelled_quantity || 0}</td>
                            <td><Badge status={it.kot_status} /></td>
                            <td className="text-right mono">{formatMoney(Number(it.unit_price) * it.quantity)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableScrollContainer>
                </div>

                {selectedOrder.kots && selectedOrder.kots.length > 0 && (
                  <div>
                    <h4 style={{ margin: '0 0 8px 0', fontSize: '0.9rem' }}>KOT History ({selectedOrder.kots.length} batch/es)</h4>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      {selectedOrder.kots.map((k) => (
                        <div key={k.id} style={{ padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.82rem' }}>
                          <div>
                            <strong className="mono">{k.kot_number}</strong> (Batch #{k.batch_number})
                            {k.is_additional && <span className="ui-badge ui-badge--warning" style={{ marginLeft: '6px' }}>Additional</span>}
                          </div>
                          <Badge status={k.status} />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {selectedOrder.revisions && selectedOrder.revisions.length > 0 && (
                  <div>
                    <h4 style={{ margin: '0 0 8px 0', fontSize: '0.9rem' }}>Revision Audit Trail</h4>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.78rem', color: 'var(--color-text-secondary)' }}>
                      {selectedOrder.revisions.map((rev) => (
                        <div key={rev.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: '1px solid var(--color-border)' }}>
                          <span>
                            <strong>Rev #{rev.revision_number}</strong> · {rev.action} by {rev.performed_by_name}
                          </span>
                          <span>{new Date(rev.created_at).toLocaleString('en-IN')}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </Modal>
        )}

        {/* Reopen & Incremental Update Modal */}
        {reopenModalOpen && selectedOrder && (
          <Modal
            isOpen={reopenModalOpen}
            onClose={() => setReopenModalOpen(false)}
            title={`Reopen Parcel Order — ${selectedOrder.parcel_order_number}`}
            subtitle="Previously sent items are preserved separately from newly added items."
            maxWidth="840px"
            footer={
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'space-between', width: '100%', flexWrap: 'wrap' }}>
                <div className="mono font-bold" style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <span>Updated Total: {formatMoney(updatedOrderTotal)}</span>
                  {selectedOrder.invoice_payment_status === 'PAID' && (
                    <span className="ui-badge ui-badge--warning">
                      Original Invoice Paid — Supplemental Charge Applies for New Items
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <Button variant="outline" onClick={() => setReopenModalOpen(false)} disabled={submittingUpdate}>
                    Cancel
                  </Button>
                  <Button
                    variant="primary"
                    onClick={() => handleSaveReopenedOrder(true)}
                    loading={submittingUpdate}
                  >
                    Save &amp; Send Additional KOT
                  </Button>
                </div>
              </div>
            }
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '16px' }}>
              {/* Left: Add Items */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <h4 style={{ margin: 0, fontSize: '0.92rem' }}>Add New Items</h4>
                <SearchBar
                  value={productSearch}
                  onChange={setProductSearch}
                  onClear={() => setProductSearch('')}
                  placeholder="Search menu item or code..."
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '300px', overflowY: 'auto' }}>
                  {filteredCatalog.map((prod) => (
                    <button
                      key={prod.id}
                      type="button"
                      onClick={() => handleAddCatalogProduct(prod)}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '8px 12px',
                        border: '1px solid var(--color-border)',
                        borderRadius: '8px',
                        background: 'var(--color-surface)',
                        cursor: 'pointer',
                        textAlign: 'left'
                      }}
                    >
                      <div>
                        <div className="font-bold text-sm">{prod.name}</div>
                        <div className="text-xs text-muted">{prod.item_code || prod.sku}</div>
                      </div>
                      <div className="mono font-bold text-sm" style={{ color: 'var(--color-primary)' }}>
                        +{formatMoney(prod.selling_price || prod.base_price)}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Right: Previously Sent vs Newly Added */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                  <h4 style={{ margin: '0 0 6px 0', fontSize: '0.88rem', color: 'var(--color-text-muted)' }}>
                    Previously Sent Items (Original KOT History)
                  </h4>
                  {previouslySentItems.length === 0 ? (
                    <div className="text-xs text-muted">No items previously sent to kitchen.</div>
                  ) : (
                    previouslySentItems.map((it) => (
                      <div key={it.productId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 10px', background: 'var(--color-surface-muted)', borderRadius: '6px', marginBottom: '4px', fontSize: '0.84rem' }}>
                        <span>{it.productName} <span className="text-xs text-muted">(Sent: {it.sentQty})</span></span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            className="ui-btn ui-btn--outline ui-btn--sm"
                            disabled={it.quantity <= it.sentQty}
                            onClick={() => setEditItems((prev) => prev.map((p) => p.productId === it.productId ? { ...p, quantity: Math.max(p.sentQty, p.quantity - 1) } : p))}
                          >
                            <Minus size={12} />
                          </button>
                          <span className="mono font-bold">{it.quantity}</span>
                          <button
                            type="button"
                            className="ui-btn ui-btn--outline ui-btn--sm"
                            onClick={() => setEditItems((prev) => prev.map((p) => p.productId === it.productId ? { ...p, quantity: p.quantity + 1 } : p))}
                          >
                            <Plus size={12} />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <div>
                  <h4 style={{ margin: '0 0 6px 0', fontSize: '0.88rem', color: 'var(--color-primary)' }}>
                    New / Additional Items for Incremental KOT
                  </h4>
                  {newlyAddedOrIncreased.length === 0 ? (
                    <div className="text-xs text-muted">Tap menu items on the left to add to this order.</div>
                  ) : (
                    newlyAddedOrIncreased.map((it) => (
                      <div key={`new-${it.productId}`} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 10px', background: 'var(--color-primary-tint)', border: '1px solid var(--color-border-strong)', borderRadius: '6px', marginBottom: '4px', fontSize: '0.84rem' }}>
                        <span>
                          <strong>+{it.quantity - it.sentQty}x</strong> {it.productName}
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            className="ui-btn ui-btn--outline ui-btn--sm"
                            onClick={() => setEditItems((prev) => prev.map((p) => p.productId === it.productId ? { ...p, quantity: Math.max(p.sentQty, p.quantity - 1) } : p).filter((p) => p.quantity > 0 || p.sentQty > 0))}
                          >
                            <Minus size={12} />
                          </button>
                          <span className="mono font-bold">{formatMoney(it.unitPrice * (it.quantity - it.sentQty))}</span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </Modal>
        )}

        {/* Cancel Parcel Order / Items Confirmation Modal */}
        {cancelModalOpen && cancelTargetOrder && (
          <Modal
            isOpen={cancelModalOpen}
            onClose={() => !submittingCancel && setCancelModalOpen(false)}
            title={`Cancel Parcel Order — ${cancelTargetOrder.parcel_order_number}`}
            maxWidth="560px"
            footer={
              <>
                <Button variant="outline" onClick={() => setCancelModalOpen(false)} disabled={submittingCancel}>
                  Keep Order
                </Button>
                <Button variant="danger" onClick={handleConfirmCancel} loading={submittingCancel}>
                  Confirm Cancellation
                </Button>
              </>
            }
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ padding: '10px 12px', background: '#FEE2E2', border: '1px solid #FECACA', borderRadius: '8px', fontSize: '0.84rem', color: '#991B1B' }}>
                If a KOT has already been sent to the kitchen, cancelling will immediately dispatch a <strong>CANCELLATION KOT</strong> to the kitchen printer.
              </div>

              {canCancelItems && (
                <div style={{ display: 'flex', gap: '8px' }}>
                  {canCancelOrder && (
                    <button
                      type="button"
                      className={`ui-tab ${cancelScope === 'FULL_ORDER' ? 'active' : ''}`}
                      onClick={() => setCancelScope('FULL_ORDER')}
                    >
                      Cancel Entire Order
                    </button>
                  )}
                  <button
                    type="button"
                    className={`ui-tab ${cancelScope === 'PARTIAL_ITEMS' ? 'active' : ''}`}
                    onClick={() => setCancelScope('PARTIAL_ITEMS')}
                  >
                    Cancel Specific Items
                  </button>
                </div>
              )}

              <div>
                <div className="text-xs font-bold" style={{ marginBottom: '6px' }}>
                  {cancelScope === 'FULL_ORDER' ? 'Items to be Cancelled:' : 'Select Quantities to Cancel:'}
                </div>
                {(cancelTargetOrder.items || [])
                  .filter((it) => it.kot_status !== 'CANCELLED' && it.quantity > 0)
                  .map((it) => (
                    <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid var(--color-border)', fontSize: '0.85rem' }}>
                      <span>{it.quantity}x {it.product_name_snapshot}</span>
                      {cancelScope === 'PARTIAL_ITEMS' && (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setCancelItemQtys((prev) => ({ ...prev, [it.id]: Math.max(0, (prev[it.id] || 0) - 1) }))}
                          >
                            -
                          </Button>
                          <span className="mono font-bold">{cancelItemQtys[it.id] || 0}</span>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setCancelItemQtys((prev) => ({ ...prev, [it.id]: Math.min(it.quantity, (prev[it.id] || 0) + 1) }))}
                          >
                            +
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
              </div>

              <div className="form-group">
                <label className="form-label">Cancellation Reason *</label>
                <textarea
                  className="form-control"
                  rows={2}
                  placeholder="e.g. Customer changed mind / Wrong item entered..."
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                />
              </div>
            </div>
          </Modal>
        )}
      </div>
    </section>
  );
}
