/**
 * HealthyCafe Cloud POS — Global Real-Time SSE Event Hub
 *
 * - Company-scoped staff streams (JWT + RBAC permission filtered)
 * - Customer ordering-session streams (HttpOnly ordering cookie / tracking token)
 * - Public digital menu streams (company-scoped menu/price/stock updates)
 * - Public customer loyalty portal streams (verified customer session scoped)
 * - Monotonic sequence numbering, Last-Event-ID ring-buffer replay & deduplication
 * - Strictly non-blocking & invoked ONLY after PostgreSQL transaction COMMIT
 */

const crypto = require('crypto');
const logger = require('../utils/logger');

const HEARTBEAT_INTERVAL_MS = 25000;
const REPLAY_BUFFER_MAX = 150;
const REPLAY_TTL_MS = 5 * 60 * 1000;

// Map<companyId, Set<Subscriber>>
const staffSubscribers = new Map();
// Map<orderingSessionId, Set<Subscriber>>
const customerSessionSubscribers = new Map();
// Map<trackingTokenHash, Set<Subscriber>>
const trackingTokenSubscribers = new Map();
// Map<companyId, Set<Subscriber>>
const menuSubscribers = new Map();
// Map<customerKey (`companyId:customerId`), Set<Subscriber>>
const portalCustomerSubscribers = new Map();

// Ring buffer per bucketKey for Last-Event-ID replay
// Map<string, Array<{ version: number, eventName: string, payload: object, ts: number }>>
const eventReplayBuffers = new Map();

let globalEventVersion = 0;

// Lightweight observability counters
const telemetry = {
  publishedEvents: 0,
  deliveredFrames: 0,
  replayedFrames: 0,
  lastPublishDurationMs: 0,
  reconnectSyncRequired: 0
};

function nextEventVersion() {
  globalEventVersion += 1;
  return globalEventVersion;
}

function hashTrackingKey(token) {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

function setupSseHeaders(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, private');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }
}

function writeSseFrame(res, eventName, id, payload) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    const serialized = JSON.stringify(payload);
    res.write(`id: ${id}\nevent: ${eventName}\ndata: ${serialized}\n\n`);
    if (typeof res.flush === 'function') {
      res.flush();
    }
    return true;
  } catch {
    return false;
  }
}

function pushReplayBuffer(bufferKey, entry) {
  if (!bufferKey) return;
  let arr = eventReplayBuffers.get(bufferKey);
  if (!arr) {
    arr = [];
    eventReplayBuffers.set(bufferKey, arr);
  }
  const now = Date.now();
  arr.push({ ...entry, ts: now });
  while (arr.length > REPLAY_BUFFER_MAX || (arr.length > 0 && now - arr[0].ts > REPLAY_TTL_MS)) {
    arr.shift();
  }
}

function replayMissedEvents(bufferKey, lastEventIdRaw, res, filterFn = null) {
  const lastId = Number.parseInt(String(lastEventIdRaw || '').trim(), 10);
  if (!Number.isFinite(lastId) || lastId <= 0) return;
  const arr = eventReplayBuffers.get(bufferKey);
  if (!arr || arr.length === 0) {
    if (lastId < globalEventVersion) {
      telemetry.reconnectSyncRequired += 1;
      writeSseFrame(res, 'sync_required', globalEventVersion, {
        reason: 'missed_events_expired',
        currentVersion: globalEventVersion
      });
    }
    return;
  }

  const oldestVersion = arr[0].version;
  if (lastId < oldestVersion - 1) {
    telemetry.reconnectSyncRequired += 1;
    writeSseFrame(res, 'sync_required', globalEventVersion, {
      reason: 'buffer_evicted',
      currentVersion: globalEventVersion
    });
    return;
  }

  for (const item of arr) {
    if (item.version > lastId) {
      if (filterFn && !filterFn(item.payload)) continue;
      if (writeSseFrame(res, item.eventName, item.version, item.payload)) {
        telemetry.replayedFrames += 1;
      }
    }
  }
}

