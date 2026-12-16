-- Migration 038: Cashier-wise Reporting Permissions, Parcel Order Lifecycle, Reopening & Cancellations
-- Description:
--   1. Adds fine-grained RBAC permissions for cashier reports, parcel history/reopen, and order/item cancellations.
--   2. Adds parcel_orders, parcel_order_items, and parcel_order_revisions tables for persistent parcel lifecycle,
--      reopening, supplemental billing, and concurrency locking.
--   3. Adds order_cancellations append-only audit table for dine-in and parcel full/partial cancellations.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS & ROLE GRANTS
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000041'::uuid, 'reports:cashier_wise', 'reports', 'View cashier-wise sales, payment breakdown, and individual invoice reports'),
    ('f1a00001-0000-4000-a000-000000000042'::uuid, 'orders:parcel_view', 'orders', 'View active and completed parcel order history'),
    ('f1a00001-0000-4000-a000-000000000043'::uuid, 'orders:parcel_reopen', 'orders', 'Reopen eligible parcel orders and dispatch incremental KOTs'),
    ('f1a00001-0000-4000-a000-000000000044'::uuid, 'orders:cancel_dine_in', 'orders', 'Cancel eligible dine-in orders and dispatch kitchen cancellation KOT'),
    ('f1a00001-0000-4000-a000-000000000045'::uuid, 'orders:cancel_parcel', 'orders', 'Cancel eligible parcel orders and dispatch kitchen cancellation KOT'),
    ('f1a00001-0000-4000-a000-000000000046'::uuid, 'orders:cancel_items', 'orders', 'Cancel individual items from an active dine-in or parcel order'),
    ('f1a00001-0000-4000-a000-000000000047'::uuid, 'orders:view_cancellation_history', 'orders', 'View order and item cancellation audit history')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

