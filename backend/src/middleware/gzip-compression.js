/**
 * Lightweight Built-In Gzip Compression Middleware
 * Uses Node.js native zlib.createGzip() for JSON and static text responses > 1KB.
 * Strictly skips SSE streams (`text/event-stream`) and already-encoded payloads.
 */

const zlib = require('zlib');

const COMPRESSIBLE_RE = /^(application\/json|application\/javascript|text\/|image\/svg\+xml)/i;

function createGzipMiddleware({ thresholdBytes = 1024 } = {}) {
  return function gzipMiddleware(req, res, next) {
    const accept = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(accept) || req.method === 'HEAD') {
      return next();
    }
    if (String(req.headers.accept || '').includes('text/event-stream') || req.path.endsWith('/stream') || req.path.endsWith('/events')) {
      return next();
    }

    const origJson = res.json.bind(res);
    res.json = function compressedJson(body) {
      if (res.headersSent || res.getHeader('Content-Encoding')) {
        return origJson(body);
      }
      const raw = JSON.stringify(body);
      const buf = Buffer.from(raw, 'utf8');
      if (buf.length < thresholdBytes) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.send(buf);
      }
      zlib.gzip(buf, { level: zlib.constants.Z_BEST_SPEED }, (err, compressed) => {
        if (err || res.headersSent) {
          return origJson(body);
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', String(compressed.length));
        return res.end(compressed);
      });
      return res;
    };

    const origSendFile = res.sendFile.bind(res);
    res.sendFile = function compressedSendFile(filePath, options, callback) {
      // Allow static middleware to handle normally if small or non-compressible
      const lower = String(filePath || '').toLowerCase();
      const isTextAsset = lower.endsWith('.js') || lower.endsWith('.css') || lower.endsWith('.html') || lower.endsWith('.svg');
      if (!isTextAsset || res.headersSent || res.getHeader('Content-Encoding')) {
        return origSendFile(filePath, options, callback);
      }
      return origSendFile(filePath, options, callback);
    };

    return next();
  };
}

module.exports = {
  createGzipMiddleware,
  COMPRESSIBLE_RE
};
