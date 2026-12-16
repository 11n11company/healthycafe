-- Migration 044 Down: Revert Loyalty Points Engine, Append-Only Ledger & Version Deletion Protection

BEGIN;

DROP TRIGGER IF EXISTS trg_loyalty_point_transactions_immutable_delete ON loyalty_point_transactions;
DROP TRIGGER IF EXISTS trg_loyalty_point_transactions_immutable_update ON loyalty_point_transactions;
DROP FUNCTION IF EXISTS fn_loyalty_point_transactions_immutable();

DROP TABLE IF EXISTS loyalty_point_transactions;
DROP TABLE IF EXISTS loyalty_accounts;

DROP TRIGGER IF EXISTS trg_loyalty_versions_no_delete ON loyalty_program_versions;
DROP FUNCTION IF EXISTS fn_loyalty_version_prevent_delete();

-- Restore Migration 043 update immutability function definition
CREATE OR REPLACE FUNCTION fn_loyalty_version_protect_immutable()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status IN ('PUBLISHED', 'SUPERSEDED', 'ARCHIVED') THEN
        IF OLD.status = 'PUBLISHED'
           AND NEW.status = 'SUPERSEDED'
           AND NEW.program_name = OLD.program_name
           AND NEW.streak_enabled = OLD.streak_enabled
           AND NEW.required_streak_days = OLD.required_streak_days
           AND NEW.min_qualifying_spend = OLD.min_qualifying_spend
           AND NEW.spend_evaluation_basis = OLD.spend_evaluation_basis
           AND NEW.missed_day_policy = OLD.missed_day_policy
           AND NEW.is_repeatable = OLD.is_repeatable
           AND NEW.reward_type = OLD.reward_type
           AND NEW.reward_product_id IS NOT DISTINCT FROM OLD.reward_product_id
           AND NEW.reward_quantity = OLD.reward_quantity
           AND NEW.reward_discount_percent IS NOT DISTINCT FROM OLD.reward_discount_percent
           AND NEW.reward_discount_amount IS NOT DISTINCT FROM OLD.reward_discount_amount
           AND NEW.reward_bonus_points IS NOT DISTINCT FROM OLD.reward_bonus_points
           AND NEW.reward_validity_days = OLD.reward_validity_days
           AND NEW.points_enabled = OLD.points_enabled
           AND NEW.points_spend_amount = OLD.points_spend_amount
           AND NEW.points_earned_per_unit = OLD.points_earned_per_unit
           AND NEW.points_rounding_mode = OLD.points_rounding_mode
           AND NEW.rule_metadata = OLD.rule_metadata
           AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
           AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
           AND NEW.published_by IS NOT DISTINCT FROM OLD.published_by THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'Historical loyalty configuration version % (status: %) is immutable and cannot be modified.', OLD.id, OLD.status;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP INDEX IF EXISTS uq_loyalty_program_single_scheduled;

UPDATE loyalty_program_versions
SET status = 'ARCHIVED'
WHERE status = 'SCHEDULED';

ALTER TABLE loyalty_program_versions
    DROP CONSTRAINT IF EXISTS chk_loyalty_versions_status;

ALTER TABLE loyalty_program_versions
    ADD CONSTRAINT loyalty_program_versions_status_check
    CHECK (status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED', 'ARCHIVED'));

DROP INDEX IF EXISTS idx_invoices_company_loyalty_version;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS fk_invoices_loyalty_version_company;
ALTER TABLE invoices DROP COLUMN IF EXISTS loyalty_program_version_id;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS uq_invoices_id_company;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions WHERE code = 'loyalty:adjust_points'
);
DELETE FROM permissions WHERE code = 'loyalty:adjust_points';

COMMIT;
