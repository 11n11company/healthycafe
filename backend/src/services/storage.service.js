/**
 * Cafe Cloud POS - Product Image Storage Service
 * Supports Cloudflare R2 (S3-compatible object storage) and local disk fallback.
 * Uses sharp for server-side dimension capping and EXIF/GPS metadata stripping.
 */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand
} = require('@aws-sdk/client-s3');
const { config } = require('../config/env');
const logger = require('../utils/logger');

const MAX_IMAGE_DIMENSION = 800;
const WEBP_QUALITY = 85;
const R2_PREFIX = 'product-images/';

let cachedR2Client = null;
let cachedR2Key = null;

/**
 * Re-encodes an uploaded image on the server:
 * - Auto-orients based on EXIF orientation, then strips all EXIF/GPS metadata.
 * - Caps dimensions to 800x800 without upscaling.
 * - Outputs WebP for small CDN-friendly payloads.
 */
async function processProductImage(inputBuffer) {
  const outputBuffer = await sharp(inputBuffer, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, {
      fit: 'inside',
      withoutEnlargement: true
    })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer();

  return {
    buffer: outputBuffer,
    ext: 'webp',
    contentType: 'image/webp'
  };
}

/**
 * Creates or returns a cached S3Client configured for Cloudflare R2.
 */
function getR2Client(r2Config = config.storage?.r2) {
  if (!r2Config || !r2Config.accountId || !r2Config.accessKeyId || !r2Config.secretAccessKey) {
    throw new Error('Cloudflare R2 credentials are not configured.');
  }
  const cacheKey = `${r2Config.accountId}:${r2Config.accessKeyId}`;
  if (!cachedR2Client || cachedR2Key !== cacheKey) {
    cachedR2Client = new S3Client({
      region: 'auto',
      endpoint: `https://${r2Config.accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: r2Config.accessKeyId,
        secretAccessKey: r2Config.secretAccessKey
      }
    });
    cachedR2Key = cacheKey;
  }
  return cachedR2Client;
}

/**
 * Saves a processed product image to Cloudflare R2 (when STORAGE_DRIVER=r2) or local disk.
 */
async function saveProductImage({
  buffer,
  fileName,
  contentType = 'image/webp',
  imageDir,
  storageConfig = config.storage,
  r2Client = null
}) {
  if (storageConfig?.driver === 'r2') {
    const client = r2Client || getR2Client(storageConfig.r2);
    const key = `${R2_PREFIX}${fileName}`;
    await client.send(
      new PutObjectCommand({
        Bucket: storageConfig.r2.mediaBucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable'
      })
    );
    return { driver: 'r2', key, bytes: buffer.length };
  }

  await fs.promises.mkdir(imageDir, { recursive: true });
  await fs.promises.writeFile(path.join(imageDir, fileName), buffer, { flag: 'wx' });
  return { driver: 'local', key: fileName, bytes: buffer.length };
}

/**
 * Returns the public CDN URL for a product image when using Cloudflare R2, or null for local.
 */
function getR2PublicImageUrl(fileName, storageConfig = config.storage) {
  if (storageConfig?.driver !== 'r2' || !storageConfig?.r2?.mediaPublicUrl) {
    return null;
  }
  return `${storageConfig.r2.mediaPublicUrl}/${R2_PREFIX}${fileName}`;
}

/**
 * Extracts canonical image filenames from stored image_url strings.
 */
function extractReferencedFileNames(urls = []) {
  const referenced = new Set();
  for (const url of urls) {
    if (!url || typeof url !== 'string') continue;
    const match = url.match(/([a-f0-9]{32}\.(?:jpg|png|webp))(?:\?.*)?$/i);
    if (match) {
      referenced.add(match[1].toLowerCase());
    }
  }
  return referenced;
}

/**
 * Deletes unreferenced product images older than maxAgeHours (default 24h)
 * from R2 or local disk so abandoned form uploads don't accumulate.
 */
async function cleanupOrphanProductImages({
  dbPool,
  maxAgeHours = 24,
  storageConfig = config.storage,
  imageDir = null,
  r2Client = null,
  nowMs = Date.now()
} = {}) {
  if (!dbPool) {
    throw new Error('dbPool is required for orphan media cleanup.');
  }

  const urls = [];
  const prodRes = await dbPool.query(
    `SELECT image_url FROM products WHERE image_url IS NOT NULL AND image_url != ''`
  );
  for (const row of prodRes.rows || []) {
    urls.push(row.image_url);
  }

  // Safely check categories.image_url if that column exists in the schema
  const colCheck = await dbPool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'categories' AND column_name = 'image_url'`
  );
  if ((colCheck.rows || []).length > 0) {
    const catRes = await dbPool.query(
      `SELECT image_url FROM categories WHERE image_url IS NOT NULL AND image_url != ''`
    );
    for (const row of catRes.rows || []) {
      urls.push(row.image_url);
    }
  }

  const referenced = extractReferencedFileNames(urls);
  const cutoffMs = nowMs - maxAgeHours * 60 * 60 * 1000;
  let scanned = 0;
  let deleted = 0;

  if (storageConfig?.driver === 'r2') {
    const client = r2Client || getR2Client(storageConfig.r2);
    const bucket = storageConfig.r2.mediaBucket;
    let continuationToken;

    do {
      const listRes = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: R2_PREFIX,
          ContinuationToken: continuationToken
        })
      );

      for (const obj of listRes.Contents || []) {
        const key = String(obj.Key || '');
        const fileName = key.startsWith(R2_PREFIX) ? key.slice(R2_PREFIX.length) : key;
        if (!/^[a-f0-9]{32}\.(jpg|png|webp)$/i.test(fileName)) continue;
        scanned += 1;

        const lastModifiedMs = obj.LastModified ? new Date(obj.LastModified).getTime() : nowMs;
        if (!referenced.has(fileName.toLowerCase()) && lastModifiedMs < cutoffMs) {
          await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
          deleted += 1;
        }
      }

      continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
    } while (continuationToken);
  } else if (imageDir && fs.existsSync(imageDir)) {
    const entries = await fs.promises.readdir(imageDir);
    for (const fileName of entries) {
      if (!/^[a-f0-9]{32}\.(jpg|png|webp)$/i.test(fileName)) continue;
      scanned += 1;
      const fullPath = path.join(imageDir, fileName);
      const stat = await fs.promises.stat(fullPath);
      if (!referenced.has(fileName.toLowerCase()) && stat.mtimeMs < cutoffMs) {
        await fs.promises.unlink(fullPath);
        deleted += 1;
      }
    }
  }

  logger.info('Orphan product image cleanup completed', {
    driver: storageConfig?.driver || 'local',
    scanned,
    referenced: referenced.size,
    deleted,
    maxAgeHours
  });

  return { scanned, referenced: referenced.size, deleted };
}

