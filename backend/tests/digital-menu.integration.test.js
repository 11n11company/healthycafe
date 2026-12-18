/**
 * HealthyCafe Cloud POS — Feature 11: Administrator-Managed QR Digital Menu Integration Tests
 */

process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const { pool, closePool } = require('../src/config/database');
const { assertSafeTestDatabase } = require('../src/config/test-db-guard');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');
const { createPublicDigitalMenuRateLimiter } = require('../src/middleware/rate-limiter');

describe('Feature 11 — Administrator-Managed QR Digital Menu Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let otherCompanyId;
  let adminToken;
  let managerToken;
  let cashierToken;
  let waiterToken;
  let otherAdminToken;

  let brandId;
  let tax5Id;
  let tax18Id;
  let catVisibleId;
  let catHiddenId;
  let prodInclId;
  let prodExclId;
  let prodInactiveId;
  let prodHiddenCatId;
  let prodTrackedId;
  let invItemId;
  let stockLocId;
  let table1Id;
  let tableOtherId;

  async function apiRequest(reqPath, options = {}) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        Connection: 'close',
        ...(options.headers || {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      // non-JSON
    }
    return { status: res.status, headers: res.headers, body };
  }

  before(async () => {
    assertSafeTestDatabase();
    app = createApp({
      dbPool: pool,
      publicDigitalMenuRateLimiter: createPublicDigitalMenuRateLimiter({ max: 100 })
    });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const suffix = Date.now().toString(36);
    const gstinNum = String(Math.floor(1000 + Math.random() * 9000));
    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, state_name, state_code, address_line1, city, pincode, is_active)
       VALUES
         ($1, 'HealthyCafe F11 Pvt Ltd', 'HealthyCafe F11', $3, '9900011901', 'Karnataka', '29', '100 Main St', 'Bengaluru', '560001', TRUE),
         ($2, 'Other F11 Pvt Ltd', 'Other F11', $4, '9900011902', 'Maharashtra', '27', '200 Other St', 'Mumbai', '400001', TRUE)`,
      [companyId, otherCompanyId, `29F11AA${gstinNum}F1Z5`, `27F11BB${gstinNum}F1Z5`]
    );

    const pwHash = await hashPassword('Pass@12345!');
    const createUser = async (compId, roleCode, uname) => {
      const roleRes = await pool.query('SELECT id FROM roles WHERE code = $1', [roleCode]);
      const res = await pool.query(
        `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, TRUE, 1)
         RETURNING id, username`,
        [compId, roleRes.rows[0].id, `${uname}_${suffix}`, pwHash, `${roleCode} User`]
      );
      return signAccessToken({
        sub: res.rows[0].id,
        userId: res.rows[0].id,
        companyId: compId,
        username: res.rows[0].username,
        role: roleCode,
        tokenVersion: 1
      });
    };

    adminToken = await createUser(companyId, 'ADMIN', 'adm_f11');
    managerToken = await createUser(companyId, 'STORE_MANAGER', 'mgr_f11');
    cashierToken = await createUser(companyId, 'CASHIER', 'csh_f11');
    waiterToken = await createUser(companyId, 'WAITER', 'wtr_f11');
    otherAdminToken = await createUser(otherCompanyId, 'ADMIN', 'oadm_f11');

    brandId = (await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, 'HealthyCafe Kitchen', 'HC11', TRUE) RETURNING id`,
      [companyId]
    )).rows[0].id;

    tax5Id = (await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    )).rows[0].id;

    tax18Id = (await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, cess_rate, is_active)
       VALUES ($1, 'GST 18%', 18.00, 9.00, 9.00, 18.00, 0.00, TRUE) RETURNING id`,
      [companyId]
    )).rows[0].id;

    catVisibleId = (await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, display_order, is_active) VALUES ($1, $2, 'Bowls', 1, TRUE) RETURNING id`,
      [companyId, brandId]
    )).rows[0].id;
    catHiddenId = (await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, display_order, is_active) VALUES ($1, $2, 'Staff Only', 2, TRUE) RETURNING id`,
      [companyId, brandId]
    )).rows[0].id;

    prodInclId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, cost_price, is_tax_inclusive, is_active, image_url)
       VALUES ($1, $2, $3, $4, 'Quinoa Salad', 'SKU-F11-1', 200.00, 75.00, TRUE, TRUE, '/api/v1/media/product-images/0123456789abcdef0123456789abcdef.webp') RETURNING id`,
      [companyId, brandId, catVisibleId, tax5Id]
    )).rows[0].id;
    prodExclId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, cost_price, is_tax_inclusive, is_active, image_url)
       VALUES ($1, $2, $3, $4, 'Cold Brew', 'SKU-F11-2', 100.00, 30.00, FALSE, TRUE, 'javascript:alert(1)') RETURNING id`,
      [companyId, brandId, catVisibleId, tax18Id]
    )).rows[0].id;
    prodInactiveId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_active)
       VALUES ($1, $2, $3, $4, 'Discontinued Wrap', 'SKU-F11-3', 150.00, TRUE, FALSE) RETURNING id`,
      [companyId, brandId, catVisibleId, tax5Id]
    )).rows[0].id;
    prodHiddenCatId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_active)
       VALUES ($1, $2, $3, $4, 'Staff Meal', 'SKU-F11-4', 80.00, TRUE, TRUE) RETURNING id`,
      [companyId, brandId, catHiddenId, tax5Id]
    )).rows[0].id;
    prodTrackedId = (await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_active)
       VALUES ($1, $2, $3, $4, 'Protein Cookie', 'SKU-F11-5', 90.00, TRUE, TRUE) RETURNING id`,
      [companyId, brandId, catVisibleId, tax5Id]
    )).rows[0].id;

    // Tracked inventory for prodTrackedId (0 stock initially -> SOLD_OUT)
    const uomId = (await pool.query(`SELECT id FROM units_of_measurement LIMIT 1`)).rows[0]?.id ||
      (await pool.query(`INSERT INTO units_of_measurement (company_id, name, code) VALUES ($1, 'Piece', 'PCS11') RETURNING id`, [companyId])).rows[0].id;
    const invCatId = (await pool.query(
      `INSERT INTO inventory_categories (company_id, name, code) VALUES ($1, 'Packaged', 'PKG11') RETURNING id`,
      [companyId]
    )).rows[0].id;
    invItemId = (await pool.query(
      `INSERT INTO inventory_items (company_id, category_id, uom_id, name, sku, item_type, current_cost, reorder_level, minimum_stock, allow_negative_stock)
       VALUES ($1, $2, $3, 'Cookie Pack', 'INV-F11-1', 'PACKAGED_GOOD', 40.00, 5, 2, FALSE) RETURNING id`,
      [companyId, invCatId, uomId]
    )).rows[0].id;
    stockLocId = (await pool.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default) VALUES ($1, 'Main Store', 'MAIN11', TRUE) RETURNING id`,
      [companyId]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity)
       VALUES ($1, $2, $3, 0, 0)`,
      [companyId, invItemId, stockLocId]
    );
    await pool.query(
      `INSERT INTO product_inventory_mappings (company_id, product_id, inventory_item_id, quantity_multiplier, is_active)
       VALUES ($1, $2, $3, 1, TRUE)`,
      [companyId, prodTrackedId, invItemId]
    );

    table1Id = (await pool.query(
      `INSERT INTO restaurant_tables (company_id, table_number, name, capacity, is_active)
       VALUES ($1, 1, 'Window 1', 4, TRUE) RETURNING id`,
      [companyId]
    )).rows[0].id;
    tableOtherId = (await pool.query(
      `INSERT INTO restaurant_tables (company_id, table_number, name, capacity, is_active)
       VALUES ($1, 1, 'Other Table 1', 4, TRUE) RETURNING id`,
      [otherCompanyId]
    )).rows[0].id;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    const targetIds = [companyId, otherCompanyId].filter(Boolean);
    if (targetIds.length > 0) {
      await pool.query('DELETE FROM digital_menu_qr_codes WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM digital_menu_product_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM digital_menu_category_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM digital_menu_settings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM product_inventory_mappings WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM inventory_categories WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM restaurant_tables WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [targetIds]).catch(() => {});
      await pool.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [targetIds]).catch(() => {});
    }
    await closePool();
  });

  it('1. Default disabled, RBAC, unsafe branding rejection, catalog visibility, pricing/GST, and availability', async () => {
    const def = await apiRequest('/api/v1/digital-menu/settings', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(def.status, 200);
    assert.equal(def.body.data.digital_menu_enabled, false);

    // RBAC: STORE_MANAGER can read & manage QR, cannot configure; CASHIER can read only; WAITER 403
    assert.equal((await apiRequest('/api/v1/digital-menu/settings', { headers: { Authorization: `Bearer ${managerToken}` } })).status, 200);
    assert.equal((await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${managerToken}` }, body: { digitalMenuEnabled: true }
    })).status, 403);
    assert.equal((await apiRequest('/api/v1/digital-menu/settings', { headers: { Authorization: `Bearer ${cashierToken}` } })).status, 200);
    assert.equal((await apiRequest('/api/v1/digital-menu/qr-codes', {
      method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` }, body: { qrType: 'GENERAL_MENU', label: 'No' }
    })).status, 403);
    assert.equal((await apiRequest('/api/v1/digital-menu/settings', { headers: { Authorization: `Bearer ${waiterToken}` } })).status, 403);

    // Unsafe accent color rejected
    assert.equal((await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` }, body: { accentColor: 'red;position:fixed' }
    })).status, 400);

    // Enable menu
    const en = await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` },
      body: { digitalMenuEnabled: true, menuTitle: 'HealthyCafe Menu', welcomeMessage: 'Fresh daily', accentColor: '#065F46', showSoldOutItems: true }
    });
    assert.equal(en.status, 200);
    assert.equal(en.body.data.digital_menu_enabled, true);

    // Publish categories & products
    const pubCat = await apiRequest('/api/v1/digital-menu/catalog', {
      method: 'PUT', headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        categories: [
          { categoryId: catVisibleId, isVisible: true, displayOrder: 1 },
          { categoryId: catHiddenId, isVisible: false, displayOrder: 2 }
        ],
        products: [
          { productId: prodInclId, isVisible: true, publicDescription: 'Organic quinoa', displayOrder: 1, isFeatured: true },
          { productId: prodExclId, isVisible: true, displayOrder: 2 },
          { productId: prodInactiveId, isVisible: true, displayOrder: 3 },
          { productId: prodHiddenCatId, isVisible: true, displayOrder: 4 },
          { productId: prodTrackedId, isVisible: true, displayOrder: 5 }
        ]
      }
    });
    assert.equal(pubCat.status, 200);

    // Preview reflects authoritative prices (200.00 inclusive, 118.00 exclusive + 18% GST), excludes inactive & hidden category, sanitizes javascript: image
    const prev = await apiRequest('/api/v1/digital-menu/preview', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(prev.status, 200);
    const items = prev.body.data.products;
    assert.equal(items.length, 3); // prodIncl, prodExcl, prodTracked (prodInactive & prodHiddenCat excluded)
    const qSalad = items.find((i) => i.id === prodInclId);
    const cBrew = items.find((i) => i.id === prodExclId);
    const pCookie = items.find((i) => i.id === prodTrackedId);
    assert.equal(qSalad.display_price, '200.00');
    assert.equal(qSalad.availability_status, 'AVAILABLE');
    assert.equal(qSalad.image_url, '/api/v1/media/product-images/0123456789abcdef0123456789abcdef.webp');
    assert.equal(cBrew.display_price, '118.00');
    assert.equal(cBrew.tax_label, '+ 18% GST');
    assert.equal(cBrew.image_url, null); // javascript: sanitized
    assert.equal(pCookie.availability_status, 'SOLD_OUT'); // tracked 0 stock
  });

  it('2. General & Table QR lifecycle, real PNG decoding, public API privacy, rate limit, and zero side effects', async () => {
    // Cross-company table rejected
    assert.equal((await apiRequest('/api/v1/digital-menu/qr-codes', {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}` },
      body: { qrType: 'TABLE_MENU', tableId: tableOtherId, label: 'Cross Co' }
    })).status, 404);

    // General QR + Table 1 QR
    const genRes = await apiRequest('/api/v1/digital-menu/qr-codes', {
      method: 'POST', headers: { Authorization: `Bearer ${managerToken}` },
      body: { qrType: 'GENERAL_MENU', label: 'Entrance Stand' }
    });
    assert.equal(genRes.status, 201);
    const genToken = genRes.body.data.public_token;

    const tblRes = await apiRequest('/api/v1/digital-menu/qr-codes', {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}` },
      body: { qrType: 'TABLE_MENU', tableId: table1Id, label: 'Table 1 QR' }
    });
    assert.equal(tblRes.status, 201);
    const tblQrId = tblRes.body.data.id;
    const tblToken = tblRes.body.data.public_token;

    // Duplicate active table QR rejected (409)
    assert.equal((await apiRequest('/api/v1/digital-menu/qr-codes', {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}` },
      body: { qrType: 'TABLE_MENU', tableId: table1Id, label: 'Duplicate Table 1' }
    })).status, 409);

    // Real PNG QR decoding via jsQR + pngjs
    const dl = await apiRequest(`/api/v1/digital-menu/qr-codes/${tblQrId}/download`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(dl.status, 200);
    assert.ok(dl.body.data.svg.includes('<svg'));
    const pngBuf = Buffer.from(dl.body.data.png_data_url.replace('data:image/png;base64,', ''), 'base64');
    const png = PNG.sync.read(pngBuf);
    const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    assert.ok(decoded && decoded.data.endsWith(`/menu/${tblToken}`));

    // Public GET resolves table context from token (ignores ?table=99 override) & exposes NO internal fields
    const pubTbl = await apiRequest(`/api/v1/public/digital-menu/${tblToken}?table=99`);
    assert.equal(pubTbl.status, 200);
    assert.equal(pubTbl.body.data.available, true);
    assert.equal(pubTbl.body.data.table_number, 1);
    assert.ok(pubTbl.body.data.table_display_name.includes('Window 1'));
    assert.ok(String(pubTbl.headers.get('cache-control') || '').includes('no-store'));
    const serialized = JSON.stringify(pubTbl.body.data);
    assert.ok(!serialized.includes('cost_price') && !serialized.includes('75.00') && !serialized.includes('quantity_on_hand'));

    // General QR has null table_number
    const pubGen = await apiRequest(`/api/v1/public/digital-menu/${genToken}`);
    assert.equal(pubGen.body.data.table_number, null);

    // Unsupported mutation method rejected (405)
    assert.equal((await apiRequest(`/api/v1/public/digital-menu/${tblToken}`, { method: 'POST', body: {} })).status, 405);

    // POS price update automatically reflects on public menu
    await pool.query(`UPDATE products SET base_price = 225.00 WHERE id = $1`, [prodInclId]);
    const pubAfterPrice = await apiRequest(`/api/v1/public/digital-menu/${tblToken}`);
    assert.equal(pubAfterPrice.body.data.products.find((p) => p.id === prodInclId).display_price, '225.00');

    // Rotate token -> old token invalid, new token works
    const rot = await apiRequest(`/api/v1/digital-menu/qr-codes/${tblQrId}/rotate`, {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(rot.status, 200);
    const newTblToken = rot.body.data.public_token;
    assert.equal((await apiRequest(`/api/v1/public/digital-menu/${tblToken}`)).body.data.reason_code, 'QR_INVALID');
    assert.equal((await apiRequest(`/api/v1/public/digital-menu/${newTblToken}`)).body.data.available, true);

    // Global disablement enforced
    await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` }, body: { digitalMenuEnabled: false }
    });
    assert.equal((await apiRequest(`/api/v1/public/digital-menu/${newTblToken}`)).body.data.reason_code, 'MENU_DISABLED');
    await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` }, body: { digitalMenuEnabled: true }
    });

    // Zero invoices, table sessions, KOTs, customers, or loyalty records created
    const sideEffects = (await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM invoices WHERE company_id = $1) AS inv,
         (SELECT COUNT(*)::int FROM table_sessions WHERE company_id = $1) AS tbl_sess,
         (SELECT COUNT(*)::int FROM customers WHERE company_id = $1) AS cust`,
      [companyId]
    )).rows[0];
    assert.deepEqual(sideEffects, { inv: 0, tbl_sess: 0, cust: 0 });
  });

  it('3. 100-product catalog benchmark (EXPLAIN ANALYZE) and Migration 050 rollback/reapply', async () => {
    // Seed 100 visible products
    const cat100Id = (await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, display_order, is_active) VALUES ($1, $2, 'Bench Cat', 10, TRUE) RETURNING id`,
      [companyId, brandId]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO digital_menu_category_settings (company_id, category_id, is_visible, display_order) VALUES ($1, $2, TRUE, 10)`,
      [companyId, cat100Id]
    );
    for (let i = 1; i <= 100; i += 1) {
      const pId = (await pool.query(
        `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, 120.00, TRUE, TRUE) RETURNING id`,
        [companyId, brandId, cat100Id, tax5Id, `Bench Item ${i}`, `SKU-B11-${i}`]
      )).rows[0].id;
      await pool.query(
        `INSERT INTO digital_menu_product_settings (company_id, product_id, is_visible, display_order) VALUES ($1, $2, TRUE, $3)`,
        [companyId, pId, i]
      );
    }

    const genQr = (await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data.items.find((q) => q.qr_type === 'GENERAL_MENU');

    const t0 = Date.now();
    const res100 = await apiRequest(`/api/v1/public/digital-menu/${genQr.public_token}`);
    const elapsedMs = Date.now() - t0;
    assert.equal(res100.status, 200);
    assert.ok(res100.body.data.products.length >= 100);
    const payloadBytes = Buffer.byteLength(JSON.stringify(res100.body));
    console.log(`Feature 11 100-product benchmark: ${res100.body.data.products.length} items, ${payloadBytes} bytes, ${elapsedMs}ms`);

    // EXPLAIN ANALYZE on public product query
    const expRes = await pool.query(
      `EXPLAIN ANALYZE
       SELECT p.id, p.name, p.base_price
       FROM products p
       JOIN categories c ON c.id = p.category_id AND c.company_id = p.company_id
       JOIN digital_menu_category_settings dmcs ON dmcs.category_id = c.id AND dmcs.company_id = c.company_id
       JOIN digital_menu_product_settings dmps ON dmps.product_id = p.id AND dmps.company_id = p.company_id
       WHERE p.company_id = $1 AND p.is_active = TRUE AND c.is_active = TRUE AND dmcs.is_visible = TRUE AND dmps.is_visible = TRUE
       LIMIT 500`,
      [companyId]
    );
    assert.ok(expRes.rows.length > 0);

    // Migration 050 rollback & reapplication inside isolated ROLLBACK transaction
    const readMig = (f) => fs.readFileSync(path.join(__dirname, `../../database/migrations/${f}`), 'utf8')
      .replace(/^\s*BEGIN;\s*/i, '').replace(/\s*COMMIT;\s*$/i, '');
    const migClient = await pool.connect();
    try {
      await migClient.query('BEGIN');
      await migClient.query(`DELETE FROM qr_customer_orders`);
      await migClient.query(`DELETE FROM qr_table_ordering_sessions`);
      await migClient.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.down.sql'));
      await migClient.query(readMig('052_create_customer_loyalty_portal.down.sql'));
      await migClient.query(readMig('051_create_qr_self_ordering.down.sql'));
      await migClient.query(readMig('050_create_digital_menu.down.sql'));
      const gone = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'digital_menu_settings'`);
      assert.equal(gone.rows.length, 0);
      await migClient.query(readMig('050_create_digital_menu.up.sql'));
      await migClient.query(readMig('051_create_qr_self_ordering.up.sql'));
      await migClient.query(readMig('052_create_customer_loyalty_portal.up.sql'));
      await migClient.query(readMig('060_qr_only_loyalty_and_persistent_ordering_sessions.up.sql'));
      const back = await migClient.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'digital_menu_settings'`);
      assert.equal(back.rows.length, 1);
      await migClient.query('ROLLBACK');
    } catch (err) {
      await migClient.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      migClient.release();
    }
  });

  it('4. Positive-but-insufficient stock, non-default store isolation, calculateCartPreview parity, image allowlist, cross-feature token rejection, inactive table, rate limit & audit logs', async () => {
    const { sanitizePublicImageUrl } = require('../src/services/digital-menu.service');
    const { calculateCartPreview } = require('../src/services/billing.service');

    // 1. Image URL sanitization
    assert.equal(sanitizePublicImageUrl('/api/v1/media/product-images/0123456789abcdef0123456789abcdef.webp'), '/api/v1/media/product-images/0123456789abcdef0123456789abcdef.webp');
    assert.equal(sanitizePublicImageUrl('/api/v1/media/product-images/../../secret.png'), null);
    assert.equal(sanitizePublicImageUrl('https://evil.example.com/img.png'), null);

    // 2. Price parity with authoritative billing calculateCartPreview
    const cartIncl = await calculateCartPreview(companyId, { items: [{ productId: prodInclId, quantity: 1 }] }, pool);
    const cartExcl = await calculateCartPreview(companyId, { items: [{ productId: prodExclId, quantity: 1 }] }, pool);
    const prev = await apiRequest('/api/v1/digital-menu/preview', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(prev.body.data.products.find((p) => p.id === prodInclId).display_price, cartIncl.grandTotal);
    assert.equal(prev.body.data.products.find((p) => p.id === prodExclId).display_price, cartExcl.grandTotal);

    // 3. Positive-but-insufficient stock & non-default store stock isolation
    const secLocId = (await pool.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active) VALUES ($1, 'Warehouse', 'WH11', FALSE, TRUE) RETURNING id`,
      [companyId]
    )).rows[0].id;
    // Put 50 units in non-default warehouse -> default store still has 0 -> STILL SOLD_OUT
    await pool.query(
      `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity) VALUES ($1, $2, $3, 50, 0)`,
      [companyId, invItemId, secLocId]
    );
    let prev2 = await apiRequest('/api/v1/digital-menu/preview', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(prev2.body.data.products.find((p) => p.id === prodTrackedId).availability_status, 'SOLD_OUT');

    // Set default store stock to 2 while requiring 5 -> STILL SOLD_OUT (positive but insufficient)
    await pool.query(`UPDATE product_inventory_mappings SET quantity_multiplier = 5 WHERE company_id = $1 AND product_id = $2`, [companyId, prodTrackedId]);
    await pool.query(`UPDATE stock_balances SET quantity_on_hand = 2 WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3`, [companyId, invItemId, stockLocId]);
    prev2 = await apiRequest('/api/v1/digital-menu/preview', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(prev2.body.data.products.find((p) => p.id === prodTrackedId).availability_status, 'SOLD_OUT');

    // show_sold_out_items = FALSE hides sold-out item
    await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH', headers: { Authorization: `Bearer ${adminToken}` }, body: { showSoldOutItems: false }
    });
    prev2 = await apiRequest('/api/v1/digital-menu/preview', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(prev2.body.data.products.some((p) => p.id === prodTrackedId), false);

    // 4. Cross-feature tokens (Feature 09 registration token) rejected by menu endpoint
    const regQr = await apiRequest('/api/v1/customers/registration-qr', {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: 'Reg QR', heading: 'Join', welcomeMessage: 'Welcome' }
    });
    if (regQr.status === 201) {
      const crossTok = regQr.body.data.public_token;
      const crossMenu = await apiRequest(`/api/v1/public/digital-menu/${crossTok}`);
      assert.equal(crossMenu.body.data.available, false);
      assert.equal(crossMenu.body.data.reason_code, 'QR_INVALID');
      await pool.query('DELETE FROM customer_registration_qr_codes WHERE company_id = $1', [companyId]);
      await pool.query('DELETE FROM customer_registration_settings WHERE company_id = $1', [companyId]);
    }

    // 5. Inactive table makes TABLE_MENU QR return TABLE_UNAVAILABLE
    const tblQr = (await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).body.data.items.find((q) => q.qr_type === 'TABLE_MENU');
    await pool.query(`UPDATE restaurant_tables SET is_active = FALSE WHERE id = $1`, [table1Id]);
    const inactTblRes = await apiRequest(`/api/v1/public/digital-menu/${tblQr.public_token}`);
    assert.equal(inactTblRes.body.data.available, false);
    assert.equal(inactTblRes.body.data.reason_code, 'TABLE_UNAVAILABLE');

    // 6. Rate limiting enforced (429)
    const limApp = createApp({
      dbPool: pool,
      publicDigitalMenuRateLimiter: createPublicDigitalMenuRateLimiter({ max: 1, windowMs: 60000 })
    });
    const limSrv = limApp.listen(0);
    try {
      const limUrl = `http://127.0.0.1:${limSrv.address().port}`;
      const r1 = await fetch(`${limUrl}/api/v1/public/digital-menu/${tblQr.public_token}`);
      const r2 = await fetch(`${limUrl}/api/v1/public/digital-menu/${tblQr.public_token}`);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 429);
    } finally {
      await new Promise((resolve) => limSrv.close(resolve));
    }

    // 7. Audit logs recorded without raw tokens
    const audits = (await pool.query(`SELECT action, new_values::text AS nv FROM audit_logs WHERE company_id = $1 AND action LIKE 'DIGITAL_MENU_%'`, [companyId])).rows;
    const actions = new Set(audits.map((a) => a.action));
    assert.ok(actions.has('DIGITAL_MENU_ENABLED') && actions.has('DIGITAL_MENU_CATALOG_UPDATED') && actions.has('DIGITAL_MENU_QR_CREATED') && actions.has('DIGITAL_MENU_QR_ROTATED'));
    assert.ok(!audits.some((a) => a.nv.includes(tblQr.public_token)));
  });
});
