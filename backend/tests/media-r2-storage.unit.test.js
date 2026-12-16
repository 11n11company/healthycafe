/**
 * Cloudflare R2 Product Image Storage, Sharp Processing & Security Tests
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');

const { validateEnv } = require('../src/config/env');
const { signAccessToken } = require('../src/utils/jwt');
const {
  processProductImage,
  cleanupOrphanProductImages
} = require('../src/services/storage.service');
const { createMediaRouter } = require('../src/routes/media.routes');
const { createMediaUploadRateLimiter } = require('../src/middleware/rate-limiter');
const { isValidImageUrl } = require('../src/services/product.service');

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = 'aaaa1111-1111-4111-8111-111111111111';
const CASHIER_ID = 'cccc3333-3333-4333-8333-333333333333';

function makeToken(role = 'ADMIN') {
  const uid = role === 'ADMIN' ? ADMIN_ID : CASHIER_ID;
  return signAccessToken({
    sub: uid,
    companyId: COMPANY_ID,
    role,
    roleId: `role-${role.toLowerCase()}`,
    username: role.toLowerCase(),
    tokenVersion: 1
  });
}

function makeAuthPool(role = 'ADMIN') {
  return {
    query: async (sql) => {
      const s = String(sql);
      if (s.includes('FROM revoked_tokens')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('FROM users')) {
        return {
          rows: [{
            id: role === 'ADMIN' ? ADMIN_ID : CASHIER_ID,
            company_id: COMPANY_ID,
            username: role.toLowerCase(),
            full_name: `${role} User`,
            role_id: `role-${role.toLowerCase()}`,
            role_code: role,
            role,
            is_active: true,
            company_active: true,
            token_version: 1
          }]
        };
      }
      return { rows: [] };
    }
  };
}

describe('Cloudflare R2 Product Image Storage & Hardening', () => {
  const baseProdEnv = {
    NODE_ENV: 'production',
    CORS_ORIGIN: 'https://pos.8itcafe.in',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/cafe_cloud_pos',
    JWT_SECRET: 'prod_secret_key_at_least_32_characters_long_12345'
  };

  it('validates STORAGE_DRIVER=r2 environment variables', () => {
    assert.throws(
      () => validateEnv({ ...baseProdEnv, STORAGE_DRIVER: 'r2' }),
      /R2_ACCOUNT_ID is required/
    );
    assert.throws(
      () => validateEnv({
        ...baseProdEnv,
        STORAGE_DRIVER: 'r2',
        R2_ACCOUNT_ID: 'acct123',
        R2_ACCESS_KEY_ID: 'key123',
        R2_SECRET_ACCESS_KEY: 'secret123',
        R2_MEDIA_BUCKET: '8it-cafe-media',
        R2_MEDIA_PUBLIC_URL: 'http://insecure.example.com'
      }),
      /R2_MEDIA_PUBLIC_URL must be an https:\/\//
    );

    const cfg = validateEnv({
      ...baseProdEnv,
      STORAGE_DRIVER: 'r2',
      R2_ACCOUNT_ID: 'acct123',
      R2_ACCESS_KEY_ID: 'key123',
      R2_SECRET_ACCESS_KEY: 'secret123',
      R2_MEDIA_BUCKET: '8it-cafe-media',
      R2_MEDIA_PUBLIC_URL: 'https://media.8itcafe.in/'
    });
    assert.strictEqual(cfg.storage.driver, 'r2');
    assert.strictEqual(cfg.storage.r2.mediaPublicUrl, 'https://media.8itcafe.in');
  });

  it('resizes oversized images to <= 800px, converts to WebP, and strips EXIF metadata', async () => {
    const oversizedWithExif = await sharp({
      create: { width: 2000, height: 1000, channels: 3, background: { r: 22, g: 80, b: 45 } }
    })
      .withMetadata({ exif: { IFD0: { Copyright: 'Secret GPS Location' } } })
      .jpeg()
      .toBuffer();

    const processed = await processProductImage(oversizedWithExif);
    assert.strictEqual(processed.ext, 'webp');
    assert.strictEqual(processed.contentType, 'image/webp');

    const meta = await sharp(processed.buffer).metadata();
    assert.strictEqual(meta.format, 'webp');
    assert.strictEqual(meta.width, 800);
    assert.strictEqual(meta.height, 400);
    assert.strictEqual(meta.exif, undefined);
  });

  it('enforces https:// or relative media paths in isValidImageUrl (rejects http://)', () => {
    assert.strictEqual(isValidImageUrl('/api/v1/media/product-images/0123456789abcdef0123456789abcdef.webp'), true);
    assert.strictEqual(isValidImageUrl('https://media.8itcafe.in/product-images/abc.webp'), true);
    assert.strictEqual(isValidImageUrl('http://insecure.example.com/photo.jpg'), false);
    assert.strictEqual(isValidImageUrl('javascript:alert(1)'), false);
  });

  it('uploads to Cloudflare R2 and redirects GET /product-images/:file with nosniff header', async () => {
    const uploadedObjects = [];
    const mockR2Client = {
      send: async (cmd) => {
        uploadedObjects.push(cmd.input);
        return {};
      }
    };

    const app = express();
    app.use('/api/v1/media', createMediaRouter({
      dbPool: makeAuthPool('ADMIN'),
      storageConfig: {
        driver: 'r2',
        r2: {
          accountId: 'acct123',
          accessKeyId: 'key123',
          secretAccessKey: 'sec123',
          mediaBucket: '8it-cafe-media',
          mediaPublicUrl: 'https://media.8itcafe.in'
        }
      },
      r2Client: mockR2Client,
      uploadLimiter: createMediaUploadRateLimiter({ max: 2 })
    }));

    const adminToken = makeToken('ADMIN');
    const sampleJpg = await sharp({
      create: { width: 1200, height: 900, channels: 3, background: { r: 200, g: 120, b: 60 } }
    }).jpeg().toBuffer();

    const upRes = await request(app)
      .post('/api/v1/media/product-images')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(sampleJpg);

    assert.strictEqual(upRes.status, 201);
    assert.strictEqual(upRes.body.data.storage, 'r2');
    assert.match(upRes.body.data.url, /^https:\/\/media\.8itcafe\.in\/product-images\/[a-f0-9]{32}\.webp$/);
    assert.strictEqual(uploadedObjects.length, 1);
    assert.strictEqual(uploadedObjects[0].Bucket, '8it-cafe-media');
    assert.strictEqual(uploadedObjects[0].ContentType, 'image/webp');
    assert.strictEqual(uploadedObjects[0].CacheControl, 'public, max-age=31536000, immutable');

    const fileName = upRes.body.data.url.split('/').pop();
    const getRes = await request(app).get(`/api/v1/media/product-images/${fileName}`);
    assert.strictEqual(getRes.status, 302);
    assert.strictEqual(getRes.headers.location, `https://media.8itcafe.in/product-images/${fileName}`);
    assert.strictEqual(getRes.headers['x-content-type-options'], 'nosniff');

    // Rate limit enforcement check (max: 2 -> 3rd upload returns 429)
    await request(app)
      .post('/api/v1/media/product-images')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(sampleJpg);
    const limitedRes = await request(app)
      .post('/api/v1/media/product-images')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(sampleJpg);
    assert.strictEqual(limitedRes.status, 429);
  });

  it('supports local disk fallback and serves with X-Content-Type-Options: nosniff', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), '8it-media-'));
    try {
      const app = express();
      app.use('/api/v1/media', createMediaRouter({
        dbPool: makeAuthPool('ADMIN'),
        imageDir: tmpDir,
        storageConfig: { driver: 'local' }
      }));

      const adminToken = makeToken('ADMIN');
      const samplePng = await sharp({
        create: { width: 100, height: 100, channels: 4, background: { r: 10, g: 90, b: 50, alpha: 1 } }
      }).png().toBuffer();

      const upRes = await request(app)
        .post('/api/v1/media/product-images')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('Content-Type', 'image/png')
        .send(samplePng);

      assert.strictEqual(upRes.status, 201);
      assert.strictEqual(upRes.body.data.storage, 'local');
      assert.match(upRes.body.data.url, /^\/api\/v1\/media\/product-images\/[a-f0-9]{32}\.webp$/);

      const fileName = upRes.body.data.url.split('/').pop();
      const getRes = await request(app).get(`/api/v1/media/product-images/${fileName}`);
      assert.strictEqual(getRes.status, 200);
      assert.strictEqual(getRes.headers['x-content-type-options'], 'nosniff');
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('deletes only unreferenced R2 orphan images older than 24 hours', async () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const oldTime = new Date(now - 25 * 60 * 60 * 1000);
    const recentTime = new Date(now - 2 * 60 * 60 * 1000);

    const referencedKey = 'product-images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.webp';
    const oldOrphanKey = 'product-images/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.webp';
    const freshOrphanKey = 'product-images/cccccccccccccccccccccccccccccccc.webp';

    const deletedKeys = [];
    const mockR2Client = {
      send: async (cmd) => {
        if (cmd.constructor.name === 'ListObjectsV2Command') {
          return {
            Contents: [
              { Key: referencedKey, LastModified: oldTime },
              { Key: oldOrphanKey, LastModified: oldTime },
              { Key: freshOrphanKey, LastModified: recentTime }
            ],
            IsTruncated: false
          };
        }
        if (cmd.constructor.name === 'DeleteObjectCommand') {
          deletedKeys.push(cmd.input.Key);
          return {};
        }
        return {};
      }
    };

    const mockDb = {
      query: async (sql) => {
        if (String(sql).includes('FROM products')) {
          return { rows: [{ image_url: `https://media.8itcafe.in/${referencedKey}` }] };
        }
        return { rows: [] };
      }
    };

    const res = await cleanupOrphanProductImages({
      dbPool: mockDb,
      maxAgeHours: 24,
      storageConfig: { driver: 'r2', r2: { mediaBucket: '8it-cafe-media' } },
      r2Client: mockR2Client,
      nowMs: now
    });

    assert.strictEqual(res.scanned, 3);
    assert.strictEqual(res.deleted, 1);
    assert.deepStrictEqual(deletedKeys, [oldOrphanKey]);
  });
});
