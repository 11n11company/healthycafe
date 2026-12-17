-- Rollback Migration 051: Secure QR Self-Ordering
-- Policy: Fail-closed if accepted or billed QR orders reference table_sessions or invoices.

BEGIN;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM qr_customer_orders
        WHERE table_session_id IS NOT NULL
           OR invoice_id IS NOT NULL
           OR accepted_at IS NOT NULL
           OR billed_at IS NOT NULL
    ) OR EXISTS (
        SELECT 1 FROM qr_customer_order_items
        WHERE table_order_item_id IS NOT NULL
    ) OR EXISTS (
        SELECT 1 FROM qr_customer_order_events
        WHERE new_status IN ('ACCEPTED', 'PREPARING', 'SERVED', 'BILLED')
    ) THEN
        RAISE EXCEPTION 'Cannot roll back Migration 051: accepted, linked, or billed QR order evidence exists.';
    END IF;
END $$;

DROP TABLE IF EXISTS qr_customer_order_events;
DROP TABLE IF EXISTS qr_customer_order_items;
DROP TABLE IF EXISTS qr_customer_orders;
DROP TABLE IF EXISTS qr_ordering_settings;

ALTER TABLE table_order_items DROP CONSTRAINT IF EXISTS uq_toi_id_company;
ALTER TABLE table_sessions DROP CONSTRAINT IF EXISTS uq_ts_id_company;
ALTER TABLE digital_menu_qr_codes DROP CONSTRAINT IF EXISTS uq_dmqc_id_company;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions
    WHERE code IN ('qr_ordering:read', 'qr_ordering:configure', 'qr_ordering:accept', 'qr_ordering:reject', 'qr_ordering:fulfill', 'qr_ordering:cancel')
);

DELETE FROM permissions
WHERE code IN ('qr_ordering:read', 'qr_ordering:configure', 'qr_ordering:accept', 'qr_ordering:reject', 'qr_ordering:fulfill', 'qr_ordering:cancel');

COMMIT;
