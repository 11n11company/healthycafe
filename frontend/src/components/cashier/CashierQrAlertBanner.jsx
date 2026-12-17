import React from 'react';
import { Bell, Volume2, VolumeX } from 'lucide-react';

export function CashierQrAlertBanner({
  pendingCount = 0,
  bannerAlert = '',
  soundEnabled = false,
  onToggleSound = null,
  onOpenTables = null,
  isOnTablesView = false
}) {
  if (!pendingCount && !bannerAlert) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '10px',
        padding: '8px 16px',
        backgroundColor: '#FEF3C7',
        borderBottom: '2px solid #F59E0B',
        color: '#92400E',
        fontSize: '13px',
        fontWeight: 700
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <Bell size={16} />
        <span>
          {pendingCount > 0
            ? `${pendingCount} pending Table QR ${pendingCount === 1 ? 'order' : 'orders'} awaiting staff confirmation.`
            : bannerAlert}
        </span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        {onToggleSound && (
          <button
            type="button"
            onClick={onToggleSound}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              padding: '4px 10px',
              borderRadius: '6px',
              border: '1px solid #D97706',
              backgroundColor: '#FFFBEB',
              color: '#92400E',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer'
            }}
          >
            {soundEnabled ? <Volume2 size={13} /> : <VolumeX size={13} />}
            <span>{soundEnabled ? 'Sound On' : 'Enable Sound'}</span>
          </button>
        )}

        {!isOnTablesView && onOpenTables && (
          <button
            type="button"
            onClick={onOpenTables}
            style={{
              padding: '5px 12px',
              borderRadius: '6px',
              border: 'none',
              backgroundColor: '#D97706',
              color: '#FFFFFF',
              fontSize: '12px',
              fontWeight: 800,
              cursor: 'pointer'
            }}
          >
            View &amp; Accept Table Orders
          </button>
        )}
      </div>
    </div>
  );
}
