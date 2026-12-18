import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { shouldNotifyNewPendingOrders } from '../utils/qrOrdering';
import { subscribeStaffRealtime } from '../utils/realtimeClient';

const FALLBACK_POLL_MS = 4000;
const SAFETY_POLL_MS = 15000;
const MAX_BACKOFF_MS = 30000;

export function playQrOrderBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.23);
  } catch {
    // Ignore browser autoplay restriction errors
  }
}

export function useCashierQrOrders(enabled = true) {
  const { isAuthenticated, hasPermission } = useAuth();
  const canRead = Boolean(enabled && isAuthenticated && hasPermission('qr_ordering:read'));

  const [orders, setOrders] = useState([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [statusFilter, setStatusFilter] = useState('ACTIVE');
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [error, setError] = useState('');
  const [bannerAlert, setBannerAlert] = useState('');

  const fetchingRef = useRef(false);
  const initializedRef = useRef(false);
  const seenPendingIdsRef = useRef(new Set());
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const [realtimeStatus, setRealtimeStatus] = useState('connecting');
  const realtimeConnectedRef = useRef(false);
  const backoffMsRef = useRef(FALLBACK_POLL_MS);
  const timerRef = useRef(null);
  const mountedRef = useRef(true);

  const fetchOrders = useCallback(async () => {
    if (!canRead || fetchingRef.current) return;
    fetchingRef.current = true;
    try {
      const res = await api.qrOrdering.listOrders({ status: statusFilter, limit: 50 });
      if (!mountedRef.current) return;
      const data = res?.data || {};
      const nextOrders = Array.isArray(data.orders) ? data.orders : [];
      const nextPending = Number(data.pending_count || 0);

      if (initializedRef.current) {
        const newPendingIds = shouldNotifyNewPendingOrders(seenPendingIdsRef.current, nextOrders);
        if (newPendingIds.length > 0) {
          setBannerAlert(`${newPendingIds.length} new ${newPendingIds.length === 1 ? 'order' : 'orders'} waiting.`);
          if (soundEnabledRef.current) {
            playQrOrderBeep();
          }
        }
      } else {
        initializedRef.current = true;
      }

      const nextSeen = new Set(seenPendingIdsRef.current);
      for (const o of nextOrders) {
        if (o.status === 'PENDING') nextSeen.add(o.id);
      }
      seenPendingIdsRef.current = nextSeen;

      setOrders(nextOrders);
      setPendingCount(nextPending);
      setError('');
      backoffMsRef.current = realtimeConnectedRef.current ? SAFETY_POLL_MS : FALLBACK_POLL_MS;
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err?.message || 'Failed to load incoming orders.');
      backoffMsRef.current = Math.min(MAX_BACKOFF_MS, backoffMsRef.current * 2);
    } finally {
      fetchingRef.current = false;
    }
  }, [canRead, statusFilter]);

  useEffect(() => {
    mountedRef.current = true;
    if (!canRead) return undefined;

    let cancelled = false;
    const scheduleNext = () => {
      if (cancelled) return;
      if (timerRef.current) clearTimeout(timerRef.current);
      const delay = realtimeConnectedRef.current ? SAFETY_POLL_MS : backoffMsRef.current;
      timerRef.current = setTimeout(async () => {
        await fetchOrders();
        scheduleNext();
      }, delay);
    };

    fetchOrders().then(scheduleNext);

    const unsubscribe = subscribeStaffRealtime({
      domains: ['qr_order', 'table', 'kot'],
      onStatusChange: (status) => {
        if (cancelled) return;
        realtimeConnectedRef.current = status === 'connected';
        setRealtimeStatus(status);
        backoffMsRef.current = status === 'connected' ? SAFETY_POLL_MS : FALLBACK_POLL_MS;
      },
      onEvent: (eventName) => {
        if (cancelled) return;
        if (eventName === 'cashier_update' || eventName === 'connected' || eventName === 'sync_required') {
          fetchOrders();
        }
      }
    });

    const handleResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        fetchOrders();
      }
    };
    window.addEventListener('focus', handleResume);
    window.addEventListener('pageshow', handleResume);
    document.addEventListener('visibilitychange', handleResume);

    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      unsubscribe();
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('pageshow', handleResume);
      document.removeEventListener('visibilitychange', handleResume);
    };
  }, [canRead, fetchOrders]);

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      if (next) playQrOrderBeep();
      return next;
    });
  }, []);

  return {
    canRead,
    orders,
    pendingCount,
    statusFilter,
    setStatusFilter,
    soundEnabled,
    toggleSound,
    realtimeStatus,
    error,
    setError,
    bannerAlert,
    setBannerAlert,
    refreshOrders: fetchOrders
  };
}
