/**
 * Cafe Cloud POS - Orphan Product Image Cleanup Script
 * Removes unreferenced product images older than 24 hours from R2 or local disk.
 *
 * Usage:
 *   npm run media:cleanup
 */

require('../config/env');
const { pool, closePool } = require('../config/database');
const { getProductImageDir } = require('../routes/media.routes');
const { cleanupOrphanProductImages } = require('../services/storage.service');
const logger = require('../utils/logger');

async function main() {
  try {
    const result = await cleanupOrphanProductImages({
      dbPool: pool,
      imageDir: getProductImageDir(),
      maxAgeHours: 24
    });
    logger.info('Media cleanup finished', result);
    await closePool();
    process.exit(0);
  } catch (err) {
    logger.error('Media cleanup failed', { error: err.message });
    try { await closePool(); } catch {}
    process.exit(1);
  }
}

main();
