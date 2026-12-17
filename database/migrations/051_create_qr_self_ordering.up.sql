-- Migration 051: Secure QR Self-Ordering, Cashier Notifications & Integrated Table Billing (Feature 12)
-- Description:
--   1. Adds qr_ordering:* RBAC permissions.
--   2. Ensures composite tenant unique keys on digital_menu_qr_codes, table_sessions, table_order_items.
--   3. Creates qr_ordering_settings (disabled by default, CASHIER_ONLY default, mandatory approval).
--   4. Creates qr_customer_orders, qr_customer_order_items, and qr_customer_order_events.

BEGIN;

-- ============================================================================
-- 1. RBAC PERMISSIONS FOR QR SELF-ORDERING
-- ============================================================================
INSERT INTO permissions (id, code, module, description)
VALUES
    ('f1a00001-0000-4000-a000-000000000090'::uuid, 'qr_ordering:read', 'orders', 'View incoming QR customer orders and self-ordering settings'),
    ('f1a00001-0000-4000-a000-000000000091'::uuid, 'qr_ordering:configure', 'orders', 'Configure QR self-ordering settings, limits, and fulfillment mode'),
    ('f1a00001-0000-4000-a000-000000000092'::uuid, 'qr_ordering:accept', 'orders', 'Accept pending QR customer orders into active table billing'),
    ('f1a00001-0000-4000-a000-000000000093'::uuid, 'qr_ordering:reject', 'orders', 'Reject pending QR customer orders'),
    ('f1a00001-0000-4000-a000-000000000094'::uuid, 'qr_ordering:fulfill', 'orders', 'Update accepted QR order preparation and served status'),
    ('f1a00001-0000-4000-a000-000000000095'::uuid, 'qr_ordering:cancel', 'orders', 'Cancel QR customer orders')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.code IN ('qr_ordering:read', 'qr_ordering:configure', 'qr_ordering:accept', 'qr_ordering:reject', 'qr_ordering:fulfill', 'qr_ordering:cancel')
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('STORE_MANAGER', 'CASHIER')
  AND p.code IN ('qr_ordering:read', 'qr_ordering:accept', 'qr_ordering:reject', 'qr_ordering:fulfill', 'qr_ordering:cancel')
ON CONFLICT (role_id, permission_id) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'WAITER'
  AND p.code = 'qr_ordering:fulfill'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- ============================================================================
-- 2. COMPOSITE TENANT KEYS ON EXISTING TABLES
-- ============================================================================
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'digital_menu_qr_codes'::regclass AND conname = 'uq_dmqc_id_company'
    ) THEN
        ALTER TABLE digital_menu_qr_codes ADD CONSTRAINT uq_dmqc_id_company UNIQUE (id, company_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'table_sessions'::regclass AND conname = 'uq_ts_id_company'
    ) THEN
        ALTER TABLE table_sessions ADD CONSTRAINT uq_ts_id_company UNIQUE (id, company_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'table_order_items'::regclass AND conname = 'uq_toi_id_company'
    ) THEN
        ALTER TABLE table_order_items ADD CONSTRAINT uq_toi_id_company UNIQUE (id, company_id);
    END IF;
END $$;

