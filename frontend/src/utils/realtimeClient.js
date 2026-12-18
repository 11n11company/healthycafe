/**
 * Centralized Shared Real-Time Client (Single SSE Connection per Browser Tab)
 *
 * Ensures all authenticated POS/Admin/Waiter components share ONE underlying
 * EventStream connection, with domain/event-type subscription, automatic
 * reconnect + missed-event recovery, and clean reference-counted teardown.
 */

import { subscribeSseStream } from './realtimeSse';
import { getToken, resolveApiBase, invalidateApiCache } from '../services/api';

class SharedStaffRealtimeClient {
  constructor() {
    this.listeners = new Set();
    this.statusListeners = new Set();
    this.unsubscribeStream = null;
    this.status = 'closed';
    this.activeToken = null;
  }

  _ensureConnected() {
    const token = getToken();
    if (!token) {
      this._disconnect();
      return;
    }

    if (this.unsubscribeStream && this.activeToken === token) {
      return;
    }

    this._disconnect();
    this.activeToken = token;
    const base = resolveApiBase();
    this.unsubscribeStream = subscribeSseStream({
      url: `${base}/realtime/stream`,
      getHeaders: () => {
        const current = getToken();
        return current ? { Authorization: `Bearer ${current}` } : {};
      },
      onStatusChange: (nextStatus) => {
        this.status = nextStatus;
        for (const cb of Array.from(this.statusListeners)) {
          try { cb(nextStatus); } catch {}
        }
      },
      onEvent: (eventName, payload) => {
        if (eventName === 'sync_required' || ['product', 'settings', 'menu'].includes(payload?.domain)) {
          invalidateApiCache();
        }
        for (const entry of Array.from(this.listeners)) {
          if (entry.domains && entry.domains.size > 0) {
            const evDomain = payload?.domain || '';
            const evType = payload?.type || '';
            const isMeta = eventName === 'connected' || eventName === 'sync_required';
            if (!isMeta && !entry.domains.has('*') && !entry.domains.has(evDomain) && !entry.domains.has(evType)) {
              continue;
            }
          }
          try {
            entry.onEvent(eventName, payload);
          } catch {
            // isolate subscriber errors
          }
        }
      }
    });
  }

  _disconnect() {
    if (this.unsubscribeStream) {
      try {
        this.unsubscribeStream();
      } catch {}
      this.unsubscribeStream = null;
    }
    this.activeToken = null;
    this.status = 'closed';
  }

  subscribe({ domains = ['*'], onEvent = null, onStatusChange = null } = {}) {
    const entry = {
      domains: new Set(Array.isArray(domains) ? domains : [domains]),
      onEvent: typeof onEvent === 'function' ? onEvent : () => {}
    };
    this.listeners.add(entry);
    if (typeof onStatusChange === 'function') {
      this.statusListeners.add(onStatusChange);
      try { onStatusChange(this.status); } catch {}
    }

    this._ensureConnected();

    return () => {
      this.listeners.delete(entry);
      if (typeof onStatusChange === 'function') {
        this.statusListeners.delete(onStatusChange);
      }
      if (this.listeners.size === 0 && this.statusListeners.size === 0) {
        this._disconnect();
      }
    };
  }

  reset() {
    this._disconnect();
    if (this.listeners.size > 0 || this.statusListeners.size > 0) {
      this._ensureConnected();
    }
  }
}

const sharedStaffClient = new SharedStaffRealtimeClient();

export function subscribeStaffRealtime(options) {
  return sharedStaffClient.subscribe(options);
}

export function resetStaffRealtime() {
  sharedStaffClient.reset();
}
