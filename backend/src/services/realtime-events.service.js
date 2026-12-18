/**
 * HealthyCafe Cloud POS — Lightweight In-Process Real-Time SSE Event Hub (Phase 4)
 *
 * Designed for single-replica Railway deployment without external brokers:
 * - Company-scoped cashier streams (JWT + permission authorized)
 * - Customer ordering-session streams (HttpOnly ordering cookie authorized)
 * - Monotonic sequence numbering for deduplication & ordering
 * - Strictly non-blocking & invoked ONLY after PostgreSQL transaction COMMIT
 */

const crypto = require('crypto');
const logger = require('../utils/logger');

const HEARTBEAT_INTERVAL_MS = 25000;

// Map<companyId, Set<Subscriber>>
const cashierSubscribers = new Map();
// Map<orderingSessionId, Set<Subscriber>>
const customerSessionSubscribers = new Map();
// Map<trackingTokenHash, Set<Subscriber>>
const trackingTokenSubscribers = new Map();

let globalEventVersion = 0;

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

function registerSubscriber(bucketMap, bucketKey, { req, res, eventName, extra = {} }) {
  setupSseHeaders(res);
  const key = String(bucketKey);
  if (!bucketMap.has(key)) {
    bucketMap.set(key, new Set());
  }

  const sub = {
    id: crypto.randomUUID(),
    res,
    eventName,
    extra
  };
  bucketMap.get(key).add(sub);

  const initialVersion = nextEventVersion();
  writeSseFrame(res, 'connected', initialVersion, {
    version: initialVersion,
    connectedAt: new Date().toISOString()
  });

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

function subscribeCompanyCashierStream({ companyId, userId, req, res }) {
  return registerSubscriber(cashierSubscribers, companyId, {
    req,
    res,
    eventName: 'cashier_update',
    extra: { userId }
  });
}

function subscribeCustomerOrderStream({ orderingSessionId = null, trackingToken = null, req, res }) {
  if (orderingSessionId) {
    return registerSubscriber(customerSessionSubscribers, orderingSessionId, {
      req,
      res,
      eventName: 'customer_order_update'
    });
  }
  return registerSubscriber(trackingTokenSubscribers, hashTrackingKey(trackingToken), {
    req,
    res,
    eventName: 'customer_order_update'
  });
}

function broadcastToBucket(bucketMap, bucketKey, eventName, payloadBuilder) {
  if (!bucketKey) return 0;
  const set = bucketMap.get(String(bucketKey));
  if (!set || set.size === 0) return 0;

  const version = nextEventVersion();
  const payload = {
    ...payloadBuilder(),
    version,
    occurredAt: new Date().toISOString()
  };

  let delivered = 0;
  for (const sub of Array.from(set)) {
    const ok = writeSseFrame(sub.res, eventName, version, payload);
    if (ok) {
      delivered += 1;
    } else if (typeof sub.cleanup === 'function') {
      sub.cleanup();
    }
  }
  return delivered;
}

function publishCashierEvent(companyId, eventPayload = {}) {
  try {
    return broadcastToBucket(cashierSubscribers, companyId, 'cashier_update', () => ({
      type: eventPayload.type || 'TABLE_UPDATED',
      tableId: eventPayload.tableId || null,
      tableSessionId: eventPayload.tableSessionId || null,
      orderId: eventPayload.orderId || null,
      status: eventPayload.status || null
    }));
  } catch (err) {
    logger.warn('Non-blocking failure broadcasting cashier SSE event', {
      companyId,
      error: err.message
    });
    return 0;
  }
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
      delivered += broadcastToBucket(customerSessionSubscribers, orderingSessionId, 'customer_order_update', builder);
    }
    if (trackingToken) {
      delivered += broadcastToBucket(trackingTokenSubscribers, hashTrackingKey(trackingToken), 'customer_order_update', builder);
    }
  } catch (err) {
    logger.warn('Non-blocking failure broadcasting customer SSE event', {
      error: err.message
    });
  }
  return delivered;
}

function closeAllRealtimeStreams() {
  for (const bucketMap of [cashierSubscribers, customerSessionSubscribers, trackingTokenSubscribers]) {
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
}

function getRealtimeSubscriberCounts() {
  let cashierCount = 0;
  for (const set of cashierSubscribers.values()) cashierCount += set.size;
  let customerCount = 0;
  for (const set of customerSessionSubscribers.values()) customerCount += set.size;
  for (const set of trackingTokenSubscribers.values()) customerCount += set.size;
  return { cashierCount, customerCount };
}

module.exports = {
  subscribeCompanyCashierStream,
  subscribeCustomerOrderStream,
  publishCashierEvent,
  publishCustomerOrderEvent,
  closeAllRealtimeStreams,
  getRealtimeSubscriberCounts
};
