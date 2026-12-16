/**
 * Cafe Cloud POS - Media Routes (product images)
 * Mounted under /api/v1/media.
 *
 *  POST /product-images        Upload a product image (catalog managers only).
 *                              Body: raw image bytes (image/jpeg | image/png | image/webp), max 5 MB.
 *                              Re-encoded server-side with sharp (max 800px, EXIF stripped, WebP).
 *                              Stored in Cloudflare R2 (STORAGE_DRIVER=r2) or local disk fallback.
 *  GET  /product-images/:file  Serves or redirects to an uploaded image (public, immutable, nosniff).
 */

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { config } = require('../config/env');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { canManageCatalog } = require('../middleware/authorize');
const { mediaUploadRateLimiter } = require('../middleware/rate-limiter');
const {
  processProductImage,
  saveProductImage,
  getR2PublicImageUrl
} = require('../services/storage.service');

const MAX_BYTES = 5 * 1024 * 1024;
const PUBLIC_PREFIX = '/api/v1/media/product-images/';
const FILE_NAME_PATTERN = /^[a-f0-9]{32}\.(jpg|png|webp)$/;

/** Directory for uploaded product images (override with UPLOAD_DIR). */
function getProductImageDir() {
  const base = process.env.UPLOAD_DIR
    ? path.resolve(process.env.UPLOAD_DIR)
    : path.resolve(__dirname, '..', '..', 'uploads');
  return path.join(base, 'product-images');
}

/** Detects the real image type from the file's magic bytes (never trusts the client). */
function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function createMediaRouter(dependencies = {}) {
  const router = express.Router();
  const authenticate = createAuthMiddleware({ dbPool: dependencies.dbPool });
  const imageDir = dependencies.imageDir || getProductImageDir();
  const storageConfig = dependencies.storageConfig || config.storage;
  const r2Client = dependencies.r2Client || null;
  const uploadLimiter = dependencies.uploadLimiter || mediaUploadRateLimiter;

  router.post(
    '/product-images',
    authenticate,
    uploadLimiter,
    (req, res, next) => {
      if (!canManageCatalog(req.user)) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Only catalogue managers can upload product images.' },
          meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
        });
      }
      return next();
    },
    express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: MAX_BYTES }),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const body = req.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          return res.status(400).json({
            success: false,
            error: { code: 'NO_IMAGE', message: 'Send a JPEG, PNG or WebP image (max 5 MB).' },
            meta: { timestamp, requestId }
          });
        }
        const detectedExt = detectImageType(body);
        if (!detectedExt) {
          return res.status(415).json({
            success: false,
            error: { code: 'UNSUPPORTED_IMAGE', message: 'Only JPEG, PNG or WebP images are allowed.' },
            meta: { timestamp, requestId }
          });
        }

        let processed;
        try {
          processed = await processProductImage(body);
        } catch {
          return res.status(415).json({
            success: false,
            error: { code: 'UNSUPPORTED_IMAGE', message: 'Could not decode image. Upload a valid JPEG, PNG or WebP.' },
            meta: { timestamp, requestId }
          });
        }

        const fileName = `${crypto.randomBytes(16).toString('hex')}.${processed.ext}`;
        await saveProductImage({
          buffer: processed.buffer,
          fileName,
          contentType: processed.contentType,
          imageDir,
          storageConfig,
          r2Client
        });

        const publicUrl = getR2PublicImageUrl(fileName, storageConfig) || `${PUBLIC_PREFIX}${fileName}`;

        return res.status(201).json({
          success: true,
          data: {
            url: publicUrl,
            bytes: processed.buffer.length,
            storage: storageConfig?.driver === 'r2' ? 'r2' : 'local'
          },
          meta: { timestamp, requestId }
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  router.get('/product-images/:file', (req, res, next) => {
    const file = String(req.params.file || '');
    if (!FILE_NAME_PATTERN.test(file)) {
      return res.status(404).end();
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');

    const r2RedirectUrl = getR2PublicImageUrl(file, storageConfig);
    if (r2RedirectUrl) {
      return res.redirect(302, r2RedirectUrl);
    }

    return res.sendFile(path.join(imageDir, file), (err) => {
      if (err) {
        if (err.code === 'ENOENT' || err.statusCode === 404) return res.status(404).end();
        return next(err);
      }
      return undefined;
    });
  });

  // Payload too large / malformed body from express.raw
  router.use((err, req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({
        success: false,
        error: { code: 'IMAGE_TOO_LARGE', message: 'Image is larger than 5 MB.' },
        meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
      });
    }
    return next(err);
  });

  return router;
}

module.exports = { createMediaRouter, detectImageType, getProductImageDir, PUBLIC_PREFIX };
