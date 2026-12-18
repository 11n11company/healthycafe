/**
 * Resilient SSE stream consumer using fetch + ReadableStream.
 * Supports Bearer token headers (staff/cashier) and HttpOnly cookies (public customer sessions),
 * automatic exponential backoff reconnect, Last-Event-ID resumption, and monotonic version dedup.
 */

export function subscribeSseStream({
  url,
  getHeaders = null,
  credentials = 'same-origin',
  onEvent = null,
  onStatusChange = null
}) {
  let closed = false;
  let controller = null;
  let reconnectTimer = null;
  let attempt = 0;
  let lastEventId = '';
  let highestVersion = -1;

  const setStatus = (status) => {
    if (typeof onStatusChange === 'function') {
      try {
        onStatusChange(status);
      } catch {
        // ignore listener failure
      }
    }
  };

  const scheduleReconnect = () => {
    if (closed) return;
    setStatus('reconnecting');
    const baseDelay = Math.min(15000, 1000 * Math.pow(2, Math.min(attempt, 4)));
    const jitter = Math.floor(Math.random() * 350);
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed) {
        connect();
      }
    }, baseDelay + jitter);
  };

  const dispatchFrame = (rawFrame) => {
    if (!rawFrame || !rawFrame.trim()) return;
    const lines = rawFrame.replace(/\r\n/g, '\n').split('\n');
    let eventName = 'message';
    let eventId = '';
    const dataLines = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') eventName = value;
      else if (field === 'id') eventId = value;
      else if (field === 'data') dataLines.push(value);
    }

    if (eventId) {
      lastEventId = eventId;
    }
    if (dataLines.length === 0) return;

    const rawData = dataLines.join('\n');
    let parsed = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      // plain text fallback
    }

    if (eventName === 'connected' || eventName === 'sync_required') {
      if (eventName === 'connected' && parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.version))) {
        highestVersion = Number(parsed.version);
      }
      if (eventName === 'connected') setStatus('connected');
      if (typeof onEvent === 'function') {
        onEvent(eventName, parsed);
      }
      return;
    }

    if (parsed && typeof parsed === 'object' && Number.isFinite(Number(parsed.version))) {
      const v = Number(parsed.version);
      if (v <= highestVersion) {
        return;
      }
      highestVersion = v;
    }

    if (typeof onEvent === 'function') {
      onEvent(eventName, parsed);
    }
  };

  const connect = async () => {
    if (closed) return;
    controller = new AbortController();
    setStatus(attempt === 0 ? 'connecting' : 'reconnecting');

    try {
      const extraHeaders = typeof getHeaders === 'function' ? getHeaders() : {};
      const headers = {
        Accept: 'text/event-stream',
        ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
        ...(extraHeaders || {})
      };

      const res = await fetch(url, {
        method: 'GET',
        headers,
        credentials,
        cache: 'no-store',
        signal: controller.signal
      });

      if (!res.ok || !res.body) {
        if ([401, 403, 404].includes(res.status)) {
          setStatus('unauthorized');
          return;
        }
        scheduleReconnect();
        return;
      }

      attempt = 0;
      setStatus('connected');

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          dispatchFrame(frame);
          boundary = buffer.indexOf('\n\n');
        }
      }

      if (!closed) {
        scheduleReconnect();
      }
    } catch (err) {
      if (closed || err?.name === 'AbortError') return;
      scheduleReconnect();
    }
  };

  connect();

  return () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (controller) {
      try {
        controller.abort();
      } catch {
        // ignore abort error
      }
    }
    setStatus('closed');
  };
}