-- ADMIN & STORE_MANAGER: all new permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('ADMIN', 'STORE_MANAGER')
  AND p.code IN (
    'reports:cashier_wise',
    'orders:parcel_view',
    'orders:parcel_reopen',
    'orders:cancel_dine_in',
    'orders:cancel_parcel',
    'orders:cancel_items',
    'orders:view_cancellation_history'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- CASHIER: parcel history, parcel reopen, parcel cancel, item cancel, cancellation history
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'CASHIER'
  AND p.code IN (
    'orders:parcel_view',
    'orders:parcel_reopen',
    'orders:cancel_parcel',
    'orders:cancel_items',
    'orders:view_cancellation_history'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- WAITER: dine-in cancel, item cancel, cancellation history
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'WAITER'
  AND p.code IN (
    'orders:cancel_dine_in',
    'orders:cancel_items',
    'orders:view_cancellation_history'
  )
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. PARCEL ORDERS, ITEMS & REVISION HISTORY
-- ============================================================================
CREATE TABLE IF NOT EXISTS parcel_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    parcel_order_number VARCHAR(50) NOT NULL,
    cashier_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    cashier_name_snapshot VARCHAR(100) NOT NULL,
    customer_name VARCHAR(150),
    customer_phone VARCHAR(20),
    invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'CREATED'
        CHECK (status IN ('CREATED', 'KOT_SENT', 'PREPARING', 'READY', 'COMPLETED', 'REOPENED', 'CANCELLED')),
    kot_status VARCHAR(30) NOT NULL DEFAULT 'NONE'
        CHECK (kot_status IN ('NONE', 'KOT_SENT', 'ADDITIONAL_KOT_SENT', 'CANCELLED')),
    revision_number INT NOT NULL DEFAULT 1,
    total_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    notes TEXT,
    reopened_at TIMESTAMPTZ,
    reopened_by UUID REFERENCES users(id) ON DELETE SET NULL,
    cancelled_at TIMESTAMPTZ,
    cancelled_by UUID REFERENCES users(id) ON DELETE SET NULL,
    cancellation_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_parcel_orders_company_number UNIQUE (company_id, parcel_order_number)
);

CREATE INDEX IF NOT EXISTS idx_parcel_orders_company_status ON parcel_orders (company_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_parcel_orders_invoice ON parcel_orders (invoice_id);
CREATE INDEX IF NOT EXISTS idx_parcel_orders_customer ON parcel_orders (company_id, customer_name, customer_phone);

CREATE TABLE IF NOT EXISTS parcel_order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    parcel_order_id UUID NOT NULL REFERENCES parcel_orders(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE RESTRICT,
    product_name_snapshot VARCHAR(150) NOT NULL,
    brand_name_snapshot VARCHAR(100) NOT NULL,
    unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
    quantity INT NOT NULL CHECK (quantity >= 0),
    sent_quantity INT NOT NULL DEFAULT 0 CHECK (sent_quantity >= 0),
    cancelled_quantity INT NOT NULL DEFAULT 0 CHECK (cancelled_quantity >= 0),
    is_kitchen_item BOOLEAN NOT NULL DEFAULT TRUE,
    notes TEXT,
    kot_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (kot_status IN ('PENDING', 'SENT', 'PARTIALLY_SENT', 'CANCELLED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_parcel_order_items_order ON parcel_order_items (parcel_order_id, kot_status);

CREATE TABLE IF NOT EXISTS parcel_order_revisions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    parcel_order_id UUID NOT NULL REFERENCES parcel_orders(id) ON DELETE CASCADE,
    revision_number INT NOT NULL,
    action VARCHAR(40) NOT NULL,
    performed_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    performed_by_name VARCHAR(100) NOT NULL,
    previous_status VARCHAR(30),
    new_status VARCHAR(30) NOT NULL,
    kot_id UUID REFERENCES kots(id) ON DELETE SET NULL,
    invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_parcel_revisions_order ON parcel_order_revisions (parcel_order_id, revision_number DESC);

-- ============================================================================
-- 3. APPEND-ONLY ORDER CANCELLATION HISTORY
-- ============================================================================
CREATE TABLE IF NOT EXISTS order_cancellations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    order_type VARCHAR(20) NOT NULL CHECK (order_type IN ('DINE_IN', 'PARCEL')),
    cancellation_scope VARCHAR(20) NOT NULL CHECK (cancellation_scope IN ('FULL_ORDER', 'PARTIAL_ITEMS')),
    order_reference VARCHAR(60) NOT NULL,
    table_session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL,
    table_number VARCHAR(30),
    parcel_order_id UUID REFERENCES parcel_orders(id) ON DELETE SET NULL,
    invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    original_kot_id UUID REFERENCES kots(id) ON DELETE SET NULL,
    original_kot_number VARCHAR(60),
    cancellation_kot_id UUID REFERENCES kots(id) ON DELETE SET NULL,
    cancellation_kot_number VARCHAR(60),
    print_job_id UUID REFERENCES print_jobs(id) ON DELETE SET NULL,
    cancelled_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    cancelled_by_username VARCHAR(50) NOT NULL,
    cancelled_by_name VARCHAR(100) NOT NULL,
    cancelled_by_role VARCHAR(30) NOT NULL,
    reason TEXT NOT NULL,
    cancelled_items JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_order_cancellations_company_created ON order_cancellations (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_cancellations_table_session ON order_cancellations (table_session_id);
CREATE INDEX IF NOT EXISTS idx_order_cancellations_parcel_order ON order_cancellations (parcel_order_id);

-- Track cancelled_quantity on table_order_items for partial cancellation history
ALTER TABLE table_order_items
  ADD COLUMN IF NOT EXISTS cancelled_quantity INT NOT NULL DEFAULT 0;

-- Track cancellation KOT references on kots
ALTER TABLE kots
  ADD COLUMN IF NOT EXISTS cancelled_kot_ref_id UUID REFERENCES kots(id) ON DELETE SET NULL;

COMMIT;