function registerSubscriber(bucketMap, bucketKey, { req, res, eventName, extra = {}, bufferKey = null, filterFn = null }) {
  setupSseHeaders(res);
  const key = String(bucketKey);
  if (!bucketMap.has(key)) {
    bucketMap.set(key, new Set());
  }

  const sub = {
    id: crypto.randomUUID(),
    res,
    eventName,
    extra,
    filterFn
  };
  bucketMap.get(key).add(sub);

  const initialVersion = nextEventVersion();
  writeSseFrame(res, 'connected', initialVersion, {
    version: initialVersion,
    connectedAt: new Date().toISOString()
  });

  const lastEventId = req?.headers?.['last-event-id'];
  if (lastEventId && bufferKey) {
    replayMissedEvents(bufferKey, lastEventId, res, filterFn);
  }

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(heartbeat);
      return;
    }
    try {
      res.write(`: ping ${Date.now()}\n\n`);
      if (typeof res.flush === 'function') res.flush();
    } catch {
      clearInterval(heartbeat);
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  sub.cleanup = () => {
    clearInterval(heartbeat);
    const set = bucketMap.get(key);
    if (set) {
      set.delete(sub);
      if (set.size === 0) bucketMap.delete(key);
    }
  };

  req.on('close', sub.cleanup);
  req.on('aborted', sub.cleanup);

  return sub;
}

/**
 * Checks if a staff subscriber's role/permissions authorize receiving a domain event.
 */
function isStaffAuthorizedForEvent(subExtra, payload) {
  const roleCode = String(subExtra?.roleCode || '').toUpperCase();
  if (roleCode === 'ADMIN' || roleCode === 'STORE_MANAGER') return true;
  const perms = subExtra?.permissions;
  if (!(perms instanceof Set)) return true;

  const domain = payload?.domain || 'table';
  if (domain === 'customer') return perms.has('customer:read') || perms.has('order:create');
  if (domain === 'whatsapp') return perms.has('whatsapp_automation:read') || perms.has('customer:read');
  if (domain === 'dashboard') return perms.has('report:view');
  if (domain === 'settings') return perms.has('settings:read') || perms.has('order:read');
  if (domain === 'inventory') return perms.has('inventory:read') || perms.has('order:read') || perms.has('order:create');
  if (domain === 'expense') return perms.has('expense:read') || perms.has('expense:create') || perms.has('order:create') || perms.has('report:view');
  return true;
}

function subscribeCompanyStaffStream({ companyId, userId, roleCode = null, permissions = null, req, res }) {
  const permSet = Array.isArray(permissions) ? new Set(permissions) : (permissions instanceof Set ? permissions : null);
  const extra = { userId, roleCode, permissions: permSet };
  return registerSubscriber(staffSubscribers, companyId, {
    req,
    res,
    eventName: 'cashier_update',
    extra,
    bufferKey: `staff:${companyId}`,
    filterFn: (payload) => isStaffAuthorizedForEvent(extra, payload)
  });
}

// Backward-compatible alias
function subscribeCompanyCashierStream(args) {
  return subscribeCompanyStaffStream(args);
}

function subscribeCustomerOrderStream({ orderingSessionId = null, trackingToken = null, req, res }) {
  if (orderingSessionId) {
    return registerSubscriber(customerSessionSubscribers, orderingSessionId, {
      req,
      res,
      eventName: 'customer_order_update',
      bufferKey: `cust_sess:${orderingSessionId}`
    });
  }
  const key = hashTrackingKey(trackingToken);
  return registerSubscriber(trackingTokenSubscribers, key, {
    req,
    res,
    eventName: 'customer_order_update',
    bufferKey: `cust_track:${key}`
  });
}

function subscribePublicMenuStream({ companyId, req, res }) {
  return registerSubscriber(menuSubscribers, companyId, {
    req,
    res,
    eventName: 'menu_update',
    bufferKey: `menu:${companyId}`
  });
}

