/**
 * Cafe Cloud POS - Standalone Scheduled Backup Entrypoint
 * Designed for Railway Cron, Linux crontab, systemd timers, or CI/CD scheduled jobs.
 *
 * Usage:
 *   npm run db:backup
 *   node backend/src/scripts/scheduled-backup.js
 */

require('../config/env');
const { runScheduledBackup } = require('../services/backup.service');
const { closePool } = require('../config/database');
const logger = require('../utils/logger');

async function main() {
  try {
    const result = await runScheduledBackup({ triggeredBy: 'SYSTEM_SCHEDULE' });
    if (result?.skipped) {
      logger.warn('Scheduled backup skipped', { reason: result.reason });
    } else {
      logger.info('Scheduled backup finished', {
        filename: result.filename,
        sizeBytes: result.fileSizeBytes,
        durationMs: result.durationMs,
        verificationStatus: result.verificationStatus
      });
    }
    await closePool();
    process.exit(0);
  } catch (err) {
    logger.error('Scheduled backup script failed', { error: err.message });
    try { await closePool(); } catch {}
    process.exit(1);
  }
}

main();
