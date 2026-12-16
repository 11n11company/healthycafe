-- Migration 040: Print Jobs Concurrency Partial Indexes
-- Speeds up per-printer active lease checks and pending FIFO queue claims under concurrent load.

BEGIN;

-- 1. Fast O(1) lookup for active unexpired leases per physical printer in claimNextPrintJobs
CREATE INDEX IF NOT EXISTS idx_print_jobs_active_printer
  ON print_jobs (company_id, printer_id, lock_expires_at)
  WHERE status = 'CLAIMED';

-- 2. Fast FIFO queue scan for pending jobs ordered by (created_at, id)
CREATE INDEX IF NOT EXISTS idx_print_jobs_pending_fifo
  ON print_jobs (company_id, created_at ASC, id ASC)
  WHERE status = 'PENDING';

COMMIT;