function subscribeCustomerPortalStream({ companyId, customerId, req, res }) {
  const key = `${companyId}:${customerId}`;
  return registerSubscriber(portalCustomerSubscribers, key, {
    req,
    res,
    eventName: 'portal_update',
    bufferKey: `portal:${key}`
  });
}

function broadcastToBucket(bucketMap, bucketKey, eventName, payloadBuilder, bufferKey = null) {
  if (!bucketKey) return 0;
  const t0 = performance.now();
  const version = nextEventVersion();
  const payload = {
    ...payloadBuilder(),
    version,
    occurredAt: new Date().toISOString()
  };

  if (bufferKey) {
    pushReplayBuffer(bufferKey, { version, eventName, payload });
  }

  telemetry.publishedEvents += 1;
  const set = bucketMap.get(String(bucketKey));
  if (!set || set.size === 0) {
    telemetry.lastPublishDurationMs = Number((performance.now() - t0).toFixed(3));
    return 0;
  }

  let delivered = 0;
  for (const sub of Array.from(set)) {
    if (sub.filterFn && !sub.filterFn(payload)) continue;
    const ok = writeSseFrame(sub.res, eventName, version, payload);
    if (ok) {
      delivered += 1;
      telemetry.deliveredFrames += 1;
    } else if (typeof sub.cleanup === 'function') {
      sub.cleanup();
    }
  }
  telemetry.lastPublishDurationMs = Number((performance.now() - t0).toFixed(3));
  return delivered;
}

/**
 * Publishes an operational/staff event (tables, QR orders, POS, products, inventory,
 * loyalty, customers, KOT, printers, WhatsApp, settings, dashboard).
 * Backward compatible: preserves `cashier_update` eventName & top-level fields.
 */
function publishCashierEvent(companyId, eventPayload = {}) {
  try {
    return broadcastToBucket(
      staffSubscribers,
      companyId,
      'cashier_update',
      () => ({
        domain: eventPayload.domain || inferDomainFromType(eventPayload.type),
        type: eventPayload.type || 'TABLE_UPDATED',
        entityId: eventPayload.entityId || eventPayload.orderId || eventPayload.tableId || null,
        tableId: eventPayload.tableId || null,
        tableSessionId: eventPayload.tableSessionId || null,
        orderId: eventPayload.orderId || null,
        invoiceId: eventPayload.invoiceId || null,
        customerId: eventPayload.customerId || null,
        productId: eventPayload.productId || null,
        status: eventPayload.status || null,
        meta: eventPayload.meta || null
      }),
      `staff:${companyId}`
    );
  } catch (err) {
    logger.warn('Non-blocking failure broadcasting staff SSE event', {
      companyId,
      error: err.message
    });
    return 0;
  }
}

function inferDomainFromType(type) {
  const t = String(type || '').toUpperCase();
  if (t.startsWith('PRODUCT') || t.startsWith('CATEGORY') || t.startsWith('MENU')) return 'product';
  if (t.startsWith('INVENTORY') || t.startsWith('STOCK')) return 'inventory';
  if (t.startsWith('EXPENSE') || t.startsWith('CASH_DRAWER')) return 'expense';
  if (t.startsWith('LOYALTY') || t.startsWith('REWARD') || t.startsWith('GROUP_CHECKIN')) return 'loyalty';
  if (t.startsWith('CUSTOMER')) return 'customer';
  if (t.startsWith('KOT') || t.startsWith('PRINT')) return 'kot';
  if (t.startsWith('WHATSAPP')) return 'whatsapp';
  if (t.startsWith('SETTINGS') || t.startsWith('ROLE') || t.startsWith('USER')) return 'settings';
  if (t.startsWith('INVOICE') || t.startsWith('PAYMENT') || t.startsWith('REFUND')) return 'invoice';
  if (t.startsWith('QR_ORDER')) return 'qr_order';
  return 'table';
}

function publishStaffDomainEvent(companyId, domain, type, details = {}) {
  return publishCashierEvent(companyId, { domain, type, ...details });
}

