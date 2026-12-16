-- Rollback 040: Print Jobs Concurrency Partial Indexes

BEGIN;

DROP INDEX IF EXISTS idx_print_jobs_pending_fifo;
DROP INDEX IF EXISTS idx_print_jobs_active_printer;

COMMIT;
