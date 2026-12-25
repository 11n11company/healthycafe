import React, { useState, useEffect } from 'react';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { Alert } from '../common/Alert';
import { api } from '../../services/api';

/**
 * Shared Phase 3A Advanced Table Operations Modal for Waiter & Cashier:
 * - Transfer Session to another available table/billing group
 * - Merge multiple occupied table sessions into the selected session
 * - Create independent billing groups on the table (split party protection)
 * - Select multiple occupied tables for Combined Multi-Table Billing (Cashier only)
 */
export function TableOpsModal({
  isOpen,
  onClose,
  selectedTable,
  allTables = [],
  allowCombinedBilling = false,
  onCompleted,
  onStartCombinedCheckout
}) {
  const [mode, setMode] = useState('transfer'); // 'transfer' | 'merge' | 'groups' | 'combined'
  const [targetTableId, setTargetTableId] = useState('');
  const [selectedMergeIds, setSelectedMergeIds] = useState([]);
  const [selectedCombinedIds, setSelectedCombinedIds] = useState([]);
  const [billingGroups, setBillingGroups] = useState([]);
  const [newGroupLabel, setNewGroupLabel] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const sessionId = selectedTable?.activeSession?.id || null;

  useEffect(() => {
    if (!isOpen || !selectedTable) return;
    setError(null);
    setReason('');
    setTargetTableId('');
    setSelectedMergeIds([]);
    setSelectedCombinedIds(sessionId ? [sessionId] : []);
    api.tables.listBillingGroups(selectedTable.id)
      .then((res) => setBillingGroups(res?.data || []))
      .catch(() => setBillingGroups([]));
  }, [isOpen, selectedTable, sessionId]);

  if (!isOpen || !selectedTable) return null;

  const availableTables = allTables.filter((t) => t.id !== selectedTable.id && t.status === 'AVAILABLE');
  const otherOccupiedTables = allTables.filter((t) => t.id !== selectedTable.id && t.activeSession?.id && t.activeSession.id !== sessionId);
  const allOccupiedTables = allTables.filter((t) => t.activeSession?.id);

  const handleTransfer = async () => {
    if (!sessionId || !targetTableId) return setError('Select an available target table.');
    setBusy(true);
    setError(null);
    try {
      await api.tables.transferSession(sessionId, { targetTableId, reason: reason || undefined });
      onCompleted?.('Table transferred successfully.');
      onClose();
    } catch (err) {
      setError(err.message || 'Failed to transfer table.');
    } finally {
      setBusy(false);
    }
  };

  const handleMerge = async () => {
    if (!sessionId || selectedMergeIds.length === 0) return setError('Select at least one occupied table to merge.');
    setBusy(true);
    setError(null);
    try {
      await api.tables.mergeSessions(sessionId, { sourceSessionIds: selectedMergeIds, reason: reason || undefined });
      onCompleted?.('Tables merged successfully.');
      onClose();
    } catch (err) {
      setError(err.message || 'Failed to merge tables.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateGroup = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.tables.createBillingGroup(selectedTable.id, { label: newGroupLabel || undefined });
      const res = await api.tables.listBillingGroups(selectedTable.id);
      setBillingGroups(res?.data || []);
      setNewGroupLabel('');
      onCompleted?.('Independent billing group created.');
    } catch (err) {
      setError(err.message || 'Failed to create billing group.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`Table Actions — ${selectedTable.name}`}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {error && <Alert type="danger" message={error} onClose={() => setError(null)} />}

        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <Button size="sm" variant={mode === 'transfer' ? 'primary' : 'secondary'} onClick={() => setMode('transfer')}>Transfer</Button>
          <Button size="sm" variant={mode === 'merge' ? 'primary' : 'secondary'} onClick={() => setMode('merge')}>Merge Tables</Button>
          <Button size="sm" variant={mode === 'groups' ? 'primary' : 'secondary'} onClick={() => setMode('groups')}>Billing Groups ({billingGroups.length})</Button>
          {allowCombinedBilling && (
            <Button size="sm" variant={mode === 'combined' ? 'primary' : 'secondary'} onClick={() => setMode('combined')}>Combined Bill</Button>
          )}
        </div>

        {mode === 'transfer' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <p className="text-xs text-muted">Move all guests, items, KOTs, and QR orders to an available table.</p>
            <select className="input" value={targetTableId} onChange={(e) => setTargetTableId(e.target.value)}>
              <option value="">Select available table...</option>
              {availableTables.map((t) => (
                <option key={t.id} value={t.id}>{t.name} (Seats {t.capacity})</option>
              ))}
            </select>
            <input className="input" placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <Button variant="primary" disabled={busy || !targetTableId} onClick={handleTransfer}>
              {busy ? 'Transferring...' : 'Confirm Transfer'}
            </Button>
          </div>
        )}

        {mode === 'merge' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <p className="text-xs text-muted">Merge selected occupied tables into {selectedTable.name}.</p>
            {otherOccupiedTables.length === 0 ? (
              <p className="text-xs text-muted">No other occupied tables available to merge.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '180px', overflowY: 'auto' }}>
                {otherOccupiedTables.map((t) => {
                  const sId = t.activeSession.id;
                  const checked = selectedMergeIds.includes(sId);
                  return (
                    <label key={sId} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem', padding: '6px', border: '1px solid #e5e7eb', borderRadius: '6px' }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          setSelectedMergeIds((prev) => e.target.checked ? [...prev, sId] : prev.filter((x) => x !== sId));
                        }}
                      />
                      <span>{t.name} — ₹{Number(t.activeSession.currentOrderAmount || 0).toFixed(2)}</span>
                    </label>
                  );
                })}
              </div>
            )}
            <Button variant="primary" disabled={busy || selectedMergeIds.length === 0} onClick={handleMerge}>
              {busy ? 'Merging...' : `Merge into ${selectedTable.name}`}
            </Button>
          </div>
        )}

        {mode === 'groups' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <p className="text-xs text-muted">Independent billing groups isolate separate parties seated at the same table.</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {billingGroups.map((g) => (
                <div key={g.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.84rem', padding: '6px 8px', border: '1px solid #e5e7eb', borderRadius: '6px' }}>
                  <strong>{g.display_label}</strong>
                  <span className="text-xs">{g.active_session_id ? 'Occupied' : 'Available'}</span>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input className="input" placeholder="Group label (optional, e.g. Seat B)" value={newGroupLabel} onChange={(e) => setNewGroupLabel(e.target.value)} />
              <Button size="sm" variant="primary" disabled={busy} onClick={handleCreateGroup}>+ Add Group</Button>
            </div>
          </div>
        )}

        {mode === 'combined' && allowCombinedBilling && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <p className="text-xs text-muted">Select occupied tables to settle together on one combined GST invoice.</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '180px', overflowY: 'auto' }}>
              {allOccupiedTables.map((t) => {
                const sId = t.activeSession.id;
                const checked = selectedCombinedIds.includes(sId);
                return (
                  <label key={sId} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem', padding: '6px', border: '1px solid #e5e7eb', borderRadius: '6px' }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        setSelectedCombinedIds((prev) => e.target.checked ? [...prev, sId] : prev.filter((x) => x !== sId));
                      }}
                    />
                    <span>{t.name} — ₹{Number(t.activeSession.currentOrderAmount || 0).toFixed(2)}</span>
                  </label>
                );
              })}
            </div>
            <Button
              variant="primary"
              disabled={selectedCombinedIds.length < 2}
              onClick={() => {
                onClose();
                onStartCombinedCheckout?.(selectedCombinedIds);
              }}
            >
              Combine &amp; Settle ({selectedCombinedIds.length} Tables)
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}