function publishCustomerOrderEvent({ orderingSessionId = null, trackingToken = null, ...eventPayload } = {}) {
  let delivered = 0;
  const builder = () => ({
    type: eventPayload.type || 'ORDER_UPDATED',
    orderId: eventPayload.orderId || null,
    tableId: eventPayload.tableId || null,
    tableSessionId: eventPayload.tableSessionId || null,
    status: eventPayload.status || null,
    sessionClosed: Boolean(eventPayload.sessionClosed)
  });

  try {
    if (orderingSessionId) {
      delivered += broadcastToBucket(
        customerSessionSubscribers,
        orderingSessionId,
        'customer_order_update',
        builder,
        `cust_sess:${orderingSessionId}`
      );
    }
    if (trackingToken) {
      const hash = hashTrackingKey(trackingToken);
      delivered += broadcastToBucket(
        trackingTokenSubscribers,
        hash,
        'customer_order_update',
        builder,
        `cust_track:${hash}`
      );
    }
  } catch (err) {
    logger.warn('Non-blocking failure broadcasting customer SSE event', {
      error: err.message
    });
  }
  return delivered;
}

function publishPublicMenuEvent(companyId, eventPayload = {}) {
  try {
    return broadcastToBucket(
      menuSubscribers,
      companyId,
      'menu_update',
      () => ({
        type: eventPayload.type || 'MENU_UPDATED',
        productId: eventPayload.productId || null,
        categoryId: eventPayload.categoryId || null
      }),
      `menu:${companyId}`
    );
  } catch (err) {
    logger.warn('Non-blocking failure broadcasting public menu SSE event', {
      companyId,
      error: err.message
    });
    return 0;
  }
}

function publishCustomerPortalEvent(companyId, customerId, eventPayload = {}) {
  if (!companyId || !customerId) return 0;
  try {
    const key = `${companyId}:${customerId}`;
    return broadcastToBucket(
      portalCustomerSubscribers,
      key,
      'portal_update',
      () => ({
        type: eventPayload.type || 'LOYALTY_UPDATED',
        customerId,
        rewardId: eventPayload.rewardId || null
      }),
      `portal:${key}`
    );
  } catch (err) {
    logger.warn('Non-blocking failure broadcasting customer portal SSE event', {
      companyId,
      error: err.message
    });
    return 0;
  }
}

function closeAllRealtimeStreams() {
  for (const bucketMap of [
    staffSubscribers,
    customerSessionSubscribers,
    trackingTokenSubscribers,
    menuSubscribers,
    portalCustomerSubscribers
  ]) {
    for (const set of bucketMap.values()) {
      for (const sub of Array.from(set)) {
        try {
          if (typeof sub.cleanup === 'function') sub.cleanup();
          if (sub.res && !sub.res.writableEnded) sub.res.end();
        } catch {
          // ignore close errors during shutdown
        }
      }
    }
    bucketMap.clear();
  }
  eventReplayBuffers.clear();
}

function getRealtimeSubscriberCounts() {
  let cashierCount = 0;
  for (const set of staffSubscribers.values()) cashierCount += set.size;
  let customerCount = 0;
  for (const set of customerSessionSubscribers.values()) customerCount += set.size;
  for (const set of trackingTokenSubscribers.values()) customerCount += set.size;
  let menuCount = 0;
  for (const set of menuSubscribers.values()) menuCount += set.size;
  let portalCount = 0;
  for (const set of portalCustomerSubscribers.values()) portalCount += set.size;
  return {
    cashierCount,
    staffCount: cashierCount,
    customerCount,
    menuCount,
    portalCount,
    totalConnections: cashierCount + customerCount + menuCount + portalCount,
    telemetry: { ...telemetry }
  };
}

module.exports = {
  subscribeCompanyStaffStream,
  subscribeCompanyCashierStream,
  subscribeCustomerOrderStream,
  subscribePublicMenuStream,
  subscribeCustomerPortalStream,
  publishCashierEvent,
  publishStaffDomainEvent,
  publishCustomerOrderEvent,
  publishPublicMenuEvent,
  publishCustomerPortalEvent,
  closeAllRealtimeStreams,
  getRealtimeSubscriberCounts
};
