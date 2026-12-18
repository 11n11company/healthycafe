import React, { useState, useEffect } from 'react';
import {
  onUpdateAvailable,
  onInstallPromptAvailable,
  promptPwaInstall,
  activateWaitingWorker
} from '../../registerServiceWorker';

export default function PwaNotificationBanner() {
  const [waitingWorker, setWaitingWorker] = useState(null);
  const [canInstall, setCanInstall] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const unsubUpdate = onUpdateAvailable((registration) => {
      setWaitingWorker(registration);
    });

    const unsubInstall = onInstallPromptAvailable((available) => {
      setCanInstall(available);
    });

    return () => {
      unsubUpdate();
      unsubInstall();
    };
  }, []);

  if (dismissed) return null;

  // 1. Update available takes highest priority
  if (waitingWorker) {
    return (
      <aside
        role="status"
        aria-label="Application update available"
        style={{
          position: 'fixed',
          top: '12px',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 9999,
          background: '#063F2E',
          color: '#FFFFFF',
          padding: '10px 18px',
          borderRadius: '10px',
          boxShadow: '0 8px 24px rgba(6,63,46,0.3)',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          fontFamily: 'var(--font-body, system-ui)',
          fontSize: '0.875rem',
          maxWidth: '92vw'
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          <span>A new version of HealthyCafe is ready.</span>
        </span>
        <button
          type="button"
          onClick={() => activateWaitingWorker(waitingWorker)}
          style={{
            background: '#9EE2B3',
            color: '#063F2E',
            border: 'none',
            borderRadius: '6px',
            padding: '6px 14px',
            fontWeight: 700,
            cursor: 'pointer',
            fontSize: '0.8125rem'
          }}
        >
          Update Now
        </button>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          style={{
            background: 'transparent',
            border: 'none',
            color: 'rgba(255,255,255,0.7)',
            cursor: 'pointer',
            fontSize: '1rem',
            padding: '2px 6px'
          }}
          title="Dismiss"
        >
          ✕
        </button>
      </aside>
    );
  }

  return null;
}