/**
 * Saves a private tenant-scoped object (e.g. expense receipt) to R2 or local private disk.
 * Never exposes a public URL.
 */
async function savePrivateAttachment({
  buffer,
  companyId,
  fileName,
  contentType = 'application/octet-stream',
  localRoot,
  storageConfig = config.storage,
  r2Client = null
}) {
  const safeCompany = path.basename(String(companyId));
  const safeFile = path.basename(String(fileName));
  if (storageConfig?.driver === 'r2') {
    const client = r2Client || getR2Client(storageConfig.r2);
    const bucket = storageConfig.r2.privateBucket || storageConfig.r2.mediaBucket;
    const key = `expense-attachments/${safeCompany}/${safeFile}`;
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        CacheControl: 'private, no-store'
      })
    );
    return { driver: 'r2', key: safeFile, fullKey: key, bytes: buffer.length };
  }

  const dir = path.join(localRoot, safeCompany);
  await fs.promises.mkdir(dir, { recursive: true });
  const fullPath = path.join(dir, safeFile);
  await fs.promises.writeFile(fullPath, buffer);
  return { driver: 'local', key: safeFile, fullPath, bytes: buffer.length };
}

/**
 * Retrieves a private tenant-scoped attachment buffer from R2 or local disk.
 */
async function readPrivateAttachment({
  companyId,
  fileName,
  localRoot,
  storageConfig = config.storage,
  r2Client = null
}) {
  const safeCompany = path.basename(String(companyId));
  const safeFile = path.basename(String(fileName));
  const fullPath = path.join(localRoot, safeCompany, safeFile);

  if (storageConfig?.driver === 'r2') {
    const client = r2Client || getR2Client(storageConfig.r2);
    const bucket = storageConfig.r2.privateBucket || storageConfig.r2.mediaBucket;
    const key = `expense-attachments/${safeCompany}/${safeFile}`;
    try {
      const obj = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const chunks = [];
      for await (const chunk of obj.Body) chunks.push(chunk);
      return { buffer: Buffer.concat(chunks), contentType: obj.ContentType || 'application/octet-stream' };
    } catch (err) {
      if (!fs.existsSync(fullPath)) throw err;
    }
  }

  if (!fs.existsSync(fullPath)) return null;
  const buffer = await fs.promises.readFile(fullPath);
  return { buffer, contentType: 'application/octet-stream' };
}

module.exports = {
  processProductImage,
  getR2Client,
  saveProductImage,
  savePrivateAttachment,
  readPrivateAttachment,
  getR2PublicImageUrl,
  extractReferencedFileNames,
  cleanupOrphanProductImages,
  MAX_IMAGE_DIMENSION,
  R2_PREFIX
};
