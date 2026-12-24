-- Migration 066: Advanced Table Management (Billing Groups, Seat Transfers, Table Merging & Combined Billing)

-- 1. Add billing_group_count to restaurant_tables (default 1 = standard single-session table)
ALTER TABLE restaurant_tables
  ADD COLUMN IF NOT EXISTS billing_group_count INT NOT NULL DEFAULT 1
    CHECK (billing_group_count >= 1 AND billing_group_count <= 26);

-- 2. Create table_billing_groups table for independent party / seat group protection
CREATE TABLE IF NOT EXISTS table_billing_groups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    table_id UUID NOT NULL REFERENCES restaurant_tables(id) ON DELETE CASCADE,
    group_index INT NOT NULL CHECK (group_index >= 1 AND group_index <= 26),
    group_suffix VARCHAR(10) NOT NULL DEFAULT '',
    display_label VARCHAR(50) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_table_billing_groups_table_index UNIQUE (table_id, group_index)
);

CREATE INDEX IF NOT EXISTS idx_table_billing_groups_company_table
  ON table_billing_groups (company_id, table_id, is_active);

-- 3. Backfill 1 default active billing group for every existing physical table
INSERT INTO table_billing_groups (company_id, table_id, group_index, group_suffix, display_label, is_active)
SELECT t.company_id, t.id, 1, '', t.name, TRUE
FROM restaurant_tables t
WHERE NOT EXISTS (
    SELECT 1 FROM table_billing_groups g WHERE g.table_id = t.id AND g.group_index = 1
);

-- 4. Add billing_group_id, group_label_snapshot, and merge tracking columns to table_sessions
ALTER TABLE table_sessions
  ADD COLUMN IF NOT EXISTS billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS group_label_snapshot VARCHAR(50),
  ADD COLUMN IF NOT EXISTS merged_into_session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS merged_from_table_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Backfill existing sessions with their table's default group (group_index = 1)
UPDATE table_sessions ts
SET billing_group_id = g.id,
    group_label_snapshot = COALESCE(ts.group_label_snapshot, rt.name)
FROM restaurant_tables rt
JOIN table_billing_groups g ON g.table_id = rt.id AND g.group_index = 1
WHERE ts.table_id = rt.id
  AND ts.billing_group_id IS NULL;

ALTER TABLE table_sessions
  ALTER COLUMN billing_group_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_table_sessions_billing_group
  ON table_sessions (billing_group_id, closed_at);

-- 5. Replace per-table active session uniqueness with per-billing-group active session uniqueness
DROP INDEX IF EXISTS uq_active_table_session;

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_billing_group_session
  ON table_sessions (billing_group_id)
  WHERE closed_at IS NULL;

-- 6. Track combined multi-table sessions on invoices
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS combined_table_session_ids JSONB;

-- 7. Trigger: auto-create default billing group when a table is inserted
CREATE OR REPLACE FUNCTION fn_restaurant_tables_ensure_default_group()
RETURNS TRIGGER AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM table_billing_groups WHERE table_id = NEW.id AND group_index = 1
    ) THEN
        INSERT INTO table_billing_groups (company_id, table_id, group_index, group_suffix, display_label, is_active)
        VALUES (
            NEW.company_id,
            NEW.id,
            1,
            CASE WHEN COALESCE(NEW.billing_group_count, 1) > 1 THEN 'A' ELSE '' END,
            CASE WHEN COALESCE(NEW.billing_group_count, 1) > 1 THEN NEW.name || 'A' ELSE NEW.name END,
            TRUE
        )
        ON CONFLICT (table_id, group_index) DO NOTHING;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_restaurant_tables_default_group ON restaurant_tables;
CREATE TRIGGER trg_restaurant_tables_default_group
    AFTER INSERT ON restaurant_tables
    FOR EACH ROW
    EXECUTE FUNCTION fn_restaurant_tables_ensure_default_group();

-- 8. Trigger: auto-resolve default group_index=1 when legacy SQL inserts omit billing_group_id
CREATE OR REPLACE FUNCTION fn_table_sessions_default_group()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.billing_group_id IS NULL THEN
        SELECT g.id, COALESCE(NEW.group_label_snapshot, g.display_label)
        INTO NEW.billing_group_id, NEW.group_label_snapshot
        FROM table_billing_groups g
        WHERE g.table_id = NEW.table_id AND g.group_index = 1 AND g.is_active = TRUE
        LIMIT 1;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_table_sessions_default_group ON table_sessions;
CREATE TRIGGER trg_table_sessions_default_group
    BEFORE INSERT ON table_sessions
    FOR EACH ROW
    EXECUTE FUNCTION fn_table_sessions_default_group();
