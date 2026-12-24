-- Rollback Migration 066: Advanced Table Management

DROP TRIGGER IF EXISTS trg_table_sessions_default_group ON table_sessions;
DROP FUNCTION IF EXISTS fn_table_sessions_default_group();

DROP TRIGGER IF EXISTS trg_restaurant_tables_default_group ON restaurant_tables;
DROP FUNCTION IF EXISTS fn_restaurant_tables_ensure_default_group();

ALTER TABLE invoices
  DROP COLUMN IF EXISTS combined_table_session_ids;

DROP INDEX IF EXISTS uq_active_billing_group_session;

-- Restore single active session per table if safe (only when no multi-group concurrent sessions exist)
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_table_session
  ON table_sessions (table_id)
  WHERE closed_at IS NULL;

DROP INDEX IF EXISTS idx_table_sessions_billing_group;

ALTER TABLE table_sessions
  DROP COLUMN IF EXISTS merged_from_table_ids,
  DROP COLUMN IF EXISTS merged_into_session_id,
  DROP COLUMN IF EXISTS group_label_snapshot,
  DROP COLUMN IF EXISTS billing_group_id;

DROP INDEX IF EXISTS idx_table_billing_groups_company_table;
DROP TABLE IF EXISTS table_billing_groups;

ALTER TABLE restaurant_tables
  DROP COLUMN IF EXISTS billing_group_count;
