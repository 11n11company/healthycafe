import React, { useState } from 'react';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useCashierQrOrders } from '../../hooks/useCashierQrOrders';
import { formatMenuPrice } from '../../utils/digitalMenu';
import { Bell, Volume2, VolumeX, Check, X, ChefHat, UtensilsCrossed, RefreshCw } from 'lucide-react';

export function QrIncomingOrdersPanel({ onOrderAccepted = null, onOrderUpdated = null, onSelectTableById = null, sharedQrState = null }) {
  const { hasPermission } = useAuth();
  const canRead = hasPermission('qr_ordering:read');
  const canAccept = hasPermission('qr_ordering:accept');
  const canReject = hasPermission('qr_ordering:reject');
  const canFulfill = hasPermission('qr_ordering:fulfill');
  const canCancel = hasPermission('qr_ordering:cancel');

  const localState = useCashierQrOrders(!sharedQrState);
  const qrState = sharedQrState || localState;
  const {
    orders,
    pendingCount,
    statusFilter,
    setStatusFilter,
    soundEnabled,
    toggleSound: handleToggleSound,
    error,
    setError,
    bannerAlert,
    setBannerAlert,
    refreshOrders: fetchOrders
  } = qrState;

  const [busyOrderId, setBusyOrderId] = useState(null);
  const [rejectDraftId, setRejectDraftId] = useState(null);
  const [rejectReason, setRejectReason] = useState('');

  if (!canRead) return null;

  const handleAccept = async (order) => {
    setBusyOrderId(order.id);
    setError('');
    try {
      await api.qrOrdering.acceptOrder(order.id);
      setBannerAlert('');
      await Promise.all([
        fetchOrders(),
        onOrderAccepted ? onOrderAccepted(order.table_id) : Promise.resolve()
      ]);
    } catch (err) {
      setError(err?.message || 'Failed to accept order.');
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleReject = async (orderId) => {
    setBusyOrderId(orderId);
    setError('');
    try {
      await api.qrOrdering.rejectOrder(orderId, rejectReason || 'Unavailable right now');
      setRejectDraftId(null);
      setRejectReason('');
      await fetchOrders();
    } catch (err) {
      setError(err?.message || 'Failed to reject QR order.');
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleFulfill = async (orderId, nextStatus) => {
    setBusyOrderId(orderId);
    setError('');
    try {
      await api.qrOrdering.updateStatus(orderId, nextStatus);
      await fetchOrders();
    } catch (err) {
      setError(err?.message || `Failed to mark order ${nextStatus}.`);
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleCancel = async (orderId, tableId = null) => {
    setBusyOrderId(orderId);
    setError('');
    try {
      await api.qrOrdering.cancelOrder(orderId, 'Cancelled by cashier');
      await Promise.all([
        fetchOrders(),
        onOrderUpdated ? onOrderUpdated(tableId) : Promise.resolve()
      ]);
    } catch (err) {
      setError(err?.message || 'Failed to cancel QR order.');
    } finally {
      setBusyOrderId(null);
    }
  };

  return (
    <div style={{
      backgroundColor: '#FFFFFF',
      border: pendingCount > 0 ? '2px solid #D97706' : '1px solid #E2E8F0',
      borderRadius: '12px',
      padding: '12px 14px',
      marginBottom: '14px'
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Bell size={18} color={pendingCount > 0 ? '#D97706' : '#475569'} />
          <strong style={{ fontSize: '14px' }}>Incoming Orders</strong>
          <span style={{
            padding: '2px 8px',
            borderRadius: '999px',
            fontSize: '12px',
            fontWeight: 700,
            backgroundColor: pendingCount > 0 ? '#FEF3C7' : '#F1F5F9',
            color: pendingCount > 0 ? '#92400E' : '#475569'
          }}>
            {pendingCount} Pending
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ padding: '4px 8px', borderRadius: '6px', border: '1px solid #CBD5E1', fontSize: '12px' }}
          >
            <option value="ACTIVE">Active Orders</option>
            <option value="PENDING">Pending Only</option>
            <option value="ALL">All Recent</option>
          </select>

          <button
            type="button"
            onClick={handleToggleSound}
            title={soundEnabled ? 'Mute alert sound' : 'Enable alert sound'}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              padding: '4px 8px',
              borderRadius: '6px',
              border: '1px solid #CBD5E1',
              backgroundColor: soundEnabled ? '#ECFDF5' : '#F8FAFC',
              fontSize: '12px',
              cursor: 'pointer'
            }}
          >
            {soundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
            <span>{soundEnabled ? 'Sound On' : 'Muted'}</span>
          </button>

          <button
            type="button"
            onClick={fetchOrders}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              padding: '4px 8px',
              borderRadius: '6px',
              border: '1px solid #CBD5E1',
              backgroundColor: '#FFFFFF',
              fontSize: '12px',
              cursor: 'pointer'
            }}
          >
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
      </div>

      {bannerAlert && (
        <div style={{ marginTop: '8px', padding: '6px 10px', borderRadius: '6px', backgroundColor: '#FEF3C7', color: '#92400E', fontSize: '12px', fontWeight: 600 }}>
          {bannerAlert}
        </div>
      )}
      {error && (
        <div style={{ marginTop: '8px', padding: '6px 10px', borderRadius: '6px', backgroundColor: '#FEF2F2', color: '#991B1B', fontSize: '12px' }}>
          {error}
        </div>
      )}

      {orders.length === 0 ? (
        <div style={{ marginTop: '6px', fontSize: '12px', color: '#64748B' }}>
          No active orders.
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '10px', marginTop: '10px' }}>
          {orders.map((order) => (
            <div
              key={order.id}
              style={{
                border: order.status === 'PENDING' ? '1px solid #F59E0B' : '1px solid #E2E8F0',
                borderRadius: '10px',
                padding: '10px',
                backgroundColor: order.status === 'PENDING' ? '#FFFBEB' : '#F8FAFC'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <span style={{ fontWeight: 800, fontSize: '13px' }}>
                  Table {order.table_number} · {order.public_order_ref}
                </span>
                <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 6px', borderRadius: '6px', backgroundColor: '#E2E8F0' }}>
                  {order.status}
                </span>
              </div>

              <div style={{ fontSize: '12px', color: '#334155', marginBottom: '6px' }}>
                {(order.items || []).map((it) => (
                  <div key={it.id}>
                    {it.quantity}× {it.product_name}
                    {it.preparation_instructions ? ` (${it.preparation_instructions})` : ''}
                  </div>
                ))}
                {order.customer_instructions && (
                  <div style={{ marginTop: '4px', fontStyle: 'italic', color: '#475569' }}>
                    Note: {order.customer_instructions}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '12px', fontWeight: 700, marginBottom: '8px' }}>
                <span>Total</span>
                <span>{formatMenuPrice(order.estimated_total)}</span>
              </div>

              {rejectDraftId === order.id ? (
                <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    placeholder="Reason (optional)"
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    style={{ flex: 1, padding: '4px 6px', fontSize: '12px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                  />
                  <button type="button" disabled={busyOrderId === order.id} onClick={() => handleReject(order.id)} style={{ padding: '4px 8px', backgroundColor: '#DC2626', color: '#FFF', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer' }}>Confirm</button>
                  <button type="button" onClick={() => setRejectDraftId(null)} style={{ padding: '4px 8px', border: '1px solid #CBD5E1', borderRadius: '6px', fontSize: '12px', cursor: 'pointer' }}>Cancel</button>
                </div>
              ) : (
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {order.status === 'PENDING' && canAccept && (
                    <button
                      type="button"
                      disabled={busyOrderId === order.id}
                      onClick={() => handleAccept(order)}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '5px 10px', backgroundColor: '#059669', color: '#FFF', border: 'none', borderRadius: '6px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}
                    >
                      <Check size={13} /> Accept
                    </button>
                  )}
                  {order.status === 'PENDING' && canReject && (
                    <button
                      type="button"
                      disabled={busyOrderId === order.id}
                      onClick={() => setRejectDraftId(order.id)}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '5px 10px', backgroundColor: '#DC2626', color: '#FFF', border: 'none', borderRadius: '6px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}
                    >
                      <X size={13} /> Reject
                    </button>
                  )}
                  {order.status === 'ACCEPTED' && canFulfill && (
                    <button
                      type="button"
                      disabled={busyOrderId === order.id}
                      onClick={() => handleFulfill(order.id, 'PREPARING')}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '5px 8px', backgroundColor: '#2563EB', color: '#FFF', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer' }}
                    >
                      <ChefHat size={13} /> Preparing
                    </button>
                  )}
                  {['ACCEPTED', 'PREPARING'].includes(order.status) && canFulfill && (
                    <button
                      type="button"
                      disabled={busyOrderId === order.id}
                      onClick={() => handleFulfill(order.id, 'SERVED')}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '5px 8px', backgroundColor: '#0F766E', color: '#FFF', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer' }}
                    >
                      <UtensilsCrossed size={13} /> Served
                    </button>
                  )}
                  {['ACCEPTED', 'PREPARING', 'SERVED'].includes(order.status) && onSelectTableById && (
                    <button
                      type="button"
                      onClick={() => onSelectTableById(order.table_id)}
                      style={{ padding: '5px 8px', backgroundColor: '#0F172A', color: '#FFF', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer' }}
                    >
                      Open Bill
                    </button>
                  )}
                  {['ACCEPTED', 'PREPARING', 'SERVED'].includes(order.status) && canCancel && (
                    <button
                      type="button"
                      disabled={busyOrderId === order.id}
                      onClick={() => handleCancel(order.id, order.table_id)}
                      style={{ padding: '5px 8px', border: '1px solid #FCA5A5', backgroundColor: '#FEF2F2', color: '#991B1B', borderRadius: '6px', fontSize: '12px', cursor: 'pointer' }}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
