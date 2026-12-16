/**
 * 8it Cafe Cloud POS — Admin-Only Invoice Editing Integration Tests
 *
 * Verifies business requirements and security constraints:
 * 1. Admin can fetch and open invoice for editing.
 * 2. Admin can save allowed non-financial changes on a PAID invoice (customer_name, notes, table_number_snapshot, parcel_order_number).
 * 3. Direct financial line item modifications on a PAID invoice are strictly rejected (400 FINANCIAL_EDIT_NOT_PERMITTED).
 * 4. Admin can save permitted financial changes on a PENDING draft invoice (recalculating items, gross, GST, grand total).
 * 5. Cashier direct API edit request returns 403 Forbidden.
 * 6. Waiter direct API edit request returns 403 Forbidden.
 * 7. Store Manager direct API edit request returns 403 Forbidden.
 * 8. Cross-company invoice edit request rejected (404 INVOICE_NOT_FOUND).
 * 9. Audit record INVOICE_UPDATED created with oldValues, newValues, and edit_reason.
 * 10. Concurrency conflicts rejected with 409 CONCURRENT_MODIFICATION.
 * 11. Existing receipt printing remains functional.
 * 12. Existing KOT printing remains unaffected.
 * 13. Existing refund / credit-note workflow remains functional.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashPassword } = require('../src/utils/password');

describe('Admin-Only Invoice Editing Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyId;
  let brandId;
  let categoryId;
  let taxRateId;
  let productId;
  let printerId;

  let adminUser;
  let adminToken;
  let storeManagerUser;
  let storeManagerToken;
  let cashierUser;
  let cashierToken;
  let waiterUser;
  let waiterToken;

  // Company B for tenant isolation testing
  let companyIdB;
  let adminTokenB;

  let paidInvoiceId;
  let paidInvoiceNumber;
  let paidInvoiceTotal;
  let pendingInvoiceId;

  async function apiRequest(path, options = {}) {
    const url = `${baseUrl}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      'Connection': 'close',
      ...(options.headers || {})
    };

    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });

    let body = null;
    try {
      body = await res.json();
    } catch {
      // non-JSON response
    }

    return {
      status: res.status,
      headers: res.headers,
      body
    };
  }

  before(async () => {
    app = createApp();
    server = app.listen(0);
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    const uid = Date.now().toString(36).slice(-4).toUpperCase();
    const gstinA = `29AAA${uid}1Z1`;
    const gstinB = `29BBB${uid}2Z2`;

    // 1. Create Company A
    const cRes = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE)
       RETURNING id`,
      [
        `8it Cafe Edit Test Co ${uid}`,
        '8it Cafe Central',
        gstinA,
        '9876543211',
        `edit-test-${uid}@8itcafe.com`,
        '100 Edit Street',
        'Bengaluru',
        'Karnataka',
        '29',
        '560001'
      ]
    );
    companyId = cRes.rows[0].id;

    // 2. Create Company B (for tenant isolation)
    const cResB = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE)
       RETURNING id`,
      [
        `8it Cafe Tenant B Co ${uid}`,
        '8it Cafe Tenant B',
        gstinB,
        '9876543299',
        `tenant-b-${uid}@8itcafe.com`,
        '200 Isolation Way',
        'Bengaluru',
        'Karnataka',
        '29',
        '560001'
      ]
    );
    companyIdB = cResB.rows[0].id;

    // 3. Create Brand for Company A
    const bRes = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active)
       VALUES ($1, $2, $3, TRUE)
       RETURNING id`,
      [companyId, '8itcafe', `8IT_${uid}`]
    );
    brandId = bRes.rows[0].id;

    // 4. Create Category
    const catRes = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active)
       VALUES ($1, $2, $3, TRUE)
       RETURNING id`,
      [companyId, brandId, 'Hot Brews']
    );
    categoryId = catRes.rows[0].id;

    // 5. Create Tax Rate (5% GST)
    const tRes = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, $2, 5.00, 2.50, 2.50, 5.00, TRUE)
       RETURNING id`,
      [companyId, `GST 5% ${uid}`]
    );
    taxRateId = tRes.rows[0].id;

    // 6. Create Product
    const pRes = await pool.query(
      `INSERT INTO products (
         company_id, brand_id, category_id, tax_rate_id,
         name, sku, base_price, is_kitchen_item, is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, TRUE)
       RETURNING id`,
      [
        companyId,
        brandId,
        categoryId,
        taxRateId,
        'Espresso Edit Test',
        `SKU-EDIT-${uid}`,
        150.00
      ]
    );
    productId = pRes.rows[0].id;

    // 7. Create Counter Receipt Printer for Company A
    const prRes = await pool.query(
      `INSERT INTO printers (company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, is_active)
       VALUES ($1, 'PRN_COUNTER', 'Counter Receipt Printer', 'COUNTER_RECEIPT', 'TCP_IP', '192.168.1.100', 9100, TRUE)
       RETURNING id`,
      [companyId]
    );
    printerId = prRes.rows[0].id;

    // 8. Roles lookup
    const rolesRes = await pool.query(
      `SELECT id, code FROM roles WHERE company_id = $1 OR company_id IS NULL`,
      [companyId]
    );
    const roleMap = {};
    rolesRes.rows.forEach((r) => { roleMap[r.code] = r.id; });

    const passwordHash = await hashPassword('Password@123');

    // 9. Create Users for Company A
    // Admin
    const aRes = await pool.query(
      `INSERT INTO users (company_id, role_id, full_name, username, email, password_hash, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING id, full_name, username`,
      [companyId, roleMap['ADMIN'], 'Admin Edit Tester', `admin_edit_${uid}`, `admin_edit_${uid}@8it.com`, passwordHash]
    );
    adminUser = aRes.rows[0];
    adminToken = signAccessToken({
      sub: adminUser.id,
      username: adminUser.username,
      companyId,
      role: 'ADMIN',
      tokenVersion: 1
    });

    // Store Manager
    const smRes = await pool.query(
      `INSERT INTO users (company_id, role_id, full_name, username, email, password_hash, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING id, full_name, username`,
      [companyId, roleMap['STORE_MANAGER'] || roleMap['ADMIN'], 'Manager Edit Tester', `mgr_edit_${uid}`, `mgr_edit_${uid}@8it.com`, passwordHash]
    );
    storeManagerUser = smRes.rows[0];
    storeManagerToken = signAccessToken({
      sub: storeManagerUser.id,
      username: storeManagerUser.username,
      companyId,
      role: 'STORE_MANAGER',
      tokenVersion: 1
    });

    // Cashier
    const cUserRes = await pool.query(
      `INSERT INTO users (company_id, role_id, full_name, username, email, password_hash, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING id, full_name, username`,
      [companyId, roleMap['CASHIER'], 'Cashier Edit Tester', `cashier_edit_${uid}`, `cashier_edit_${uid}@8it.com`, passwordHash]
    );
    cashierUser = cUserRes.rows[0];
    cashierToken = signAccessToken({
      sub: cashierUser.id,
      username: cashierUser.username,
      companyId,
      role: 'CASHIER',
      tokenVersion: 1
    });

    // Waiter
    const wRes = await pool.query(
      `INSERT INTO users (company_id, role_id, full_name, username, email, password_hash, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING id, full_name, username`,
      [companyId, roleMap['WAITER'] || roleMap['CASHIER'], 'Waiter Edit Tester', `waiter_edit_${uid}`, `waiter_edit_${uid}@8it.com`, passwordHash]
    );
    waiterUser = wRes.rows[0];
    waiterToken = signAccessToken({
      sub: waiterUser.id,
      username: waiterUser.username,
      companyId,
      role: 'WAITER',
      tokenVersion: 1
    });

    // 10. Admin User for Company B
    const bUserRes = await pool.query(
      `INSERT INTO users (company_id, role_id, full_name, username, email, password_hash, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       RETURNING id, full_name, username`,
      [companyIdB, roleMap['ADMIN'], 'Admin Tenant B', `admin_b_${uid}`, `admin_b_${uid}@8it.com`, passwordHash]
    );
    adminTokenB = signAccessToken({
      sub: bUserRes.rows[0].id,
      username: bUserRes.rows[0].username,
      companyId: companyIdB,
      role: 'ADMIN',
      tokenVersion: 1
    });

    // 11. Create Paid Invoice in Company A
    const invRes1 = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        items: [{ productId, quantity: 2 }],
        orderType: 'PARCEL',
        customerName: 'Initial Customer'
      }
    });
    assert.equal(invRes1.status, 201, 'Paid invoice creation should succeed');
    paidInvoiceId = invRes1.body.data.id;
    paidInvoiceNumber = invRes1.body.data.invoice_number;
    paidInvoiceTotal = Number(invRes1.body.data.grand_total);

    const checkoutRes1 = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}/checkout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cashierToken}`,
        'X-Idempotency-Key': crypto.randomUUID()
      },
      body: {
        tenders: [
          {
            payment_method: 'CASH',
            amount: invRes1.body.data.grand_total,
            tendered_amount: invRes1.body.data.grand_total
          }
        ]
      }
    });
    assert.equal(checkoutRes1.status, 200, 'Invoice 1 checkout should succeed');

    // 12. Create Draft Pending Invoice in Company A
    const invRes2 = await apiRequest('/api/v1/billing/invoices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        items: [{ productId, quantity: 1 }],
        orderType: 'PARCEL',
        customerName: 'Draft Customer'
      }
    });
    assert.equal(invRes2.status, 201, 'Draft pending invoice creation should succeed');
    pendingInvoiceId = invRes2.body.data.id;
  });

  after(async () => {
    if (server) {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // ============================================================================
  // TEST CASE 1: Admin can fetch and open invoice for editing
  // ============================================================================
  it('1. Admin can fetch and open invoice for editing via GET /api/v1/billing/invoices/:id', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${adminToken}` }
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.id, paidInvoiceId);
    assert.equal(res.body.data.payment_status, 'PAID');
    assert.ok(Array.isArray(res.body.data.items), 'Invoice must return items array');
    assert.equal(res.body.data.items.length, 1);
    assert.equal(res.body.data.customer_name, 'Initial Customer');
  });

  // ============================================================================
  // TEST CASE 2: Admin can save allowed non-financial change on paid invoice
  // ============================================================================
  it('2. Admin can save allowed non-financial change on paid invoice (customer_name, notes, parcel_order_number)', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        customer_name: 'VIP Guest Alice',
        notes: 'Handover at Counter 2 with paper bag',
        parcel_order_number: 'PARCEL-999',
        reason: 'Customer updated takeaway preferences'
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.customer_name, 'VIP Guest Alice');
    assert.equal(res.body.data.notes, 'Handover at Counter 2 with paper bag');
    assert.equal(res.body.data.parcel_order_number, 'PARCEL-999');
    assert.equal(res.body.data.payment_status, 'PAID');
    assert.equal(Number(res.body.data.grand_total), paidInvoiceTotal, 'Grand total must remain strictly unchanged');

    // Verify database record directly
    const dbCheck = await pool.query(
      `SELECT customer_name, notes, parcel_order_number, payment_status, grand_total
       FROM invoices WHERE id = $1`,
      [paidInvoiceId]
    );
    assert.equal(dbCheck.rows[0].customer_name, 'VIP Guest Alice');
    assert.equal(dbCheck.rows[0].notes, 'Handover at Counter 2 with paper bag');
    assert.equal(dbCheck.rows[0].parcel_order_number, 'PARCEL-999');
    assert.equal(dbCheck.rows[0].payment_status, 'PAID');
    assert.equal(Number(dbCheck.rows[0].grand_total), paidInvoiceTotal);
  });

  // ============================================================================
  // TEST CASE 3: Financial changes directly attempted on PAID invoice are rejected
  // ============================================================================
  it('3. Financial changes directly attempted on a PAID invoice are rejected (400 FINANCIAL_EDIT_NOT_PERMITTED)', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        items: [{ productId, quantity: 5 }],
        reason: 'Attempted quantity modification on settled invoice'
      }
    });

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'FINANCIAL_EDIT_NOT_PERMITTED');
    assert.ok(res.body.error.message.includes('Credit Note / Refund workflow'));
  });

  // ============================================================================
  // TEST CASE 4: Admin can save permitted financial changes on a PENDING invoice
  // ============================================================================
  it('4. Admin can save permitted financial changes on a PENDING invoice (recalculating items, gross, GST, grand total)', async () => {
    // Before edit: pending invoice has 1 item @ 150.00 + 5% GST = 157.50
    const beforeRes = await apiRequest(`/api/v1/billing/invoices/${pendingInvoiceId}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(beforeRes.body.data.items[0].quantity, 1);

    // Admin updates quantity to 3
    const res = await apiRequest(`/api/v1/billing/invoices/${pendingInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        items: [{ productId, quantity: 3 }],
        customer_name: 'Pending Customer Updated',
        reason: 'Client requested 2 more espressos before payment'
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.items[0].quantity, 3);
    assert.equal(res.body.data.customer_name, 'Pending Customer Updated');

    // 3 x 150 = 450.00 (tax inclusive base price)
    assert.equal(Number(res.body.data.grand_total), 450.00);
  });

  // ============================================================================
  // TEST CASE 5: Cashier direct API edit request returns 403 Forbidden
  // ============================================================================
  it('5. Cashier direct API edit request returns 403 Forbidden', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { customer_name: 'Malicious Cashier Attempt' }
    });

    assert.equal(res.status, 403);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'FORBIDDEN');
  });

  // ============================================================================
  // TEST CASE 6: Waiter direct API edit request returns 403 Forbidden
  // ============================================================================
  it('6. Waiter direct API edit request returns 403 Forbidden', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customer_name: 'Malicious Waiter Attempt' }
    });

    assert.equal(res.status, 403);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'FORBIDDEN');
  });

  // ============================================================================
  // TEST CASE 7: Store Manager direct API edit request returns 403 Forbidden
  // ============================================================================
  it('7. Store Manager direct API edit request returns 403 Forbidden', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${storeManagerToken}` },
      body: { customer_name: 'Manager Attempt' }
    });

    assert.equal(res.status, 403);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'FORBIDDEN');
  });

  // ============================================================================
  // TEST CASE 8: Cross-company invoice edit request rejected (404 INVOICE_NOT_FOUND)
  // ============================================================================
  it('8. Cross-company invoice edit request is rejected with 404 INVOICE_NOT_FOUND', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminTokenB}` },
      body: { customer_name: 'Cross Company Attack' }
    });

    assert.equal(res.status, 404);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'INVOICE_NOT_FOUND');
  });

  // ============================================================================
  // TEST CASE 9: Audit record INVOICE_UPDATED created with oldValues and newValues
  // ============================================================================
  it('9. Audit record INVOICE_UPDATED created with oldValues, newValues, and edit_reason', async () => {
    const auditRes = await pool.query(
      `SELECT action, user_id, entity_type, entity_id, old_values, new_values, created_at
       FROM audit_logs
       WHERE entity_id = $1 AND action = 'INVOICE_UPDATED'
       ORDER BY created_at DESC
       LIMIT 1`,
      [paidInvoiceId]
    );

    assert.equal(auditRes.rows.length, 1, 'Audit log must record INVOICE_UPDATED');
    const log = auditRes.rows[0];
    assert.equal(log.action, 'INVOICE_UPDATED');
    assert.equal(log.entity_type, 'INVOICE');
    assert.equal(log.user_id, adminUser.id);
    assert.equal(log.new_values.customer_name, 'VIP Guest Alice');
    assert.equal(log.new_values.edit_reason, 'Customer updated takeaway preferences');
  });

  // ============================================================================
  // TEST CASE 10: Concurrency conflicts rejected with 409 CONCURRENT_MODIFICATION
  // ============================================================================
  it('10. Concurrency conflicts rejected with 409 CONCURRENT_MODIFICATION', async () => {
    const staleTimestamp = new Date(Date.now() - 3600000).toISOString(); // 1 hour ago

    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        customer_name: 'Stale Overwrite Attempt',
        expectedUpdatedAt: staleTimestamp
      }
    });

    assert.equal(res.status, 409);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'CONCURRENT_MODIFICATION');
  });

  // ============================================================================
  // TEST CASE 11: Existing receipt printing remains functional
  // ============================================================================
  it('11. Existing receipt printing remains functional on edited invoice', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}/print-receipt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { reason: 'Test customer receipt print after admin edit' }
    });

    assert.equal(res.status, 202);
    assert.equal(res.body.success, true);
    assert.ok(res.body.data.printJobId, 'Must create print job');
    assert.equal(res.body.data.jobType, 'RECEIPT');
  });

  // ============================================================================
  // TEST CASE 12: Existing KOT printing remains unaffected
  // ============================================================================
  it('12. Existing KOT printing remains unaffected and functional', async () => {
    const res = await apiRequest(`/api/v1/kot?sinceHours=24`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${adminToken}` }
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.ok(Array.isArray(res.body.data));
  });

  // ============================================================================
  // TEST CASE 13: Existing refund / credit-note workflow remains functional
  // ============================================================================
  it('13. Existing refund / credit-note workflow remains functional on edited invoice', async () => {
    const res = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}/refund`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Idempotency-Key': crypto.randomUUID()
      },
      body: {
        reason: 'Customer requested cancellation after admin metadata edit'
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.paymentStatus, 'REFUNDED');
    assert.equal(res.body.data.isFullyRefunded, true);
    assert.ok(res.body.data.voucher.id, 'Must generate refund voucher');

    // Confirm that once refunded, further edits are blocked by terminal status guard
    const editAfterRefundRes = await apiRequest(`/api/v1/billing/invoices/${paidInvoiceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { customer_name: 'Attempt Edit Refunded Invoice' }
    });

    assert.equal(editAfterRefundRes.status, 400);
    assert.equal(editAfterRefundRes.body.error.code, 'INVOICE_REFUNDED');
  });
});