-- ============================================================================
-- 3. QR ORDERING SETTINGS (DISABLED BY DEFAULT, CASHIER_ONLY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS qr_ordering_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    qr_ordering_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    fulfillment_mode VARCHAR(20) NOT NULL DEFAULT 'CASHIER_ONLY'
        CHECK (fulfillment_mode IN ('CASHIER_ONLY', 'CASHIER_KOT')),
    require_staff_approval BOOLEAN NOT NULL DEFAULT TRUE CHECK (require_staff_approval = TRUE),
    notification_sound_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    customer_tracking_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    special_instructions_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    max_qty_per_item INT NOT NULL DEFAULT 10 CHECK (max_qty_per_item BETWEEN 1 AND 50),
    max_distinct_items_per_order INT NOT NULL DEFAULT 20 CHECK (max_distinct_items_per_order BETWEEN 1 AND 50),
    max_total_units_per_order INT NOT NULL DEFAULT 40 CHECK (max_total_units_per_order BETWEEN 1 AND 200),
    max_pending_orders_per_table INT NOT NULL DEFAULT 5 CHECK (max_pending_orders_per_table BETWEEN 1 AND 20),
    pending_expiry_minutes INT NOT NULL DEFAULT 15 CHECK (pending_expiry_minutes BETWEEN 1 AND 120),
    updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 4. QR CUSTOMER ORDERS
-- ============================================================================
CREATE TABLE IF NOT EXISTS qr_customer_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    table_id UUID NOT NULL,
    qr_code_id UUID NOT NULL,
    public_order_ref VARCHAR(32) NOT NULL,
    tracking_token VARCHAR(80) NOT NULL,
    idempotency_key VARCHAR(120) NOT NULL,
    request_fingerprint VARCHAR(64) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACCEPTED', 'PREPARING', 'SERVED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'BILLED')),
    fulfillment_mode_snapshot VARCHAR(20) NOT NULL
        CHECK (fulfillment_mode_snapshot IN ('CASHIER_ONLY', 'CASHIER_KOT')),
    menu_revision_snapshot INT NOT NULL DEFAULT 1,
    estimated_subtotal NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    estimated_tax NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    estimated_total NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    customer_instructions VARCHAR(300) NULL,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ NOT NULL,
    accepted_at TIMESTAMPTZ NULL,
    rejected_at TIMESTAMPTZ NULL,
    preparing_at TIMESTAMPTZ NULL,
    served_at TIMESTAMPTZ NULL,
    cancelled_at TIMESTAMPTZ NULL,
    billed_at TIMESTAMPTZ NULL,
    handled_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    rejection_reason VARCHAR(300) NULL,
    table_session_id UUID NULL,
    invoice_id UUID NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_qco_id_company UNIQUE (id, company_id),
    CONSTRAINT uq_qco_tracking_token UNIQUE (tracking_token),
    CONSTRAINT uq_qco_company_idem UNIQUE (company_id, idempotency_key),
    CONSTRAINT uq_qco_company_pub_ref UNIQUE (company_id, public_order_ref),
    CONSTRAINT fk_qco_table_company FOREIGN KEY (table_id, company_id)
        REFERENCES restaurant_tables (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_qco_qr_company FOREIGN KEY (qr_code_id, company_id)
        REFERENCES digital_menu_qr_codes (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_qco_session_company FOREIGN KEY (table_session_id, company_id)
        REFERENCES table_sessions (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_qco_invoice_company FOREIGN KEY (invoice_id, company_id)
        REFERENCES invoices (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_qco_company_status_submitted
    ON qr_customer_orders (company_id, status, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_qco_company_table_status
    ON qr_customer_orders (company_id, table_id, status);

-- ============================================================================
-- 5. QR CUSTOMER ORDER ITEMS & DURABLE TABLE ITEM INTEGRATION
-- ============================================================================
CREATE TABLE IF NOT EXISTS qr_customer_order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    order_id UUID NOT NULL,
    product_id UUID NOT NULL,
    product_name_snapshot VARCHAR(200) NOT NULL,
    quantity INT NOT NULL CHECK (quantity > 0),
    unit_price_snapshot NUMERIC(14, 2) NOT NULL,
    is_tax_inclusive_snapshot BOOLEAN NOT NULL DEFAULT TRUE,
    tax_rate_percent_snapshot NUMERIC(6, 2) NOT NULL DEFAULT 0.00,
    line_total_snapshot NUMERIC(14, 2) NOT NULL,
    preparation_instructions VARCHAR(200) NULL,
    table_order_item_id UUID NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_qcoi_id_company UNIQUE (id, company_id),
    CONSTRAINT fk_qcoi_order_company FOREIGN KEY (order_id, company_id)
        REFERENCES qr_customer_orders (id, company_id) ON DELETE CASCADE,
    CONSTRAINT fk_qcoi_product_company FOREIGN KEY (product_id, company_id)
        REFERENCES products (id, company_id) ON DELETE RESTRICT,
    CONSTRAINT fk_qcoi_toi_company FOREIGN KEY (table_order_item_id, company_id)
        REFERENCES table_order_items (id, company_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_qcoi_company_order
    ON qr_customer_order_items (company_id, order_id);

-- ============================================================================
-- 6. APPEND-ONLY QR CUSTOMER ORDER EVENTS
-- ============================================================================
CREATE TABLE IF NOT EXISTS qr_customer_order_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    order_id UUID NOT NULL,
    previous_status VARCHAR(20) NULL,
    new_status VARCHAR(20) NOT NULL,
    actor_type VARCHAR(20) NOT NULL CHECK (actor_type IN ('CUSTOMER', 'STAFF', 'SYSTEM')),
    actor_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    reason VARCHAR(300) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_qcoe_order_company FOREIGN KEY (order_id, company_id)
        REFERENCES qr_customer_orders (id, company_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_qcoe_company_order_created
    ON qr_customer_order_events (company_id, order_id, created_at ASC);

COMMIT;
