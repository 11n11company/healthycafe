import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { TableGrid } from '../tables/TableGrid';
import { TableOpsModal } from '../tables/TableOpsModal';
import { CheckoutModal } from '../pos/CheckoutModal';
import { ReceiptModal } from '../pos/ReceiptModal';
import { QrIncomingOrdersPanel } from './QrIncomingOrdersPanel';

export function CashierTableView({ company, onOpenPos = null, sharedQrState = null }) {
  const [tables, setTables] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Selected table for settlement / details drawer
  const [selectedTable, setSelectedTable] = useState(null);
  const [sessionDetails, setSessionDetails] = useState(null);
  const [kotsList, setKotsList] = useState([]);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [calcPreview, setCalcPreview] = useState(null);
  const detailSeqRef = useRef(0);

  // Modals state
  const [checkoutModalOpen, setCheckoutModalOpen] = useState(false);
  const [tableOpsOpen, setTableOpsOpen] = useState(false);
  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [settledInvoice, setSettledInvoice] = useState(null);
  const [completedGroupSession, setCompletedGroupSession] = useState(null);
  const [completedGroupError, setCompletedGroupError] = useState(null);
  const [completedGroupRetryParams, setCompletedGroupRetryParams] = useState(null);
  const [printNotification, setPrintNotification] = useState(null);
  const [lastSettledInvoice, setLastSettledInvoice] = useState(null);
  const [isRetryingPrint, setIsRetryingPrint] = useState(false);

  // Auto-dismiss print notification toast after 4 seconds
  useEffect(() => {
    if (printNotification) {
      const timer = setTimeout(() => {
        setPrintNotification(null);
      }, 4000);
      return () => clearTimeout(timer);
    }
  }, [printNotification]);

  // Stable refs to prevent interval recreation & unwanted drawer unmounts/flickering
  const selectedTableRef = useRef(selectedTable);
  selectedTableRef.current = selectedTable;

  const checkoutModalOpenRef = useRef(checkoutModalOpen);
  checkoutModalOpenRef.current = checkoutModalOpen;

  const sessionDetailsRef = useRef(sessionDetails);
  sessionDetailsRef.current = sessionDetails;

  const lastItemsFingerprintRef = useRef('');
  const loadTableDetailsRef = useRef(null);
  const realtimeConnectedRef = useRef(false);

  // Fetch tables list
  const fetchTables = useCallback(async () => {
    try {
      const res = await api.tables.list();
      const updatedList = res?.data || [];
      setTables(updatedList);
      setError(null);

      // Keep open settlement drawer strictly synchronized with table & active session state
      if (selectedTableRef.current) {
        const matching = updatedList.find((t) => t.id === selectedTableRef.current.id);
        if (matching) {
          if (matching.status === 'AVAILABLE' || !matching.activeSession) {
            if (selectedTableRef.current.status !== 'AVAILABLE' || sessionDetailsRef.current) {
              setSelectedTable(null);
            }
            setSessionDetails(null);
            setKotsList([]);
            setCalcPreview(null);
            lastItemsFingerprintRef.current = '';
          } else {
            const cur = sessionDetailsRef.current;
            const sessionChanged =
              !cur ||
              cur.id !== matching.activeSession.id ||
              Number(cur.orderedItemsCount || (cur.items || []).length) !== Number(matching.activeSession.orderedItemsCount || 0) ||
              String(cur.totalAmount || '0') !== String(matching.activeSession.currentOrderAmount || '0') ||
              matching.status !== selectedTableRef.current.status;
            setSelectedTable((prev) => (prev ? { ...prev, ...matching } : matching));
            if (sessionChanged && !checkoutModalOpenRef.current && loadTableDetailsRef.current) {
              loadTableDetailsRef.current(matching, true);
            }
          }
        }
      }
      return updatedList;
    } catch (err) {
      setError(err.message || 'Failed to load restaurant floor tables');
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  // Load detailed session data & tax preview authoritatively via api.tables.get
  const loadTableDetails = useCallback(async (table, isBackground = false) => {
    if (!table || !table.id) return;
    const seq = ++detailSeqRef.current;

    if (!isBackground) {
      setDetailError('');
      setLoadingDetails(true);
    }

    try {
      const tableRes = await api.tables.get(table.id);
      if (seq !== detailSeqRef.current) return;
      const detailedTable = tableRes?.data;
      if (!detailedTable || !detailedTable.activeSession) {
        setSelectedTable((prev) => {
          if (detailedTable) return detailedTable;
          return prev && prev.id === table.id ? { ...prev, ...table } : table;
        });
        setSessionDetails(null);
        setKotsList([]);
        setCalcPreview(null);
        lastItemsFingerprintRef.current = '';
        if (table.status && table.status !== 'AVAILABLE' && detailedTable?.status === 'AVAILABLE') {
          fetchTablesRef.current?.();
        }
        return;
      }

      const kotRes = await api.tables.listKots(detailedTable.activeSession.id).catch(() => ({ data: [] }));
      if (seq !== detailSeqRef.current) return;

      // Update states smoothly without unmounting or flickering
      const activeItems = (detailedTable.activeSession.items || []).filter((it) => it.kotStatus !== 'CANCELLED');
      const normalizedSession = {
        ...detailedTable.activeSession,
        items: activeItems
      };
      setSelectedTable(detailedTable);
      setSessionDetails(normalizedSession);
      setKotsList(kotRes.data || []);

      const newFingerprint = activeItems.map((it) => `${it.productId}:${it.quantity}:${it.unitPrice}`).join('|');

      // Only re-calculate tax preview when items actually change
      if (newFingerprint !== lastItemsFingerprintRef.current) {
        if (activeItems.length > 0) {
          const previewItems = activeItems.map((it) => ({
            productId: it.productId,
            quantity: it.quantity,
            discountAmount: 0
          }));

          try {
            const previewRes = await api.billing.calculateCartPreview(previewItems);
            setCalcPreview(previewRes.data || null);
            lastItemsFingerprintRef.current = newFingerprint;
          } catch {
            const subtotal = activeItems.reduce((s, it) => s + (Number(it.unitPrice) * it.quantity), 0);
            setCalcPreview({
              subtotalGross: subtotal.toFixed(2),
              totalTaxableAmount: subtotal.toFixed(2),
              taxableAmount: subtotal.toFixed(2),
              totalTax: '0.00',
              totalCgstAmount: '0.00',
              cgst: '0.00',
              totalSgstAmount: '0.00',
              sgst: '0.00',
              grandTotal: subtotal.toFixed(2)
            });
          }
        } else {
          lastItemsFingerprintRef.current = newFingerprint;
          setCalcPreview(null);
        }
      }
    } catch (err) {
      if (seq === detailSeqRef.current && !isBackground) {
        const msg = err.message || 'Failed to load table session details';
        setDetailError(msg);
        setError(msg);
      }
    } finally {
      if (seq === detailSeqRef.current) {
        setLoadingDetails(false);
      }
    }
  }, []);

  loadTableDetailsRef.current = loadTableDetails;

  // Real-time SSE sync + visibility/focus refresh + adaptive fallback polling
  useEffect(() => {
    let cancelled = false;
    let pollTimer = null;

    const refreshAll = async (isBackground = true) => {
      if (cancelled) return;
      const updated = await fetchTables();
      const currentTable = selectedTableRef.current;
      if (currentTable && !checkoutModalOpenRef.current) {
        const match = updated.find((t) => t.id === currentTable.id) || currentTable;
        if (match && match.status !== 'AVAILABLE') {
          await loadTableDetails(match, isBackground);
        }
      }
    };

    const schedulePoll = () => {
      if (cancelled) return;
      if (pollTimer) clearTimeout(pollTimer);
      const delay = realtimeConnectedRef.current ? 15000 : 4000;
      pollTimer = setTimeout(async () => {
        await refreshAll(true);
        schedulePoll();
      }, delay);
    };

    fetchTables().then(schedulePoll);

    const unsubscribe = subscribeStaffRealtime({
      domains: ['table', 'qr_order', 'kot', 'invoice', 'product'],
      onStatusChange: (status) => {
        realtimeConnectedRef.current = status === 'connected';
      },
      onEvent: (eventName, payload) => {
        if (cancelled) return;
        if (eventName === 'cashier_update' || eventName === 'connected' || eventName === 'sync_required') {
          if (payload?.domain === 'product') {
            lastItemsFingerprintRef.current = '';
          }
          refreshAll(true);
        }
      }
    });

    const handleSaleCompleted = () => {
      refreshAll(true);
    };
    const handleResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        refreshAll(true);
      }
    };

    window.addEventListener('sale_completed', handleSaleCompleted);
    window.addEventListener('focus', handleResume);
    window.addEventListener('pageshow', handleResume);
    document.addEventListener('visibilitychange', handleResume);
    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
      unsubscribe();
      window.removeEventListener('sale_completed', handleSaleCompleted);
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('pageshow', handleResume);
      document.removeEventListener('visibilitychange', handleResume);
    };
  }, [fetchTables, loadTableDetails]);

  // Handle table click from grid
  const handleSelectTable = (table) => {
    if (selectedTable?.id === table.id && sessionDetails) {
      loadTableDetails(table, true);
      return;
    }
    lastItemsFingerprintRef.current = '';
    setSelectedTable(table);
    setSessionDetails(null);
    setKotsList([]);
    setCalcPreview(null);
    setDetailError('');
    loadTableDetails(table, false);
  };

  // Release an occupied table that has no items (nothing to bill)
  const [releasing, setReleasing] = useState(false);
  const handleReleaseTable = async () => {
    if (!sessionDetails?.id) return;
    setReleasing(true);
    try {
      await api.tables.release(sessionDetails.id);
      setSelectedTable(null);
      setSessionDetails(null);
      fetchTables();
    } catch (err) {
      alert(err.message || 'Could not release this table.');
    } finally {
      setReleasing(false);
    }
  };

  // Checkout completed callback: Thermal print job is dispatched by backend queue to Android Print Agent
  const handleCheckoutSuccess = (invoice, groupSession = null, groupError = null, groupRetryParams = null) => {
    setCheckoutModalOpen(false);
    setSelectedTable(null);
    setSessionDetails(null);
    fetchTables();
    setLastSettledInvoice(invoice);
    setCompletedGroupSession(groupSession || null);
    setCompletedGroupError(groupError || null);
    setCompletedGroupRetryParams(groupRetryParams || null);
    if (groupSession?.checkin_url || groupError) {
      setSettledInvoice(invoice);
      setReceiptModalOpen(true);
    }
    setPrintNotification({
      type: groupError ? 'warning' : 'success',
      message: groupError ? `Bill settled · Loyalty QR pending retry` : 'Bill sent to printer'
    });
  };

  const handleRetryPrint = async (invoiceId) => {
    if (!invoiceId || isRetryingPrint) return;
    setIsRetryingPrint(true);
    try {
      await api.billing.printReceipt(invoiceId, { reason: 'Cashier manual print retry' });
      setPrintNotification({
        type: 'success',
        message: 'Bill sent to printer'
      });
    } catch (err) {
      setPrintNotification({
        type: 'error',
        message: 'Printing failed. Please check printer connection.'
      });
    } finally {
      setIsRetryingPrint(false);
    }
  };

  // Map session items to cartItems format expected by CheckoutModal
  const checkoutCartItems = (sessionDetails?.items || [])
    .filter((it) => it.kotStatus !== 'CANCELLED')
    .map((it) => ({
      product: {
        id: it.productId,
        name: it.productName,
        brand_name: it.brandName,
        selling_price: it.unitPrice
      },
      quantity: it.quantity,
      discountAmount: 0
    }));

  return (
    <div className="cashier-tables-container">
      {/* HEADER BANNER */}
      <div className="cashier-floor-header">
        <div className="header-info">
          <h2>Tables &amp; Orders</h2>
        </div>

        {onOpenPos && (
          <button
            type="button"
            className="switch-to-counter-btn"
            onClick={onOpenPos}
          >
            <span>Switch to Counter POS</span>
          </button>
        )}
      </div>

      {/* MAIN SPLIT: TABLES GRID + SETTLEMENT DRAWER */}
      <div className="cashier-floor-body">
        {/* LEFT / CENTER: TABLES GRID */}
        <div className="cashier-grid-area">
          <QrIncomingOrdersPanel
            sharedQrState={sharedQrState}
            onOrderAccepted={async (tableId) => {
              const freshTables = await fetchTables();
              const match = freshTables.find((t) => t.id === tableId);
              await loadTableDetails(match || { id: tableId, status: 'OCCUPIED' }, false);
            }}
            onOrderUpdated={async (tableId) => {
              const freshTables = await fetchTables();
              if (selectedTableRef.current && (!tableId || selectedTableRef.current.id === tableId)) {
                const match = freshTables.find((t) => t.id === selectedTableRef.current.id);
                await loadTableDetails(match || selectedTableRef.current, true);
              }
            }}
            onSelectTableById={async (tableId) => {
              const freshTables = await fetchTables();
              const match = freshTables.find((t) => t.id === tableId);
              await loadTableDetails(match || { id: tableId }, false);
            }}
          />
          <TableGrid
            tables={tables}
            loading={loading}
            error={error}
            onSelectTable={handleSelectTable}
            selectedTableId={selectedTable?.id}
            role="CASHIER"
            onRefresh={fetchTables}
          />
        </div>

        {/* RIGHT: TABLE ORDER SETTLEMENT DRAWER */}
        <aside className={`cashier-settlement-drawer ${selectedTable ? 'open' : ''}`}>
          {selectedTable ? (
            <div className="drawer-content">
              {/* Drawer Header */}
              <div className="drawer-header">
                <div className="drawer-title-wrap">
                  <span className="drawer-table-badge">Table {selectedTable.tableNumber}</span>
                  <span className={`drawer-status-pill ${selectedTable.status.toLowerCase()}`}>
                    {selectedTable.status === 'BILL_REQUESTED'
                      ? 'Bill Requested'
                      : selectedTable.status === 'ORDER_PENDING'
                      ? 'KOT Pending'
                      : selectedTable.status}
                  </span>
                </div>
                <button
                  type="button"
                  className="drawer-close-btn"
                  onClick={() => setSelectedTable(null)}
                >
                  ✕
                </button>
              </div>

              {loadingDetails && !sessionDetails ? (
                <div className="drawer-loading">
                  <div className="table-spinner" />
                  <span>Loading table order and KOT tickets...</span>
                </div>
              ) : sessionDetails ? (
                <>
                  {/* SCROLLABLE BODY (Unified single scroll container) */}
                  <div className="drawer-body-scroll custom-scrollbar">
                    {/* Session Overview Stats */}
                    <div className="drawer-meta-card">
                      <div className="meta-card-row">
                        <span className="label">Assigned Waiter:</span>
                        <strong className="val">{sessionDetails.waiterName}</strong>
                      </div>
                      {sessionDetails.notes && (
                        <div className="meta-card-row notes">
                          <span className="label">Notes:</span>
                          <span className="val">{sessionDetails.notes}</span>
                        </div>
                      )}
                    </div>

                    {/* KOT Batches History */}
                    {kotsList.length > 0 && (
                      <div className="drawer-kots-card">
                        <span className="kots-title">Kitchen Order Tickets ({kotsList.length} Batches)</span>
                        <div className="kots-pills">
                          {kotsList.map((k) => (
                            <div key={k.id} className="kot-chip">
                              <span className="kot-batch">Batch #{k.batchNumber || 1}</span>
                              <span className="kot-num">#{k.kotNumber}</span>
                              <span className="kot-items">{k.itemsCount} items</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Order Line Items */}
                    <div className="drawer-items-list">
                      <h4>Ordered Items ({sessionDetails.orderedItemsCount || sessionDetails.items?.length || 0})</h4>
                      <div className="items-table-wrap">
                        <table className="drawer-items-table">
                          <thead>
                            <tr>
                              <th>Item</th>
                              <th>Qty</th>
                              <th>Price</th>
                              <th>Total</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sessionDetails.items?.map((it) => (
                              <tr key={it.id}>
                                <td className="item-name-cell">
                                  <strong>{it.productName}</strong>
                                  {it.notes && (
                                    <div className="cashier-item-note" style={{ fontSize: '0.72rem', color: 'var(--color-warning)', background: 'var(--color-warning-soft)', padding: '1px 6px', borderRadius: '4px', marginTop: '2px', display: 'inline-block' }}>
                                      {it.notes}
                                    </div>
                                  )}
                                </td>
                                <td className="qty-cell">×{it.quantity}</td>
                                <td className="price-cell">₹{Number(it.unitPrice).toFixed(2)}</td>
                                <td className="total-cell">
                                  ₹{(Number(it.unitPrice) * it.quantity).toFixed(2)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>

                  {/* PINNED BOTTOM FOOTER (Statutory Tax Breakdown + Action Buttons) */}
                  <div className="drawer-pinned-footer">
                    {/* Statutory Tax Breakdown */}
                    {calcPreview && (
                      <div className="drawer-tax-summary">
                        <div className="tax-row">
                          <span>Taxable Amount</span>
                          <span>₹{Number(calcPreview.totalTaxableAmount ?? calcPreview.taxableAmount ?? 0).toFixed(2)}</span>
                        </div>
                        <div className="tax-row">
                          <span>CGST</span>
                          <span>₹{Number(calcPreview.totalCgstAmount ?? calcPreview.cgst ?? 0).toFixed(2)}</span>
                        </div>
                        <div className="tax-row">
                          <span>SGST</span>
                          <span>₹{Number(calcPreview.totalSgstAmount ?? calcPreview.sgst ?? 0).toFixed(2)}</span>
                        </div>
                        {Number(calcPreview.totalIgstAmount || 0) > 0 && (
                          <div className="tax-row">
                            <span>IGST</span>
                            <span>₹{Number(calcPreview.totalIgstAmount).toFixed(2)}</span>
                          </div>
                        )}
                        {Number(calcPreview.roundingAdjustment || 0) !== 0 && (
                          <div className="tax-row">
                            <span>Round Off</span>
                            <span>{Number(calcPreview.roundingAdjustment) > 0 ? '+' : ''}₹{Number(calcPreview.roundingAdjustment).toFixed(2)}</span>
                          </div>
                        )}
                        <div className="tax-row grand-total-row">
                          <span>Grand Total Payable</span>
                          <span className="grand-val">₹{Number(calcPreview.grandTotal ?? sessionDetails.totalAmount ?? 0).toFixed(2)}</span>
                        </div>
                      </div>
                    )}

                    {/* Drawer Footer Actions */}
                    <div className="drawer-actions-footer">
                      {(sessionDetails.items || []).length === 0 ? (
                        <button
                          type="button"
                          className="btn-collect-payment"
                          onClick={handleReleaseTable}
                          disabled={releasing}
                          title="No items ordered — free this table"
                        >
                          <span>{releasing ? 'RELEASING...' : 'RELEASE TABLE'}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-collect-payment"
                          onClick={() => {
                            if (selectedTable) {
                              loadTableDetails(selectedTable, true);
                            }
                            setCheckoutModalOpen(true);
                          }}
                        >
                          <span>COMPLETE PAYMENT</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setTableOpsOpen(true)}
                        style={{
                          marginTop: '8px',
                          width: '100%',
                          padding: '9px 14px',
                          background: '#f0fdf4',
                          border: '1px solid #86efac',
                          borderRadius: '8px',
                          color: '#166534',
                          fontWeight: '600',
                          cursor: 'pointer'
                        }}
                      >
                        Transfer / Merge / Combine
                      </button>
                      <button
                        type="button"
                        className="btn-back-to-tables"
                        onClick={() => setSelectedTable(null)}
                        style={{
                          marginTop: '8px',
                          width: '100%',
                          padding: '10px 16px',
                          background: 'transparent',
                          border: '1px solid var(--color-border)',
                          borderRadius: '8px',
                          color: 'var(--color-text-muted)',
                          fontWeight: '600',
                          cursor: 'pointer'
                        }}
                      >
                        ← Back to Tables
                      </button>
                    </div>
                  </div>
                </>
              ) : detailError ? (
                <div className="drawer-empty-table">
                  <h3>Could not load Table {selectedTable.tableNumber}</h3>
                  <p>{detailError}</p>
                  <button
                    type="button"
                    className="btn-collect-payment"
                    onClick={() => loadTableDetails(selectedTable, false)}
                    style={{ marginTop: '12px' }}
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <div className="drawer-empty-table">
                  <h3>Table {selectedTable.tableNumber} is Available</h3>
                  <p>No active order on this table.</p>
                </div>
              )}
            </div>
          ) : (
            <div className="drawer-placeholder">
              <h3>Select a Table</h3>
              <p>Select an occupied table to view items and collect payment.</p>
            </div>
          )}
        </aside>
      </div>

      {/* TABLE TRANSFER / MERGE / BILLING GROUPS / COMBINED BILL MODAL */}
      <TableOpsModal
        isOpen={tableOpsOpen}
        onClose={() => setTableOpsOpen(false)}
        selectedTable={selectedTable}
        allTables={tables}
        allowCombinedBilling={true}
        onCompleted={async (msg) => {
          setPrintNotification({ type: 'success', text: msg });
          await fetchTables();
          if (selectedTableRef.current) {
            await loadTableDetails(selectedTableRef.current, true);
          }
        }}
        onStartCombinedCheckout={async (combinedIds) => {
          if (!selectedTable?.activeSession?.id) return;
          const primaryId = selectedTable.activeSession.id;
          const secondaryIds = combinedIds.filter((id) => id !== primaryId);
          if (secondaryIds.length > 0) {
            await api.tables.mergeSessions(primaryId, { sourceSessionIds: secondaryIds, reason: 'Combined multi-table billing' });
            await fetchTables();
            await loadTableDetails(selectedTable, true);
          }
          setCheckoutModalOpen(true);
        }}
      />

      {/* CHECKOUT MODAL CONNECTED DIRECTLY TO ACTIVE TABLE SESSION */}
      {checkoutModalOpen && sessionDetails && (
        <CheckoutModal
          isOpen={checkoutModalOpen}
          onClose={() => setCheckoutModalOpen(false)}
          cartItems={checkoutCartItems}
          calculation={calcPreview}
          onCheckoutSuccess={handleCheckoutSuccess}
          onRefreshCalculation={async () => {
            await fetchTables();
            if (selectedTableRef.current) {
              await loadTableDetails(selectedTableRef.current, true);
            }
          }}
          activeTableSessionId={sessionDetails.id}
        />
      )}

      {/* Non-blocking Cashier Print Notification Toast */}
      {printNotification && (
        <div
          role="status"
          style={{
            position: 'fixed',
            top: '20px',
            right: '20px',
            zIndex: 9999,
            minWidth: '280px',
            maxWidth: '400px',
            boxShadow: '0 6px 20px rgba(0,0,0,0.2)',
            borderRadius: '8px'
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              backgroundColor: printNotification.type === 'error' ? '#dc2626' : '#15803d',
              color: '#ffffff',
              borderRadius: '8px',
              fontSize: '0.92rem',
              fontWeight: 600,
              gap: '12px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>{printNotification.type === 'error' ? '!' : '✓'}</span>
              <span>{printNotification.message}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {printNotification.type === 'error' && lastSettledInvoice && (
                <button
                  type="button"
                  onClick={() => handleRetryPrint(lastSettledInvoice.id || lastSettledInvoice.invoice_id)}
                  disabled={isRetryingPrint}
                  style={{
                    background: 'rgba(255,255,255,0.25)',
                    border: 'none',
                    color: '#ffffff',
                    padding: '3px 8px',
                    borderRadius: '4px',
                    cursor: 'pointer',
                    fontSize: '0.8rem',
                    fontWeight: 700
                  }}
                >
                  {isRetryingPrint ? 'Retrying...' : 'Retry'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setPrintNotification(null)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#ffffff',
                  cursor: 'pointer',
                  fontSize: '1rem',
                  lineHeight: 1,
                  opacity: 0.8
                }}
                aria-label="Dismiss"
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RECEIPT MODAL FOR PRINTING THERMAL TAX INVOICE */}
      {receiptModalOpen && settledInvoice && (
        <ReceiptModal
          isOpen={receiptModalOpen}
          onClose={() => {
            setReceiptModalOpen(false);
            setSettledInvoice(null);
            setCompletedGroupSession(null);
            setCompletedGroupError(null);
            setCompletedGroupRetryParams(null);
          }}
          invoice={settledInvoice}
          company={company}
          initialGroupSession={completedGroupSession}
          initialGroupError={completedGroupError}
          initialGroupRetryParams={completedGroupRetryParams}
        />
      )}
    </div>
  );
}
