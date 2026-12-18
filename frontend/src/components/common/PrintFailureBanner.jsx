import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';

/**
 * Live Print Failure Alert Banner for Cashier & Waiter POS views.
 * Polls /api/v1/printers/alerts every 15s (paused when hidden or offline)
 * and provides 1-tap Retry Print without leaving the active order screen.
 */
export function PrintFailureBanner() {
  const [alerts, setAlerts] = useState([]);
  const [retryingId, setRetryingId] = useState(null);
  const [retryError, setRetryError] = useState(null);

  const loadAlerts = useCallback(async () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    try {
      const res = await api.printers.getAlerts();
      setAlerts(Array.isArray(res?.data) ? res.data : []);
      setRetryError(null);
    } catch {
      // Do not disturb POS workflow if background alert check fails
    }
  }, []);

  useEffect(() => {
    let connected = false;
    loadAlerts();
    const timer = setInterval(() => {
      if (!connected) loadAlerts();
    }, 20000);
    const unsubscribe = subscribeStaffRealtime({
      domains: ['kot'],
      onStatusChange: (st) => {
        connected = st === 'connected';
      },
      onEvent: (eventName) => {
        if (eventName === 'cashier_update' || eventName === 'connected' || eventName === 'sync_required') {
          loadAlerts();
        }
      }
    });
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [loadAlerts]);

  const handleRetryOne = async (jobId) => {
    setRetryingId(jobId);
    setRetryError(null);
    try {
      await api.printers.retryJob(jobId);
      setAlerts((prev) => prev.filter((a) => a.id !== jobId));
    } catch (err) {
      setRetryError(err.message || 'Retry failed');
    } finally {
      setRetryingId(null);
    }
  };

  const handleRetryAll = async () => {
    setRetryingId('ALL');
    setRetryError(null);
    try {
      await Promise.all(alerts.map((a) => api.printers.retryJob(a.id)));
      setAlerts([]);
    } catch (err) {
      setRetryError(err.message || 'Retry failed');
      await loadAlerts();
    } finally {
      setRetryingId(null);
    }
  };

  if (alerts.length === 0) return null;

  const first = alerts[0];
  const refLabel = first.kot_number || first.invoice_number || first.parcel_order_number || first.job_type;
  const targetLabel = first.printer_name || 'Printer';
  const reasonLabel = first.last_error || first.status;

  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '8px 14px',
        backgroundColor: '#fef2f2',
        borderBottom: '1px solid #fecaca',
        color: '#991b1b',
        fontSize: '0.84rem'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <AlertTriangle size={16} aria-hidden="true" />
        <strong>
          {alerts.length === 1
            ? `Print ${first.status}: ${refLabel} (${targetLabel})`
            : `${alerts.length} Print Jobs Need Attention (Latest: ${refLabel})`}
        </strong>
        <span style={{ color: '#7f1d1d' }}>{reasonLabel}</span>
        {retryError && <span style={{ fontWeight: 600 }}>({retryError})</span>}
      </div>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button
          type="button"
          className="ui-btn ui-btn--danger ui-btn--sm"
          disabled={retryingId !== null}
          onClick={() => handleRetryOne(first.id)}
        >
          <RotateCw size={13} aria-hidden="true" />
          <span>{retryingId === first.id ? 'Retrying...' : 'Retry Print'}</span>
        </button>
        {alerts.length > 1 && (
          <button
            type="button"
            className="ui-btn ui-btn--outline ui-btn--sm"
            disabled={retryingId !== null}
            onClick={handleRetryAll}
          >
            <span>{retryingId === 'ALL' ? 'Retrying...' : `Retry All (${alerts.length})`}</span>
          </button>
        )}
      </div>
    </div>
  );
}
