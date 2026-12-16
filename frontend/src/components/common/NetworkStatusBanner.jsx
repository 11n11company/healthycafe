import React, { useEffect, useState } from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';

/**
 * Global non-blocking connectivity banner.
 * Listens to browser online/offline events and api.js retry telemetry.
 */
export function NetworkStatusBanner() {
  const [status, setStatus] = useState(() =>
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'online'
  );

  useEffect(() => {
    const onBrowserOffline = () => setStatus('offline');
    const onBrowserOnline = () => setStatus('online');
    const onApiStatus = (ev) => {
      const next = ev?.detail?.status;
      if (next === 'offline' || next === 'retrying' || next === 'online') {
        setStatus(next);
      }
    };

    window.addEventListener('offline', onBrowserOffline);
    window.addEventListener('online', onBrowserOnline);
    window.addEventListener('cafe_network_status', onApiStatus);

    return () => {
      window.removeEventListener('offline', onBrowserOffline);
      window.removeEventListener('online', onBrowserOnline);
      window.removeEventListener('cafe_network_status', onApiStatus);
    };
  }, []);

  if (status === 'online') return null;

  const isOffline = status === 'offline';

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '8px',
        padding: '8px 14px',
        fontSize: '0.84rem',
        fontWeight: 600,
        backgroundColor: isOffline ? '#991b1b' : '#92400e',
        color: '#ffffff',
        zIndex: 1000
      }}
    >
      {isOffline ? <WifiOff size={15} aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
      <span>
        {isOffline
          ? 'Connection lost — check Wi-Fi or 4G failover router.'
          : 'Connection unstable — retrying request automatically...'}
      </span>
    </div>
  );
}
