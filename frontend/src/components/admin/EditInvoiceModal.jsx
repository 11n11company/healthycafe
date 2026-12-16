import React, { useState, useEffect } from 'react';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { api } from '../../services/api';

/**
 * Admin-Only Invoice Edit Modal
 * Allows global ADMIN users to correct customer details, table/parcel references, notes,
 * and pending draft line items while strictly preserving financial and statutory integrity.
 */
export function EditInvoiceModal({ isOpen, onClose, invoice, onInvoiceSaved }) {
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [fullInvoice, setFullInvoice] = useState(invoice);

  // Form fields
  const [customerName, setCustomerName] = useState('');
  const [orderType, setOrderType] = useState('PARCEL');
  const [tableNumber, setTableNumber] = useState('');
  const [parcelOrderNumber, setParcelOrderNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [items, setItems] = useState([]);
  const [showConfirmFinancial, setShowConfirmFinancial] = useState(false);

  // Load latest invoice with items if not already hydrated
  useEffect(() => {
    if (!isOpen || !invoice) return;

    setError(null);
    setReason('');
    setShowConfirmFinancial(false);

    const initData = (inv) => {
      setFullInvoice(inv);
      setCustomerName(inv.customer_name || '');
      setOrderType(inv.order_type || 'PARCEL');
      setTableNumber(inv.table_number_snapshot || '');
      setParcelOrderNumber(inv.parcel_order_number || '');
      setNotes(inv.notes || '');
      setItems((inv.items || []).map((it) => ({
        id: it.id,
        productId: it.product_id,
        itemName: it.item_name_snapshot,
        brandName: it.brand_name_snapshot,
        sku: it.sku_snapshot,
        quantity: Number(it.quantity || 1),
        unitPrice: Number(it.unit_price || 0),
        lineTotal: Number(it.line_total || 0),
        taxRatePercentage: Number(it.tax_rate_percentage || 0)
      })));
    };

    if (invoice.items && Array.isArray(invoice.items)) {
      initData(invoice);
    } else {
      setLoading(true);
      api.billing
        .getInvoice(invoice.id)
        .then((res) => {
          const inv = res.data || res;
          initData(inv);
        })
        .catch((err) => {
          setError(err.message || 'Failed to load full invoice details.');
        })
        .finally(() => {
          setLoading(false);
        });
    }
  }, [isOpen, invoice]);

  if (!isOpen || !invoice) return null;

  const isPaid = fullInvoice?.payment_status === 'PAID';
  const isPending = fullInvoice?.payment_status === 'PENDING';
  const isDeleted = fullInvoice?.is_deleted;
  const isTerminal = ['VOIDED', 'REFUNDED'].includes(fullInvoice?.payment_status);

  // Handle line item quantity adjustments for PENDING draft invoices
  const handleItemQuantityChange = (idx, newQty) => {
    if (!isPending) return;
    const qtyNum = parseInt(newQty, 10);
    if (isNaN(qtyNum) || qtyNum < 1) return;
    setItems((prev) =>
      prev.map((it, i) =>
        i === idx
          ? {
              ...it,
              quantity: qtyNum,
              lineTotal: Number((qtyNum * it.unitPrice).toFixed(2))
            }
          : it
      )
    );
  };

  const handleRemoveItem = (idx) => {
    if (!isPending) return;
    if (items.length <= 1) {
      setError('Invoice must retain at least one line item.');
      return;
    }
    setItems((prev) => prev.filter((_, i) => i !== idx));
  };

  const hasFinancialChanges = () => {
    if (!isPending) return false;
    const origItems = fullInvoice?.items || [];
    if (items.length !== origItems.length) return true;
    for (let i = 0; i < items.length; i++) {
      const orig = origItems[i];
      if (!orig || items[i].quantity !== orig.quantity || items[i].productId !== orig.product_id) {
        return true;
      }
    }
    return false;
  };

  const handleSave = async (confirmedFinancial = false) => {
    setError(null);

    // Validation
    if (orderType === 'DINE_IN' && !tableNumber.trim()) {
      setError('Table number is required for Dine-in orders.');
      return;
    }
    if (orderType === 'PARCEL' && !parcelOrderNumber.trim()) {
      setError('Parcel order reference is required for Parcel orders.');
      return;
    }

    // Confirmation prompt before financial change on pending invoices
    if (isPending && hasFinancialChanges() && !confirmedFinancial) {
      setShowConfirmFinancial(true);
      return;
    }

    setSubmitting(true);
    try {
      const payload = {
        customer_name: customerName.trim() || null,
        order_type: orderType,
        table_number_snapshot: orderType === 'DINE_IN' ? tableNumber.trim() : null,
        parcel_order_number: orderType === 'PARCEL' ? parcelOrderNumber.trim() : null,
        notes: notes.trim() || null,
        reason: reason.trim() || 'Admin invoice correction',
        expectedUpdatedAt: fullInvoice?.updated_at
      };

      if (isPending && hasFinancialChanges()) {
        payload.items = items.map((it) => ({
          productId: it.productId,
          quantity: it.quantity,
          notes: it.notes || null
        }));
      }

      const res = await api.billing.updateInvoice(invoice.id, payload);
      const updated = res.data || res;
      if (onInvoiceSaved) {
        onInvoiceSaved(updated);
      }
      onClose();
    } catch (err) {
      setError(err.message || 'Failed to update invoice.');
      setShowConfirmFinancial(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="720px"
      title={`Edit Invoice: ${fullInvoice?.invoice_number || invoice.invoice_number}`}
      subtitle={`Created on ${new Date(fullInvoice?.created_at || invoice.created_at).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        dateStyle: 'medium',
        timeStyle: 'short'
      })} · Cashier: ${fullInvoice?.cashier_name_snapshot || invoice.cashier_name_snapshot || 'Staff'}`}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center' }}>
          <div>
            {isPaid && (
              <span className="text-xs text-muted" style={{ fontStyle: 'italic' }}>
                Paid statutory invoice: Non-financial fields only
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: '10px' }}>
            <Button variant="outline" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => handleSave(false)}
              disabled={submitting || loading || isDeleted || isTerminal}
            >
              {submitting ? 'Saving...' : 'Save Changes'}
            </Button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* Error notification */}
        {error && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: '#FEE2E2',
              color: '#DC2626',
              border: '1px solid #FECACA',
              fontSize: '0.85rem'
            }}
          >
            <strong>Error:</strong> {error}
          </div>
        )}

        {isPending && (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: '8px',
              background: '#FEF3C7',
              color: '#92400E',
              border: '1px solid #FDE68A',
              fontSize: '0.82rem',
              lineHeight: 1.45
            }}
          >
            <strong>Pending Draft Invoice</strong>
            <p style={{ marginTop: '4px', marginBottom: 0 }}>
              This invoice has not been settled. You may adjust item quantities, customer details, or order references.
              Grand totals and GST will be recalculated automatically using authoritative server tax rules.
            </p>
          </div>
        )}

        {isDeleted && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: '#FEE2E2',
              color: '#DC2626',
              fontSize: '0.85rem'
            }}
          >
            This invoice is currently <strong>Deleted</strong>. Restore it before making edits.
          </div>
        )}

        {isTerminal && !isDeleted && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: '#F3F4F6',
              color: '#4B5563',
              fontSize: '0.85rem'
            }}
          >
            This invoice is <strong>{fullInvoice?.payment_status}</strong> and cannot be modified.
          </div>
        )}

        {/* Financial Summary Strip */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))',
            gap: '12px',
            background: 'var(--color-surface-muted, #f9fafb)',
            padding: '12px 14px',
            borderRadius: '8px',
            border: '1px solid var(--color-border, #e5e7eb)'
          }}
        >
          <div>
            <div className="text-xs text-muted">PAYMENT STATUS</div>
            <div style={{ fontWeight: 700, fontSize: '0.9rem', color: isPaid ? '#059669' : '#D97706' }}>
              {fullInvoice?.payment_status || 'PENDING'}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">SUBTOTAL</div>
            <div style={{ fontWeight: 700, fontSize: '0.9rem' }}>
              ₹{Number(fullInvoice?.subtotal_gross || 0).toFixed(2)}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">TOTAL TAX (GST)</div>
            <div style={{ fontWeight: 700, fontSize: '0.9rem' }}>
              ₹{(
                Number(fullInvoice?.total_cgst_amount || 0) +
                Number(fullInvoice?.total_sgst_amount || 0) +
                Number(fullInvoice?.total_igst_amount || 0)
              ).toFixed(2)}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">GRAND TOTAL</div>
            <div style={{ fontWeight: 800, fontSize: '1rem', color: 'var(--color-heading)' }}>
              ₹{Number(fullInvoice?.grand_total || 0).toFixed(2)}
            </div>
          </div>
        </div>

        {/* Basic Editable Fields Grid */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px' }}>
          <div>
            <label className="text-xs font-bold" style={{ display: 'block', marginBottom: '6px' }}>
              Customer Name
            </label>
            <input
              type="text"
              className="saas-search-input"
              style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)' }}
              placeholder="e.g. Rahul Sharma (optional)"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              disabled={submitting || isDeleted || isTerminal}
            />
          </div>

          <div>
            <label className="text-xs font-bold" style={{ display: 'block', marginBottom: '6px' }}>
              Order Type
            </label>
            <select
              className="saas-search-input"
              style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)' }}
              value={orderType}
              onChange={(e) => setOrderType(e.target.value)}
              disabled={submitting || isDeleted || isTerminal}
            >
              <option value="DINE_IN">Dine-in</option>
              <option value="PARCEL">Parcel / Takeaway</option>
            </select>
          </div>

          {orderType === 'DINE_IN' ? (
            <div>
              <label className="text-xs font-bold" style={{ display: 'block', marginBottom: '6px' }}>
                Table Number / Location *
              </label>
              <input
                type="text"
                className="saas-search-input"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)' }}
                placeholder="e.g. Table 4"
                value={tableNumber}
                onChange={(e) => setTableNumber(e.target.value)}
                disabled={submitting || isDeleted || isTerminal}
              />
            </div>
          ) : (
            <div>
              <label className="text-xs font-bold" style={{ display: 'block', marginBottom: '6px' }}>
                Parcel Order Reference *
              </label>
              <input
                type="text"
                className="saas-search-input"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)' }}
                placeholder="e.g. PCL-20261129-ABCD"
                value={parcelOrderNumber}
                onChange={(e) => setParcelOrderNumber(e.target.value)}
                disabled={submitting || isDeleted || isTerminal}
              />
            </div>
          )}

          <div>
            <label className="text-xs font-bold" style={{ display: 'block', marginBottom: '6px' }}>
              Reason for Edit (Audit Trail) *
            </label>
            <input
              type="text"
              className="saas-search-input"
              style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)' }}
              placeholder="e.g. Corrected customer name / Updated table number"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={submitting || isDeleted || isTerminal}
            />
          </div>
        </div>

        <div>
          <label className="text-xs font-bold" style={{ display: 'block', marginBottom: '6px' }}>
            Administrative Notes / Remarks
          </label>
          <textarea
            className="saas-search-input"
            style={{ width: '100%', height: '60px', padding: '8px 12px', border: '1px solid var(--color-border)' }}
            placeholder="Additional notes for this invoice..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            disabled={submitting || isDeleted || isTerminal}
          />
        </div>

        {/* Line Items Table */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span className="text-xs font-bold">
              INVOICE ITEMS ({items.length}) {isPaid && <span className="text-muted">(Locked)</span>}
            </span>
          </div>

          <div
            style={{
              maxHeight: '220px',
              overflowY: 'auto',
              overflowX: 'auto',
              WebkitOverflowScrolling: 'touch',
              border: '1px solid var(--color-border, #e5e7eb)',
              borderRadius: '8px'
            }}
          >
            <table style={{ width: 'max-content', minWidth: '100%', borderCollapse: 'collapse', fontSize: '0.82rem', textAlign: 'left' }}>
              <thead>
                <tr style={{ background: 'var(--color-surface-muted, #f9fafb)', borderBottom: '1px solid var(--color-border)' }}>
                  <th style={{ padding: '8px 12px' }}>ITEM</th>
                  <th style={{ padding: '8px 12px' }}>BRAND</th>
                  <th style={{ padding: '8px 12px' }}>PRICE</th>
                  <th style={{ padding: '8px 12px' }}>QTY</th>
                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>TOTAL</th>
                  {isPending && <th style={{ padding: '8px 12px', textAlign: 'center' }}>ACTION</th>}
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={isPending ? 6 : 5} style={{ padding: '16px', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                      No items found.
                    </td>
                  </tr>
                ) : (
                  items.map((it, idx) => (
                    <tr key={it.id || idx} style={{ borderBottom: '1px solid var(--color-border)' }}>
                      <td style={{ padding: '8px 12px', fontWeight: 600 }}>{it.itemName}</td>
                      <td style={{ padding: '8px 12px', color: 'var(--color-text-muted)' }}>{it.brandName}</td>
                      <td style={{ padding: '8px 12px' }}>₹{it.unitPrice.toFixed(2)}</td>
                      <td style={{ padding: '8px 12px' }}>
                        {isPending ? (
                          <input
                            type="number"
                            min="1"
                            max="99"
                            value={it.quantity}
                            onChange={(e) => handleItemQuantityChange(idx, e.target.value)}
                            style={{ width: '56px', padding: '4px', textAlign: 'center', border: '1px solid var(--color-border)' }}
                            disabled={submitting}
                          />
                        ) : (
                          it.quantity
                        )}
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'right', fontWeight: 600 }}>
                        ₹{it.lineTotal.toFixed(2)}
                      </td>
                      {isPending && (
                        <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(idx)}
                            style={{ background: 'none', border: 'none', color: '#DC2626', cursor: 'pointer', fontSize: '0.9rem' }}
                            title="Remove item"
                            disabled={submitting || items.length <= 1}
                          >
                            ✕
                          </button>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Financial Confirmation Sub-modal */}
        {showConfirmFinancial && (
          <div
            style={{
              padding: '14px',
              borderRadius: '8px',
              background: '#FFFBEB',
              border: '1px solid #F59E0B',
              fontSize: '0.85rem'
            }}
          >
            <div style={{ fontWeight: 700, color: '#B45309', marginBottom: '6px' }}>
              Confirm Financial Changes
            </div>
            <p style={{ margin: 0, color: '#92400E', lineHeight: 1.4 }}>
              You are updating the items on this draft invoice. The subtotal, GST amounts, and grand total will be recalculated
              using backend tax rules. Do you want to proceed?
            </p>
            <div style={{ display: 'flex', gap: '8px', marginTop: '10px', justifyContent: 'flex-end' }}>
              <Button size="sm" variant="outline" onClick={() => setShowConfirmFinancial(false)} disabled={submitting}>
                Back
              </Button>
              <Button size="sm" variant="primary" onClick={() => handleSave(true)} disabled={submitting}>
                {submitting ? 'Applying...' : 'Confirm & Save'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

export default EditInvoiceModal;
