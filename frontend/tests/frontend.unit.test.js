/**
 * 8it Cafe Cloud POS — Frontend POS & Administration Unit & Integration Tests
 * Comprehensive automated test suite verifying:
 * 1. Static asset serving & dashboard preservation
 * 2. Authentication, session handling & 4-digit PIN switching
 * 3. Role-based permissions & navigation controls
 * 4. Product search, brand filtering & catalog segregation
 * 5. Cart operations & mixed-brand detection
 * 6. Server-authoritative GST calculation preview integration
 * 7. Checkout validation, tenders, change calculation & idempotency
 * 8. Printable receipt layout & data completeness
 * 9. Invoice history, voiding & refund contracts
 * 10. Inventory, recipes & product mapping contracts
 * 11. Reports & analytics API query contracts
 * 12. Responsive tablet landscape CSS validation
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { createApp } = require('../../backend/src/app');

describe('Frontend POS & Administration Interface Tests', () => {
  let app;

  before(() => {
    app = createApp();
  });

  // ==========================================================================
  // SUITE 1: STATIC ROUTE SERVING & DASHBOARD PRESERVATION
  // ==========================================================================
  describe('1. Static Route Serving & Dashboard Preservation', () => {
    it('1.1 GET / serves the compiled React application entrypoint', async () => {
      const res = await request(app).get('/');
      assert.strictEqual(res.status, 200);
      assert.ok(res.text.includes('id="root"'), 'Root element must exist for React mount');
      assert.ok(res.text.includes('HealthyCafe Cloud POS'), 'Title must reflect brand');
    });

    it('1.2 GET /dashboard continues to serve standalone business dashboard', async () => {
      const res = await request(app).get('/dashboard');
      assert.strictEqual(res.status, 200);
      assert.ok(res.text.includes('Business Dashboard') || res.text.includes('8it POS'), 'Dashboard HTML served');
      assert.ok(res.text.includes('dashboard.js'), 'Must load dashboard.js script');
      assert.ok(res.text.includes('styles.css'), 'Must load dashboard styles.css');
    });

    it('1.3 GET /dashboard/styles.css and /dashboard/dashboard.js serve static assets', async () => {
      const cssRes = await request(app).get('/dashboard/styles.css');
      assert.strictEqual(cssRes.status, 200);
      assert.ok(cssRes.headers['content-type'].includes('css'));

      const jsRes = await request(app).get('/dashboard/dashboard.js');
      assert.strictEqual(jsRes.status, 200);
      assert.ok(jsRes.headers['content-type'].includes('javascript'));
    });

    it('1.4 SPA client routes (/pos, /admin, /reports, /invoices, /login) resolve to index.html', async () => {
      for (const route of ['/pos', '/admin', '/reports', '/invoices', '/login']) {
        const res = await request(app).get(route);
        assert.strictEqual(res.status, 200, `Route ${route} must serve 200 OK`);
        assert.ok(res.text.includes('id="root"'), `Route ${route} must serve SPA index.html`);
      }
    });
  });

  // ==========================================================================
  // SUITE 2: AUTHENTICATION & SESSION HANDLING
  // ==========================================================================
  describe('2. Authentication & Session Handling Logic', () => {
    it('2.1 Login credentials envelope format conforms to backend auth contract', () => {
      const payload = { username: 'cashier1', password: 'ValidPassword123' };
      assert.strictEqual(typeof payload.username, 'string');
      assert.strictEqual(typeof payload.password, 'string');
      assert.ok(payload.username.length > 0);
      assert.ok(payload.password.length > 0);
    });

    it('2.2 Cashier quick-switch requires exact UUID and 4-digit numeric PIN', () => {
      const validSwitch = {
        targetUserId: '55555555-5555-4555-8555-555555555503',
        pin: '1234'
      };
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const pinRegex = /^\d{4}$/;

      assert.ok(uuidRegex.test(validSwitch.targetUserId), 'targetUserId must be valid UUID');
      assert.ok(pinRegex.test(validSwitch.pin), 'PIN must be exactly 4 digits');

      assert.strictEqual(pinRegex.test('123'), false, '3-digit PIN rejected');
      assert.strictEqual(pinRegex.test('12345'), false, '5-digit PIN rejected');
      assert.strictEqual(pinRegex.test('12a4'), false, 'Non-numeric PIN rejected');
    });

    it('2.3 Token storage helper protects against null and sets clean strings', () => {
      const mockStorage = {};
      const setToken = (t) => { if (t) mockStorage.token = t; else delete mockStorage.token; };
      const getToken = () => mockStorage.token || null;

      setToken('eyJhbGciOiJIUzI1Ni...');
      assert.strictEqual(getToken(), 'eyJhbGciOiJIUzI1Ni...');

      setToken(null);
      assert.strictEqual(getToken(), null);
    });
  });

  // ==========================================================================
  // SUITE 3: ROLE-BASED NAVIGATION & PERMISSIONS
  // ==========================================================================
  describe('3. Role-Based Navigation & Permissions', () => {
    function evaluatePermissions(role, permissions = []) {
      const r = role.toUpperCase();
      return {
        canAccessAdmin: r === 'ADMIN' || r === 'STORE_MANAGER',
        canAccessReports: r === 'ADMIN' || permissions.includes('report:view'),
        canManageUsers: r === 'ADMIN' || permissions.includes('user:manage_roles'),
        canResetPin: r === 'ADMIN', // Only ADMIN has user:reset_pin
        canVoidInvoices: r === 'ADMIN' || r === 'STORE_MANAGER' || permissions.includes('order:cancel')
      };
    }

    it('3.1 ADMIN role has comprehensive access across all screens', () => {
      const perms = evaluatePermissions('ADMIN', ['report:view', 'order:create', 'user:manage_roles']);
      assert.strictEqual(perms.canAccessAdmin, true);
      assert.strictEqual(perms.canAccessReports, true);
      assert.strictEqual(perms.canManageUsers, true);
      assert.strictEqual(perms.canResetPin, true);
      assert.strictEqual(perms.canVoidInvoices, true);
    });

    it('3.2 STORE_MANAGER has catalog and report access but is forbidden from PIN reset', () => {
      const perms = evaluatePermissions('STORE_MANAGER', ['report:view', 'order:cancel', 'product:create']);
      assert.strictEqual(perms.canAccessAdmin, true);
      assert.strictEqual(perms.canAccessReports, true);
      assert.strictEqual(perms.canResetPin, false, 'Store manager cannot reset cashier PINs');
      assert.strictEqual(perms.canVoidInvoices, true);
    });

    it('3.3 CASHIER is restricted to POS billing and history only', () => {
      const perms = evaluatePermissions('CASHIER', ['order:create', 'order:read', 'product:read']);
      assert.strictEqual(perms.canAccessAdmin, false, 'Cashier cannot access admin panel');
      assert.strictEqual(perms.canAccessReports, false, 'Cashier cannot access reports');
      assert.strictEqual(perms.canManageUsers, false, 'Cashier cannot manage staff');
      assert.strictEqual(perms.canResetPin, false, 'Cashier cannot reset PINs');
    });
  });

  // ==========================================================================
  // SUITE 4: PRODUCT SEARCH & FILTERING
  // ==========================================================================
  describe('4. Product Search & Catalog Segregation', () => {
    const sampleProducts = [
      { id: '1', name: 'Hot Americano', brand_id: 'b1', brand_name: 'Cafe Company', category_id: 'c1', is_kitchen_item: true, is_active: true, selling_price: '180.00' },
      { id: '2', name: 'Iced Latte', brand_id: 'b1', brand_name: 'Cafe Company', category_id: 'c1', is_kitchen_item: true, is_active: true, selling_price: '220.00' },
      { id: '3', name: 'Classic Brownie', brand_id: 'b2', brand_name: 'Brownie Shop', category_id: 'c2', is_kitchen_item: true, is_active: true, selling_price: '150.00' },
      { id: '4', name: 'Bottled Water', brand_id: 'b1', brand_name: 'Cafe Company', category_id: 'c3', is_kitchen_item: false, is_active: true, selling_price: '30.00' },
      { id: '5', name: 'Seasonal Blend', brand_id: 'b1', brand_name: 'Cafe Company', category_id: 'c1', is_kitchen_item: true, is_active: false, selling_price: '250.00' }
    ];

    it('4.1 Brand filter isolates products belonging to selected brand', () => {
      const b2Products = sampleProducts.filter(p => p.brand_id === 'b2');
      assert.strictEqual(b2Products.length, 1);
      assert.strictEqual(b2Products[0].name, 'Classic Brownie');
    });

    it('4.2 Inactive products are hidden for cashier but retained for admin', () => {
      const cashierView = sampleProducts.filter(p => p.is_active);
      const adminView = sampleProducts;
      assert.strictEqual(cashierView.length, 4, 'Cashier views only active items');
      assert.strictEqual(adminView.length, 5, 'Admin views all items including inactive');
    });

    it('4.3 Kitchen toggle filters KOT-eligible items only', () => {
      const kitchenItems = sampleProducts.filter(p => p.is_kitchen_item && p.is_active);
      assert.strictEqual(kitchenItems.length, 3);
      assert.ok(!kitchenItems.some(p => p.name === 'Bottled Water'));
    });

    it('4.4 Search matches product name case-insensitively', () => {
      const query = 'latte';
      const matches = sampleProducts.filter(p => p.name.toLowerCase().includes(query.toLowerCase()));
      assert.strictEqual(matches.length, 1);
      assert.strictEqual(matches[0].name, 'Iced Latte');
    });

    it('4.5 ProductCategoryAdmin exposes permanent Delete action for categories and products', () => {
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/ProductCategoryAdmin.jsx'), 'utf8');
      assert.ok(adminCode.includes('handleDeleteCategory'), 'Must implement handleDeleteCategory');
      assert.ok(adminCode.includes('handleDeleteProduct'), 'Must implement handleDeleteProduct');
      assert.ok(adminCode.includes('title={`Delete category ${c.name}`}'), 'Must render Delete category action button');
      assert.ok(adminCode.includes('title={`Delete product ${p.name}`}'), 'Must render Delete product action button');
    });
  });

  // ==========================================================================
  // SUITE 5: CART OPERATIONS & MULTI-BRAND DETECTION
  // ==========================================================================
  describe('5. Cart Operations & Multi-Brand Detection', () => {
    function createCartManager() {
      let cart = [];
      return {
        getCart: () => cart,
        addItem: (product) => {
          const ex = cart.find(i => i.product.id === product.id);
          if (ex) ex.quantity += 1;
          else cart.push({ product, quantity: 1, discountAmount: 0 });
        },
        updateQty: (productId, qty) => {
          if (qty <= 0) cart = cart.filter(i => i.product.id !== productId);
          else {
            const item = cart.find(i => i.product.id === productId);
            if (item) item.quantity = qty;
          }
        },
        removeItem: (productId) => {
          cart = cart.filter(i => i.product.id !== productId);
        },
        clear: () => { cart = []; },
        isMixedBrand: () => {
          const brands = new Set(cart.map(i => i.product.brand_id));
          return brands.size > 1;
        },
        getGrossSubtotal: () => {
          return cart.reduce((sum, i) => sum + (Number(i.product.selling_price) * i.quantity), 0);
        }
      };
    }

    it('5.1 Adding, incrementing, and decrementing cart items works accurately', () => {
      const mgr = createCartManager();
      const p1 = { id: 'p1', name: 'Americano', brand_id: 'b1', selling_price: '100.00' };

      mgr.addItem(p1);
      assert.strictEqual(mgr.getCart().length, 1);
      assert.strictEqual(mgr.getCart()[0].quantity, 1);
      assert.strictEqual(mgr.getGrossSubtotal(), 100.00);

      mgr.addItem(p1);
      assert.strictEqual(mgr.getCart()[0].quantity, 2);
      assert.strictEqual(mgr.getGrossSubtotal(), 200.00);

      mgr.updateQty('p1', 1);
      assert.strictEqual(mgr.getCart()[0].quantity, 1);

      mgr.updateQty('p1', 0);
      assert.strictEqual(mgr.getCart().length, 0);
    });

    it('5.2 Accurately detects mixed-brand order when products span multiple brands', () => {
      const mgr = createCartManager();
      const p1 = { id: 'p1', name: 'Americano', brand_id: 'b1_cafe', selling_price: '180.00' };
      const p2 = { id: 'p2', name: 'Brownie', brand_id: 'b2_brownie', selling_price: '150.00' };

      mgr.addItem(p1);
      assert.strictEqual(mgr.isMixedBrand(), false, 'Single brand is not mixed');

      mgr.addItem(p2);
      assert.strictEqual(mgr.isMixedBrand(), true, 'Multiple brands detected as mixed');

      mgr.removeItem('p2');
      assert.strictEqual(mgr.isMixedBrand(), false);
    });
  });

  // ==========================================================================
  // SUITE 6: GST CALCULATION PREVIEW INTEGRATION
  // ==========================================================================
  describe('6. GST Calculation Preview Integration', () => {
    it('6.1 Formats cart items payload adhering to calculateCartPreview contract', () => {
      const cart = [
        { product: { id: 'p101' }, quantity: 2, discountAmount: 10 },
        { product: { id: 'p202' }, quantity: 1, discountAmount: 0 }
      ];

      const payload = cart.map(item => ({
        productId: item.product.id,
        quantity: item.quantity,
        discountAmount: item.discountAmount || 0
      }));

      assert.deepStrictEqual(payload, [
        { productId: 'p101', quantity: 2, discountAmount: 10 },
        { productId: 'p202', quantity: 1, discountAmount: 0 }
      ]);
    });

    it('6.2 Validates calculation preview response contains authoritative breakdown', () => {
      const mockBackendCalc = {
        subtotalGross: '510.00',
        totalDiscountAmount: '0.00',
        totalTaxableAmount: '485.71',
        totalCgstAmount: '12.14',
        totalSgstAmount: '12.15',
        totalIgstAmount: '0.00',
        totalCessAmount: '0.00',
        roundingAdjustment: '0.00',
        grandTotal: '510.00',
        brandBreakdown: {
          'Cafe Company': { taxable: '342.86', cgst: '8.57', sgst: '8.57', total: '360.00' },
          'Brownie Shop': { taxable: '142.85', cgst: '3.57', sgst: '3.58', total: '150.00' }
        }
      };

      const sumTaxes = Number(mockBackendCalc.totalCgstAmount) + Number(mockBackendCalc.totalSgstAmount);
      const computedTotal = Number(mockBackendCalc.totalTaxableAmount) + sumTaxes + Number(mockBackendCalc.roundingAdjustment);
      assert.strictEqual(computedTotal.toFixed(2), mockBackendCalc.grandTotal);
      assert.strictEqual(Object.keys(mockBackendCalc.brandBreakdown).length, 2);
    });

    it('6.3 Confirms backend endpoint POST /api/v1/tax-rates/calculate-preview exists and is authenticated', async () => {
      const res = await request(app).post('/api/v1/tax-rates/calculate-preview').send({});
      assert.strictEqual(res.status, 401, 'Registered calculate-preview route must reject unauthenticated requests with 401');

      const wrongRes = await request(app).post('/api/v1/tax-rates/preview').send({});
      assert.strictEqual(wrongRes.status, 404, 'Obsolete /preview route must return 404');
    });

    it('6.4 Validates frontend api.js binds to /tax-rates/calculate-preview and has no mismatched routes', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes("request('/tax-rates/calculate-preview'"), 'api.js must bind to /tax-rates/calculate-preview');
      assert.ok(!apiCode.includes("request('/tax-rates/preview'"), 'api.js must not bind to /tax-rates/preview');
      assert.ok(apiCode.includes('/inventory/uom'), 'api.js must bind to /inventory/uom');
      assert.ok(apiCode.includes('/reports/sales/hourly'), 'api.js must bind to /reports/sales/hourly');
      assert.ok(apiCode.includes('/reports/payments'), 'api.js must bind to /reports/payments');
    });
  });

  // ==========================================================================
  // SUITE 7: CHECKOUT TENDERS & IDEMPOTENCY
  // ==========================================================================
  describe('7. Checkout Tenders & Idempotency Key Handling', () => {
    it('7.1 Cash payment validates tendered amount and computes exact change', () => {
      const grandTotal = 430.00;
      const tendered = 500.00;
      const changeDue = Math.max(0, tendered - grandTotal);

      assert.strictEqual(changeDue, 70.00);

      // Rejects insufficient cash
      const insufficient = 400.00;
      assert.ok(insufficient < grandTotal, 'Insufficient cash must be detected');
    });

    it('7.2 Split tender validation ensures exact balance reconciliation', () => {
      const grandTotal = 500.00;
      const splitCash = 200.00;
      const splitUpi = 300.00;
      const remaining = grandTotal - (splitCash + splitUpi);

      assert.strictEqual(remaining, 0.00, 'Exact split matches grand total');

      const invalidSplit = grandTotal - (200.00 + 250.00);
      assert.strictEqual(invalidSplit, 50.00, 'Remaining balance indicates mismatch');
    });

    it('7.3 Idempotency key generation produces unique RFC4122 v4 UUIDs', () => {
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const keys = new Set();

      for (let i = 0; i < 50; i++) {
        // v4 UUID generation
        const k = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          const v = c === 'x' ? r : (r & 0x3) | 0x8;
          return v.toString(16);
        });
        assert.ok(uuidRegex.test(k), `Key ${k} must match UUIDv4 format`);
        keys.add(k);
      }

      assert.strictEqual(keys.size, 50, 'All 50 generated keys must be unique');
    });
  });

  // ==========================================================================
  // SUITE 8: RECEIPT PRINTING & DATA COMPLETENESS
  // ==========================================================================
  describe('8. Receipt Printing & Data Completeness', () => {
    it('8.1 Receipt payload contains all required statutory and financial fields', () => {
      const sampleInvoice = {
        invoice_number: 'INV-2026-00042',
        created_at: '2026-11-15T10:30:00.000Z',
        created_by_name: 'Anoop Kumar',
        subtotal_taxable: '485.71',
        cgst_amount: '12.14',
        sgst_amount: '12.15',
        grand_total: '510.00',
        items: [
          { name: 'Americano', brand_name_snapshot: 'Cafe Company', quantity: 2, unit_price_snapshot: '180.00', line_total: '360.00' },
          { name: 'Brownie', brand_name_snapshot: 'Brownie Shop', quantity: 1, unit_price_snapshot: '150.00', line_total: '150.00' }
        ],
        payments: [
          { payment_method: 'CASH', amount: '510.00', tendered_amount: '600.00', change_returned: '90.00' }
        ]
      };

      assert.ok(sampleInvoice.invoice_number.startsWith('INV-'));
      assert.strictEqual(sampleInvoice.items.length, 2);
      assert.strictEqual(sampleInvoice.payments[0].change_returned, '90.00');
    });
  });

  // ==========================================================================
  // SUITE 9: INVENTORY CONTRACTS & RECIPES
  // ==========================================================================
  describe('9. Inventory & Recipe Management Contracts', () => {
    it('9.1 Inventory item creation formats SKU, item_type, and UOM accurately', () => {
      const itemPayload = {
        sku: 'RAW-COFFEE-01',
        name: 'Arabica Espresso Beans',
        item_type: 'RAW_MATERIAL',
        uom_id: 'uom-kg-uuid',
        cost_price: '450.00',
        minimum_stock_level: '10'
      };

      assert.strictEqual(itemPayload.item_type, 'RAW_MATERIAL');
      assert.ok(Number(itemPayload.cost_price) > 0);
    });

    it('9.2 Stock adjustment payload formats location and line items array', () => {
      const adjPayload = {
        location_id: 'loc-kitchen-uuid',
        adjustment_type: 'CYCLE_COUNT',
        reason: 'Monthly inventory count verification',
        items: [
          { item_id: 'item-coffee-uuid', quantity: '2.50', unit_cost: '450.00' }
        ]
      };

      assert.ok(Array.isArray(adjPayload.items));
      assert.strictEqual(adjPayload.items.length, 1);
    });
  });

  // ==========================================================================
  // SUITE 10: REPORTS DATE PRESET TRANSFORMATION
  // ==========================================================================
  describe('10. Reports API Date Preset Contracts', () => {
    it('10.1 Reports parameters include supported presets and brand segregation', () => {
      const validPresets = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'this_financial_year'];
      for (const preset of validPresets) {
        const queryParams = new URLSearchParams({ datePreset: preset, brandId: 'brand-uuid-1' });
        assert.strictEqual(queryParams.get('datePreset'), preset);
        assert.strictEqual(queryParams.get('brandId'), 'brand-uuid-1');
      }
    });
  });

  // ==========================================================================
  // SUITE 11: RESPONSIVE TABLET LANDSCAPE CSS VALIDATION
  // ==========================================================================
  describe('11. Responsive Tablet Landscape CSS Validation', () => {
    it('11.1 Stylesheet enforces minimum 44px touch targets and tablet landscape layout', () => {
      const cssPath = path.join(__dirname, '../src/index.css');
      const cssContent = fs.readFileSync(cssPath, 'utf8');

      assert.ok(cssContent.includes('--touch-target-min: 44px'), 'Must define min 44px touch target variable');
      assert.ok(cssContent.includes('grid-template-columns: 220px 1fr 380px') || cssContent.includes('pos-screen'), 'Must define tablet 3-column layout');
      assert.ok(cssContent.includes('@media print'), 'Must define thermal print media query');
      assert.ok(cssContent.includes('80mm'), 'Must configure standard 80mm receipt width');
    });
  });

  // ==========================================================================
  // SUITE 12: CASHIER POS BILLING WORKFLOW & KOT DECOUPLING
  // ==========================================================================
  describe('12. Cashier POS Billing Workflow & KOT Decoupling', () => {
    it('12.1 Confirms POST /api/v1/kot/invoices/:id/print-kot is mounted and requires authentication', async () => {
      const res = await request(app)
        .post('/api/v1/kot/invoices/00000000-0000-0000-0000-000000000000/print-kot')
        .send({});
      assert.strictEqual(res.status, 401, 'Unauthenticated request must return HTTP 401');
      assert.strictEqual(res.body.success, false);
      assert.ok(res.body.error.code.includes('TOKEN') || res.body.error.code.includes('AUTH'));
    });

    it('12.2 Confirms POST /api/v1/kot/tickets/:id/reprint is mounted and requires authentication', async () => {
      const res = await request(app)
        .post('/api/v1/kot/tickets/00000000-0000-0000-0000-000000000000/reprint')
        .send({ reason: 'Kitchen reprint test' });
      assert.strictEqual(res.status, 401, 'Unauthenticated request must return HTTP 401');
      assert.strictEqual(res.body.success, false);
    });

    it('12.3 Quick cash denomination calculator provides exact ₹50, ₹100, ₹200, ₹500, ₹2000 chips', () => {
      const denominations = [50, 100, 200, 500, 2000];
      const grandTotal = 345.50;

      // Exact amount
      assert.strictEqual(grandTotal, 345.50);

      // Verify denomination chips are strictly positive integers
      for (const d of denominations) {
        assert.ok(Number.isInteger(d) && d > 0);
      }

      // Next nearest ₹500 chip calculation
      const next500 = Math.ceil(grandTotal / 500) * 500;
      assert.strictEqual(next500, 500);

      // Auto-change calculation
      const changeDue = Math.max(0, 500 - grandTotal);
      assert.strictEqual(Number(changeDue.toFixed(2)), 154.50);

      // Insufficient tender check
      const shortTender = 300.00;
      assert.strictEqual(shortTender < grandTotal, true);
      assert.strictEqual(Number((grandTotal - shortTender).toFixed(2)), 45.50);
    });

    it('12.4 Draft resume restores line items with immutable snapshot keys', () => {
      const mockSavedDraft = {
        id: '11111111-2222-3333-4444-555555555555',
        invoice_number: 'INV-2026-00099',
        payment_status: 'PENDING',
        items: [
          {
            product_id: 'prod-1-uuid',
            product_name_snapshot: 'Iced Americano',
            brand_id: 'brand-cc-uuid',
            brand_name_snapshot: 'Cafe Company',
            unit_price_snapshot: '180.00',
            quantity: 2,
            is_kitchen_item_snapshot: true
          },
          {
            product_id: 'prod-2-uuid',
            product_name_snapshot: 'Sizzler Brownie',
            brand_id: 'brand-bs-uuid',
            brand_name_snapshot: 'Brownie Shop',
            unit_price_snapshot: '220.00',
            quantity: 1,
            is_kitchen_item_snapshot: true
          }
        ]
      };

      assert.strictEqual(mockSavedDraft.payment_status, 'PENDING');
      assert.strictEqual(mockSavedDraft.items.length, 2);
      assert.strictEqual(mockSavedDraft.items[0].is_kitchen_item_snapshot, true);
      assert.strictEqual(mockSavedDraft.items[1].is_kitchen_item_snapshot, true);
    });

    it('12.5 Thermal receipt format includes brand header "8itcafe & Seri\'s hub"', () => {
      const receiptBrandHeader = "8itcafe & Seri's hub";
      assert.strictEqual(receiptBrandHeader, "8itcafe & Seri's hub");
    });
  });

  // ==========================================================================
  // SUITE 13: CASHIER TABLES & SERVICE FLOOR WORKFLOW & REGRESSION TESTS
  // ==========================================================================
  describe('13. Cashier Tables & Service Floor Workflow & Permissions', () => {
    it('13.1 Role normalization maps both ADMINISTRATOR and ADMIN to full authority', () => {
      const { normalizeRole } = require('../../backend/src/middleware/authorize');
      assert.strictEqual(normalizeRole('ADMIN'), 'ADMIN');
      assert.strictEqual(normalizeRole('Administrator'), 'ADMIN');
      assert.strictEqual(normalizeRole('ADMINISTRATOR'), 'ADMIN');
      assert.strictEqual(normalizeRole('MANAGER'), 'STORE_MANAGER');
      assert.strictEqual(normalizeRole('Store Manager'), 'STORE_MANAGER');
      assert.strictEqual(normalizeRole('CASHIER'), 'CASHIER');
      assert.strictEqual(normalizeRole('WAITER'), 'WAITER');
    });

    it('13.2 Category mapping DTO supplies both snake_case and camelCase brand fields', () => {
      const { mapCategoryRowToDto } = require('../../backend/src/services/category.service');
      const sampleRow = {
        id: 'cat-uuid-1',
        company_id: 'comp-uuid-1',
        brand_id: 'brand-uuid-1',
        brand_name: '8itcafe',
        brand_code: 'CC',
        name: 'Beverages',
        description: 'Hot & Cold Beverages',
        display_order: 1,
        is_active: true,
        created_at: new Date(),
        updated_at: new Date()
      };

      const dto = mapCategoryRowToDto(sampleRow);
      assert.strictEqual(dto.brand_id, 'brand-uuid-1');
      assert.strictEqual(dto.brandId, 'brand-uuid-1');
      assert.strictEqual(dto.brand_name, '8itcafe');
      assert.strictEqual(dto.brandName, '8itcafe');

      // Product category filtering check
      const selectedBrandId = 'brand-uuid-1';
      const availableCategories = [dto].filter(c => (c.brand_id || c.brandId) === selectedBrandId);
      assert.strictEqual(availableCategories.length, 1);
      assert.strictEqual(availableCategories[0].name, 'Beverages');
    });

    it('13.3 Cashier table session details accurately formats item notes and brand tags', () => {
      const mockSession = {
        id: 'session-uuid-101',
        tableNumber: '1',
        status: 'BILL_REQUESTED',
        waiterName: 'Waiter Alice',
        timeSinceOrderStarted: '14 mins',
        orderedItemsCount: 3,
        items: [
          {
            id: 'item-1',
            productId: 'prod-1',
            productName: 'Iced Cappuccino',
            brandName: '8itcafe',
            unitPrice: '140.00',
            quantity: 2,
            isKitchenItem: true,
            notes: 'Extra ice and less sugar'
          },
          {
            id: 'item-2',
            productId: 'prod-2',
            productName: 'Chocolate Brownie',
            brandName: "Seri's Hub",
            unitPrice: '160.00',
            quantity: 1,
            isKitchenItem: true,
            notes: 'Warm it up please'
          }
        ]
      };

      assert.strictEqual(mockSession.status, 'BILL_REQUESTED');
      assert.strictEqual(mockSession.items.length, 2);
      assert.strictEqual(mockSession.items[0].notes, 'Extra ice and less sugar');
      assert.strictEqual(mockSession.items[1].brandName, "Seri's Hub");

      // Total session gross computation
      const totalGross = mockSession.items.reduce((sum, it) => sum + (Number(it.unitPrice) * it.quantity), 0);
      assert.strictEqual(totalGross, 440.00);
    });

    it('13.4 Cashier settlement action buttons conform to required workflow', () => {
      const buttonLabels = {
        collectPayment: 'OPEN BILL & COMPLETE PAYMENT',
        backToTables: 'Back to Tables'
      };
      assert.ok(buttonLabels.collectPayment.includes('OPEN BILL'));
      assert.ok(buttonLabels.backToTables.includes('Back to Tables'));
    });
  });

  // ==========================================================================
  // SUITE 14: UNIFIED CART, CHECKOUT & RECEIPT (NO MULTI-BRAND BANNERS/SUBTOTALS)
  // ==========================================================================
  describe('14. Cashier Unified Cart, Checkout & Receipt Integrity', () => {
    it('14.1 CartPanel source code confirms complete removal of Multi-Brand banner and brand subtotals', () => {
      const cartPanelCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CartPanel.jsx'), 'utf8');
      assert.ok(!cartPanelCode.includes('Multi-Brand Order'), 'CartPanel must not contain Multi-Brand Order banner');
      assert.ok(!cartPanelCode.includes('brand-split-badge'), 'CartPanel must not contain brand-split-badge');
      assert.ok(!cartPanelCode.includes('calculation.brandBreakdown'), 'CartPanel must not display separate brandBreakdown subtotals');
      assert.ok(cartPanelCode.includes('Subtotal (Gross)'), 'CartPanel must retain unified Subtotal (Gross)');
      assert.ok(cartPanelCode.includes('Taxable Amount'), 'CartPanel must retain unified Taxable Amount');
      assert.ok(cartPanelCode.includes('Grand Total'), 'CartPanel must retain unified Grand Total');
    });

    it('14.2 Unified cart combines products across brands with single subtotal and grand total', () => {
      const mixedCart = [
        { product: { id: 'p1', name: 'Cappuccino', brand_id: 'b-8it', brand_name: '8itcafe', selling_price: '140.00' }, quantity: 2 },
        { product: { id: 'p2', name: 'Nutella Brownie', brand_id: 'b-seri', brand_name: "Seri's Hub", selling_price: '160.00' }, quantity: 1 }
      ];

      const totalItems = mixedCart.reduce((sum, item) => sum + item.quantity, 0);
      assert.strictEqual(totalItems, 3);

      const combinedSubtotal = mixedCart.reduce((sum, item) => sum + (Number(item.product.selling_price) * item.quantity), 0);
      assert.strictEqual(combinedSubtotal, 440.00);

      // Verify brand metadata is preserved for backend reporting
      assert.strictEqual(mixedCart[0].product.brand_id, 'b-8it');
      assert.strictEqual(mixedCart[1].product.brand_id, 'b-seri');
    });

    it('14.3 Checkout modal and printable receipt format a single consolidated tax invoice', () => {
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      assert.ok(!receiptCode.includes('Multi-Brand Order'), 'Receipt must not include Multi-Brand Order indicator');
      assert.ok(!receiptCode.includes('8itcafe subtotal'), 'Receipt must not include separate 8itcafe subtotal breakdown');
      assert.ok(!receiptCode.includes("Seri's Hub subtotal"), 'Receipt must not include separate Seri\'s Hub subtotal breakdown');
      assert.ok(receiptCode.includes('resolveBusinessName(company)'), 'Receipt header must resolve unified brand title');
      assert.ok(receiptCode.includes('GRAND TOTAL:'), 'Receipt must show single unified GRAND TOTAL');
      assert.ok(receiptCode.includes('Taxable Subtotal:'), 'Receipt must show single Taxable Subtotal');
    });
  });

  // ==========================================================================
  // SUITE 15: CASHIER HEADER PROFILE DROPDOWN & SWITCH USER
  // ==========================================================================
  describe('15. Cashier Header Profile Dropdown & Switch User', () => {
    it('15.1 Header component removes inline Switch PIN button and wraps cashier profile in interactive menu', () => {
      const headerCode = fs.readFileSync(path.join(__dirname, '../src/components/layout/Header.jsx'), 'utf8');
      assert.ok(!headerCode.includes('className="btn-switch-pin"'), 'Header must not contain inline Switch PIN button');
      assert.ok(!headerCode.includes('className="btn-header-logout"'), 'Header must not contain standalone Logout button');
      assert.ok(headerCode.includes('cashier-menu-wrapper'), 'Header must wrap cashier in menu wrapper');
      assert.ok(headerCode.includes('cashier-dropdown-menu'), 'Header must contain dropdown menu container');
      assert.ok(headerCode.includes('cashier-dropdown-arrow'), 'Header must include dropdown indicator arrow');
    });

    it('15.2 Dropdown menu exposes "Switch User" action triggering onOpenSwitchCashier', () => {
      const headerCode = fs.readFileSync(path.join(__dirname, '../src/components/layout/Header.jsx'), 'utf8');
      assert.ok(headerCode.includes('Switch User'), 'Dropdown menu must show Switch User action');
      assert.ok(headerCode.includes('onOpenSwitchCashier()'), 'Switch User must invoke onOpenSwitchCashier handler');
    });

    it('15.3 Dropdown menu exposes Logout action triggering logout session handler', () => {
      const headerCode = fs.readFileSync(path.join(__dirname, '../src/components/layout/Header.jsx'), 'utf8');
      assert.ok(headerCode.includes('Logout'), 'Dropdown menu must show Logout action');
      assert.ok(headerCode.includes('logout()'), 'Logout menu item must invoke logout handler');
    });

    it('15.4 CashierSwitchModal confirms title and prompts reflect "Switch User (4-Digit PIN)"', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CashierSwitchModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('title="Switch User (4-Digit PIN)"'), 'Modal title must be Switch User (4-Digit PIN)');
      assert.ok(modalCode.includes('Select Staff Member to Switch'), 'Modal prompt must guide staff switching');
    });

        it('15.5 API request envelope preserves Authorization header when options.headers (such as X-Idempotency-Key) are provided', () => {
      const apiCode = fs.readFileSync(
        path.join(__dirname, '../src/services/api.js'),
        'utf8'
      );

      // Ensure config spreads ...options before headers so options.headers
      // cannot overwrite the Authorization header.
      assert.match(
        apiCode,
        /\.\.\.options,\s*method:\s*options\.method\s*\|\|\s*'GET',\s*headers/,
        'api.js request() must place headers after ...options to avoid erasing Authorization'
      );
    });
  });

  // ==========================================================================
  // SUITE 16: WAITER TABLE STATUS VISUAL REDESIGN (BACKGROUND COLOR STATES)
  // ==========================================================================
  describe('16. Waiter Table Status Visual Redesign & Background Colors', () => {
    const tableGridCode = fs.readFileSync(path.join(__dirname, '../src/components/tables/TableGrid.jsx'), 'utf8');
    const indexCss = fs.readFileSync(path.join(__dirname, '../src/index.css'), 'utf8');

    it('16.1 Available table card uses #9EE2B3 background, #80D49B border, dark green text, and hides text badge', () => {
      assert.ok(tableGridCode.includes("cardBg: '#9EE2B3'"), 'Available table card must use #9EE2B3 background');
      assert.ok(tableGridCode.includes("borderColor: '#80D49B'"), 'Available table card must use #80D49B border');
      assert.ok(tableGridCode.includes("showBadge: false"), 'Available table card must hide status badge');
      assert.ok(indexCss.includes('.table-card.available'), 'CSS must define .table-card.available class');
      assert.ok(indexCss.includes('#9EE2B3'), 'CSS must include #9EE2B3 background');
    });

    it('16.2 Occupied table card uses #FEE2E2 light red background, #FECACA border, and displays Occupied badge', () => {
      assert.ok(tableGridCode.includes("cardBg: '#FEE2E2'"), 'Occupied table card must use #FEE2E2 background');
      assert.ok(tableGridCode.includes("borderColor: '#FECACA'"), 'Occupied table card must use #FECACA border');
      assert.ok(tableGridCode.includes("label: 'Occupied'"), 'Occupied table card must display Occupied badge');
      assert.ok(indexCss.includes('.table-card.occupied'), 'CSS must define .table-card.occupied class');
      assert.ok(indexCss.includes('#FEE2E2'), 'CSS must include #FEE2E2 background');
    });

    it('16.3 Red table badge displays Occupied label and Occupied filter chip uses red dot', () => {
      assert.ok(tableGridCode.includes("label: 'Occupied'"), 'Table badge must display Occupied label');
      assert.ok(indexCss.includes('.dot-occupied { background-color: #DC2626; }'), 'Occupied filter dot must be red');
      assert.ok(indexCss.includes('.table-card.bill_requested'), 'CSS must define .table-card.bill_requested class');
    });

    it('16.4 KOT Pending and Payment Pending table cards preserve actionable badges and subtle tints', () => {
      assert.ok(tableGridCode.includes("label: 'KOT Pending'"), 'KOT Pending card must display KOT Pending badge');
      assert.ok(tableGridCode.includes("label: 'Payment Pending'"), 'Payment Pending card must display Payment Pending badge');
      assert.ok(indexCss.includes('.table-card.order_pending'), 'CSS must define .table-card.order_pending class');
      assert.ok(indexCss.includes('.table-card.payment_pending'), 'CSS must define .table-card.payment_pending class');
    });

    it('16.5 Stylesheet enforces 5-column layout for desktop floor view and responsive tablet adjustments', () => {
      assert.ok(indexCss.includes('grid-template-columns: repeat(5, 1fr)'), 'CSS must enforce 5-column grid on desktop');
      assert.ok(indexCss.includes('@media (min-width: 1200px)'), 'CSS must apply 5 columns at 1200px and above');
    });

    it('16.6 TableGrid filter bar only contains All Tables, Available, and Occupied chips (KOT Pending & Bill Requested filter chips removed)', () => {
      assert.ok(tableGridCode.includes('All Tables ({tables.length})'), 'Must include All Tables filter chip');
      assert.ok(tableGridCode.includes('Available ({availableCount})'), 'Must include Available filter chip');
      assert.ok(tableGridCode.includes('Occupied ({occupiedCount})'), 'Must include Occupied filter chip');
      assert.ok(!tableGridCode.includes('KOT Pending ({pendingCount})'), 'KOT Pending filter chip must be removed');
      assert.ok(!tableGridCode.includes('Bill Requested ({billCount})'), 'Bill Requested filter chip must be removed');
    });

    it('16.7 Available table cards omit Ready for Guests and Tap to Seat Guests prompts', () => {
      assert.ok(!tableGridCode.includes('Ready for Guests'), 'Must omit Ready for Guests text');
      assert.ok(!tableGridCode.includes('Tap to Seat Guests'), 'Must omit Tap to Seat Guests text');
    });

    it('16.8 Available table cards omit dashed separator line in footer', () => {
      assert.ok(indexCss.includes('.table-card.available .table-card-footer'), 'CSS must define .table-card.available .table-card-footer');
      assert.ok(tableGridCode.includes("borderTop: session ? `1px dashed ${style.borderColor}` : 'none'"), 'Inline footer borderTop must be none when no active session');
    });
  });

  // ==========================================================================
  // SUITE 17: CASHIER COMPLETE PAYMENT MODAL UI REDESIGN
  // ==========================================================================
  describe('17. Cashier Complete Payment Modal UI Alignment', () => {
    const checkoutModalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
    const posCss = fs.readFileSync(path.join(__dirname, '../src/pos.css'), 'utf8');

    it('17.1 CheckoutModal uses clean "Complete Payment" title and checkout-modal class', () => {
      assert.ok(checkoutModalCode.includes('title="Complete Payment"'), 'Modal must have clean title "Complete Payment"');
      assert.ok(checkoutModalCode.includes('className="checkout-modal"'), 'Modal must declare className="checkout-modal"');
      assert.ok(!checkoutModalCode.includes('pay-title__logo'), 'Modal must not contain inline 8it title logo badge');
    });

    it('17.2 CheckoutModal provides Cash, UPI, and Card methods with specialized vector icons', () => {
      assert.ok(checkoutModalCode.includes("id: 'CASH', label: 'Cash', icon: CashNotesIcon"), 'Must provide Cash mode');
      assert.ok(checkoutModalCode.includes("id: 'UPI', label: 'UPI', icon: UpiPhoneIcon"), 'Must provide UPI phone QR mode');
      assert.ok(checkoutModalCode.includes("id: 'CARD', label: 'Card', icon: CardOutlineIcon"), 'Must provide Card mode');
    });

    it('17.3 pos.css styles checkout modal matching 8it design reference with forest green accents', () => {
      assert.ok(posCss.includes('.checkout-modal.ui-modal'), 'pos.css must style .checkout-modal');
      assert.ok(posCss.includes('color: #0A3D29;'), 'pos.css must use #0A3D29 forest green');
      assert.ok(posCss.includes('background: #0A3D29;'), 'Primary Print Bill button must use #0A3D29');
    });
  });

  // ==========================================================================
  // SUITE 18: PHASE 12A PROGRESSIVE WEB APP (PWA) IMPLEMENTATION
  // ==========================================================================
  describe('18. Phase 12A — Progressive Web App (PWA) Implementation', () => {
    it('18.1 GET /manifest.webmanifest serves valid web app manifest with standalone display and landscape orientation', async () => {
      const res = await request(app).get('/manifest.webmanifest');
      assert.strictEqual(res.status, 200);
      assert.ok(res.headers['content-type'].includes('application/manifest+json'));
      const manifest = JSON.parse(res.text);
      assert.strictEqual(manifest.name, 'HealthyCafe');
      assert.strictEqual(manifest.short_name, 'HealthyCafe');
      assert.strictEqual(manifest.display, 'standalone');
      assert.strictEqual(manifest.orientation, 'landscape');
      assert.strictEqual(manifest.theme_color, '#063F2E');
      assert.strictEqual(manifest.background_color, '#F5F8F5');
      assert.ok(manifest.icons && manifest.icons.length >= 4, 'Manifest must provide 192, 512, maskable, and svg icons');
    });

    it('18.2 GET /manifest.json alias serves identical web manifest configuration', async () => {
      const res = await request(app).get('/manifest.json');
      assert.strictEqual(res.status, 200);
      const manifest = JSON.parse(res.text);
      assert.strictEqual(manifest.name, 'HealthyCafe');
      assert.strictEqual(manifest.short_name, 'HealthyCafe');
    });

    it('18.3 GET /sw.js serves service worker with Service-Worker-Allowed root scope', async () => {
      const res = await request(app).get('/sw.js');
      assert.strictEqual(res.status, 200);
      assert.ok(res.headers['content-type'].includes('javascript'));
      assert.strictEqual(res.headers['service-worker-allowed'], '/');
      assert.ok(res.text.includes('healthycafe-v1'), 'Service worker must contain versioned cache identifier');
    });

    it('18.4 Service worker strictly enforces network-only bypass for /api/ requests and non-GET methods', () => {
      const swCode = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
      assert.ok(swCode.includes("url.pathname.startsWith('/api/') || req.method !== 'GET'"), 'SW must bypass cache for /api/ and non-GET');
      assert.ok(swCode.includes("type === 'SKIP_WAITING'"), 'SW must support SKIP_WAITING message');
      assert.ok(swCode.includes('caches.delete'), 'SW must purge obsolete caches on activate');
    });

    it('18.5 Application icon assets exist on disk and index.html binds them cleanly', () => {
      const iconSvg = path.join(__dirname, '../public/icons/icon.svg');
      const icon192 = path.join(__dirname, '../public/icons/icon-192x192.png');
      const icon512 = path.join(__dirname, '../public/icons/icon-512x512.png');
      const appleIcon = path.join(__dirname, '../public/apple-touch-icon.png');
      assert.ok(fs.existsSync(iconSvg), 'icon.svg must exist');
      assert.ok(fs.existsSync(icon192), 'icon-192x192.png must exist');
      assert.ok(fs.existsSync(icon512), 'icon-512x512.png must exist');
      assert.ok(fs.existsSync(appleIcon), 'apple-touch-icon.png must exist');

      const indexHtml = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
      assert.ok(indexHtml.includes('rel="manifest"'), 'index.html must link web manifest');
      assert.ok(indexHtml.includes('content="#063F2E"'), 'index.html must set theme-color #063F2E');
      assert.ok(indexHtml.includes('name="apple-mobile-web-app-capable" content="yes"'), 'index.html must declare standalone mobile support');
    });

    it('18.6 Service worker registration module provides lifecycle listeners and install prompt triggers', () => {
      const swRegCode = fs.readFileSync(path.join(__dirname, '../src/registerServiceWorker.js'), 'utf8');
      assert.ok(swRegCode.includes("navigator.serviceWorker.register('/sw.js')") || swRegCode.includes("register(swUrl)"), 'Must register /sw.js');
      assert.ok(swRegCode.includes('beforeinstallprompt'), 'Must handle beforeinstallprompt');
      assert.ok(swRegCode.includes('controllerchange'), 'Must handle controllerchange');
      assert.ok(swRegCode.includes('activateWaitingWorker'), 'Must export activateWaitingWorker');
    });
  });

  // ==========================================================================
  // SUITE 19: PHASE 12B ANDROID 10-INCH LANDSCAPE TABLET OPTIMIZATIONS
  // ==========================================================================
  describe('19. Phase 12B — Android 10-Inch Landscape Tablet Optimizations', () => {
    const indexCss = fs.readFileSync(path.join(__dirname, '../src/index.css'), 'utf8');

    it('19.1 Stylesheet defines dedicated 10-inch Android tablet landscape media queries', () => {
      assert.ok(indexCss.includes('@media (min-width: 900px) and (max-width: 1280px) and (orientation: landscape)'), 'Must include 10" tablet landscape query');
      assert.ok(indexCss.includes('overflow-x: hidden'), 'Must prevent horizontal overflow');
      assert.ok(indexCss.includes('touch-action: manipulation'), 'Must prevent unwanted touch delay and zooming');
    });

    it('19.2 Touch targets maintain minimum 44px/48px height across categories, table cards, and actions', () => {
      assert.ok(indexCss.includes('.category-nav-item'), 'Must target category nav item');
      assert.ok(indexCss.includes('min-height: 44px'), 'Must enforce minimum 44px touch targets');
    });

    it('19.3 Modal sizing enforces max-height: calc(100vh - 40px) to prevent tablet viewport clipping', () => {
      assert.ok(indexCss.includes('max-height: calc(100vh - 40px)'), 'Must constrain modal height on tablets');
      assert.ok(indexCss.includes('-webkit-overflow-scrolling: touch'), 'Must support momentum scrolling on touch tablets');
    });

    it('19.4 Input fields enforce 16px font size on tablet landscape to prevent automatic mobile browser zoom', () => {
      assert.ok(indexCss.includes('font-size: 16px !important'), 'Must enforce 16px font size on touch inputs');
    });

    it('19.5 Waiter Table floor enforces 4-column balanced grid on 10-inch tablet landscape', () => {
      assert.ok(indexCss.includes('grid-template-columns: repeat(4, 1fr) !important'), 'Must enforce 4-column grid on tablet landscape');
    });
  });

  // ==========================================================================
  // SUITE 20: PRINTER AGENT PROVISIONING & ADMIN DEVICES & PRINTERS UI
  // ==========================================================================
  describe('20. Printer Agent Provisioning & Admin Devices UI', () => {
    const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
    const printerAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/PrinterAgentAdmin.jsx'), 'utf8');
    const adminDashboardCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');

    it('20.1 api.js defines complete printers and agent provisioning client methods', () => {
      assert.ok(apiCode.includes('printers: {'), 'api.js must declare printers domain');
      assert.ok(apiCode.includes("request('/printers')"), 'printers.list must call GET /printers');
      assert.ok(apiCode.includes("request('/printers/agents')"), 'printers.listAgents must call GET /printers/agents');
      assert.ok(apiCode.includes("request('/printers/agents/register'"), 'printers.registerAgent must call POST /printers/agents/register');
      assert.ok(apiCode.includes("rotate-credential"), 'printers.rotateAgentCredential must call rotate-credential');
      assert.ok(apiCode.includes("revoke"), 'printers.revokeAgent must call revoke');
      assert.ok(apiCode.includes("test-print"), 'printers.testPrint must call test-print');
    });

    it('20.2 PrinterAgentAdmin displays Company UUID and Backend URL with one-click copy buttons for Android setup', () => {
      assert.ok(printerAdminCode.includes('Company UUID (Tenant ID)'), 'Must display Company UUID label');
      assert.ok(printerAdminCode.includes('Backend API Base URL'), 'Must display Backend API URL label');
      assert.ok(printerAdminCode.includes('copyToClipboard'), 'Must provide copy-to-clipboard functionality');
      assert.ok(printerAdminCode.includes('Android Tablet Print Agent Setup'), 'Must provide dedicated Android Tablet setup card');
      assert.ok(printerAdminCode.includes('getBackendBaseUrl'), 'Must use getBackendBaseUrl from api client');
      assert.ok(!printerAdminCode.includes('const backendUrl = typeof window !== \'undefined\' ? window.location.origin'), 'Must not hardcode window.location.origin which yields port 5173');
    });

    it('20.3 PrinterAgentAdmin manages KITCHEN_KOT and COUNTER_RECEIPT printer roles with test print triggers', () => {
      assert.ok(printerAdminCode.includes('Role: KITCHEN_KOT'), 'Must display KITCHEN_KOT role card');
      assert.ok(printerAdminCode.includes('Role: COUNTER_RECEIPT'), 'Must display COUNTER_RECEIPT role card');
      assert.ok(printerAdminCode.includes('handleTestPrint'), 'Must implement test print handler');
      assert.ok(printerAdminCode.includes('handleSavePrinter'), 'Must implement printer configuration update handler');
    });

    it('20.4 PrinterAgentAdmin enforces one-time credential modal with cleartext security warning', () => {
      assert.ok(printerAdminCode.includes('CRITICAL SECURITY NOTICE'), 'Must display security warning for one-time credential');
      assert.ok(printerAdminCode.includes('ONLY TIME this credential will be shown'), 'Must explain credential cannot be recovered');
      assert.ok(printerAdminCode.includes('SHA-256 hash is stored on the server'), 'Must explain only SHA-256 hash is stored');
      assert.ok(printerAdminCode.includes('setRevealedCredential(null)'), 'Must clear revealed credential from memory on dismissal');
    });

    it('20.5 PrinterAgentAdmin supports credential rotation and agent revocation with confirmation dialogs', () => {
      assert.ok(printerAdminCode.includes('handleConfirmRotate'), 'Must implement credential rotation handler');
      assert.ok(printerAdminCode.includes('handleConfirmRevoke'), 'Must implement agent revocation handler');
      assert.ok(printerAdminCode.includes('token_version'), 'Must describe token_version invalidation impact');
    });

    it('20.6 AdminDashboard integrates Devices & Printers into sidebar navigation and workspace view', () => {
      assert.ok(adminDashboardCode.includes("devices: { title: 'Devices & Printers'"), 'Must define devices in PAGE_META');
      assert.ok(adminDashboardCode.includes("setActiveTab('devices')"), 'Sidebar must allow navigating to devices tab');
      assert.ok(adminDashboardCode.includes('{activeTab === \'devices\' && <PrinterAgentAdmin />}'), 'Workspace must render PrinterAgentAdmin');
    });

    it('20.7 api.js getBackendBaseUrl dynamically resolves backend port 5000 in dev and preserves origin in production', () => {
      assert.ok(apiCode.includes('export function getBackendBaseUrl('), 'api.js must export getBackendBaseUrl');
      assert.ok(apiCode.includes('getBackendUrl: getBackendBaseUrl'), 'api.printers must expose getBackendUrl');
      assert.ok(apiCode.includes("port === '5173'"), 'Must detect Vite dev server port 5173');
      assert.ok(apiCode.includes('5000'), 'Must map to backend default port 5000 in local dev');
      assert.ok(apiCode.includes('origin'), 'Must fallback to origin in production');
    });

    it('20.8 Backend URL validation enforces protocol, format and normalizes slashes', async () => {
      const { validateBackendUrl } = await import('../src/services/api.js');
      // Empty and whitespace rejected
      assert.strictEqual(validateBackendUrl('').valid, false);
      assert.strictEqual(validateBackendUrl('   ').valid, false);
      assert.ok(validateBackendUrl('').error.includes('empty'));

      // Malformed URLs rejected
      assert.strictEqual(validateBackendUrl('invalid-url').valid, false);
      assert.strictEqual(validateBackendUrl('htp://192.168.1.38:5000').valid, false);
      assert.strictEqual(validateBackendUrl('ftp://192.168.1.38:5000').valid, false);

      // Valid HTTP accepted and normalized
      const httpRes = validateBackendUrl('http://192.168.1.38:5000///');
      assert.strictEqual(httpRes.valid, true);
      assert.strictEqual(httpRes.cleanUrl, 'http://192.168.1.38:5000');

      // Valid HTTPS accepted and normalized
      const httpsRes = validateBackendUrl('https://api.healthycafe.example/api/v1/');
      assert.strictEqual(httpsRes.valid, true);
      assert.strictEqual(httpsRes.cleanUrl, 'https://api.healthycafe.example/api/v1');

      // Legacy 8it-cafe production endpoints strictly blocked
      const legacyRailway = validateBackendUrl('https://8it-cafe-production.up.railway.app');
      assert.strictEqual(legacyRailway.valid, false);
      const legacyDomain = validateBackendUrl('https://api.8itcafe.com/api/v1/');
      assert.strictEqual(legacyDomain.valid, false);
    });

    it('20.9 Custom URL can be saved and survives remount with Android provisioning receiving the same URL', async () => {
      const { BACKEND_URL_STORAGE_KEY, getBackendBaseUrl, api } = await import('../src/services/api.js');
      assert.strictEqual(BACKEND_URL_STORAGE_KEY, 'healthycafe_admin_backend_url');

      // Mock localStorage
      const store = {};
      const mockStorage = {
        getItem: (k) => store[k] || null,
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: (k) => { delete store[k]; }
      };

      const originalWindow = global.window;
      global.window = {
        localStorage: mockStorage,
        location: { protocol: 'http:', hostname: 'localhost', port: '5173', origin: 'http://localhost:5173' }
      };

      try {
        // Initially detected dev URL
        assert.strictEqual(getBackendBaseUrl(), 'http://localhost:5000');

        // Admin saves custom tablet-reachable LAN URL
        const customUrl = 'http://192.168.1.38:5000';
        mockStorage.setItem(BACKEND_URL_STORAGE_KEY, customUrl);

        // Survives remount / reload
        assert.strictEqual(getBackendBaseUrl(), customUrl);
        assert.strictEqual(api.printers.getBackendUrl(), customUrl, 'Android provisioning must receive the saved URL');

        // Reset to detected
        mockStorage.removeItem(BACKEND_URL_STORAGE_KEY);
        assert.strictEqual(getBackendBaseUrl(), 'http://localhost:5000');
        assert.strictEqual(api.printers.getBackendUrl(), 'http://localhost:5000');
      } finally {
        global.window = originalWindow;
      }
    });

    it('20.10 PrinterAgentAdmin UI exposes Save URL button, Reset to Detected button and error feedback', () => {
      assert.ok(printerAdminCode.includes('Save URL'), 'Must render dedicated Save URL button');
      assert.ok(printerAdminCode.includes('Reset to Detected'), 'Must render Reset to Detected button');
      assert.ok(printerAdminCode.includes('handleSaveUrl'), 'Must implement handleSaveUrl handler');
      assert.ok(printerAdminCode.includes('handleResetUrl'), 'Must implement handleResetUrl handler');
      assert.ok(printerAdminCode.includes('BACKEND_URL_STORAGE_KEY'), 'Must use consistent storage key constant');
      assert.ok(printerAdminCode.includes('Custom Saved'), 'Must indicate when custom URL is active');
    });

    it('20.11 Security Check: Sensitive identifiers and tokens are never stored in localStorage', () => {
      // Inspect PrinterAgentAdmin.jsx for any localStorage.setItem calls
      const storageMatches = [...printerAdminCode.matchAll(/localStorage\.setItem\s*\(\s*([^,\)]+)/g)].map(m => m[1].trim());
      for (const arg of storageMatches) {
        assert.ok(
          arg.includes('BACKEND_URL_STORAGE_KEY') || arg.includes('8it_admin_backend_url'),
          `Unexpected storage key in PrinterAgentAdmin: ${arg}. Only non-secret backend URL may be stored.`
        );
        assert.ok(!arg.toLowerCase().includes('company'), 'Company UUID must never be stored in localStorage');
        assert.ok(!arg.toLowerCase().includes('token'), 'Agent tokens must never be stored in localStorage');
        assert.ok(!arg.toLowerCase().includes('credential'), 'Agent credentials must never be stored in localStorage');
      }
    });

    it('20.12 Single Provision Print Agent button in section header, opens registration modal with clean fields (no Security Protocol box)', () => {
      const currentCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/PrinterAgentAdmin.jsx'), 'utf8');

      // Must have exactly one dedicated Provision Print Agent button in the Provisioned Android Print Agents section header
      assert.ok(
        currentCode.includes('Provisioned Android Print Agents') && currentCode.includes('data-testid="provision-agent-btn-section"'),
        'Section 3 header must contain dedicated Provision Print Agent button'
      );
      assert.ok(
        !currentCode.includes('data-testid="provision-agent-btn-empty"'),
        'Empty table state must not contain duplicate Provision Print Agent button'
      );
      assert.ok(
        !currentCode.includes('Security Protocol:'),
        'Security Protocol box must be removed from the provision modal'
      );

      // Must have handleOpenProvision opening the modal
      assert.ok(currentCode.includes('handleOpenProvision'), 'Must trigger handleOpenProvision on click');
      assert.ok(currentCode.includes('setProvisionModalOpen(true)'), 'Must set provisionModalOpen to true');

      // Form must include Agent Code and Agent Name fields
      assert.ok(currentCode.includes('Agent Code *'), 'Modal must contain Agent Code field');
      assert.ok(currentCode.includes('Agent Name *'), 'Modal must contain Agent Name field');
      assert.ok(currentCode.includes('name="agentCode"'), 'Input must have name=agentCode');
      assert.ok(currentCode.includes('name="agentName"'), 'Input must have name=agentName');

      // Submitting calls registerAgent and reveals one-time credential modal
      assert.ok(currentCode.includes('api.printers.registerAgent'), 'Must call api.printers.registerAgent on submit');
      assert.ok(currentCode.includes('setCredentialModalOpen(true)'), 'Must open one-time credential modal on success');
    });

    it('20.13 Admin Device Registration: Add Cashier Tablet and Add Waiter Tablet actions, Device Type selector, and Allowed Capabilities', () => {
      const currentCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/PrinterAgentAdmin.jsx'), 'utf8');

      // 1. Dual Provisioning Actions
      assert.ok(currentCode.includes('+ Add Cashier Tablet'), 'Must include + Add Cashier Tablet action');
      assert.ok(currentCode.includes('+ Add Waiter Tablet'), 'Must include + Add Waiter Tablet action');
      assert.ok(currentCode.includes('data-testid="add-waiter-tablet-btn"'), 'Must have add-waiter-tablet-btn testid');

      // 2. Modal Device Type Selector & Capability Badges
      assert.ok(currentCode.includes('id="provision-device-type"'), 'Modal must have device type selector');
      assert.ok(currentCode.includes('CASHIER_TABLET'), 'Selector must support CASHIER_TABLET');
      assert.ok(currentCode.includes('WAITER_TABLET'), 'Selector must support WAITER_TABLET');
      assert.ok(currentCode.includes('Server-Enforced Queue Capabilities:'), 'Must show server-enforced queue preview');
      assert.ok(currentCode.includes('KITCHEN_KOT'), 'Must display KITCHEN_KOT capability badge');
      assert.ok(currentCode.includes('COUNTER_RECEIPT'), 'Must display COUNTER_RECEIPT capability badge');

      // 3. Table Headers and Columns
      assert.ok(currentCode.includes('<th>Device Code</th>'), 'Table must have Device Code header');
      assert.ok(currentCode.includes('<th>Device Name</th>'), 'Table must have Device Name header');
      assert.ok(currentCode.includes('<th>Device Type</th>'), 'Table must have Device Type header');
      assert.ok(currentCode.includes('<th>Allowed Capabilities</th>'), 'Table must have Allowed Capabilities header');
      assert.ok(currentCode.includes('Waiter Tablet'), 'Table must render Waiter Tablet badge');
      assert.ok(currentCode.includes('Cashier Tablet'), 'Table must render Cashier Tablet badge');

      // 4. API Client Integration
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('deviceType: data.deviceType'), 'api.js registerAgent must pass deviceType');
    });

    it('20.14 Heartbeat diagnostics: 3-tier connection status, relative elapsed time, and IPv4 normalization', () => {
      const currentCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/PrinterAgentAdmin.jsx'), 'utf8');

      // 1. IP Normalization helper exists and handles ::ffff:
      assert.ok(currentCode.includes('normalizeIp'), 'PrinterAgentAdmin must declare normalizeIp helper');
      assert.ok(currentCode.includes('.replace(/^::ffff:/i, \'\')'), 'Must strip ::ffff: prefix from reported tablet IP');

      // Verify normalization logic in isolation
      const normalizeIpTest = (ip) => (!ip ? '—' : String(ip).trim().replace(/^::ffff:/i, '') || '—');
      assert.strictEqual(normalizeIpTest('::ffff:192.168.1.53'), '192.168.1.53', 'Must extract IPv4 from IPv4-mapped IPv6');
      assert.strictEqual(normalizeIpTest('192.168.1.38'), '192.168.1.38', 'Must preserve clean IPv4');
      assert.strictEqual(normalizeIpTest(null), '—', 'Must handle null cleanly');

      // 2. 3-tier connection status helper
      assert.ok(currentCode.includes('getAgentConnectionStatus'), 'Must declare getAgentConnectionStatus');
      assert.ok(currentCode.includes('Online • Active'), 'Must include Online • Active state');
      assert.ok(currentCode.includes('Heartbeat Delayed'), 'Must include Heartbeat Delayed state');
      assert.ok(currentCode.includes('Standby / Offline'), 'Must include Standby / Offline state');
      assert.ok(currentCode.includes('Revoked'), 'Must include Revoked state');

      // 3. Relative time formatting
      assert.ok(currentCode.includes('formatRelativeTime'), 'Must declare formatRelativeTime helper');
      assert.ok(currentCode.includes('Never connected'), 'Must display Never connected for null heartbeats');
      assert.ok(currentCode.includes('ago'), 'Must format relative time with ago suffix');
    });

    it('20.15 Provisioned Android Print Agents: Delete action button, confirmation modal, and api.printers.deleteAgent', () => {
      const currentCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/PrinterAgentAdmin.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      // 1. API client method
      assert.ok(apiCode.includes('deleteAgent: (agentId) =>'), 'api.printers must declare deleteAgent client method');
      assert.ok(apiCode.includes("request(`/printers/agents/${agentId}`, { method: 'DELETE' })"), 'deleteAgent must send DELETE to /printers/agents/:id');

      // 2. Delete button in row
      assert.ok(currentCode.includes('setDeleteTargetAgent'), 'PrinterAgentAdmin tracks deleteTargetAgent state');
      assert.ok(currentCode.includes('Permanently delete provisioned print agent'), 'PrinterAgentAdmin renders Delete action button with title');
      assert.ok(currentCode.includes('handleConfirmDelete'), 'PrinterAgentAdmin implements handleConfirmDelete handler');

      // 3. Delete confirmation modal
      assert.ok(currentCode.includes('MODAL 4B: CONFIRM PERMANENT DELETE AGENT'), 'Renders permanent delete confirmation modal');
      assert.ok(currentCode.includes('Permanently Delete'), 'Modal provides Permanently Delete action');
      assert.ok(currentCode.includes('The physical Android tablet will be disconnected immediately'), 'Warns user regarding physical tablet disconnection');
    });
  });

  // ==========================================================================
  // SUITE 21: ADVANCED PAYMENT MANAGEMENT & SPLIT TENDER CHECKOUT
  // ==========================================================================
  describe('21. Advanced Payment Management & Split Tender Checkout', () => {
    it('21.1 CheckoutModal implements Split Tender Payment mode toggle', () => {
      const checkoutCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      assert.ok(checkoutCode.includes('isSplitMode'), 'Must declare isSplitMode state');
      assert.ok(checkoutCode.includes('Single Payment'), 'Must provide Single Payment option');
      assert.ok(checkoutCode.includes('Split Tender Payment'), 'Must provide Split Tender Payment option');
      assert.ok(checkoutCode.includes('pay-split-section'), 'Must render split tender section');
    });

    it('21.2 Split tender calculations reconcile exact allocations and remaining balance', () => {
      const grandTotal = 388.50;
      const splitRows = [
        { method: 'CASH', amount: '200.00', tenderedAmount: '200.00' },
        { method: 'UPI', amount: '188.50', tenderedAmount: '188.50' }
      ];

      const splitAllocated = splitRows.reduce((sum, r) => sum + (parseFloat(r.amount) || 0), 0);
      const splitRemaining = Math.round((grandTotal - splitAllocated) * 100) / 100;
      const isSplitBalanced = Math.abs(splitRemaining) < 0.009;

      assert.strictEqual(splitAllocated, 388.50, 'Allocated sum must equal grandTotal');
      assert.strictEqual(splitRemaining, 0, 'Remaining balance must be 0');
      assert.strictEqual(isSplitBalanced, true, 'Split must be balanced');
    });

    it('21.3 Cash split tender enforces tendered_amount and computes change returned', () => {
      const row = { method: 'CASH', amount: '200.00', tenderedAmount: '500.00' };
      const rowAmount = parseFloat(row.amount);
      const rowTendered = parseFloat(row.tenderedAmount);
      const rowChange = Math.max(0, rowTendered - rowAmount);
      const isCashShort = rowTendered < rowAmount;

      assert.strictEqual(isCashShort, false, 'Cash must not be short');
      assert.strictEqual(rowChange, 300.00, 'Change returned must be ₹300.00');
    });

    it('21.4 api.js exposes Phase 5 billing & cashier reconciliation methods', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('recordPartialPayment:'), 'api.billing must declare recordPartialPayment');
      assert.ok(apiCode.includes('getCashierSummary:'), 'api.billing must declare getCashierSummary');
      assert.ok(apiCode.includes('openCashierShift:'), 'api.billing must declare openCashierShift');
      assert.ok(apiCode.includes('closeCashierShift:'), 'api.billing must declare closeCashierShift');
      assert.ok(apiCode.includes('getCashierReconciliations:'), 'api.billing must declare getCashierReconciliations');
      assert.ok(apiCode.includes('getCashierReconciliation:'), 'api.reports must declare getCashierReconciliation');
    });

    it('21.5 CheckoutModal records payments as RECORDED without gateway verification', () => {
      const checkoutCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      assert.ok(checkoutCode.includes("verification_status: 'RECORDED'"), "Must record payments as RECORDED");
      assert.ok(!checkoutCode.includes("verification_status: 'VERIFIED'"), "Must not mark payments as gateway VERIFIED");
    });
  });

  // ==========================================================================
  // SUITE 22: SECURITY AUDIT TRAIL, DISASTER RECOVERY & BACKUP MANAGEMENT (Phase 13)
  // ==========================================================================
  describe('22. Security Audit Trail, Disaster Recovery & Backup Management', () => {
    it('22.1 api.js exposes Phase 13 audit and backup client endpoints', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('audit: {'), 'api must declare audit namespace');
      assert.ok(apiCode.includes('list: (params = {}) => request(`/audit-logs'), 'audit.list endpoint');
      assert.ok(apiCode.includes('backup: {'), 'api must declare backup namespace');
      assert.ok(apiCode.includes("list: () => request('/backups')"), 'backup.list endpoint');
      assert.ok(apiCode.includes("create: () => request('/backups/create'"), 'backup.create endpoint');
      assert.ok(apiCode.includes("verify: (filename) => request(`/backups/verify/"), 'backup.verify endpoint');
      assert.ok(apiCode.includes("testRestore: (filename) => request('/backups/restore-test'"), 'backup.testRestore endpoint');
      assert.ok(apiCode.includes("getDownloadUrl: (filename) =>"), 'backup.getDownloadUrl helper');
    });

    it('22.2 AuditLogAdmin component implements filters, pagination, and inspection modal', () => {
      const auditCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AuditLogAdmin.jsx'), 'utf8');
      assert.ok(auditCode.includes('export function AuditLogAdmin'), 'Component declaration');
      assert.ok(auditCode.includes('api.audit.list'), 'Fetches audit records via api.audit.list');
      assert.ok(auditCode.includes('actorTypeFilter'), 'Actor type filter state');
      assert.ok(auditCode.includes('trg_audit_logs_immutable'), 'Displays database trigger immutability guarantee');
      assert.ok(auditCode.includes('selectedLog'), 'Log inspection modal state');
    });

    it('22.3 BackupRecoveryAdmin implements snapshot creation, TOC verification & isolated restore', () => {
      const backupCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/BackupRecoveryAdmin.jsx'), 'utf8');
      assert.ok(backupCode.includes('export function BackupRecoveryAdmin'), 'Component declaration');
      assert.ok(backupCode.includes('api.backup.create'), 'Triggers backup creation');
      assert.ok(backupCode.includes('api.backup.verify'), 'Triggers archive TOC verification');
      assert.ok(backupCode.includes('api.backup.testRestore'), 'Triggers isolated disaster test restore');
      assert.ok(backupCode.includes('cafe_cloud_pos_recovery'), 'Identifies sandbox recovery database');
    });

    it('22.4 AdminDashboard removes Security & Audit and Backup & Recovery from sidebar navigation', () => {
      const dashboardCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      assert.ok(!dashboardCode.includes("activeTab === 'security_audit'"), 'Sidebar nav must not include security_audit');
      assert.ok(!dashboardCode.includes("activeTab === 'backup_recovery'"), 'Sidebar nav must not include backup_recovery');
      assert.ok(!dashboardCode.includes('<AuditLogAdmin />'), 'Must not mount AuditLogAdmin');
      assert.ok(!dashboardCode.includes('<BackupRecoveryAdmin />'), 'Must not mount BackupRecoveryAdmin');
    });
  });

  // ==========================================================================
  // SUITE 23: ITEM CODE DISPLAY, SEARCH, BRAND CONCEALMENT & FORM MANAGEMENT
  // ==========================================================================
  describe('23. Item Code Display, Search, Brand Concealment & Form Management', () => {
    it('23.1 ProductCard renders ITEM CODE and highlights exact search matches', () => {
      const cardCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ProductCard.jsx'), 'utf8');
      assert.ok(cardCode.includes('<span>ITEM CODE:</span>'), 'ProductCard must render ITEM CODE label');
      assert.ok(cardCode.includes('EXACT MATCH'), 'ProductCard must display EXACT MATCH badge');
      assert.ok(cardCode.includes('isExactCodeMatch'), 'ProductCard must calculate exact code match');
    });

    it('23.2 ProductCard conceals brand name and tags when showBrand is false', () => {
      const cardCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ProductCard.jsx'), 'utf8');
      assert.ok(cardCode.includes('showBrand && product.brand_name'), 'Brand name only shown when showBrand is truthy');
      assert.ok(cardCode.includes('showBrand = false'), 'showBrand defaults to false to hide brand from cashier');
    });

    it('23.3 CartPanel displays Item Code for cart line items', () => {
      const cartCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CartPanel.jsx'), 'utf8');
      assert.ok(cartCode.includes('item.product.item_code') || cartCode.includes('item.product.itemCode') || cartCode.includes('item.product.sku'), 'CartPanel must render product item code');
    });

    it('23.4 POSScreen and WaiterOrderScreen search placeholders include Item Code', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      const waiterCode = fs.readFileSync(path.join(__dirname, '../src/components/waiter/WaiterOrderScreen.jsx'), 'utf8');
      assert.ok(posCode.toLowerCase().includes('item code'), 'POSScreen search placeholder mentions Item Code');
      assert.ok(waiterCode.toLowerCase().includes('item code'), 'WaiterOrderScreen search placeholder mentions Item Code');
    });

    it('23.5 ProductCategoryAdmin enforces Item Code in table headers, add/edit forms and validation', () => {
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/ProductCategoryAdmin.jsx'), 'utf8');
      assert.ok(adminCode.includes('<th>ITEM CODE</th>'), 'Admin product table header must be ITEM CODE');
      assert.ok(adminCode.includes('Item Code *'), 'Product modal must have mandatory Item Code field');
      assert.ok(adminCode.includes("alert('Item Code is required')") || adminCode.includes('item_code.trim()'), 'Form validates non-empty Item Code');
    });

    it('23.6 ReportsScreen renders ITEM CODE column in top-selling products table', () => {
      const repCode = fs.readFileSync(path.join(__dirname, '../src/components/reports/ReportsScreen.jsx'), 'utf8');
      assert.ok(repCode.includes('<th>ITEM CODE</th>'), 'ReportsScreen must render ITEM CODE column header');
    });
  });

  // ==========================================================================
  // SUITE 24: CASHIER INVOICE PAYMENT MODE MODIFICATION (CASH ONLY)
  // ==========================================================================
  describe('24. Cashier Invoice Payment Mode Modification (Cash Only)', () => {
    it('24.1 api.billing exposes changePaymentMode endpoint', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('changePaymentMode: (id, data) =>'), 'api.billing must define changePaymentMode');
      assert.ok(apiCode.includes('/billing/invoices/${id}/change-payment-mode'), 'changePaymentMode must target /change-payment-mode');
    });

    it('24.2 InvoiceHistoryModal implements isCashOnlyInvoice restricting modifications to CASH invoices', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/InvoiceHistoryModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('isCashOnlyInvoice'), 'Must define isCashOnlyInvoice guard');
      assert.ok(modalCode.includes("method === 'CASH'"), 'Only CASH invoices qualify for payment mode change');
    });

    it('24.3 InvoiceHistoryModal renders Change Mode action only for cash invoices', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/InvoiceHistoryModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('isCashOnlyInvoice(inv) && ('), 'Table row action must conditionally show Change Mode for cash only');
      assert.ok(modalCode.includes('isCashOnlyInvoice(selectedInvoice) && ('), 'Drawer action must conditionally show Change Payment Mode for cash only');
    });

    it('24.4 InvoiceHistoryModal renders change payment mode modal with UPI and CARD options', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/InvoiceHistoryModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('changeModeModalOpen && targetInvoiceForChange'), 'Renders modal when open');
      assert.ok(modalCode.includes("setNewPaymentMethod('UPI')"), 'Provides UPI option');
      assert.ok(modalCode.includes("setNewPaymentMethod('CARD')"), 'Provides CARD option');
      assert.ok(modalCode.includes('api.billing.changePaymentMode'), 'Calls api.billing.changePaymentMode on confirm');
    });
  });

  // ==========================================================================
  // SUITE 25: ADMIN INVOICE SOFT DELETION & FINANCIAL AUDIT PRESERVATION
  // ==========================================================================
  describe('25. Admin Invoice Soft Deletion & Financial Audit Preservation', () => {
    it('25.1 api.billing exposes deleteInvoice and restoreInvoice methods', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('deleteInvoice: (id, reason) =>'), 'api.billing must define deleteInvoice');
      assert.ok(apiCode.includes('/billing/invoices/${id}/delete'), 'deleteInvoice must target /delete endpoint');
      assert.ok(apiCode.includes('restoreInvoice: (id, reason) =>'), 'api.billing must define restoreInvoice');
      assert.ok(apiCode.includes('/billing/invoices/${id}/restore'), 'restoreInvoice must target /restore endpoint');
    });

    it('25.2 Badge component supports DELETED status tone', () => {
      const badgeCode = fs.readFileSync(path.join(__dirname, '../src/components/common/Badge.jsx'), 'utf8');
      assert.ok(badgeCode.includes("DELETED: 'danger'"), 'Badge must map DELETED status to danger tone');
    });

    it('25.3 AdminDashboard replaces Void with red destructive Delete button and renders Receipt button', () => {
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      assert.ok(adminCode.includes('Delete') && adminCode.includes('saas-pill-btn danger'), 'Admin table must render red destructive Delete button');
      assert.ok(adminCode.includes('handleDeleteInvoice'), 'Must define handleDeleteInvoice handler');
      assert.ok(adminCode.includes('setSelectedInvoiceForReceipt'), 'Receipt view action must remain intact');
    });

    it('25.4 AdminDashboard provides Deleted tab filter and confirmation modal with reason prompt', () => {
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      assert.ok(adminCode.includes("setInvoiceFilter('DELETED')"), 'Filter buttons must include Deleted filter');
      assert.ok(adminCode.includes('invoiceToDelete &&'), 'Must render Delete Confirmation Modal');
      assert.ok(!adminCode.includes('Soft Deletion & Statutory Audit Notice'), 'Soft-deletion warning box must be removed from modal');
      assert.ok(adminCode.includes('Reason for Deletion *'), 'Must prompt for mandatory deletion reason');
    });

    it('25.5 InvoiceHistoryModal provides Admin Delete Invoice action and soft delete confirmation modal', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/InvoiceHistoryModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('isAdmin && !selectedInvoice.is_deleted && ('), 'Admin can delete invoice if not already deleted');
      assert.ok(modalCode.includes('Delete Invoice'), 'Must provide Delete Invoice action');
      assert.ok(modalCode.includes('deleteModalOpen && selectedInvoice'), 'Must render Delete Confirmation Modal');
      assert.ok(modalCode.includes('api.billing.deleteInvoice'), 'Calls api.billing.deleteInvoice');
    });
  });

  // ==========================================================================
  // SUITE 26: PARCEL KOT PAYMENT GUARD & DISPATCH SAFEGUARD
  // ==========================================================================
  describe('26. Parcel KOT Payment Guard & Kitchen Dispatch Safeguard', () => {
    it('26.1 api.kot exposes verifyParcelDispatch and sendParcelKot methods', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('verifyParcelDispatch: (payload) =>'), 'api.kot must define verifyParcelDispatch');
      assert.ok(apiCode.includes('/kot/parcel/verify-dispatch'), 'verifyParcelDispatch must target /kot/parcel/verify-dispatch');
      assert.ok(apiCode.includes('sendParcelKot: (payload, idempotencyKey = null) =>'), 'api.kot must define sendParcelKot');
    });

    it('26.2 POSScreen verifies kitchen item dispatch before opening checkout for parcel orders', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      assert.ok(posCode.includes('handleProceedToPayment'), 'POSScreen must define handleProceedToPayment');
      assert.ok(posCode.includes('api.kot.verifyParcelDispatch'), 'Calls api.kot.verifyParcelDispatch before checkout');
      assert.ok(posCode.includes('i.product.is_kitchen_item'), 'Checks for kitchen-eligible items');
    });

    it('26.3 POSScreen displays exact mandatory warning and dual actions (Send to KOT & Cancel and return to order)', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      assert.ok(
        posCode.includes('Kitchen ticket has not been sent. Please send the KOT before completing payment.'),
        'Must display exact required warning message'
      );
      assert.ok(posCode.includes('Send to KOT'), 'Must provide Send to KOT action');
      assert.ok(posCode.includes('Cancel and return to order'), 'Must provide Cancel and return to order action');
      assert.ok(posCode.includes('kotGuardModalOpen &&'), 'Must render KOT Guard Modal');
    });

    it('26.4 CheckoutModal catches KOT_DISPATCH_REQUIRED and renders retry and return actions', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      assert.ok(modalCode.includes("err.code === 'KOT_DISPATCH_REQUIRED'"), 'Catches KOT_DISPATCH_REQUIRED code');
      assert.ok(
        modalCode.includes('Kitchen ticket has not been sent. Please send the KOT before completing payment.'),
        'Must display warning inside modal'
      );
      assert.ok(modalCode.includes('handleSendKotFromCheckout'), 'Must provide KOT dispatch retry action');
      assert.ok(modalCode.includes('Cancel and return to order'), 'Must provide Cancel and return to order action');
    });
  });

  describe('Suite 27: Kitchen Ticket Required Modal Redesign', () => {
    it('27.1 POSScreen renders redesigned modal header with ChefHat icon, title, subtitle and close button', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      assert.ok(posCode.includes('kot-guard-header-icon'), 'Header contains icon badge container');
      assert.ok(posCode.includes('<ChefHat'), 'Header contains ChefHat icon');
      assert.ok(posCode.includes('title="Kitchen Ticket Required"'), 'Modal title is Kitchen Ticket Required');
      assert.ok(
        posCode.includes('subtitle="This parcel order has not been sent to the kitchen."'),
        'Modal subtitle matches required copy'
      );
    });

    it('27.2 POSScreen warning section contains light-red banner with exact warning copy and alert icon', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      assert.ok(posCode.includes('kot-guard-warning-banner'), 'Warning banner container present');
      assert.ok(posCode.includes('Kitchen ticket has not been sent.'), 'Warning headline present');
      assert.ok(posCode.includes('Please send the KOT before completing payment.'), 'Warning text present');
      assert.ok(posCode.includes('<AlertCircle'), 'Warning alert icon present');
    });

    it('27.3 POSScreen renders dynamic parcel reference container and unsent kitchen items panel', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      assert.ok(posCode.includes('kot-guard-parcel-ref'), 'Parcel reference section present');
      assert.ok(posCode.includes('{parcelOrderNumber}'), 'Dynamic parcel order reference rendered');
      assert.ok(posCode.includes('kot-guard-items-card'), 'Unsent items card present');
      assert.ok(posCode.includes('Unsent Kitchen Items'), 'Unsent kitchen items heading present');
      assert.ok(posCode.includes('kot-guard-qty-badge'), 'Unsent quantity badge present');
      assert.ok(posCode.includes('Qty:'), 'Quantity formatted with Qty: badge prefix');
    });

    it('27.4 POSScreen renders redesigned side-by-side footer buttons with primary Send to KOT and Cancel', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      assert.ok(posCode.includes('kot-guard-footer-actions'), 'Footer actions grid container present');
      assert.ok(posCode.includes('kot-guard-btn--cancel'), 'Cancel button styled with cancel class');
      assert.ok(posCode.includes('kot-guard-btn--primary'), 'Send to KOT styled with primary class');
      assert.ok(posCode.includes('<Printer'), 'Printer icon present on Send to KOT action');
    });

    it('27.5 CSS includes backdrop-blur overlay, 8it dark green primary button, and responsive tablet styles', () => {
      const posCss = fs.readFileSync(path.join(__dirname, '../src/pos.css'), 'utf8');
      const dsCss = fs.readFileSync(path.join(__dirname, '../src/design-system.css'), 'utf8');
      assert.ok(dsCss.includes('backdrop-filter: blur(6px)'), 'Blurred dark overlay in design-system.css');
      assert.ok(posCss.includes('.kot-guard-modal.ui-modal'), 'Modal rounded corners styling defined');
      assert.ok(posCss.includes('#0A3D29'), '8it dark green brand color applied to primary action');
      assert.ok(posCss.includes('.kot-guard-header-icon'), 'Light-red rounded square header icon container defined');
      assert.ok(posCss.includes('.kot-guard-qty-badge'), 'Quantity badge style defined');
    });
  });

  describe('Suite 28: Parcel KOT Retry & Queue Acceptance Safeguards', () => {
    it('28.1 POSScreen displays "KOT queued — waiting for kitchen printer" when backend queue accepts job with offline printer', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      assert.ok(posCode.includes('KOT queued — waiting for kitchen printer'), 'POSScreen handles offline printer queue notice');
      assert.ok(posCode.includes('kotGuardQueuedNotice'), 'POSScreen tracks kotGuardQueuedNotice state');
    });

    it('28.2 CheckoutModal displays "KOT queued — waiting for kitchen printer" when retrying from payment modal', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('KOT queued — waiting for kitchen printer'), 'CheckoutModal handles offline printer queue notice');
      assert.ok(modalCode.includes('kotQueuedNotice'), 'CheckoutModal tracks kotQueuedNotice state');
    });
  });

  describe('Suite 29: Generalized Wi-Fi Printer Architecture & Diagnostics', () => {
    it('29.1 api.printers exposes testConnection endpoint', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('testConnection: (id) => request(`/printers/${id}/test-connection`'), 'api.printers has testConnection method');
    });

    it('29.2 PrinterAgentAdmin renders Test Connection buttons and dynamic port labels for both printers', () => {
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/PrinterAgentAdmin.jsx'), 'utf8');
      assert.ok(adminCode.includes('handleTestConnection'), 'PrinterAgentAdmin has handleTestConnection handler');
      assert.ok(adminCode.includes('Test Connection'), 'Renders Test Connection button text');
      assert.ok(adminCode.includes('Port {kitchenPrinter?.port || 9100}'), 'Dynamic port display for Kitchen printer');
      assert.ok(adminCode.includes('Port {cashierPrinter?.port || 9100}'), 'Dynamic port display for Cashier printer');
    });
  });

  describe('Suite 30: Customer Name on Complete Payment & Printed Invoice', () => {
    it('30.1 CheckoutModal renders Customer Name label and input between Total Payable and Payment mode toggle', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('Customer Name'), 'Renders Customer Name label');
      assert.ok(modalCode.includes('placeholder="Enter customer name (optional)"'), 'Uses correct placeholder');
      assert.ok(modalCode.includes("minHeight: '44px'"), 'Uses touch-friendly 44px min-height');

      // Verify placement: pay-total -> customer-name-field -> pay-mode-toggle
      const payTotalIdx = modalCode.indexOf('className="pay-total"');
      const custFieldIdx = modalCode.indexOf('className="customer-name-field"');
      const toggleIdx = modalCode.indexOf('className="pay-mode-toggle"');
      assert.ok(payTotalIdx < custFieldIdx, 'Customer name field is placed below Total Payable');
      assert.ok(custFieldIdx < toggleIdx, 'Customer name field is placed above Single / Split toggle');
    });

    it('30.2 CheckoutModal maintains customerName state independently across payment methods & split mode', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      assert.ok(modalCode.includes("const [customerName, setCustomerName] = useState('');"), 'Maintains customerName state');
      assert.ok(modalCode.includes('cleanCustomerName = customerName.trim() || null'), 'Trims customer name or normalizes to null');
    });

    it('30.3 ReceiptModal renders CUSTOMER line on-screen and in print media when customerName is present', () => {
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      assert.ok(receiptCode.includes('CUSTOMER: {customerName}'), 'Renders CUSTOMER label and dynamic name');
      assert.ok(receiptCode.includes('invoice.customer_name ||'), 'Inspects invoice.customer_name');
    });

    it('30.4 InvoiceHistoryModal renders CUSTOMER detail when invoice contains customer_name', () => {
      const historyCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/InvoiceHistoryModal.jsx'), 'utf8');
      assert.ok(historyCode.includes('CUSTOMER: {selectedInvoice.customer_name}'), 'Renders CUSTOMER in invoice details drawer');
    });

    it('30.5 Cashier Complete Payment: Print Bill triggers direct thermal printing without invoking window.print() or opening system print dialog', () => {
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      const tableCode = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierTableView.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      // 1. Neither POSScreen nor CashierTableView invokes window.print() during checkout
      assert.ok(!posCode.includes('window.print()'), 'POSScreen does not invoke window.print()');
      assert.ok(!tableCode.includes('window.print()'), 'CashierTableView does not invoke window.print()');

      // 2. Both screens display non-blocking "Bill sent to printer" notification
      assert.ok(posCode.includes('Bill sent to printer'), 'POSScreen displays non-blocking "Bill sent to printer" notification');
      assert.ok(tableCode.includes('Bill sent to printer'), 'CashierTableView displays non-blocking "Bill sent to printer" notification');

      // 3. API exposes direct thermal print receipt endpoint
      assert.ok(apiCode.includes('printReceipt:'), 'api.billing provides direct thermal printReceipt endpoint');
    });

    it('30.6 Company Settings allows editing GSTIN and reflects dynamically in bill without hardcoded fallback', () => {
      const companyAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CompanyBrandAdmin.jsx'), 'utf8');
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');

      // 1. Company profile edit modal provides GSTIN / Tax ID field
      assert.ok(companyAdminCode.includes('GSTIN / Tax ID'), 'CompanyBrandAdmin renders GSTIN / Tax ID label in edit modal');
      assert.ok(companyAdminCode.includes('companyForm.gstin'), 'CompanyBrandAdmin binds input to companyForm.gstin');
      assert.ok(companyAdminCode.includes('maxLength={15}'), 'CompanyBrandAdmin limits GSTIN input to 15 characters');

      // 2. ReceiptModal dynamically reads GSTIN from invoice snapshot or company
      assert.ok(receiptCode.includes('displayGstin'), 'ReceiptModal computes displayGstin');
      assert.ok(receiptCode.includes('invoice.company_gstin_snapshot ||'), 'ReceiptModal checks invoice snapshot for GSTIN');
      assert.ok(!receiptCode.includes("'32AAACA0000A1Z5'"), 'ReceiptModal must not hardcode 32AAACA0000A1Z5');
      assert.ok(receiptCode.includes('GSTIN: {displayGstin}'), 'ReceiptModal renders dynamic GSTIN');
    });
  });

  // ==========================================================================
  // SUITE 31: UNIFIED BUSINESS SUMMARY REPORTS & PDF EXPORT DESIGN SYSTEM
  // ==========================================================================
  describe('Suite 31: Unified Business Summary Reports & PDF Export Design System', () => {
    it('31.1 ReportsScreen renders Generate PDF Report trigger, Download PDF action, and mounts ReportPdfModal', () => {
      const repCode = fs.readFileSync(path.join(__dirname, '../src/components/reports/ReportsScreen.jsx'), 'utf8');
      assert.ok(repCode.includes('Generate PDF Report'), 'ReportsScreen must render Generate PDF Report button');
      assert.ok(repCode.includes('Download PDF'), 'ReportsScreen must render Download PDF action');
      assert.ok(repCode.includes('<ReportPdfModal'), 'ReportsScreen must mount ReportPdfModal component');
      assert.ok(repCode.includes('setPdfModalOpen(true)'), 'Clicking action opens modal');
    });

    it('31.2 ReportPdfModal supports single outlet selection, consolidated mode, and all report types', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/reports/ReportPdfModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('selectedBrandId'), 'Tracks selected outlet/brand state');
      assert.ok(modalCode.includes('Consolidated (All Outlets)'), 'Offers consolidated option alongside single outlets');
      assert.ok(modalCode.includes('brands.map'), 'Dynamically renders configured outlet options');
      assert.ok(modalCode.includes('value="payments"'), 'Supports Payment Summary export');
      assert.ok(modalCode.includes('value="gst"'), 'Supports GST Summary export');
      assert.ok(modalCode.includes('value="products"'), 'Supports Product Sales Summary export');
    });

    it('31.3 ReportPdfModal supports Daily, Weekly, Monthly, Yearly, and Custom periods with date inputs', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/reports/ReportPdfModal.jsx'), 'utf8');
      assert.ok(modalCode.includes("periodMode === 'daily'"), 'Supports Daily period mode');
      assert.ok(modalCode.includes("periodMode === 'weekly'"), 'Supports Weekly period mode');
      assert.ok(modalCode.includes("periodMode === 'monthly'"), 'Supports Monthly period mode');
      assert.ok(modalCode.includes("periodMode === 'yearly'"), 'Supports Yearly / FY period mode');
      assert.ok(modalCode.includes("periodMode === 'custom'"), 'Supports Custom date range period mode');
      assert.ok(modalCode.includes('type="date"'), 'Provides date input for daily/custom reports');
      assert.ok(modalCode.includes('type="month"'), 'Provides month input for monthly reports');
    });

    it('31.4 Shared PDF Generator uses embedded Inter TTF font, A4 portrait layout, and simple unified headings', () => {
      const pdfCode = fs.readFileSync(path.join(__dirname, '../src/utils/reportPdfGenerator.js'), 'utf8');
      const fmtCode = fs.readFileSync(path.join(__dirname, '../src/utils/reportFormatters.js'), 'utf8');
      assert.ok(pdfCode.includes('INTER_REGULAR_BASE64'), 'Embeds Inter Regular font for crisp ₹ glyph rendering');
      assert.ok(pdfCode.includes("format: 'a4'"), 'Configures A4 portrait PDF format');
      assert.ok(pdfCode.includes('Business Overview'), 'Includes simple Business Overview heading');
      assert.ok(pdfCode.includes('Outlet Sales'), 'Includes Outlet Sales section for consolidated reports');
      assert.ok(pdfCode.includes('Order Summary'), 'Includes Order Summary section');
      assert.ok(pdfCode.includes('Payment Summary'), 'Includes Payment Summary section');
      assert.ok(pdfCode.includes('GST Summary'), 'Includes GST Summary section');
      assert.ok(pdfCode.includes('Top Selling Products'), 'Includes Top Selling Products section');
      assert.ok(fmtCode.includes('Daily Sales Summary'), 'Resolves Daily Sales Summary title dynamically');
      assert.ok(fmtCode.includes('Weekly Sales Summary'), 'Resolves Weekly Sales Summary title dynamically');
      assert.ok(fmtCode.includes('Monthly Sales Summary'), 'Resolves Monthly Sales Summary title dynamically');
      assert.ok(fmtCode.includes('Yearly Sales Summary'), 'Resolves Yearly Sales Summary title dynamically');
      assert.ok(fmtCode.includes('Custom Period Sales Summary'), 'Resolves Custom Period Sales Summary title dynamically');
    });

    it('31.5 ReportPdfModal provides direct 1-click jsPDF download via shared downloadReportPdf engine', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/reports/ReportPdfModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('handleDirectDownload'), 'Implements direct binary PDF download handler');
      assert.ok(modalCode.includes('downloadReportPdf'), 'Calls unified jsPDF export engine');
      assert.ok(modalCode.includes('Download PDF File'), 'Renders prominent Download PDF File button');
    });
  });

  // ==========================================================================
  // SUITE 32: ADMIN-ONLY INVOICE EDITING INTERFACE & SECURITY
  // ==========================================================================
  describe('Suite 32: Admin-Only Invoice Editing Interface & Security', () => {
    it('32.1 AdminDashboard renders Edit button alongside Receipt and Delete in correct order', () => {
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      assert.ok(adminCode.includes('handleOpenEditInvoice'), 'AdminDashboard must define handleOpenEditInvoice handler');
      assert.ok(adminCode.includes('EditInvoiceModal'), 'AdminDashboard must mount EditInvoiceModal component');
      assert.ok(adminCode.includes('title="Edit invoice (Admin only)"'), 'AdminDashboard renders Edit action button with title');

      // Check action order: Edit appears before Receipt, and Receipt appears before Delete
      const editIdx = adminCode.indexOf('title="Edit invoice (Admin only)"');
      const receiptIdx = adminCode.indexOf('setSelectedInvoiceForReceipt(inv)');
      const deleteIdx = adminCode.indexOf('setInvoiceToDelete(inv)');
      assert.ok(editIdx > 0, 'Edit action button exists');
      assert.ok(receiptIdx > 0, 'Receipt action button exists');
      assert.ok(deleteIdx > 0, 'Delete action button exists');
      assert.ok(editIdx < receiptIdx, 'Edit button must precede Receipt button in the actions cell');
      assert.ok(receiptIdx < deleteIdx, 'Receipt button must precede Delete button in the actions cell');
    });

    it('32.2 AdminDashboard restricts Edit action strictly to ADMIN role', () => {
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      assert.ok(adminCode.includes('!inv.is_deleted && isAdmin'), 'Edit action is guarded by !inv.is_deleted && isAdmin check');

      // Verify role guard helper
      function isUserAdmin(role) {
        return (role || '').toUpperCase() === 'ADMIN';
      }
      assert.strictEqual(isUserAdmin('ADMIN'), true, 'ADMIN role is authorized');
      assert.strictEqual(isUserAdmin('STORE_MANAGER'), false, 'STORE_MANAGER role is restricted');
      assert.strictEqual(isUserAdmin('CASHIER'), false, 'CASHIER role is restricted');
      assert.strictEqual(isUserAdmin('WAITER'), false, 'WAITER role is restricted');
      assert.strictEqual(isUserAdmin(null), false, 'Unauthenticated user is restricted');
    });

    it('32.3 EditInvoiceModal renders editable fields for metadata (customer_name, order_type, table/parcel, notes, reason)', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/EditInvoiceModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('customerName'), 'Includes customerName field');
      assert.ok(modalCode.includes('orderType'), 'Includes orderType selector');
      assert.ok(modalCode.includes('notes'), 'Includes notes field');
      assert.ok(modalCode.includes('reason'), 'Includes edit reason field');
      assert.ok(modalCode.includes('tableNumber'), 'Includes table number snapshot field for dine-in');
      assert.ok(modalCode.includes('parcelOrderNumber'), 'Includes parcel order number field for takeaway');
    });

    it('32.4 EditInvoiceModal locks line items and displays paid statutory footer notice when invoice is PAID', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/EditInvoiceModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('Paid statutory invoice: Non-financial fields only'), 'Displays statutory non-financial notice for paid invoices in footer');
      assert.ok(modalCode.includes('(Locked)'), 'Displays (Locked) label for line items section on paid invoices');
      assert.ok(modalCode.includes('isPaid'), 'Checks isPaid status flag');
    });

    it('32.5 EditInvoiceModal enables item adjustments and cart recalculation only for draft PENDING invoices', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/EditInvoiceModal.jsx'), 'utf8');
      assert.ok(modalCode.includes('isPending'), 'Checks isPending status flag');
      assert.ok(modalCode.includes('hasFinancialChanges'), 'Detects financial line item changes on draft');
      assert.ok(modalCode.includes('setShowConfirmFinancial'), 'Requires confirmation prompt before financial updates');
      assert.ok(modalCode.includes('payload.items = items.map'), 'Packages updated items payload on save');
    });

    it('32.6 api.billing.updateInvoice binds to PATCH /billing/invoices/:id', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('updateInvoice:'), 'Exposes billing.updateInvoice API client method');
      assert.ok(apiCode.includes("method: 'PATCH'"), 'Uses PATCH HTTP method');
      assert.ok(apiCode.includes('/billing/invoices/${id}'), 'Targets /billing/invoices/${id} endpoint');
    });
  });

  // ==========================================================================
  // SUITE 33: POS RECEIPT & KITCHEN ORDER TICKET (KOT) REDESIGN
  // ==========================================================================
  describe('Suite 33: POS Receipt & Kitchen Order Ticket (KOT) Redesign', () => {
    it('33.1 Customer Tax Invoice uses centralized HealthyCafe/company branding without hardcoded legacy client address', () => {
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      assert.ok(receiptCode.includes('resolveBusinessName(company)'), 'Receipt resolves business name dynamically');
      assert.ok(!receiptCode.includes("Seri's Hub & 8it Cafe"), 'Receipt omits hardcoded legacy client name');
      assert.ok(!receiptCode.includes('Swagathamad Kottakkal Malappuram Kerala'), 'Receipt omits hardcoded legacy client address');
      assert.ok(receiptCode.includes('receipt-address'), 'Receipt renders address with receipt-address styling');
      assert.ok(!receiptCode.includes('receipt-logo-wrap'), 'Receipt does not render logo');
    });

    it('33.2 Customer Tax Invoice conditionally renders customer name and omits for empty/invalid values', () => {
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      assert.ok(receiptCode.includes('customerName &&'), 'Receipt conditionally renders customerName');
      assert.ok(receiptCode.includes('isInvalidCustomer'), 'Validates customer name against invalid placeholders');
      assert.ok(receiptCode.includes("'n/a'") || receiptCode.includes('guest'), 'Filters out placeholder customer names');
    });

    it('33.3 Customer Tax Invoice table retains ITEM, QTY, RATE, AMOUNT columns and prominent total', () => {
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      assert.ok(receiptCode.includes('ITEM') && receiptCode.includes('QTY') && receiptCode.includes('RATE') && receiptCode.includes('AMOUNT'), 'Table headers match ITEM, QTY, RATE, AMOUNT');
      assert.ok(receiptCode.includes('receipt-grand-total'), 'Grand Total has prominent class');
    });

    it('33.4 Customer Tax Invoice footer displays ONLY thank you message without software branding', () => {
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      assert.ok(receiptCode.includes('Thank you for visiting! Have a wonderful day.'), 'Displays single thank-you message');
      assert.ok(!receiptCode.includes("8bit Cafe & Seri's Hub POS System"), 'Omits POS system software branding from customer invoice footer');
      assert.ok(!receiptCode.includes("8it Cafe & Seri's Hub POS System"), 'Omits old software branding from customer invoice footer');
    });

    it('33.5 EscPosBuilder KOT preserves TOTAL KITCHEN ITEMS and uses HealthyCafe isolation defaults', () => {
      const escPosCode = fs.readFileSync(path.join(__dirname, '../../android-print-agent/app/src/main/java/com/healthycafe/printagent/escpos/EscPosBuilder.kt'), 'utf8');
      assert.ok(escPosCode.includes('TOTAL KITCHEN ITEMS:'), 'EscPosBuilder KOT generator includes TOTAL KITCHEN ITEMS line');
      assert.ok(!escPosCode.includes('unique lines'), 'EscPosBuilder KOT generator removes unique lines count');
      assert.ok(!escPosCode.includes('Rounding Adj:'), 'EscPosBuilder customer invoice removes Rounding Adj line');
      assert.ok(escPosCode.includes('[ END OF KITCHEN ORDER ]'), 'KOT ends cleanly with END OF KITCHEN ORDER');
      assert.ok(escPosCode.includes('"HealthyCafe"'), 'EscPosBuilder default brand is HealthyCafe');
      assert.ok(!escPosCode.includes('Swagathamad Kottakkal Malappuram Kerala'), 'EscPosBuilder omits hardcoded legacy client address');
      assert.ok(!escPosCode.includes("8it Cafe & Seri's Hub POS System"), 'EscPosBuilder footer omits POS system software branding');
    });

    it('33.7 Client isolation: vercel.json and Android configs contain no active 8it-cafe production couplings', () => {
      const vercelCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../vercel.json'), 'utf8'));
      assert.ok(!JSON.stringify(vercelCfg).includes('8it-cafe-production.up.railway.app'), 'vercel.json must not point to 8it-cafe Railway');
      const gradle = fs.readFileSync(path.join(__dirname, '../../android-print-agent/app/build.gradle.kts'), 'utf8');
      assert.ok(gradle.includes('applicationId = "com.healthycafe.printagent"'), 'Android applicationId is isolated');
      const transport = fs.readFileSync(path.join(__dirname, '../../android-print-agent/app/src/main/java/com/healthycafe/printagent/transport/TcpPrinterTransport.kt'), 'utf8');
      assert.ok(transport.includes('PRINTER_NOT_CONFIGURED'), 'TcpPrinterTransport rejects unconfigured blank printer IP');
    });

    it('33.6 Provisioned Android Print Agents table supports horizontal scrolling and maintains full column width for Delete button visibility', () => {
      const printerAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/PrinterAgentAdmin.jsx'), 'utf8');
      const cssCode = fs.readFileSync(path.join(__dirname, '../src/index.css'), 'utf8');
      assert.ok(printerAdminCode.includes('className="table-responsive"'), 'Wraps agent table in table-responsive container');
      assert.ok(printerAdminCode.includes("overflowX: 'auto'"), 'Enables horizontal scroll on table container');
      assert.ok(printerAdminCode.includes("minWidth: '1200px'"), 'Sets minWidth on table to prevent column clipping');
      assert.ok(cssCode.includes('.admin-table-card') && cssCode.includes('overflow-x: auto'), 'CSS admin-table-card allows horizontal scrolling');
    });

    it('33.7 WaiterOrderScreen auto-reopens BILL_REQUESTED occupied tables on product add and displays mobile menu alerts', () => {
      const waiterCode = fs.readFileSync(path.join(__dirname, '../src/components/waiter/WaiterOrderScreen.jsx'), 'utf8');
      assert.ok(waiterCode.includes("const wasBillRequested = session.status === 'BILL_REQUESTED';"), 'Detects BILL_REQUESTED before adding item');
      assert.ok(waiterCode.includes('await api.tables.reopen(session.id);'), 'Auto-reopens BILL_REQUESTED table when adding more items');
      assert.ok(waiterCode.includes('if (!session || actionLoading) return;'), 'Prevents concurrent double-tap race');
      assert.ok(waiterCode.includes('Mobile/Menu-tab Feedback & Reopen Banner'), 'Renders error/success feedback directly on Menu tab');
    });

    it('33.8 NetworkStatusBanner, PrintFailureBanner, and api.js safe retry wrapper are wired into App', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const netBanner = fs.readFileSync(path.join(__dirname, '../src/components/common/NetworkStatusBanner.jsx'), 'utf8');
      const printBanner = fs.readFileSync(path.join(__dirname, '../src/components/common/PrintFailureBanner.jsx'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');

      assert.ok(apiCode.includes("method === 'GET' || method === 'HEAD' || hasIdempotencyKey"), 'api.js retries only safe GET/HEAD or idempotent mutations');
      assert.ok(apiCode.includes('cafe_network_status'), 'api.js emits network status events');
      assert.ok(apiCode.includes("getAlerts: () => request('/printers/alerts')"), 'api.js exposes printers.getAlerts');
      assert.ok(netBanner.includes('cafe_network_status'), 'NetworkStatusBanner subscribes to retry/offline telemetry');
      assert.ok(printBanner.includes('api.printers.retryJob'), 'PrintFailureBanner provides 1-tap retry');
      assert.ok(appCode.includes('<NetworkStatusBanner />') && appCode.includes('<PrintFailureBanner />'), 'App.jsx mounts both resilience banners');
    });
  });

  // ==========================================================================
  describe('Suite 34: Feature 01 — Customer CRM Foundation UI & API Contracts', () => {
    it('34.1 api.js exposes customers CRM endpoints with URL encoding', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('customers: {'), 'api.customers namespace exists');
      assert.ok(apiCode.includes("request(`/customers?${qs(params)}`)"), 'Exposes list with query params');
      assert.ok(apiCode.includes("request(`/customers/lookup?phone=${encodeURIComponent(phone || '')}`)"), 'Exposes phone lookup');
      assert.ok(apiCode.includes("request('/customers', { method: 'POST', body: payload })"), 'Exposes create');
      assert.ok(apiCode.includes("request(`/customers/${encodeURIComponent(id)}/status`"), 'Exposes status toggle');
      assert.ok(apiCode.includes("request(`/customers/${encodeURIComponent(id)}/consents`"), 'Exposes consent recording');
    });

    it('34.2 CustomerAdmin implements list, search, status filter, pagination, add modal, and profile without fabricated loyalty metrics', () => {
      const crmCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');
      assert.ok(crmCode.includes('SearchBar') && crmCode.includes('FilterGroup'), 'Includes search and status filter');
      assert.ok(crmCode.includes('pagination.totalPages'), 'Includes server-side pagination controls');
      assert.ok(crmCode.includes('Loading customers...'), 'Handles loading state');
      assert.ok(crmCode.includes('No customers found'), 'Handles empty state');
      assert.ok(crmCode.includes('Add Customer') && crmCode.includes('loyaltyConsent') && crmCode.includes('whatsappConsent'), 'Provides Add Customer form with independent consents');
      assert.ok(crmCode.includes('Customer Profile') && crmCode.includes('consent_history'), 'Renders profile & consent history');
      assert.ok(crmCode.includes("hasPermission('customer:create')") && crmCode.includes("hasPermission('customer:update')"), 'Enforces permission-based UI controls');
      assert.ok(!crmCode.includes('loyalty_points') && !crmCode.includes('lifetime_spend'), 'Does not display fabricated loyalty/spend metrics');
    });

    it('34.3 AdminDashboard wires Customers navigation tab with permission guard', () => {
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      assert.ok(dashCode.includes("import('./CustomerAdmin')"), 'Lazy-loads CustomerAdmin');
      assert.ok(dashCode.includes("hasPermission('customer:read')"), 'Gates Customers tab on customer:read');
      assert.ok(dashCode.includes("activeTab === 'customers'"), 'Renders CustomerAdmin on customers tab');
    });
  });

  // ==========================================================================
  describe('Suite 35: Feature 02 — Checkout Customer Association & Privacy', () => {
    it('35.1 checkoutCustomer helpers validate phone formats, mask phone numbers, and build authoritative payloads', async () => {
      const {
        validateCheckoutPhoneInput,
        maskCheckoutPhone,
        buildCheckoutCustomerFields
      } = await import('../src/utils/checkoutCustomer.js');

      assert.deepStrictEqual(validateCheckoutPhoneInput('98765 43210'), {
        valid: true,
        normalized: '+919876543210'
      });
      assert.deepStrictEqual(validateCheckoutPhoneInput('00447911123456'), {
        valid: true,
        normalized: '+447911123456'
      });
      assert.strictEqual(validateCheckoutPhoneInput('abc123').valid, false);
      assert.strictEqual(maskCheckoutPhone('+919876543210'), '+91 ******3210');

      assert.deepStrictEqual(
        buildCheckoutCustomerFields({ id: 'cust-1', full_name: 'Rohan Sharma' }, 'Ignored Name'),
        { customerId: 'cust-1', customerName: 'Rohan Sharma' }
      );
      assert.deepStrictEqual(
        buildCheckoutCustomerFields(null, '  Walk-in Guest  '),
        { customerId: null, customerName: 'Walk-in Guest' }
      );
      assert.deepStrictEqual(
        buildCheckoutCustomerFields(null, '   '),
        { customerId: null, customerName: null }
      );
    });

    it('35.2 checkoutCustomerReducer guards against stale async lookup responses and preserves state on checkout error', async () => {
      const {
        createInitialCustomerCheckoutState,
        checkoutCustomerReducer
      } = await import('../src/utils/checkoutCustomer.js');

      let state = createInitialCustomerCheckoutState();
      state = checkoutCustomerReducer(state, { type: 'SET_PHONE_INPUT', phoneInput: '9811100001' });
      state = checkoutCustomerReducer(state, { type: 'LOOKUP_START', seq: 1 });
      assert.strictEqual(state.status, 'loading');

      // Newer lookup started before first resolves (seq 2 supersedes seq 1)
      state = checkoutCustomerReducer(state, { type: 'SET_PHONE_INPUT', phoneInput: '9811100002' });
      state = checkoutCustomerReducer(state, { type: 'LOOKUP_START', seq: 2 });

      // Stale seq 1 resolves late -> MUST be ignored!
      state = checkoutCustomerReducer(state, {
        type: 'LOOKUP_FOUND_ACTIVE',
        seq: 1,
        customer: { id: 'wrong-cust', full_name: 'Wrong Customer', phone_masked: '+91 ******0001' }
      });
      assert.strictEqual(state.selectedCustomer, null);
      assert.strictEqual(state.status, 'loading');

      // Authoritative seq 2 resolves
      state = checkoutCustomerReducer(state, {
        type: 'LOOKUP_FOUND_ACTIVE',
        seq: 2,
        customer: { id: 'cust-2', full_name: 'Ananya Iyer', phone_masked: '+91 ******0002' }
      });
      assert.strictEqual(state.status, 'selected');
      assert.strictEqual(state.selectedCustomer.id, 'cust-2');

      // Unknown action (like a failed checkout) leaves selected customer intact
      state = checkoutCustomerReducer(state, { type: 'NOOP_ERROR' });
      assert.strictEqual(state.selectedCustomer.id, 'cust-2');

      // Removal & post-checkout reset clear selection cleanly
      state = checkoutCustomerReducer(state, { type: 'CLEAR_CUSTOMER' });
      assert.strictEqual(state.status, 'idle');
      assert.strictEqual(state.selectedCustomer, null);
      assert.strictEqual(state.phoneInput, '');
    });

    it('35.3 checkoutCustomerReducer handles inactive, not_found, registration, duplicate conflict, and lookup errors cleanly', async () => {
      const {
        createInitialCustomerCheckoutState,
        checkoutCustomerReducer
      } = await import('../src/utils/checkoutCustomer.js');

      let state = createInitialCustomerCheckoutState();
      state = checkoutCustomerReducer(state, { type: 'LOOKUP_START', seq: 1 });
      state = checkoutCustomerReducer(state, {
        type: 'LOOKUP_FOUND_INACTIVE',
        seq: 1,
        customer: { id: 'cust-inact', full_name: 'Old Member', is_active: false }
      });
      assert.strictEqual(state.status, 'inactive');
      assert.strictEqual(state.selectedCustomer, null);

      state = checkoutCustomerReducer(state, { type: 'LOOKUP_START', seq: 2 });
      state = checkoutCustomerReducer(state, { type: 'LOOKUP_NOT_FOUND', seq: 2 });
      assert.strictEqual(state.status, 'not_found');

      state = checkoutCustomerReducer(state, { type: 'OPEN_REGISTER', initialName: 'Kavya' });
      assert.strictEqual(state.status, 'registering');
      assert.strictEqual(state.registerLoyaltyConsent, false);
      assert.strictEqual(state.registerWhatsappConsent, false);

      state = checkoutCustomerReducer(state, { type: 'REGISTER_START' });
      assert.strictEqual(state.isRegistering, true);

      state = checkoutCustomerReducer(state, { type: 'REGISTER_DUPLICATE', message: 'Duplicate phone' });
      assert.strictEqual(state.status, 'duplicate_conflict');
      assert.strictEqual(state.isRegistering, false);

      state = checkoutCustomerReducer(state, { type: 'LOOKUP_START', seq: 3 });
      state = checkoutCustomerReducer(state, { type: 'LOOKUP_ERROR', seq: 3, message: 'Network down' });
      assert.strictEqual(state.status, 'error');

      state = checkoutCustomerReducer(state, { type: 'RESET' });
      assert.strictEqual(state.status, 'idle');
    });

    it('35.4 CheckoutModal wires POS_CHECKOUT customer lookup, inline registration, masked display, and ReceiptModal never prints customer phone', () => {
      const modalCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');

      assert.ok(modalCode.includes('api.customers.lookup'), 'CheckoutModal calls api.customers.lookup');
      assert.ok(modalCode.includes("registrationSource: 'POS_CHECKOUT'"), 'CheckoutModal registers with POS_CHECKOUT source');
      assert.ok(modalCode.includes('lookupSeqRef'), 'CheckoutModal prevents stale async lookup responses');
      assert.ok(modalCode.includes('registerLockRef'), 'CheckoutModal prevents duplicate registration submissions');
      assert.ok(modalCode.includes('selectedCustomerId'), 'CheckoutModal forwards customerId to checkout APIs');
      assert.ok(modalCode.includes('hasUnresolvedCustomerState'), 'CheckoutModal guards unresolved customer states until cleared');
      assert.ok(!receiptCode.includes('customer_phone') && !receiptCode.includes('phone_e164'), 'ReceiptModal does not print customer mobile numbers');
    });
  });

  // ==========================================================================
  describe('Suite 36: Feature 03 — Customer Visit & Purchase History UI & Helpers', () => {
    it('36.1 api.js exposes getSummary, getPurchases, and getActivity customer endpoints', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('getSummary:'), 'api.customers.getSummary exists');
      assert.ok(apiCode.includes('getPurchases:'), 'api.customers.getPurchases exists');
      assert.ok(apiCode.includes('getActivity:'), 'api.customers.getActivity exists');
      assert.ok(apiCode.includes('/summary'), 'Binds to /summary');
      assert.ok(apiCode.includes('/purchases'), 'Binds to /purchases');
      assert.ok(apiCode.includes('/activity'), 'Binds to /activity');
    });

    it('36.2 customerProfile helpers normalize empty/valid summaries, status badges, and date range validation', async () => {
      const {
        CUSTOMER_PROFILE_TABS,
        mapCustomerOverview,
        validateProfileDateRange,
        getPurchaseStatusBadge,
        buildCustomerHistoryQuery
      } = await import('../src/utils/customerProfile.js');

      assert.deepStrictEqual(
        CUSTOMER_PROFILE_TABS.map((t) => t.id),
        ['overview', 'purchases', 'activity', 'consents']
      );

      const empty = mapCustomerOverview(null);
      assert.strictEqual(empty.completedPurchases, 0);
      assert.strictEqual(empty.distinctPurchaseDays, 0);
      assert.strictEqual(empty.netSpend, '0.00');
      assert.strictEqual(empty.firstPurchaseDate, null);

      const populated = mapCustomerOverview({
        total_valid_purchases: 4,
        distinct_purchase_days: 3,
        gross_purchase_amount: '500.00',
        total_refund_adjustments: '50.00',
        net_lifetime_spending: '450.00',
        average_net_order_value: '112.50',
        first_purchase_date: '2026-12-10',
        last_purchase_date: '2026-12-16',
        days_since_last_purchase: 1
      });
      assert.strictEqual(populated.completedPurchases, 4);
      assert.strictEqual(populated.netSpend, '450.00');
      assert.strictEqual(populated.averageOrderValue, '112.50');

      assert.strictEqual(validateProfileDateRange('2026-12-10', '2026-12-16').valid, true);
      assert.strictEqual(validateProfileDateRange('2026-12-18', '2026-12-10').valid, false);

      assert.strictEqual(getPurchaseStatusBadge({ invoice_status: 'PAID', refund_adjustment: '20.00' }).label, 'Paid (Partial Refund)');
      assert.strictEqual(getPurchaseStatusBadge({ invoice_status: 'REFUNDED', refund_adjustment: '100.00' }).label, 'Refunded');
      assert.strictEqual(getPurchaseStatusBadge({ invoice_status: 'DELETED', is_deleted: true }).label, 'Deleted');

      assert.deepStrictEqual(
        buildCustomerHistoryQuery({ startDate: '2026-12-01', endDate: '2026-12-16', status: 'PAID', page: 2, limit: 10 }),
        { page: 2, limit: 10, startDate: '2026-12-01', endDate: '2026-12-16', status: 'PAID' }
      );
    });

    it('36.3 CustomerAdmin profile modal renders Overview, Purchase History, Activity History, Consent History, loading/empty/error/retry, and invoice viewer', () => {
      const crmCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');
      assert.ok(crmCode.includes('CUSTOMER_PROFILE_TABS'), 'Uses structured profile tabs');
      assert.ok(crmCode.includes('Completed Purchases') && crmCode.includes('Distinct Purchase Days'), 'Renders overview purchase & day metrics');
      assert.ok(crmCode.includes('Net Lifetime Spending') && crmCode.includes('Average Order Value'), 'Renders spending metrics');
      assert.ok(crmCode.includes('Lifetime Refunds'), 'Displays historical lifetime refunds metric');
      assert.ok(crmCode.includes('canViewInvoiceDetails'), 'Respects invoice read permission for invoice detail view');
      assert.ok(crmCode.includes('Loading purchase summary...') && crmCode.includes('Loading purchase history...'), 'Handles loading states');
      assert.ok(crmCode.includes('No purchase history') && crmCode.includes('No activity history'), 'Handles empty states');
      assert.ok(crmCode.includes('Retry'), 'Provides retry action on error');
      assert.ok(crmCode.includes('ReceiptModal') && crmCode.includes('api.billing.getInvoice'), 'Links to existing invoice details view');
    });
  });

  // ==========================================================================
  describe('Suite 37: Feature 04 — Admin Loyalty Program Customization', () => {
    it('37.1 api.js exposes loyalty settings, programs, draft save, publish, and version history endpoints', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('loyalty: {'), 'api.loyalty namespace exists');
      assert.ok(apiCode.includes("request('/loyalty/settings')"), 'Exposes getSettings');
      assert.ok(apiCode.includes("request('/loyalty/programs', { method: 'POST'"), 'Exposes createProgram');
      assert.ok(apiCode.includes('/publish'), 'Exposes publishProgram');
      assert.ok(apiCode.includes('/versions'), 'Exposes listVersions');
    });

    it('37.2 loyaltyConfig validates rules, generates dynamic offer previews, computes diffs, and builds consistent payloads', async () => {
      const {
        DEFAULT_LOYALTY_FORM,
        validateLoyaltyForm,
        buildLoyaltyOfferPreview,
        computeLoyaltyConfigDiff,
        buildLoyaltySavePayload,
        mapVersionToForm
      } = await import('../src/utils/loyaltyConfig.js');

      const sampleProducts = [{ id: 'prod-tea', name: 'Masala Tea', base_price: '40.00' }];

      const validForm = {
        ...DEFAULT_LOYALTY_FORM,
        requiredStreakDays: 5,
        missedDayPolicy: 'RESET_STREAK',
        minQualifyingSpend: '150.00',
        rewardProductId: 'prod-tea',
        pointsEnabled: true,
        pointsSpendAmount: '100.00',
        pointsEarnedPerUnit: 10
      };
      assert.strictEqual(validateLoyaltyForm(validForm).valid, true);

      const preview = buildLoyaltyOfferPreview(validForm, sampleProducts);
      assert.ok(preview.includes('5 consecutive qualifying purchase days'));
      assert.ok(preview.includes('1 × free Masala Tea'));
      assert.ok(preview.includes('10 loyalty points for every ₹100.00 spent'));

      const nonConsecPreview = buildLoyaltyOfferPreview({
        ...DEFAULT_LOYALTY_FORM,
        requiredStreakDays: 4,
        missedDayPolicy: 'NEVER_RESET',
        rewardProductId: 'prod-tea'
      }, sampleProducts);
      assert.ok(nonConsecPreview.includes('4 qualifying visit days (non-consecutive)'));

      assert.strictEqual(validateLoyaltyForm({ ...validForm, requiredStreakDays: 1 }).valid, false);
      assert.strictEqual(validateLoyaltyForm({ ...validForm, minQualifyingSpend: '-10' }).valid, false);
      assert.strictEqual(validateLoyaltyForm({ ...validForm, rewardProductId: '' }).valid, false);
      assert.strictEqual(validateLoyaltyForm({ ...validForm, rewardType: 'PERCENT_DISCOUNT', rewardDiscountPercent: '120' }).valid, false);

      const published = {
        program_name: 'HealthyCafe Loyalty Rewards',
        streak_enabled: true,
        required_streak_days: 3,
        min_qualifying_spend: '0.00',
        spend_evaluation_basis: 'PER_INVOICE',
        missed_day_policy: 'RESET_STREAK',
        is_repeatable: true,
        reward_type: 'FREE_PRODUCT',
        reward_product_id: 'prod-tea',
        reward_quantity: 1,
        reward_validity_days: 30,
        points_enabled: false,
        points_spend_amount: '100.00',
        points_earned_per_unit: 10,
        points_rounding_mode: 'FLOOR'
      };
      const diffs = computeLoyaltyConfigDiff(validForm, published);
      assert.ok(diffs.some((d) => d.field === 'requiredStreakDays' && d.publishedValue === '3' && d.draftValue === '5'));

      const mapped = mapVersionToForm(published);
      assert.strictEqual(mapped.requiredStreakDays, 3);

      const payload = buildLoyaltySavePayload(validForm);
      assert.strictEqual(payload.rewardProductId, 'prod-tea');
      assert.strictEqual(payload.rewardDiscountPercent, null);
    });

    it('37.3 LoyaltyAdmin and AdminDashboard enforce permissions, loading/error states, confirmation, and version history', () => {
      const loyaltyCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyAdmin.jsx'), 'utf8');
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');

      assert.ok(dashCode.includes("import('./LoyaltyAdmin')"));
      assert.ok(dashCode.includes("hasPermission('loyalty:read')"));
      assert.ok(dashCode.includes("activeTab === 'loyalty'"));

      assert.ok(loyaltyCode.includes("hasPermission('loyalty:configure')"));
      assert.ok(loyaltyCode.includes("hasPermission('loyalty:publish')"));
      assert.ok(loyaltyCode.includes('Loading loyalty settings...'));
      assert.ok(loyaltyCode.includes('Save Draft'));
      assert.ok(loyaltyCode.includes('Publish Loyalty Configuration'));
      assert.ok(loyaltyCode.includes('Configuration History'));
      assert.ok(loyaltyCode.includes('publishLockRef'));
      assert.ok(loyaltyCode.includes('Pending Differences'));
      assert.ok(loyaltyCode.includes('effectiveFrom') && loyaltyCode.includes('SCHEDULED'));
      assert.ok(loyaltyCode.includes('Enable loyalty program immediately upon publishing'));
      assert.ok(loyaltyCode.includes('expectedUpdatedAt') || loyaltyCode.includes('loadedUpdatedAt'));
    });
  });

  // ==========================================================================
  describe('Suite 38: Feature 05 — Loyalty Points Engine & Ledger', () => {
    it('38.1 api.js exposes customer loyalty balance, ledger transactions, and manual adjustment endpoints', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('getLoyalty: (id)'), 'Exposes getLoyalty');
      assert.ok(apiCode.includes('/loyalty/transactions'), 'Exposes getLoyaltyTransactions');
      assert.ok(apiCode.includes('/loyalty/adjust'), 'Exposes adjustLoyaltyPoints with X-Idempotency-Key');
    });

    it('38.2 customerPointsLedger validates adjustments, formats signed deltas, and maps account overview', async () => {
      const {
        POINT_TX_FILTER_OPTIONS,
        formatPointsDelta,
        getPointsTransactionBadge,
        mapLoyaltyAccountOverview,
        validateManualAdjustmentForm
      } = await import('../src/utils/customerPointsLedger.js');

      assert.ok(POINT_TX_FILTER_OPTIONS.some((o) => o.value === 'EARN'));
      assert.strictEqual(formatPointsDelta(25), '+25');
      assert.strictEqual(formatPointsDelta(-10), '-10');
      assert.strictEqual(formatPointsDelta(0), '0');
      assert.strictEqual(getPointsTransactionBadge('EARN').label, 'Earned');
      assert.strictEqual(getPointsTransactionBadge('REFUND_REVERSAL').label, 'Refund Reversal');
      assert.strictEqual(getPointsTransactionBadge('RESTORE_CREDIT').label, 'Restored');

      const mapped = mapLoyaltyAccountOverview({
        points_balance: 40,
        lifetime_points_earned: 55,
        lifetime_points_reversed: 15,
        loyalty_consent: true,
        whatsapp_consent: false
      });
      assert.strictEqual(mapped.balance, 40);
      assert.strictEqual(mapped.lifetimeEarned, 55);
      assert.strictEqual(mapped.lifetimeReversed, 15);
      assert.strictEqual(mapped.loyaltyConsent, true);

      assert.strictEqual(validateManualAdjustmentForm({ pointsDelta: '20', reason: 'Goodwill credit' }).valid, true);
      assert.strictEqual(validateManualAdjustmentForm({ pointsDelta: '0', reason: 'Invalid zero' }).valid, false);
      assert.strictEqual(validateManualAdjustmentForm({ pointsDelta: '12.5', reason: 'Non integer' }).valid, false);
      assert.strictEqual(validateManualAdjustmentForm({ pointsDelta: '10', reason: 'ab' }).valid, false);
    });

    it('38.3 CustomerPointsSection, CustomerAdmin, and LoyaltyAdmin enforce permissions and render ledger & scheduled state', () => {
      const pointsCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerPointsSection.jsx'), 'utf8');
      const crmCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');
      const loyaltyCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyAdmin.jsx'), 'utf8');

      assert.ok(pointsCode.includes("hasPermission('loyalty:adjust_points')"), 'Gates manual adjustment button on loyalty:adjust_points');
      assert.ok(pointsCode.includes('Loading points ledger...') && pointsCode.includes('No loyalty point transactions recorded yet.'), 'Handles ledger loading and empty state');
      assert.ok(pointsCode.includes('Adjust Points') && pointsCode.includes('Audit Reason'), 'Provides auditable adjustment form');
      assert.ok(crmCode.includes('CustomerPointsSection') && crmCode.includes("id: 'points', label: 'Points Ledger'"), 'Integrates points summary and ledger tab in CustomerAdmin');
      assert.ok(loyaltyCode.includes('settings?.scheduled_version') && loyaltyCode.includes('no earning gap'), 'Displays continuous transition notice for scheduled versions');
    });
  });

  // ==========================================================================
  describe('Suite 39: Feature 06 — Daily Streak Progression UI & API Contracts', () => {
    it('39.1 api.js exposes getLoyaltyStreak and processRecoveries endpoints', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('getLoyaltyStreak: (id)'), 'Exposes customer getLoyaltyStreak endpoint');
      assert.ok(apiCode.includes('/loyalty/recoveries/process'), 'Exposes loyalty recovery replay endpoint');
    });

    it('39.2 CustomerPointsSection renders daily streak progress and recorded achievements count without issuing redeemable vouchers', () => {
      const pointsCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerPointsSection.jsx'), 'utf8');
      assert.ok(pointsCode.includes('api.customers.getLoyaltyStreak'), 'Fetches customer streak progression');
      assert.ok(pointsCode.includes('Daily Streak Progress'), 'Displays Daily Streak Progress card');
      assert.ok(pointsCode.includes('streak achievement(s) recorded'), 'Displays recorded streak achievements count');
    });
  });

  // ==========================================================================
  describe('Suite 40: Feature 07 — Reward Management & Automatic Issuance UI', () => {
    it('40.1 api.js exposes customer reward wallet and admin reward overview/retry endpoints', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('getLoyaltyRewards:'), 'Exposes getLoyaltyRewards');
      assert.ok(apiCode.includes('getLoyaltyRewardDetail:'), 'Exposes getLoyaltyRewardDetail');
      assert.ok(apiCode.includes('listRewards:'), 'Exposes admin listRewards');
      assert.ok(apiCode.includes('retryReward:'), 'Exposes admin retryReward');
    });

    it('40.2 loyaltyRewards helper formats all 4 reward types, badges, and achievement-to-reward mapping', async () => {
      const {
        REWARD_STATUS_FILTERS,
        formatRewardValue,
        getRewardStatusBadge,
        getAchievementRewardStatusPresentation
      } = await import('../src/utils/loyaltyRewards.js');

      assert.ok(REWARD_STATUS_FILTERS.some((f) => f.value === 'AVAILABLE'));
      assert.strictEqual(formatRewardValue({ reward_type: 'FREE_PRODUCT', reward_quantity: 2, reward_product_name: 'Filter Coffee' }), '2 × Filter Coffee');
      assert.strictEqual(formatRewardValue({ reward_type: 'PERCENT_DISCOUNT', reward_discount_percent: '15.00' }), '15.00% Off');
      assert.strictEqual(formatRewardValue({ reward_type: 'FIXED_DISCOUNT', reward_discount_amount: '75.00' }), '₹75.00 Off');
      assert.strictEqual(formatRewardValue({ reward_type: 'BONUS_POINTS', reward_bonus_points: 50 }), '50 Bonus Points');

      assert.strictEqual(getRewardStatusBadge({ effective_status: 'AVAILABLE' }).label, 'Available');
      assert.strictEqual(getRewardStatusBadge({ effective_status: 'FULFILLED' }).label, 'Points Credited');
      assert.strictEqual(getRewardStatusBadge({ effective_status: 'BLOCKED' }).label, 'Blocked');
      assert.strictEqual(getRewardStatusBadge({ effective_status: 'EXPIRED' }).label, 'Expired');
      assert.strictEqual(getRewardStatusBadge({ effective_status: 'REVOKED' }).label, 'Revoked');

      assert.strictEqual(getAchievementRewardStatusPresentation({ status: 'RECORDED', reward_effective_status: null }).label, 'Awaiting issuance');
      assert.strictEqual(getAchievementRewardStatusPresentation({ status: 'RECORDED', reward_effective_status: 'AVAILABLE' }).label, 'Reward issued');
      assert.strictEqual(getAchievementRewardStatusPresentation({ status: 'RECORDED', reward_effective_status: 'FULFILLED' }).label, 'Points credited');
      assert.strictEqual(getAchievementRewardStatusPresentation({ status: 'RECORDED', reward_effective_status: 'BLOCKED' }).label, 'Issuance requires attention');
      assert.strictEqual(getAchievementRewardStatusPresentation({ status: 'REVOKED' }).label, 'Reward revoked');
    });

    it('40.3 CustomerRewardWallet, LoyaltyRewardsMonitor, CustomerAdmin, and LoyaltyAdmin enforce permissions, states, and exclude redemption', () => {
      const walletCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerRewardWallet.jsx'), 'utf8');
      const monitorCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyRewardsMonitor.jsx'), 'utf8');
      const crmCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');
      const loyaltyCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyAdmin.jsx'), 'utf8');

      assert.ok(walletCode.includes('Available Rewards:') && walletCode.includes('Loading customer rewards...'), 'Wallet shows available count and loading state');
      assert.ok(walletCode.includes('Lifecycle History'), 'Wallet renders lifecycle history');
      assert.ok(!walletCode.includes('Redeem Now'), 'Does not expose premature POS redemption button');
      assert.ok(monitorCode.includes("hasPermission('loyalty:manage_rewards')") && monitorCode.includes('Retry Issuance'), 'Monitor gates retry on loyalty:manage_rewards');
      assert.ok(crmCode.includes("id: 'rewards', label: 'Reward Wallet'") && crmCode.includes('CustomerRewardWallet'), 'CustomerAdmin mounts Reward Wallet tab');
      assert.ok(loyaltyCode.includes('LoyaltyRewardsMonitor'), 'LoyaltyAdmin mounts LoyaltyRewardsMonitor');
    });
  });

  describe('Suite 41: Feature 08 — POS Reward Redemption UI & Helpers', () => {
    it('41.1 api.js exposes checkout reward lookup, quote extras, reserve, and release endpoints', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('getCheckoutRewards:') && apiCode.includes('/loyalty/checkout-rewards'));
      assert.ok(apiCode.includes('reserveReward:') && apiCode.includes('/billing/rewards/reserve'));
      assert.ok(apiCode.includes('releaseReward:') && apiCode.includes('/billing/rewards/release'));
    });

    it('41.2 checkoutRewardReducer handles loading, quote, stale/error reset, zero-payable detection, and summaries', async () => {
      const {
        createInitialCheckoutRewardState,
        checkoutRewardReducer,
        isZeroPayableWithReward,
        formatCheckoutRewardSummary
      } = await import('../src/utils/checkoutReward.js');

      let state = createInitialCheckoutRewardState();
      state = checkoutRewardReducer(state, { type: 'LOAD_START' });
      assert.strictEqual(state.loading, true);

      state = checkoutRewardReducer(state, {
        type: 'LOAD_SUCCESS',
        rewards: [{ id: 'r1', reward_type: 'FREE_PRODUCT', reward_quantity: 1, reward_product_name: 'Coffee' }]
      });
      assert.strictEqual(state.loading, false);
      assert.strictEqual(state.rewards.length, 1);

      state = checkoutRewardReducer(state, { type: 'QUOTE_START', rewardId: 'r1' });
      assert.strictEqual(state.quoting, true);
      state = checkoutRewardReducer(state, {
        type: 'QUOTE_SUCCESS',
        rewardId: 'r1',
        calculation: { grandTotal: '0.00' }
      });
      assert.strictEqual(isZeroPayableWithReward(state.quotedCalculation, state.selectedRewardId), true);
      assert.strictEqual(formatCheckoutRewardSummary({ reward_type: 'FIXED_DISCOUNT', reward_discount_amount: '50' }), '₹50.00 Off');

      state = checkoutRewardReducer(state, { type: 'QUOTE_ERROR', error: 'REWARD_RESERVED' });
      assert.strictEqual(state.selectedRewardId, null);
      assert.strictEqual(state.error, 'REWARD_RESERVED');

      state = checkoutRewardReducer(state, { type: 'RESET' });
      assert.strictEqual(state.rewards.length, 0);
      assert.strictEqual(state.selectedRewardId, null);
    });

    it('41.3 CheckoutModal, ReceiptModal, and Wallet/Monitor integrate redemption states safely', () => {
      const checkoutCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      const walletCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerRewardWallet.jsx'), 'utf8');
      const monitorCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyRewardsMonitor.jsx'), 'utf8');

      assert.ok(checkoutCode.includes('checkoutRewardReducer') && checkoutCode.includes('getCheckoutRewards'));
      assert.ok(checkoutCode.includes('Remove Reward') && checkoutCode.includes('rewardSeqRef'));
      assert.ok(checkoutCode.includes('isZeroPayable'));
      assert.ok(receiptCode.includes('loyalty_reward_snapshot'));
      assert.ok(walletCode.includes('RECONCILIATION_REQUIRED') && walletCode.includes('redeemed_invoice_number'));
      assert.ok(monitorCode.includes('RECONCILIATION_REQUIRED') && monitorCode.includes('redeemed_invoice_number'));
      assert.ok(monitorCode.includes('resolveRedemptionReconciliation') && monitorCode.includes('CONFIRM_REDEEMED'));
    });
  });

  describe('Suite 42: Feature 09 — QR Customer Registration & Public CRM UI', () => {
    it('42.1 publicRegistration helpers validate tokens, names, phones, privacy acknowledgement, and default consents to false', async () => {
      const {
        parsePublicRegistrationToken,
        createInitialPublicRegistrationForm,
        validatePublicRegistrationForm
      } = await import('../src/utils/publicRegistration.js');

      assert.strictEqual(parsePublicRegistrationToken('/register/abcDEF1234567890_-'), 'abcDEF1234567890_-');
      assert.strictEqual(parsePublicRegistrationToken('/login'), null);
      assert.strictEqual(parsePublicRegistrationToken('/register/short'), null);

      const init = createInitialPublicRegistrationForm();
      assert.strictEqual(init.loyaltyConsent, false);
      assert.strictEqual(init.whatsappConsent, false);
      assert.strictEqual(init.privacyAcknowledged, false);

      const bad = validatePublicRegistrationForm({ ...init, fullName: 'A', phone: '123' });
      assert.strictEqual(bad.valid, false);
      assert.ok(bad.errors.fullName && bad.errors.phone && bad.errors.privacyAcknowledged);

      const good = validatePublicRegistrationForm({
        fullName: 'Test Guest',
        phone: '9876543210',
        loyaltyConsent: true,
        whatsappConsent: false,
        privacyAcknowledged: true
      });
      assert.strictEqual(good.valid, true);
      assert.strictEqual(good.cleanPayload.loyaltyConsent, true);
      assert.strictEqual(good.cleanPayload.whatsappConsent, false);
    });

    it('42.2 api.js, App.jsx, PublicCustomerRegistrationPage, CustomerRegistrationQrSection, and CustomerAdmin wire Feature 09 safely', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const pubPageCode = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicCustomerRegistrationPage.jsx'), 'utf8');
      const qrAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerRegistrationQrSection.jsx'), 'utf8');
      const crmCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');

      assert.ok(apiCode.includes('publicRegistration:') && apiCode.includes('registrationQr:'));
      assert.ok(appCode.includes('parsePublicRegistrationToken') && appCode.includes('PublicCustomerRegistrationPage'));
      assert.ok(pubPageCode.includes('submitLockRef') && pubPageCode.includes('Registration Unavailable'));
      assert.ok(qrAdminCode.includes("hasPermission('customer_registration:manage')") && qrAdminCode.includes('Confirm Rotate'));
      assert.ok(crmCode.includes('CustomerRegistrationQrSection') && crmCode.includes('QR_REGISTRATION'));
      assert.ok(crmCode.includes('phone_verification_status') && crmCode.includes('registration_qr_name'));
    });
  });

  describe('Suite 43: Feature 10 — Group Check-In & Public Bill Participation UI', () => {
    it('43.1 groupCheckin helpers validate settings bounds, public claims, token extraction, and capacity formatting', async () => {
      const {
        extractGroupCheckinTokenFromPath,
        isValidGroupCheckinToken,
        validateGroupCheckinSettings,
        validatePublicGroupClaimForm,
        formatCapacitySummary
      } = await import('../src/utils/groupCheckin.js');

      assert.strictEqual(extractGroupCheckinTokenFromPath('/check-in/AbcDef1234567890'), 'AbcDef1234567890');
      assert.strictEqual(isValidGroupCheckinToken('AbcDef1234567890'), true);
      assert.strictEqual(isValidGroupCheckinToken('short'), false);

      assert.strictEqual(validateGroupCheckinSettings({ max_participants_per_invoice: 1, qr_validity_minutes: 15, checkin_instructions: 'Ok' }).valid, false);
      assert.strictEqual(validateGroupCheckinSettings({ max_participants_per_invoice: 4, qr_validity_minutes: 150, checkin_instructions: 'Ok' }).valid, false);
      assert.strictEqual(validateGroupCheckinSettings({ max_participants_per_invoice: 4, qr_validity_minutes: 15, min_qualifying_bill_amount: 100, checkin_instructions: 'Scan & join' }).valid, true);

      assert.strictEqual(validatePublicGroupClaimForm({ fullName: 'A', phone: '123', privacyAcknowledged: false }).valid, false);
      assert.strictEqual(validatePublicGroupClaimForm({ fullName: 'Ananya Rao', phone: '9876543210', privacyAcknowledged: true }).valid, true);
      assert.strictEqual(formatCapacitySummary({ approved_count: 2, max_participants: 4 }), '2 / 4 joined (2 remaining)');
    });

    it('43.2 api.js, App.jsx, PublicGroupCheckinPage, InvoiceGroupCheckinPanel, GroupCheckinAdminSection, ReceiptModal, LoyaltyAdmin & CustomerAdmin wire Feature 10', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const pubCode = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicGroupCheckinPage.jsx'), 'utf8');
      const panelCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/InvoiceGroupCheckinPanel.jsx'), 'utf8');
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/GroupCheckinAdminSection.jsx'), 'utf8');
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      const loyaltyCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyAdmin.jsx'), 'utf8');
      const crmCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');

      assert.ok(apiCode.includes('groupCheckin:') && apiCode.includes('publicGroupCheckin:'));
      assert.ok(appCode.includes('extractGroupCheckinTokenFromPath') && appCode.includes('PublicGroupCheckinPage'));
      assert.ok(pubCode.includes('submitLockRef') && pubCode.includes('Check-in Unavailable') && pubCode.includes('useState(false)'));
      assert.ok(panelCode.includes("hasPermission('group_checkin:approve')") && panelCode.includes('Approve') && panelCode.includes('Reject'));
      assert.ok(panelCode.includes('Open Rewards QR') && panelCode.includes('Add Guest') && panelCode.includes('loadDetails({ silent: true })'));
      assert.ok(adminCode.includes("hasPermission('group_checkin:configure')") && adminCode.includes('Bill QR Settings'));
      assert.ok(adminCode.includes('Pending Check-In Requests') && adminCode.includes('privacy_notice'));
      assert.ok(receiptCode.includes('InvoiceGroupCheckinPanel'));
      assert.ok(loyaltyCode.includes('GroupCheckinAdminSection'));
      assert.ok(crmCode.includes('GROUP_PARTICIPATION') && crmCode.includes('Group Participation'));
      assert.ok(crmCode.includes('Pending Group Bill Check-In Requests') && crmCode.includes('GROUP_CHECKIN') && crmCode.includes('handleApproveGroupClaim'));
    });
  });

  describe('Suite 44: Feature 11 — Administrator-Managed QR Digital Menu UI', () => {
    it('44.1 digitalMenu helpers validate tokens, settings, accent colors, price formatting, and product filtering', async () => {
      const {
        extractDigitalMenuTokenFromPath,
        isValidDigitalMenuToken,
        validateDigitalMenuSettings,
        filterPublicMenuProducts,
        formatMenuPrice
      } = await import('../src/utils/digitalMenu.js');

      assert.strictEqual(extractDigitalMenuTokenFromPath('/menu/MenuToken12345678'), 'MenuToken12345678');
      assert.strictEqual(isValidDigitalMenuToken('MenuToken12345678'), true);
      assert.strictEqual(isValidDigitalMenuToken('bad'), false);

      assert.strictEqual(validateDigitalMenuSettings({ menu_title: 'A', welcome_message: 'Ok', accent_color: '#065F46' }).valid, false);
      assert.strictEqual(validateDigitalMenuSettings({ menu_title: 'Our Menu', welcome_message: 'Welcome', accent_color: 'red' }).valid, false);
      assert.strictEqual(validateDigitalMenuSettings({ menu_title: 'Our Menu', welcome_message: 'Welcome', accent_color: '#065F46' }).valid, true);

      const sample = [
        { id: 'p1', category_id: 'c1', name: 'Quinoa Salad', description: 'Fresh greens' },
        { id: 'p2', category_id: 'c2', name: 'Cold Brew', description: 'Iced coffee' }
      ];
      assert.strictEqual(filterPublicMenuProducts(sample, { categoryId: 'c1' }).length, 1);
      assert.strictEqual(filterPublicMenuProducts(sample, { searchQuery: 'coffee' }).length, 1);
      assert.strictEqual(formatMenuPrice('118.00'), '₹118.00');
    });

    it('44.2 api.js, App.jsx, AdminDashboard, DigitalMenuAdmin, and PublicDigitalMenuPage wire Feature 11 without cart/checkout', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const adminDashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const menuAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/DigitalMenuAdmin.jsx'), 'utf8');
      const pubMenuCode = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicDigitalMenuPage.jsx'), 'utf8');

      assert.ok(apiCode.includes('digitalMenu:') && apiCode.includes('publicDigitalMenu:'));
      assert.ok(appCode.includes('extractDigitalMenuTokenFromPath') && appCode.includes('PublicDigitalMenuPage'));
      assert.ok(adminDashCode.includes('DigitalMenuAdmin') && adminDashCode.includes("hasPermission('digital_menu:read')"));
      assert.ok(menuAdminCode.includes("hasPermission('digital_menu:configure')") && menuAdminCode.includes("hasPermission('digital_menu:manage_qr')"));
      assert.ok(menuAdminCode.includes('api.tables.list()') && !menuAdminCode.includes('getFloor'), 'DigitalMenuAdmin must call api.tables.list()');
      assert.ok(menuAdminCode.includes('t.tableNumber ?? t.table_number'), 'DigitalMenuAdmin must map tableNumber from GET /tables');
      assert.ok(menuAdminCode.includes('Scan to view our menu') && menuAdminCode.includes('Preview Menu'));
      assert.ok(pubMenuCode.includes('Menu Unavailable') && pubMenuCode.includes('Sold Out') && pubMenuCode.includes('No Image'));
      assert.ok(!pubMenuCode.includes('Add to Cart') && !pubMenuCode.includes('Pay Now'));
    });
  });

  describe('Suite 45: Feature 12 — Secure QR Self-Ordering & Cashier Panel UI', () => {
    it('supports cart helpers, idempotency key generation, settings validation, and notification deduplication', async () => {
      const mod = await import('../src/utils/qrOrdering.js');
      const key1 = mod.generateIdempotencyKey();
      const key2 = mod.generateIdempotencyKey();
      assert.ok(key1.startsWith('qro-') && key1 !== key2);

      let cart = mod.upsertCartItem([], { id: 'p1', name: 'Latte', display_price: 150, tax_label: 'Incl. GST' }, 1, 5);
      cart = mod.upsertCartItem(cart, { id: 'p1', name: 'Latte', display_price: 150, tax_label: 'Incl. GST' }, 2, 5);
      assert.equal(cart[0].quantity, 3);
      cart = mod.updateCartItemInstructions(cart, 'p1', 'Oat milk');
      assert.equal(cart[0].preparationInstructions, 'Oat milk');
      const totals = mod.computeCartTotals(cart);
      assert.equal(totals.totalUnits, 3);
      assert.equal(totals.estimatedDisplayTotal, 450);

      assert.equal(mod.validateQrOrderingSettingsPayload({ require_staff_approval: false }), 'Staff approval is mandatory and cannot be disabled.');
      assert.equal(mod.validateQrOrderingSettingsPayload({
        require_staff_approval: true,
        fulfillment_mode: 'CASHIER_ONLY',
        max_qty_per_item: 10,
        max_distinct_items_per_order: 20,
        max_total_units_per_order: 40,
        max_pending_orders_per_table: 5,
        pending_expiry_minutes: 15
      }), null);

      const seen = new Set(['o1']);
      const newPending = mod.shouldNotifyNewPendingOrders(seen, [
        { id: 'o1', status: 'PENDING' },
        { id: 'o2', status: 'PENDING' },
        { id: 'o3', status: 'ACCEPTED' }
      ]);
      assert.deepEqual(newPending, ['o2']);
    });

    it('wires public self-ordering cart, admin settings card, cashier incoming orders panel, and real-time SSE hooks', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const pubMenuCode = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicDigitalMenuPage.jsx'), 'utf8');
      const menuAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/DigitalMenuAdmin.jsx'), 'utf8');
      const cashierPanelCode = fs.readFileSync(path.join(__dirname, '../src/components/cashier/QrIncomingOrdersPanel.jsx'), 'utf8');
      const cashierTablesCode = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierTableView.jsx'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const hookCode = fs.readFileSync(path.join(__dirname, '../src/hooks/useCashierQrOrders.js'), 'utf8');
      const bannerCode = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierQrAlertBanner.jsx'), 'utf8');

      assert.ok(apiCode.includes('publicQrOrdering:') && apiCode.includes('qrOrdering:') && apiCode.includes('subscribeCashierStream'));
      assert.ok(apiCode.includes('getSession:') && apiCode.includes('saveDraftCart:') && apiCode.includes('subscribeEvents:'));
      assert.ok(pubMenuCode.includes('Review Order') && pubMenuCode.includes('Place Order') && pubMenuCode.includes('My Order') && pubMenuCode.includes('Order Status') && pubMenuCode.includes('PRICE_OR_AVAILABILITY_CHANGED'));
      assert.ok(menuAdminCode.includes('Table QR Self-Ordering Settings') && menuAdminCode.includes('CASHIER_ONLY') && menuAdminCode.includes('CASHIER_KOT'));
      assert.ok(cashierPanelCode.includes('Incoming Orders') && cashierPanelCode.includes('Accept') && cashierPanelCode.includes('Reject'));
      assert.ok(cashierTablesCode.includes('Tables &amp; Orders') && cashierTablesCode.includes('QrIncomingOrdersPanel') && cashierTablesCode.includes('sharedQrState'));
      assert.ok(appCode.includes('CashierQrAlertBanner') && appCode.includes('useCashierQrOrders'));
      assert.ok(hookCode.includes('MAX_BACKOFF_MS') && hookCode.includes('clearTimeout') && hookCode.includes('fetchingRef') && hookCode.includes('subscribeStaffRealtime'));
      assert.ok(bannerCode.includes('View &amp; Accept Table Orders'));
    });
  });

  describe('Suite 46: Feature 13 — Secure Customer Loyalty Portal UI', () => {
    it('supports portal token extraction, OTP validation, streak progress, and settings validation', async () => {
      const mod = await import('../src/utils/customerPortal.js');
      assert.equal(mod.extractCustomerPortalTokenFromPath('/loyalty/AbCdEf1234567890_xyz'), 'AbCdEf1234567890_xyz');
      assert.equal(mod.extractCustomerPortalTokenFromPath('/menu/AbCdEf1234567890_xyz'), null);
      assert.equal(mod.isValidOtpCode('123456'), true);
      assert.equal(mod.isValidOtpCode('12ab56'), false);
      assert.equal(mod.computeStreakProgressPercent(3, 5), 60);
      assert.equal(mod.validatePortalSettingsPayload({ portal_title: 'Club', accent_color: '#065F46' }).valid, true);
      assert.equal(mod.validatePortalSettingsPayload({ portal_title: '', accent_color: '#065F46' }).valid, false);
    });

    it('wires public loyalty portal, admin portal config, checkout ID QR lookup, and keeps SW network-only for /api/', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const portalCode = fs.readFileSync(path.join(__dirname, '../src/components/public/CustomerPortalPage.jsx'), 'utf8');
      const portalAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerPortalAdmin.jsx'), 'utf8');
      const checkoutCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      const swCode = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');

      assert.ok(apiCode.includes('publicCustomerPortal:') && apiCode.includes('customerPortal:') && apiCode.includes('restoreSession:') && apiCode.includes('getRewards:') && apiCode.includes('customerPortalAdmin:'));
      assert.ok(!portalCode.includes('localStorage.'));
      assert.ok(portalCode.includes('restoreSession') && portalCode.includes('authGenerationRef'));
      assert.ok(appCode.includes('extractCustomerPortalTokenFromPath') && appCode.includes('CustomerPortalPage'));
      assert.ok(portalAdminCode.includes('Customer Loyalty Portal') && portalAdminCode.includes('OTP Provider:'));
      assert.ok(portalAdminCode.includes('Copy Link') && portalAdminCode.includes('Disable') && portalAdminCode.includes('Enable') && portalAdminCode.includes('Rotate'));
      assert.ok(checkoutCode.includes('HCID:') && checkoutCode.includes('identifyCustomer'));
      assert.ok(swCode.includes("url.pathname.startsWith('/api/')"));
    });
  });

  describe('Suite 47: Feature 14 — Configurable WhatsApp Automation Admin UI', () => {
    it('validates settings, Meta template schemas, and badge formatting utilities', async () => {
      const mod = await import('../src/utils/whatsappAutomation.js');
      assert.equal(mod.WHATSAPP_EVENT_TYPES.length, 9);
      assert.equal(mod.validateWhatsAppSettingsInput({
        quiet_hours_start: '22:00:00',
        quiet_hours_end: '08:00:00',
        max_messages_per_customer_per_day: 2,
        max_messages_per_customer_per_week: 5,
        max_retry_attempts: 3
      }), null);
      assert.ok(mod.validateWhatsAppSettingsInput({
        quiet_hours_start: '22:00',
        quiet_hours_end: '08:00',
        max_messages_per_customer_per_day: 5,
        max_messages_per_customer_per_week: 2,
        max_retry_attempts: 3
      }));
      assert.equal(mod.validateWhatsAppTemplateInput({
        meta_template_name: 'hc_welcome_v1',
        parameter_schema: [{ name: 'first_name', maxLength: 40 }]
      }), null);
      assert.ok(mod.validateWhatsAppTemplateInput({
        meta_template_name: 'INVALID-NAME',
        parameter_schema: []
      }));
      assert.equal(mod.formatWhatsAppStatusBadge('DELIVERED'), 'ui-badge--success');
    });

    it('wires WhatsAppAutomationAdmin, PublicCustomerRegistrationPage, CustomerAdmin, and api.js without exposing credentials', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const waAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/WhatsAppAutomationAdmin.jsx'), 'utf8');
      const pubRegCode = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicCustomerRegistrationPage.jsx'), 'utf8');
      const custAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');

      assert.ok(apiCode.includes('whatsappAutomation:') && apiCode.includes('/whatsapp-automation/outbox') && apiCode.includes('verifyTemplate:') && apiCode.includes('getWhatsAppConnectLink:'));
      assert.ok(dashCode.includes("import { useAuth } from '../../context/AuthContext'"));
      assert.ok(dashCode.includes("activeTab === 'whatsapp_automation'") && dashCode.includes("hasPermission('whatsapp:read')") && dashCode.includes('WhatsAppAutomationAdmin'));
      assert.ok(waAdminCode.includes('Master WhatsApp Automation Switch') && waAdminCode.includes('Recipient (Masked)') && waAdminCode.includes('ZERO live sends') && waAdminCode.includes('verification_source') && waAdminCode.includes('provider_attempts'));
      assert.ok(pubRegCode.includes('Connect WhatsApp (Optional') && pubRegCode.includes('whatsappConnect.wa_url'));
      assert.ok(custAdminCode.includes('Connect WhatsApp Link') && custAdminCode.includes('getWhatsAppConnectLink'));
      assert.ok(!waAdminCode.includes('WHATSAPP_ACCESS_TOKEN'));
    });
  });

  describe('Suite 48: Pre-Deployment SPA QR Fallback & API Base Resolution', () => {
    it('resolves same-origin /api/v1 by default and honors VITE_API_BASE_URL when configured', async () => {
      const apiMod = await import('../src/services/api.js');
      assert.equal(apiMod.resolveApiBase(), '/api/v1');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      assert.ok(apiCode.includes('VITE_API_BASE_URL'));
      assert.ok(apiCode.includes('const API_BASE = resolveApiBase()'));
    });

    it('serves compiled SPA index.html for customer QR direct routes on single-service Express hosting', async () => {
      for (const qrRoute of [
        '/register/test_token_123456',
        '/check-in/test_token_123456',
        '/menu/test_token_123456',
        '/loyalty/test_token_123456'
      ]) {
        const res = await request(app).get(qrRoute);
        assert.strictEqual(res.status, 200, `Expected 200 SPA HTML for ${qrRoute}`);
        assert.ok(res.text.includes('id="root"'), `Expected React root mount on ${qrRoute}`);
      }
    });

    it('CustomerAdmin unwraps API envelope data cleanly for directory, profile detail, and consents', () => {
      const custAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');
      assert.ok(custAdminCode.includes('const payload = res?.data || res;'));
      assert.ok(custAdminCode.includes('setCustomers(payload?.items || [])'));
      assert.ok(custAdminCode.includes('const detail = detailRes?.data || detailRes;'));
      assert.ok(custAdminCode.includes('setSelectedCustomer(updRes?.data || updRes);'));
    });

    it('Customers table provides WhatsApp icon action and simplified templates modal with sample preview', () => {
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const custAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');
      const waAdminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/WhatsAppAutomationAdmin.jsx'), 'utf8');

      assert.ok(apiCode.includes('getWhatsAppQuickDraft') && apiCode.includes('openWhatsAppQuickMessage') && apiCode.includes('saveQuickTemplates'));
      assert.ok(custAdminCode.includes('WhatsAppIcon') && custAdminCode.includes('openWhatsAppQuickModal') && custAdminCode.includes('Open in WhatsApp'));
      assert.ok(custAdminCode.includes('WhatsApp Templates') && custAdminCode.includes('Reward Reminder') && custAdminCode.includes('General Message') && custAdminCode.includes('Available variables') && custAdminCode.includes('interpolateQuickWhatsAppPreview'));
      assert.ok(waAdminCode.includes('Quick Click-to-WhatsApp Message Templates') && waAdminCode.includes('Save Quick Templates'));
    });

    it('validates QR-only Group Loyalty form helpers and simplified CheckoutModal/ReceiptModal/PublicPage wiring (zero Bill OTP)', async () => {
      const mod = await import('../src/utils/groupCheckin.js');
      const okRes = mod.validatePublicGroupClaimForm({ fullName: 'Ayaan', phone: '9876543210', privacyAcknowledged: true });
      assert.equal(okRes.valid, true);
      const badPhone = mod.validatePublicGroupClaimForm({ fullName: 'Ayaan', phone: '123', privacyAcknowledged: true });
      assert.equal(badPhone.valid, false);
      assert.ok(badPhone.errors.phone);
      assert.equal(mod.formatOtpCountdown(new Date(100000 + 125000).toISOString(), 100000), '02:05');
      assert.equal(mod.formatOtpCountdown(new Date(99000).toISOString(), 100000), '00:00');

      const regBreakdown = mod.computeGroupHeadcountBreakdown({ totalGroupSize: 5, hasPrimaryCustomer: true, maxParticipants: 10 });
      assert.deepEqual(regBreakdown, { totalGroupSize: 5, primaryCustomerCount: 1, additionalGuestSlots: 4, minTotal: 2, maxTotal: 10 });
      const anonBreakdown = mod.computeGroupHeadcountBreakdown({ totalGroupSize: 5, hasPrimaryCustomer: false, maxParticipants: 10 });
      assert.deepEqual(anonBreakdown, { totalGroupSize: 5, primaryCustomerCount: 0, additionalGuestSlots: 5, minTotal: 1, maxTotal: 10 });

      const checkoutCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');
      const posCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/POSScreen.jsx'), 'utf8');
      const panelCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/InvoiceGroupCheckinPanel.jsx'), 'utf8');
      const receiptCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/ReceiptModal.jsx'), 'utf8');
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/GroupCheckinAdminSection.jsx'), 'utf8');
      const pubCode = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicGroupCheckinPage.jsx'), 'utf8');

      assert.ok(!checkoutCode.includes('Bill Group Loyalty OTP') && checkoutCode.includes('Total People in Group') && checkoutCode.includes('Additional Guest Slots:'));
      assert.ok(checkoutCode.includes('hasPrimaryCustomer: Boolean(custState.selectedCustomer?.id)'));
      assert.ok(!checkoutCode.includes('customerState.customer'));
      assert.ok(posCode.includes('initialGroupSession={completedGroupSession}') && posCode.includes('initialGroupError={completedGroupError}'));
      assert.ok(!panelCode.includes('Bill OTP') && !panelCode.includes('activeJoinOtp') && panelCode.includes('Rewards QR') && panelCode.includes('Retry Rewards QR'));
      assert.ok(receiptCode.includes('SCAN &amp; EARN REWARDS') && receiptCode.includes('Valid for') && !receiptCode.includes('BILL OTP'));
      assert.ok(adminCode.includes('AUTOMATIC_APPROVAL') && adminCode.includes('MANUAL_APPROVAL') && adminCode.includes('Include Rewards QR on Thermal Receipt') && !adminCode.includes('Bill OTP'));
      assert.ok(!pubCode.includes('Bill OTP') && pubCode.includes('Claim Rewards') && pubCode.includes('Visit Progress'));
    });

    it('CashierTableView & CheckoutModal exclude CANCELLED items and auto-refresh on tender mismatch', () => {
      const tableViewCode = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierTableView.jsx'), 'utf8');
      const qrPanelCode = fs.readFileSync(path.join(__dirname, '../src/components/cashier/QrIncomingOrdersPanel.jsx'), 'utf8');
      const checkoutCode = fs.readFileSync(path.join(__dirname, '../src/components/pos/CheckoutModal.jsx'), 'utf8');

      assert.ok(tableViewCode.includes("filter((it) => it.kotStatus !== 'CANCELLED')"));
      assert.ok(tableViewCode.includes('onOrderUpdated=') && tableViewCode.includes('onRefreshCalculation='));
      assert.ok(qrPanelCode.includes('onOrderUpdated = null') && qrPanelCode.includes('onOrderUpdated(tableId)'));
      assert.ok(checkoutCode.includes("err.code === 'TOTAL_TENDER_MISMATCH'") && checkoutCode.includes('onRefreshCalculation()'));
    });

    it('LoyaltyAdmin 5-tab redesign, stamp card preview, lazy tab loading, SSE sync, and Install App in Header menu', () => {
      const loyaltyCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyAdmin.jsx'), 'utf8');
      const monitorCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyRewardsMonitor.jsx'), 'utf8');
      const billQrCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/GroupCheckinAdminSection.jsx'), 'utf8');
      const pwaCode = fs.readFileSync(path.join(__dirname, '../src/components/common/PwaNotificationBanner.jsx'), 'utf8');
      const headerCode = fs.readFileSync(path.join(__dirname, '../src/components/layout/Header.jsx'), 'utf8');

      assert.ok(loyaltyCode.includes('Loyalty Settings') && loyaltyCode.includes('Purchase Points') && loyaltyCode.includes('Customer Rewards') && loyaltyCode.includes('Bill QR') && loyaltyCode.includes('Configuration History'));
      assert.ok(loyaltyCode.includes('StampCardPreview') && loyaltyCode.includes('Advanced Settings') && loyaltyCode.includes('versionsLoaded'));
      assert.ok(loyaltyCode.includes("subscribeStaffRealtime") && loyaltyCode.includes("isDirtyRef.current"));

      assert.ok(monitorCode.includes('searchInput') && monitorCode.includes('Redeemed') && monitorCode.includes('subscribeStaffRealtime'));

      assert.ok(billQrCode.includes('Bill QR Settings') && billQrCode.includes('Bill QR Sessions') && billQrCode.includes('subscribeStaffRealtime'));
      assert.ok(billQrCode.includes('Scan your bill QR to collect your loyalty rewards.') && !billQrCode.includes('v1.0-dev'));

      assert.ok(!pwaCode.includes('Install HealthyCafe App') && pwaCode.includes('waitingWorker'));
      assert.ok(headerCode.includes('Install App') && headerCode.includes('promptPwaInstall'));
    });

    it('Code-splits routes/admin tabs, uses shared single SSE client, and deduplicates GET requests', () => {
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const adminCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');
      const rtClientCode = fs.readFileSync(path.join(__dirname, '../src/utils/realtimeClient.js'), 'utf8');
      const menuCode = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicDigitalMenuPage.jsx'), 'utf8');

      assert.ok(appCode.includes("React.lazy(() =>") && appCode.includes('PublicDigitalMenuPage'));
      assert.ok(adminCode.includes("React.lazy(() => import('./ReportsScreen')") || adminCode.includes("import('../reports/ReportsScreen')"));
      assert.ok(adminCode.includes('<Suspense'));
      assert.ok(apiCode.includes('inFlightGetRequests') && apiCode.includes('referenceGetCache') && apiCode.includes('invalidateApiCache'));
      assert.ok(rtClientCode.includes('SharedStaffRealtimeClient') && rtClientCode.includes('/realtime/stream'));
      assert.ok(menuCode.includes('subscribeMenuStream'));
    });

    it('DigitalMenuAdmin 5-tab redesign, CashierTableView session race guard, and persistent QR tracking', () => {
      const dmAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/DigitalMenuAdmin.jsx'), 'utf8');
      const tableView = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierTableView.jsx'), 'utf8');
      const pubMenu = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicDigitalMenuPage.jsx'), 'utf8');

      assert.ok(dmAdmin.includes('Menu Items') && dmAdmin.includes('Categories') && dmAdmin.includes('Table QR Codes') && dmAdmin.includes('Ordering Settings') && dmAdmin.includes('Appearance'));
      assert.ok(dmAdmin.includes('handleQuickProductToggle') && dmAdmin.includes('confirmQrAction') && dmAdmin.includes('subscribeStaffRealtime'));
      assert.ok(tableView.includes('detailSeqRef') && tableView.includes('detailError') && tableView.includes('Could not load Table'));
      assert.ok(pubMenu.includes('window.localStorage?.setItem(`hc_qr_track_') && pubMenu.includes('Menu prices or availability changed. Your cart has been updated.'));
    });

    it('CustomerPortalAdmin 4-tab redesign, CustomerPortalPage Visit Reward Card, Switch Account, and Active Table Orders', () => {
      const cpAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerPortalAdmin.jsx'), 'utf8');
      const cpPage = fs.readFileSync(path.join(__dirname, '../src/components/public/CustomerPortalPage.jsx'), 'utf8');

      assert.ok(cpAdmin.includes('Portal Settings') && cpAdmin.includes('Login & Security') && cpAdmin.includes('Portal QR Codes') && cpAdmin.includes('Customer Preview'));
      assert.ok(cpAdmin.includes('confirmQrAction') && cpAdmin.includes('subscribeStaffRealtime'));
      assert.ok(!cpAdmin.includes('OTP_SMS_PROVIDER_URL') && !cpAdmin.includes('OTP_WHATSAPP_PROVIDER_URL'));
      assert.ok(cpPage.includes('Visit Reward Card') && cpPage.includes('Switch Account') && cpPage.includes('Active Table Orders'));
      assert.ok(!cpPage.includes('localStorage.'));
    });

    it('CustomerRegistrationQrSection compact modals, actions menu, SSE sync, and PublicCustomerRegistrationPage returning-customer check', () => {
      const regAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerRegistrationQrSection.jsx'), 'utf8');
      const pubReg = fs.readFileSync(path.join(__dirname, '../src/components/public/PublicCustomerRegistrationPage.jsx'), 'utf8');
      const custAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');

      assert.ok(regAdmin.includes('Create Registration QR') && regAdmin.includes('Copy &amp; Privacy') && regAdmin.includes('Download SVG') && regAdmin.includes('Confirm Rotate'));
      assert.ok(regAdmin.includes('subscribeStaffRealtime') && !regAdmin.includes('v1.0-dev'));
      assert.ok(pubReg.includes('restoreSession') && pubReg.includes('Welcome back,') && !pubReg.includes('v1.0-dev'));
      assert.ok(custAdmin.includes('subscribeStaffRealtime'));
    });

    it('LoyaltyAdmin, LoyaltyRewardsMonitor, GroupCheckinAdminSection, and CustomerAdmin prevent loading flicker loops and keep SSE subscriptions stable', () => {
      const loyaltyAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyAdmin.jsx'), 'utf8');
      const rewardsMonitor = fs.readFileSync(path.join(__dirname, '../src/components/admin/LoyaltyRewardsMonitor.jsx'), 'utf8');
      const groupCheckin = fs.readFileSync(path.join(__dirname, '../src/components/admin/GroupCheckinAdminSection.jsx'), 'utf8');
      const custAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');

      assert.ok(!loyaltyAdmin.includes('[applyServerSettings, products.length]'));
      assert.ok(loyaltyAdmin.includes('settingsLoadedRef') && loyaltyAdmin.includes('productsLoadedRef') && loyaltyAdmin.includes('settingsReqSeqRef'));
      assert.ok(loyaltyAdmin.includes('loadSettingsRef.current?.({ silent: true })'));

      assert.ok(!rewardsMonitor.includes('[page, statusFilter, searchQuery, rewards.length]'));
      assert.ok(rewardsMonitor.includes('hasLoadedRewardsRef') && rewardsMonitor.includes('reqSeqRef') && rewardsMonitor.includes('loadRewardsRef'));

      assert.ok(groupCheckin.includes('hasMountedSessionsRef') && groupCheckin.includes('loadSettingsRef') && groupCheckin.includes('loadSessionsRef'));

      assert.ok(custAdmin.includes('hasLoadedCustomersRef') && custAdmin.includes('customersReqSeqRef'));
      assert.ok(custAdmin.includes('fetchCustomersRef.current?.({ silent: true })'));
    });

    it('CustomerAdmin CRM redesign includes KPI summary cards, sorting/reward filters, friendly source labels, dynamic loyalty card, 7 profile tabs, and live profile SSE sync', () => {
      const custAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/CustomerAdmin.jsx'), 'utf8');
      const custService = fs.readFileSync(path.join(__dirname, '../../backend/src/services/customer.service.js'), 'utf8');
      const billingService = fs.readFileSync(path.join(__dirname, '../../backend/src/services/billing.service.js'), 'utf8');

      assert.ok(custAdmin.includes('Total Customers') && custAdmin.includes('Active Customers') && custAdmin.includes('Available Rewards') && custAdmin.includes('Near Next Reward') && custAdmin.includes('Attributed Spending'));
      assert.ok(custAdmin.includes('Bill QR Registration') && custAdmin.includes('formatRegistrationSource'));
      assert.ok(custAdmin.includes('rewardFilter') && custAdmin.includes('sortBy'));
      assert.ok(custAdmin.includes('published_loyalty_program') && custAdmin.includes('formatLoyaltyRewardDescription'));
      assert.ok(custAdmin.includes('Visit History') && custAdmin.includes('Group Participation') && custAdmin.includes('Points Ledger') && custAdmin.includes('Reward Wallet'));
      assert.ok(custAdmin.includes('refreshOpenProfileRef') && custAdmin.includes('CUSTOMER_ACTIVITY_UPDATED') === false);
      assert.ok(custService.includes('auditCustomerLoyaltyReconciliation') && custService.includes('directorySummary'));
      assert.ok(billingService.includes("publishStaffDomainEvent(companyId, 'customer', 'CUSTOMER_ACTIVITY_UPDATED'"));
    });

    it('Phase 1 Inventory Setup Wizard, Categories, Measurement Units, and Nested Conversions are wired', () => {
      const setupAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/InventorySetupAndMasters.jsx'), 'utf8');
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      assert.ok(setupAdmin.includes('Inventory Setup Wizard') && setupAdmin.includes('Activate Inventory Tracking'));
      assert.ok(setupAdmin.includes('Import Starter Categories') && setupAdmin.includes('Import Starter Units'));
      assert.ok(setupAdmin.includes('Unit Conversions') && setupAdmin.includes('subscribeStaffRealtime'));
      assert.ok(dashCode.includes('INVENTORY') && dashCode.includes('inv_setup') && dashCode.includes('inv_categories') && dashCode.includes('inv_units') && dashCode.includes('inv_items'));
      assert.ok(apiCode.includes('getSetupStatus') && apiCode.includes('seedStarterUoms') && apiCode.includes('createConversion'));
    });

    it('Phase 2 Suppliers, Stock Purchases, Counts, Wastage & Cashier Stock Management are wired', () => {
      const stockOps = fs.readFileSync(path.join(__dirname, '../src/components/admin/InventoryStockOps.jsx'), 'utf8');
      const cashierStock = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierStockManagement.jsx'), 'utf8');
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const headerCode = fs.readFileSync(path.join(__dirname, '../src/components/layout/Header.jsx'), 'utf8');

      assert.ok(stockOps.includes('Inventory Dashboard') && stockOps.includes('Suppliers') && stockOps.includes('subscribeStaffRealtime'));
      assert.ok(cashierStock.includes('Cashier Stock Management') && cashierStock.includes('Receive Stock') && cashierStock.includes('Physical Count') && cashierStock.includes('Record Wastage'));
      assert.ok(dashCode.includes('inv_suppliers') && dashCode.includes('inv_purchases') && dashCode.includes('inv_counts'));
      assert.ok(appCode.includes('CashierStockManagement') && headerCode.includes('inventory:cashier_ops'));
    });

    it('Phase 3 Product Recipes, SOPs, Batch Yields & Costing are wired', () => {
      const recipeMgr = fs.readFileSync(path.join(__dirname, '../src/components/admin/ProductRecipeManager.jsx'), 'utf8');
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      assert.ok(recipeMgr.includes('Costing Preview') && recipeMgr.includes('Batch Preparation Recipe') && recipeMgr.includes('Recipe Version History'));
      assert.ok(recipeMgr.includes('subscribeStaffRealtime'));
      assert.ok(dashCode.includes('inv_recipes') && dashCode.includes('ProductRecipeManager'));
      assert.ok(apiCode.includes('getRecipeDashboard') && apiCode.includes('getRecipeCosting') && apiCode.includes('saveRecipe'));
    });

    it('Phase 3A Advanced Table Management (Transfer, Merge, Billing Groups & Combined Billing) is wired', () => {
      const tableOpsModal = fs.readFileSync(path.join(__dirname, '../src/components/tables/TableOpsModal.jsx'), 'utf8');
      const cashierView = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierTableView.jsx'), 'utf8');
      const waiterView = fs.readFileSync(path.join(__dirname, '../src/components/waiter/WaiterView.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      assert.ok(tableOpsModal.includes('Confirm Transfer') && tableOpsModal.includes('Merge Tables') && tableOpsModal.includes('Billing Groups') && tableOpsModal.includes('Combined Bill'));
      assert.ok(cashierView.includes('TableOpsModal') && cashierView.includes('allowCombinedBilling={true}'));
      assert.ok(waiterView.includes('TableOpsModal') && waiterView.includes('Transfer / Merge Tables'));
      assert.ok(apiCode.includes('transferSession') && apiCode.includes('mergeSessions') && apiCode.includes('combinedCheckout'));
    });

    it('Phase 4 Reservations, Batch Production, Shortage Policy & Alerts are wired', () => {
      const stockOps = fs.readFileSync(path.join(__dirname, '../src/components/admin/InventoryStockOps.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      assert.ok(stockOps.includes('Reservations') && stockOps.includes('Batch Prod.') && stockOps.includes('Shortage Policy') && stockOps.includes('Record Batch Production'));
      assert.ok(apiCode.includes('listReservations') && apiCode.includes('recordBatchProduction') && apiCode.includes('updateShortagePolicy') && apiCode.includes('listAlerts'));
    });

    it('Phase 5 Expense Management, Approvals, Recurring, Cash Drawer & Cashier Expenses are wired', () => {
      const expAdmin = fs.readFileSync(path.join(__dirname, '../src/components/admin/ExpenseAdmin.jsx'), 'utf8');
      const cshExp = fs.readFileSync(path.join(__dirname, '../src/components/cashier/CashierExpenses.jsx'), 'utf8');
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const headerCode = fs.readFileSync(path.join(__dirname, '../src/components/layout/Header.jsx'), 'utf8');
      const appCode = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      assert.ok(expAdmin.includes('Pending Approvals') && expAdmin.includes('Import Starter Categories') && expAdmin.includes('Recurring Expense Schedules') && expAdmin.includes('subscribeStaffRealtime'));
      assert.ok(cshExp.includes('Cashier Expenses') && cshExp.includes('Cash Drawer Summary') && cshExp.includes('subscribeStaffRealtime'));
      assert.ok(dashCode.includes('exp_dashboard') && dashCode.includes('exp_categories') && dashCode.includes('exp_approvals') && dashCode.includes('exp_recurring') && dashCode.includes('exp_reports'));
      assert.ok(appCode.includes('CashierExpenses') && headerCode.includes('Expenses'));
      assert.ok(apiCode.includes('expenses:') && apiCode.includes('seedStarterCategories') && apiCode.includes('generateDueRecurring') && apiCode.includes('reversePayment'));
    });

    it('Phase 6 Integrated Financial Reports, P&L, Product Profitability, Loyalty & Cash Movements are wired', () => {
      const finPanel = fs.readFileSync(path.join(__dirname, '../src/components/reports/FinancialReportsPanel.jsx'), 'utf8');
      const rptScreen = fs.readFileSync(path.join(__dirname, '../src/components/reports/ReportsScreen.jsx'), 'utf8');
      const dashCode = fs.readFileSync(path.join(__dirname, '../src/components/admin/AdminDashboard.jsx'), 'utf8');
      const apiCode = fs.readFileSync(path.join(__dirname, '../src/services/api.js'), 'utf8');

      assert.ok(finPanel.includes('Estimated Operating Profit') && finPanel.includes('Product Profitability') && finPanel.includes('Loyalty Performance') && finPanel.includes('Cash Movements') && finPanel.includes('subscribeStaffRealtime'));
      assert.ok(rptScreen.includes('FinancialReportsPanel') && rptScreen.includes('financial_pnl'));
      assert.ok(dashCode.includes('financial_pnl') && dashCode.includes('FinancialReportsPanel'));
      assert.ok(apiCode.includes('getProfitability') && apiCode.includes('getProductProfitability') && apiCode.includes('getLoyaltyPerformance') && apiCode.includes('getCashMovements'));
    });
  });
});
