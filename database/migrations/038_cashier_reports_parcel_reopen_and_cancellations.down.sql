-- Down Migration 038

BEGIN;

ALTER TABLE kots DROP COLUMN IF EXISTS cancelled_kot_ref_id;
ALTER TABLE table_order_items DROP COLUMN IF EXISTS cancelled_quantity;

DROP TABLE IF EXISTS order_cancellations;
DROP TABLE IF EXISTS parcel_order_revisions;
DROP TABLE IF EXISTS parcel_order_items;
DROP TABLE IF EXISTS parcel_orders;

DELETE FROM role_permissions
WHERE permission_id IN (
    SELECT id FROM permissions WHERE code IN (
        'reports:cashier_wise',
        'orders:parcel_view',
        'orders:parcel_reopen',
        'orders:cancel_dine_in',
        'orders:cancel_parcel',
        'orders:cancel_items',
        'orders:view_cancellation_history'
    )
);

DELETE FROM permissions WHERE code IN (
    'reports:cashier_wise',
    'orders:parcel_view',
    'orders:parcel_reopen',
    'orders:cancel_dine_in',
    'orders:cancel_parcel',
    'orders:cancel_items',
    'orders:view_cancellation_history'
);

COMMIT;
