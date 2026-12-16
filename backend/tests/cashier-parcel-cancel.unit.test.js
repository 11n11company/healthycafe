/**
 * Focused Unit & Route-Guard Test Suite:
 * - Feature 1: Cashier-wise Sales & Revenue Reports + Detail Drill-down + RBAC
 * - Feature 2: Parcel Order History, Reopening & Incremental KOT + RBAC + Idempotency
 * - Feature 3: Order & Item Cancellation (Dine-in Waiter & Parcel Cashier) + Kitchen Cancellation KOT
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const {
  getCashierWiseSalesReport,
  getCashierDetailReport
} = require('../src/services/reports.service');
const {
  listParcelOrders,
  reopenParcelOrder,
  updateReopenedParcelOrder,
  cancelParcelOrder
} = require('../src/services/parcel-order.service');
const { listOrphanCaptures } = require('../src/services/billing.service');
const { requireRoleOrPermission } = require('../src/middleware/authorize');
const { validateEnv } = require('../src/config/env');
const { getPoolMetrics } = require('../src/config/database');
const { sanitize } = require('../src/utils/logger');
const { sanitizeMigrationSql } = require('../../database/migrate');
const { cancelDineInOrder } = require('../src/services/table.service');
const { dispatchCancellationKot } = require('../src/services/kot.service');

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = 'aaaa1111-1111-4111-8111-111111111111';
const MANAGER_ID = 'bbbb2222-2222-4222-8222-222222222222';
const CASHIER_ID = 'cccc3333-3333-4333-8333-333333333333';
const WAITER_1_ID = 'dddd4444-4444-4444-8444-444444444444';
const WAITER_2_ID = 'eeee5555-5555-4555-8555-555555555555';

const PERMS_BY_ROLE = {
  ADMIN: [
    'reports:cashier_wise', 'orders:parcel_view', 'orders:parcel_reopen',
    'orders:cancel_dine_in', 'orders:cancel_parcel', 'orders:cancel_items', 'orders:view_cancellation_history'
  ],
  STORE_MANAGER: [
    'reports:cashier_wise', 'orders:parcel_view', 'orders:parcel_reopen',
    'orders:cancel_dine_in', 'orders:cancel_parcel', 'orders:cancel_items', 'orders:view_cancellation_history'
  ],
  CASHIER: [
    'orders:parcel_view', 'orders:parcel_reopen', 'orders:cancel_parcel',
    'orders:cancel_items', 'orders:view_cancellation_history'
  ],
  WAITER: [
    'table:order', 'orders:cancel_dine_in', 'orders:cancel_items'
  ]
};

function makeToken(userId, role) {
  return signAccessToken({
    sub: userId,
    companyId: COMPANY_ID,
    role,
    roleId: `role-${role.toLowerCase()}`,
    username: role.toLowerCase(),
    tokenVersion: 1
  });
}

function createAuthMockPool(customHandler) {
  const queryFn = async (sql, params = []) => {
    const s = String(sql).trim();

    if (s.includes('FROM revoked_tokens')) {
      return { rows: [], rowCount: 0 };
    }
    if (s.includes('FROM users u') && s.includes('JOIN companies c')) {
      const uid = params[0];
      const roleEntry =
        uid === ADMIN_ID ? 'ADMIN' :
        uid === MANAGER_ID ? 'STORE_MANAGER' :
        uid === CASHIER_ID ? 'CASHIER' :
        uid === WAITER_1_ID ? 'WAITER' : 'WAITER';
      return {
        rows: [{
          id: uid,
          company_id: COMPANY_ID,
          username: roleEntry.toLowerCase(),
          full_name: `${roleEntry} User`,
          is_active: true,
          company_active: true,
          token_version: 1,
          role_id: `role-${roleEntry.toLowerCase()}`,
          role_code: roleEntry,
          role_name: roleEntry,
          permissions: PERMS_BY_ROLE[roleEntry] || []
        }],
        rowCount: 1
      };
    }
    if (s.includes('FROM role_permissions rp')) {
      const rid = params[0] || '';
      const roleEntry =
        rid.includes('admin') ? 'ADMIN' :
        rid.includes('store_manager') ? 'STORE_MANAGER' :
        rid.includes('cashier') ? 'CASHIER' : 'WAITER';
      return {
        rows: (PERMS_BY_ROLE[roleEntry] || []).map((code) => ({ code })),
        rowCount: (PERMS_BY_ROLE[roleEntry] || []).length
      };
    }

    if (customHandler) {
      return customHandler(s, params);
    }
    return { rows: [], rowCount: 0 };
  };

  return {
    query: queryFn,
    connect: async () => ({
      query: queryFn,
      release: () => {}
    })
  };
}

describe('Feature 1: Cashier-wise Sales & Revenue Reports', () => {
  it('denies CASHIER and WAITER on GET /api/v1/reports/cashier-wise (403)', async () => {
    const app = createApp({ dbPool: createAuthMockPool() });

    const resCashier = await request(app)
      .get('/api/v1/reports/cashier-wise?preset=today')
      .set('Authorization', `Bearer ${makeToken(CASHIER_ID, 'CASHIER')}`);
    assert.equal(resCashier.status, 403);

    const resWaiter = await request(app)
      .get('/api/v1/reports/cashier-wise?preset=today')
      .set('Authorization', `Bearer ${makeToken(WAITER_1_ID, 'WAITER')}`);
    assert.equal(resWaiter.status, 403);
  });

  it('allows ADMIN and STORE_MANAGER on GET /api/v1/reports/cashier-wise', async () => {
    const app = createApp({ dbPool: createAuthMockPool() });

    const resManager = await request(app)
      .get('/api/v1/reports/cashier-wise?preset=today')
      .set('Authorization', `Bearer ${makeToken(MANAGER_ID, 'STORE_MANAGER')}`);
    assert.equal(resManager.status, 200);
    assert.equal(resManager.body.success, true);

    const resAdmin = await request(app)
      .get('/api/v1/reports/cashier-wise?preset=today')
      .set('Authorization', `Bearer ${makeToken(ADMIN_ID, 'ADMIN')}`);
    assert.equal(resAdmin.status, 200);
    assert.equal(resAdmin.body.success, true);
  });

  it('computes summary, multi-cashier split payments, refunds & excludes VOIDED/PENDING in SQL', async () => {
    let capturedSql = '';
    const mockDb = {
      query: async (sql) => {
        capturedSql = String(sql);
        return {
          rows: [
            {
              cashier_id: CASHIER_ID,
              cashier_name: 'Alice Cashier',
              username: 'alice',
              invoice_count: 4,
              subtotal_gross: '1142.86',
              discounts: '0.00',
              taxable_amount: '1142.86',
              gross_invoice_total: '1200.00',
              refund_amount: '200.00',
              refund_count: 1,
              voided_amount: '150.00',
              cancelled_amount: '0.00',
              cash_collected: '500.00',
              upi_collected: '450.00',
              card_collected: '250.00',
              other_collected: '0.00',
              total_collected: '1200.00',
              net_sales: '1000.00'
            },
            {
              cashier_id: 'ffff6666-6666-4666-8666-666666666666',
              cashier_name: 'Bob Cashier',
              username: 'bob',
              invoice_count: 2,
              subtotal_gross: '571.43',
              discounts: '0.00',
              taxable_amount: '571.43',
              gross_invoice_total: '600.00',
              refund_amount: '0.00',
              refund_count: 0,
              voided_amount: '0.00',
              cancelled_amount: '0.00',
              cash_collected: '600.00',
              upi_collected: '0.00',
              card_collected: '0.00',
              other_collected: '0.00',
              total_collected: '600.00',
              net_sales: '600.00'
            }
          ]
        };
      }
    };

    const report = await getCashierWiseSalesReport(COMPANY_ID, { preset: 'this_month' }, mockDb);

    // SQL excludes VOIDED and PENDING from sales aggregation
    assert.ok(capturedSql.includes("i.payment_status NOT IN ('VOIDED', 'PENDING')"));
    assert.ok(capturedSql.includes("p.status = 'SUCCESS'"));
    assert.ok(capturedSql.includes("rv.status = 'COMPLETED'"));

    assert.equal(report.summary.totalCashiers, 2);
    assert.equal(report.summary.totalInvoices, 6);
    assert.equal(report.summary.grossSales, '1800.00');
    assert.equal(report.summary.refundAmount, '200.00');
    assert.equal(report.summary.netSales, '1600.00');
    assert.equal(report.summary.averageInvoiceValue, '300.00');

    assert.equal(report.cashiers[0].cashierName, 'Alice Cashier');
    assert.equal(report.cashiers[0].cashCollection, '500.00');
    assert.equal(report.cashiers[0].upiCollection, '450.00');
    assert.equal(report.cashiers[0].cardCollection, '250.00');
    assert.equal(report.cashiers[0].averageInvoiceValue, '300.00');
  });

  it('returns individual invoices & payment breakdown in getCashierDetailReport', async () => {
    const mockDb = {
      query: async (sql) => {
        const s = String(sql);
        if (s.includes('FROM users u') && s.includes('LEFT JOIN roles')) {
          return { rows: [{ id: CASHIER_ID, full_name: 'Alice Cashier', username: 'alice', role_code: 'CASHIER' }] };
        }
        if (s.includes('FROM invoices i')) {
          return {
            rows: [{
              id: 'inv-1',
              invoice_number: 'INV-2026-0001',
              order_type: 'PARCEL',
              parcel_order_number: 'PCL-20261204-AB12',
              payment_status: 'PAID',
              grand_total: '500.00',
              subtotal_gross: '500.00',
              total_discount_amount: '0.00',
              cashier_name_snapshot: 'Alice Cashier',
              created_at: '2026-12-04T10:00:00Z',
              payment_modes: 'CASH, UPI',
              refund_amount: '0.00',
              refunds: []
            }]
          };
        }
        return { rows: [] };
      }
    };

    const detail = await getCashierDetailReport(COMPANY_ID, CASHIER_ID, { preset: 'today' }, mockDb);
    assert.equal(detail.cashier.cashierName, 'Alice Cashier');
    assert.equal(detail.invoices.length, 1);
    assert.equal(detail.invoices[0].invoiceNumber, 'INV-2026-0001');
    assert.equal(detail.invoices[0].paymentMode, 'CASH, UPI');
  });
});

describe('Feature 2: Parcel Order History, Reopening & Incremental KOT', () => {
  it('denies WAITER on POST /api/v1/parcel-orders/:id/reopen (403)', async () => {
    const app = createApp({ dbPool: createAuthMockPool() });
    const res = await request(app)
      .post('/api/v1/parcel-orders/11111111-1111-4111-8111-111111111999/reopen')
      .set('Authorization', `Bearer ${makeToken(WAITER_1_ID, 'WAITER')}`)
      .send({ reason: 'Customer wants extra coffee' });
    assert.equal(res.status, 403);
  });

  it('preserves parcel_order_number & KOT history on reopen and blocks CANCELLED orders', async () => {
    const parcelOrderId = '99991111-1111-4111-8111-111111111111';
    const queries = [];

    const makeMockDb = (status, invoicePaymentStatus = 'PAID') => ({
      query: async (sql, params) => {
        queries.push({ sql: String(sql), params });
        return { rows: [] };
      },
      connect: async () => ({
        query: async (sql, params) => {
          const s = String(sql);
          queries.push({ sql: s, params });
          if (s.includes('FROM parcel_orders po') && s.includes('FOR UPDATE')) {
            return {
              rows: [{
                id: parcelOrderId,
                company_id: COMPANY_ID,
                parcel_order_number: 'PCL-20261204-XY99',
                status,
                invoice_id: 'inv-99',
                invoice_number: 'INV-99',
                invoice_payment_status: invoicePaymentStatus,
                reopen_count: 0,
                total_amount: '300.00'
              }]
            };
          }
          if (s.includes('SELECT full_name, username FROM users')) {
            return { rows: [{ full_name: 'Cashier One', username: 'cashier1' }] };
          }
          return { rows: [] };
        },
        release: () => {}
      })
    });

    // Cancelled order must reject with 409
    await assert.rejects(
      () => reopenParcelOrder(COMPANY_ID, CASHIER_ID, parcelOrderId, { reason: 'Test' }, makeMockDb('CANCELLED')),
      (err) => err.statusCode === 409 && /Cancelled/i.test(err.message)
    );

    // Completed order reopens cleanly, preserving parcel_order_number & flagging paid invoice
    const reopened = await reopenParcelOrder(
      COMPANY_ID,
      CASHIER_ID,
      parcelOrderId,
      { reason: 'Add dessert' },
      makeMockDb('COMPLETED', 'PAID')
    );
    assert.equal(reopened.parcelOrderNumber, 'PCL-20261204-XY99');
    assert.equal(reopened.status, 'REOPENED');
    assert.equal(reopened.invoicePaid, true);
  });

  it('sends incremental KOT only for newly added kitchen items on updateReopenedParcelOrder', async () => {
    const parcelOrderId = '99992222-2222-4222-8222-222222222222';
    const insertedKotItems = [];
    const printJobsCreated = [];

    const mockDb = {
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async (sql, params) => {
          const s = String(sql);
          if (s.includes('FROM parcel_orders po') && s.includes('FOR UPDATE')) {
            return {
              rows: [{
                id: parcelOrderId,
                company_id: COMPANY_ID,
                parcel_order_number: 'PCL-20261204-INC1',
                status: 'REOPENED',
                invoice_id: null
              }]
            };
          }
          if (s.includes('SELECT full_name, username FROM users')) {
            return { rows: [{ full_name: 'Cashier One', username: 'cashier1' }] };
          }
          if (s.includes('FROM products p') && s.includes('ANY($1::uuid[])')) {
            return {
              rows: [{
                id: 'prod-latte',
                name: 'Caffe Latte',
                base_price: '180.00',
                is_kitchen_item: true,
                brand_id: 'brand-1',
                category_id: 'cat-coffee',
                brand_name: '8it Cafe'
              }]
            };
          }
          if (s.includes('COALESCE(SUM(quantity * unit_price)')) {
            return { rows: [{ total_amount: '360.00' }] };
          }
          if (s.includes('SELECT * FROM parcel_order_items')) {
            // Existing item: 1x Caffe Latte already sent
            return {
              rows: [{
                id: 'poi-1',
                parcel_order_id: parcelOrderId,
                product_id: 'prod-latte',
                product_name_snapshot: 'Caffe Latte',
                brand_name_snapshot: '8it Cafe',
                unit_price: '180.00',
                quantity: 1,
                sent_quantity: 1,
                is_kitchen_item: true,
                kot_status: 'SENT'
              }]
            };
          }
          if (s.includes('MAX(batch_number)')) {
            return { rows: [{ next_batch: 2 }] };
          }
          if (s.includes('fn_get_next_kot_sequence')) {
            return { rows: [{ seq: 2 }] };
          }
          if (s.includes('INSERT INTO kot_items')) {
            insertedKotItems.push({ itemName: params[2], quantity: params[4] });
          }
          if (s.includes('FROM printers')) {
            return { rows: [{ id: 'prn-kit-1', printer_code: 'KIT1', printer_name: 'Kitchen Printer', characters_per_line: 48, paper_width_mm: 80 }] };
          }
          if (s.includes('INSERT INTO print_jobs')) {
            printJobsCreated.push(JSON.parse(params[4]));
          }
          return { rows: [] };
        },
        release: () => {}
      })
    };

    const updated = await updateReopenedParcelOrder(
      COMPANY_ID,
      CASHIER_ID,
      parcelOrderId,
      { items: [{ productId: 'prod-latte', quantity: 2 }], sendKot: true },
      mockDb
    );

    assert.equal(updated.parcelOrderNumber, 'PCL-20261204-INC1');
    assert.ok(updated.kotNumber);
    assert.equal(updated.kotDispatchedCount, 1);
    assert.equal(insertedKotItems.length, 1);
    assert.equal(printJobsCreated.length, 1);
    assert.equal(printJobsCreated[0].items[0].itemName, 'Caffe Latte');
    assert.equal(printJobsCreated[0].items[0].quantity, 1); // Only the 1 new unit, not the existing unit
    assert.equal(printJobsCreated[0].isAdditional, true);
  });
});

describe('Feature 3: Order & Item Cancellation + Kitchen Cancellation KOT', () => {
  it('blocks waiter from cancelling another waiter table session (403)', async () => {
    const sessionId = '77771111-1111-4111-8111-111111111111';
    const mockPool = createAuthMockPool(async (sql) => {
      if (sql.includes('FROM table_sessions ts') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: sessionId,
            company_id: COMPANY_ID,
            table_id: 'tbl-1',
            table_number: '1',
            table_name: 'Table 1',
            waiter_id: WAITER_2_ID,
            status: 'OCCUPIED',
            closed_at: null
          }]
        };
      }
      return { rows: [] };
    });

    const app = createApp({ dbPool: mockPool });
    const res = await request(app)
      .post(`/api/v1/tables/sessions/${sessionId}/cancel`)
      .set('Authorization', `Bearer ${makeToken(WAITER_1_ID, 'WAITER')}`)
      .send({ reason: 'Customer walked out' });

    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN_WAITER_CANCEL');
  });

  it('cancels own dine-in table order, dispatches KOT_CANCELLATION print job, and logs audit trail', async () => {
    const sessionId = '77772222-2222-4222-8222-222222222222';
    const printJobs = [];
    const cancellations = [];
    const auditLogs = [];
    let sessionUpdatedToCancelled = false;

    const mockDb = {
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async (sql, params) => {
          const s = String(sql);
          if (s.includes('FROM table_sessions ts') && s.includes('FOR UPDATE')) {
            return {
              rows: [{
                id: sessionId,
                company_id: COMPANY_ID,
                table_id: 'tbl-2',
                table_number: '2',
                table_name: 'Table 2',
                waiter_id: WAITER_1_ID,
                status: 'KOT_SENT',
                closed_at: null
              }]
            };
          }
          if (s.includes('SELECT full_name, username FROM users')) {
            return { rows: [{ full_name: 'Waiter Raj', username: 'raj' }] };
          }
          if (s.includes('FROM table_order_items toi')) {
            return {
              rows: [{
                id: 'toi-1',
                product_id: 'prod-1',
                product_name_snapshot: 'Espresso Single Shot',
                brand_name: '8it Cafe',
                quantity: 2,
                sent_quantity: 2,
                cancelled_quantity: 0,
                is_kitchen_item: true,
                kot_status: 'SENT',
                category_id: 'cat-1'
              }]
            };
          }
          if (s.includes('FROM kots')) {
            return { rows: [{ id: 'kot-1', kot_number: 'KOT-001' }] };
          }
          if (s.includes('FROM printers')) {
            return { rows: [{ id: 'prn-kit', printer_code: 'KIT1', printer_name: 'Kitchen Printer', characters_per_line: 48, paper_width_mm: 80 }] };
          }
          if (s.includes('INSERT INTO print_jobs')) {
            printJobs.push({ jobType: params[4] ? JSON.parse(params[4]).jobType : null, payload: JSON.parse(params[4]) });
          }
          if (s.includes('INSERT INTO order_cancellations')) {
            cancellations.push(params);
          }
          if (s.includes('UPDATE table_sessions')) {
            sessionUpdatedToCancelled = true;
          }
          if (s.includes('INSERT INTO audit_logs')) {
            auditLogs.push(params);
          }
          return { rows: [] };
        },
        release: () => {}
      })
    };

    const result = await cancelDineInOrder(
      COMPANY_ID,
      WAITER_1_ID,
      'WAITER',
      sessionId,
      { reason: 'Customer left before preparation' },
      mockDb
    );

    assert.equal(result.isFullCancel, true);
    assert.equal(result.status, 'CANCELLED');
    assert.equal(sessionUpdatedToCancelled, true);
    assert.equal(printJobs.length, 1);
    assert.equal(printJobs[0].payload.jobType, 'KOT_CANCELLATION');
    assert.equal(printJobs[0].payload.title, 'CANCELLATION KOT');
    assert.equal(printJobs[0].payload.watermark, 'IMPORTANT: CANCELLATION');
    assert.equal(printJobs[0].payload.originalKotNumber, 'KOT-001');
    assert.equal(printJobs[0].payload.cancelledByName, 'Waiter Raj');
    assert.equal(printJobs[0].payload.cancellationReason, 'Customer left before preparation');
    assert.equal(cancellations.length, 1);
    assert.equal(auditLogs.length, 1);
  });

  it('prevents duplicate cancellation & requires non-empty reason', async () => {
    await assert.rejects(
      () => cancelDineInOrder(COMPANY_ID, WAITER_1_ID, 'WAITER', 'sess-1', { reason: '   ' }, { query: async () => ({ rows: [] }) }),
      (err) => err.statusCode === 400 && err.code === 'CANCELLATION_REASON_REQUIRED'
    );

    const closedDb = {
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async (sql) => {
          if (String(sql).includes('FROM table_sessions ts')) {
            return { rows: [{ id: 'sess-1', status: 'CANCELLED', closed_at: new Date().toISOString() }] };
          }
          return { rows: [] };
        },
        release: () => {}
      })
    };

    await assert.rejects(
      () => cancelDineInOrder(COMPANY_ID, WAITER_1_ID, 'WAITER', 'sess-1', { reason: 'Dup' }, closedDb),
      (err) => err.statusCode === 409 && err.code === 'SESSION_ALREADY_CLOSED'
    );
  });

  it('supports partial item cancellation on parcel order & blocks cashier cancelling PAID parcel order', async () => {
    const parcelOrderId = '88881111-1111-4111-8111-111111111111';

    const paidMockDb = {
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async (sql) => {
          if (String(sql).includes('FROM parcel_orders po')) {
            return {
              rows: [{
                id: parcelOrderId,
                parcel_order_number: 'PCL-PAID-1',
                status: 'COMPLETED',
                invoice_payment_status: 'PAID'
              }]
            };
          }
          return { rows: [] };
        },
        release: () => {}
      })
    };

    await assert.rejects(
      () => cancelParcelOrder(COMPANY_ID, CASHIER_ID, 'CASHIER', parcelOrderId, { reason: 'Test' }, paidMockDb),
      (err) => err.statusCode === 403 && err.code === 'PAID_ORDER_CANCEL_FORBIDDEN'
    );

    const itemUpdates = [];
    const printJobs = [];
    const partialMockDb = {
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async (sql, params) => {
          const s = String(sql);
          if (s.includes('FROM parcel_orders po')) {
            return {
              rows: [{
                id: parcelOrderId,
                parcel_order_number: 'PCL-OPEN-1',
                status: 'KOT_SENT',
                invoice_id: null,
                invoice_payment_status: null,
                total_amount: '330.00'
              }]
            };
          }
          if (s.includes('SELECT full_name, username FROM users')) {
            return { rows: [{ full_name: 'Cashier Sam', username: 'sam' }] };
          }
          if (s.includes('FROM parcel_order_items poi')) {
            return {
              rows: [
                {
                  id: 'poi-a',
                  product_name_snapshot: 'Caffe Latte',
                  brand_name_snapshot: '8it Cafe',
                  quantity: 2,
                  sent_quantity: 2,
                  cancelled_quantity: 0,
                  is_kitchen_item: true,
                  kot_status: 'SENT',
                  category_id: 'cat-1'
                },
                {
                  id: 'poi-b',
                  product_name_snapshot: 'Classic Brownie',
                  brand_name_snapshot: "Seri's Hub",
                  quantity: 1,
                  sent_quantity: 1,
                  cancelled_quantity: 0,
                  is_kitchen_item: true,
                  kot_status: 'SENT',
                  category_id: 'cat-2'
                }
              ]
            };
          }
          if (s.includes('UPDATE parcel_order_items')) {
            itemUpdates.push({ qty: params[0], sent: params[1], cancelled: params[2], kotStatus: params[3], id: params[4] });
          }
          if (s.includes('FROM kots')) {
            return { rows: [{ id: 'kot-p1', kot_number: 'KOT-P1' }] };
          }
          if (s.includes('FROM printers')) {
            return { rows: [{ id: 'prn-kit', printer_code: 'KIT1', printer_name: 'Kitchen Printer', characters_per_line: 48, paper_width_mm: 80 }] };
          }
          if (s.includes('INSERT INTO print_jobs')) {
            printJobs.push(JSON.parse(params[4]));
          }
          if (s.includes('SELECT COALESCE(SUM(quantity * unit_price)')) {
            return { rows: [{ total: '330.00' }] };
          }
          return { rows: [] };
        },
        release: () => {}
      })
    };

    const partialRes = await cancelParcelOrder(
      COMPANY_ID,
      CASHIER_ID,
      'CASHIER',
      parcelOrderId,
      { reason: 'Customer removed 1 latte', items: [{ itemId: 'poi-a', quantity: 1 }] },
      partialMockDb
    );

    assert.equal(partialRes.isFullCancel, false);
    assert.equal(itemUpdates.length, 1);
    assert.equal(itemUpdates[0].qty, 1);
    assert.equal(itemUpdates[0].cancelled, 1);
    assert.equal(printJobs.length, 1);
    assert.equal(printJobs[0].items.length, 1);
    assert.equal(printJobs[0].items[0].itemName, 'Caffe Latte');
    assert.equal(printJobs[0].items[0].quantity, 1);
  });

  it('verifies Android EscPosBuilder.kt and UI screens contain required cancellation & report templates', () => {
    const escpos = fs.readFileSync(
      path.join(__dirname, '../../android-print-agent/app/src/main/java/com/eightitcafe/printagent/escpos/EscPosBuilder.kt'),
      'utf8'
    );
    assert.ok(escpos.includes('CANCELLATION KOT'));
    assert.ok(escpos.includes('IMPORTANT: CANCELLATION'));
    assert.ok(escpos.includes('DO NOT PREPARE'));
    assert.ok(escpos.includes('CANCELLED BY:'));

    const waiterUi = fs.readFileSync(
      path.join(__dirname, '../../frontend/src/components/waiter/WaiterOrderScreen.jsx'),
      'utf8'
    );
    assert.ok(waiterUi.includes('Cancel Order'));
    assert.ok(waiterUi.includes('Confirm Cancellation & Send KOT'));

    const headerUi = fs.readFileSync(
      path.join(__dirname, '../../frontend/src/components/layout/Header.jsx'),
      'utf8'
    );
    assert.ok(headerUi.includes('Parcel Orders'));

    const reportsUi = fs.readFileSync(
      path.join(__dirname, '../../frontend/src/components/reports/ReportsScreen.jsx'),
      'utf8'
    );
    assert.ok(reportsUi.includes('Cashier-wise Sales Report'));
  });
});

describe('Phase 6 Pre-Deployment Security, dbPool & Refund Date Regression Tests', () => {
  it('blocks WAITER from partially cancelling parcel items and blocks empty-items bypass (403)', async () => {
    const app = createApp({ dbPool: createAuthMockPool() });
    const parcelId = '99993333-3333-4333-8333-333333333333';

    const resPartial = await request(app)
      .post(`/api/v1/parcel-orders/${parcelId}/cancel`)
      .set('Authorization', `Bearer ${makeToken(WAITER_1_ID, 'WAITER')}`)
      .send({ reason: 'Waiter bypass attempt', items: [{ itemId: 'poi-1', quantity: 1 }] });
    assert.equal(resPartial.status, 403);

    const resEmpty = await request(app)
      .post(`/api/v1/parcel-orders/${parcelId}/cancel`)
      .set('Authorization', `Bearer ${makeToken(WAITER_1_ID, 'WAITER')}`)
      .send({ reason: 'Waiter empty items bypass', items: [] });
    assert.equal(resEmpty.status, 403);
  });

  it('blocks CASHIER from partially cancelling dine-in items and blocks empty-items bypass (403)', async () => {
    const app = createApp({ dbPool: createAuthMockPool() });
    const sessionId = '77773333-3333-4333-8333-333333333333';

    const resPartial = await request(app)
      .post(`/api/v1/tables/sessions/${sessionId}/cancel`)
      .set('Authorization', `Bearer ${makeToken(CASHIER_ID, 'CASHIER')}`)
      .send({ reason: 'Cashier dine-in item bypass', items: [{ orderItemId: 'toi-1', quantity: 1 }] });
    assert.equal(resPartial.status, 403);

    const resEmpty = await request(app)
      .post(`/api/v1/tables/sessions/${sessionId}/cancel`)
      .set('Authorization', `Bearer ${makeToken(CASHIER_ID, 'CASHIER')}`)
      .send({ reason: 'Cashier empty items bypass', items: [] });
    assert.equal(resEmpty.status, 403);
  });

  it('allows authorized CASHIER to partially cancel parcel items via HTTP route (200)', async () => {
    const parcelId = '99994444-4444-4444-8444-444444444444';
    const mockPool = createAuthMockPool(async (sql) => {
      if (sql.includes('FROM parcel_orders po') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: parcelId,
            parcel_order_number: 'PCL-AUTH-1',
            status: 'KOT_SENT',
            invoice_id: null,
            invoice_payment_status: null,
            total_amount: '360.00'
          }]
        };
      }
      if (sql.includes('SELECT full_name, username FROM users')) {
        return { rows: [{ full_name: 'Cashier Auth', username: 'cashier' }] };
      }
      if (sql.includes('FROM parcel_order_items poi')) {
        return {
          rows: [{
            id: 'poi-x1',
            product_name_snapshot: 'Caffe Latte',
            brand_name_snapshot: '8it Cafe',
            quantity: 2,
            sent_quantity: 2,
            cancelled_quantity: 0,
            is_kitchen_item: true,
            kot_status: 'SENT',
            category_id: 'cat-1'
          }]
        };
      }
      if (sql.includes('COALESCE(SUM(quantity * unit_price)')) {
        return { rows: [{ total_amount: '180.00' }] };
      }
      return { rows: [] };
    });

    const app = createApp({ dbPool: mockPool });
    const res = await request(app)
      .post(`/api/v1/parcel-orders/${parcelId}/cancel`)
      .set('Authorization', `Bearer ${makeToken(CASHIER_ID, 'CASHIER')}`)
      .send({ reason: 'Customer removed 1 latte', items: [{ itemId: 'poi-x1', quantity: 1 }] });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.isFullCancel, false);
  });

  it('allows authorized WAITER to partially cancel their own dine-in items via HTTP route (200)', async () => {
    const sessionId = '77774444-4444-4444-8444-444444444444';
    const mockPool = createAuthMockPool(async (sql) => {
      if (sql.includes('FROM table_sessions ts') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: sessionId,
            company_id: COMPANY_ID,
            table_id: 'tbl-4',
            table_number: '4',
            table_name: 'Table 4',
            waiter_id: WAITER_1_ID,
            status: 'KOT_SENT',
            closed_at: null
          }]
        };
      }
      if (sql.includes('SELECT full_name, username FROM users')) {
        return { rows: [{ full_name: 'Waiter One', username: 'waiter1' }] };
      }
      if (sql.includes('FROM table_order_items toi')) {
        return {
          rows: [{
            id: 'toi-x1',
            product_id: 'prod-1',
            product_name_snapshot: 'Espresso',
            brand_name: '8it Cafe',
            quantity: 2,
            sent_quantity: 2,
            cancelled_quantity: 0,
            is_kitchen_item: true,
            kot_status: 'SENT',
            category_id: 'cat-1'
          }]
        };
      }
      return { rows: [] };
    });

    const app = createApp({ dbPool: mockPool });
    const res = await request(app)
      .post(`/api/v1/tables/sessions/${sessionId}/cancel`)
      .set('Authorization', `Bearer ${makeToken(WAITER_1_ID, 'WAITER')}`)
      .send({ reason: 'Guest cancelled 1 espresso', items: [{ orderItemId: 'toi-x1', quantity: 1 }] });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.isFullCancel, false);
  });

  it('forwards injected dbPool to all parcel service endpoints without hitting default pool', async () => {
    const parcelId = '99995555-5555-4555-8555-555555555555';
    let listCalled = false;
    let detailCalled = false;
    let reopenCalled = false;
    let updateCalled = false;
    let cancelCalled = false;

    const mockPool = createAuthMockPool(async (sql) => {
      if (sql.includes('FROM parcel_orders po') && sql.includes('LIMIT')) {
        listCalled = true;
        return { rows: [] };
      }
      if (sql.includes('FROM parcel_orders po') && sql.includes('WHERE po.id = $1') && !sql.includes('FOR UPDATE')) {
        detailCalled = true;
        return { rows: [{ id: parcelId, parcel_order_number: 'PCL-POOL-1', status: 'CREATED' }] };
      }
      if (sql.includes('FROM parcel_orders po') && sql.includes('FOR UPDATE')) {
        if (sql.includes('inv.payment_status AS invoice_payment_status')) {
          // distinguish reopen vs cancel vs update by order status returned
          return {
            rows: [{
              id: parcelId,
              company_id: COMPANY_ID,
              parcel_order_number: 'PCL-POOL-1',
              status: reopenCalled ? 'REOPENED' : 'CREATED',
              invoice_id: null,
              invoice_payment_status: null,
              revision_number: 1,
              total_amount: '100.00'
            }]
          };
        }
        return {
          rows: [{
            id: parcelId,
            company_id: COMPANY_ID,
            parcel_order_number: 'PCL-POOL-1',
            status: 'REOPENED',
            invoice_id: null,
            revision_number: 2
          }]
        };
      }
      if (sql.includes('SELECT full_name, username FROM users')) {
        return { rows: [{ full_name: 'Cashier Pool', username: 'cashier' }] };
      }
      if (sql.includes('UPDATE parcel_orders') && sql.includes("status = 'REOPENED'")) {
        reopenCalled = true;
        return { rows: [] };
      }
      if (sql.includes('UPDATE parcel_orders') && sql.includes('customer_name = COALESCE')) {
        updateCalled = true;
        return { rows: [] };
      }
      if (sql.includes('UPDATE parcel_orders') && sql.includes('cancelled_at')) {
        cancelCalled = true;
        return { rows: [] };
      }
      if (sql.includes('FROM parcel_order_items poi')) {
        return {
          rows: [{
            id: 'poi-pool-1',
            product_name_snapshot: 'Latte',
            brand_name_snapshot: '8it Cafe',
            quantity: 1,
            sent_quantity: 0,
            cancelled_quantity: 0,
            is_kitchen_item: false,
            kot_status: 'PENDING'
          }]
        };
      }
      if (sql.includes('COALESCE(SUM(quantity * unit_price)')) {
        return { rows: [{ total_amount: '100.00' }] };
      }
      return { rows: [] };
    });

    const app = createApp({ dbPool: mockPool });
    const token = makeToken(CASHIER_ID, 'CASHIER');

    const r1 = await request(app).get('/api/v1/parcel-orders').set('Authorization', `Bearer ${token}`);
    assert.equal(r1.status, 200);

    const r2 = await request(app).get(`/api/v1/parcel-orders/${parcelId}`).set('Authorization', `Bearer ${token}`);
    assert.equal(r2.status, 200);

    const r3 = await request(app).post(`/api/v1/parcel-orders/${parcelId}/reopen`).set('Authorization', `Bearer ${token}`).send({ reason: 'Test' });
    assert.equal(r3.status, 200);

    const r4 = await request(app).post(`/api/v1/parcel-orders/${parcelId}/update`).set('Authorization', `Bearer ${token}`).send({ items: [{ productId: 'p1', quantity: 1 }], sendKot: false });
    assert.equal(r4.status, 200);

    const r5 = await request(app).post(`/api/v1/parcel-orders/${parcelId}/cancel`).set('Authorization', `Bearer ${token}`).send({ reason: 'Test cancel' });
    assert.equal(r5.status, 200);

    assert.equal(listCalled, true);
    assert.equal(detailCalled, true);
    assert.equal(reopenCalled, true);
    assert.equal(updateCalled, true);
    assert.equal(cancelCalled, true);
  });

  it('attributes refunds to refund_vouchers.created_at (not invoice date) and includes refund-only cashiers', async () => {
    let capturedSql = '';
    const mockDb = {
      query: async (sql) => {
        capturedSql = String(sql);
        return {
          rows: [{
            cashier_id: CASHIER_ID,
            cashier_name: 'Refund Only Cashier',
            username: 'refund_cashier',
            invoice_count: 0,
            subtotal_gross: '0.00',
            discounts: '0.00',
            taxable_amount: '0.00',
            gross_invoice_total: '0.00',
            refund_amount: '150.00',
            refund_count: 1,
            voided_amount: '0.00',
            cancelled_count: 0,
            cancelled_amount: '0.00',
            cash_collected: '0.00',
            upi_collected: '0.00',
            card_collected: '0.00',
            other_collected: '0.00',
            total_collected: '0.00',
            net_sales: '-150.00'
          }]
        };
      }
    };

    const report = await getCashierWiseSalesReport(COMPANY_ID, { preset: 'today' }, mockDb);
    const refAggMatch = capturedSql.match(/ref_agg AS \(([\s\S]*?)\),\s*void_agg/);
    assert.ok(refAggMatch);
    assert.ok(refAggMatch[1].includes('rv.created_at >= $2'));
    assert.ok(refAggMatch[1].includes('rv.created_at < $3'));
    assert.ok(!refAggMatch[1].includes('i.created_at'));

    assert.equal(report.cashiers.length, 1);
    assert.equal(report.cashiers[0].invoiceCount, 0);
    assert.equal(report.cashiers[0].refundAmount, '150.00');
    assert.equal(report.cashiers[0].netSales, '-150.00');
  });
});

describe('Phase 8: Pagination, Query Optimization, DB Timeout & RBAC Hardening', () => {
  it('validates and rejects malformed pagination in listOrphanCaptures, getCashierDetailReport, and listParcelOrders', async () => {
    await assert.rejects(
      () => listOrphanCaptures(COMPANY_ID, { limit: '-5', offset: '0' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_PAGINATION'
    );
    await assert.rejects(
      () => listOrphanCaptures(COMPANY_ID, { limit: '10', offset: 'abc' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_PAGINATION'
    );

    await assert.rejects(
      () => getCashierDetailReport(COMPANY_ID, CASHIER_ID, { page: '0', limit: '20' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_PAGINATION'
    );
    await assert.rejects(
      () => getCashierDetailReport(COMPANY_ID, CASHIER_ID, { page: '1', limit: '10', offset: '-1' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_PAGINATION'
    );

    await assert.rejects(
      () => listParcelOrders(COMPANY_ID, { page: 'abc', limit: '20' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_PAGINATION'
    );
  });

  it('returns pagination metadata in getCashierDetailReport and listParcelOrders and skips legacy query when 038 rows exist', async () => {
    const detailMock = {
      query: async (sql) => {
        const s = String(sql);
        if (s.includes('FROM users u')) {
          return { rows: [{ id: CASHIER_ID, full_name: 'Alice', username: 'alice', role_code: 'CASHIER' }] };
        }
        if (s.includes('WITH filtered_inv')) {
          return {
            rows: [{
              id: 'inv-p1',
              invoice_number: 'INV-100',
              created_at: '2026-12-05T09:00:00Z',
              order_type: 'PARCEL',
              parcel_order_number: 'PCL-100',
              payment_status: 'PAID',
              grand_total: '250.00',
              payment_modes: 'UPI',
              refund_amount: '0.00',
              refund_details: [],
              total_count: 120
            }]
          };
        }
        return { rows: [] };
      }
    };

    const detail = await getCashierDetailReport(COMPANY_ID, CASHIER_ID, { page: 2, limit: 200 }, detailMock);
    assert.equal(detail.pagination.page, 2);
    assert.equal(detail.pagination.limit, 100); // clamped to 100
    assert.equal(detail.pagination.offset, 100);
    assert.equal(detail.pagination.totalCount, 120);
    assert.equal(detail.pagination.totalPages, 2);

    let legacyInvoiceQueryCalled = false;
    const parcelMock = {
      query: async (sql) => {
        const s = String(sql);
        if (s.includes('FROM parcel_orders po')) {
          return {
            rows: [{
              id: 'po-1',
              parcel_order_number: 'PCL-038-1',
              status: 'KOT_SENT',
              created_at: '2026-12-05T10:00:00Z',
              total_count: 1
            }]
          };
        }
        if (s.includes('FROM invoices i')) {
          legacyInvoiceQueryCalled = true;
        }
        return { rows: [] };
      }
    };

    const parcelRes = await listParcelOrders(COMPANY_ID, { page: 1, limit: 50 }, parcelMock);
    assert.equal(parcelRes.orders.length, 1);
    assert.equal(parcelRes.pagination.totalCount, 1);
    assert.equal(legacyInvoiceQueryCalled, false);
  });

  it('prevents revoked Phase 6 permissions from being restored by role fallback once 038 is active', () => {
    const mw = requireRoleOrPermission(['CASHIER'], 'orders:parcel_reopen');

    // Post-038 role with orders:parcel_view, but orders:parcel_reopen explicitly revoked -> must deny (403)
    let statusRevoked = null;
    mw(
      { user: { id: CASHIER_ID, role: 'CASHIER', permissions: ['orders:parcel_view'] }, id: 'r1' },
      { status: (c) => ({ json: () => { statusRevoked = c; } }) },
      () => { statusRevoked = 200; }
    );
    assert.equal(statusRevoked, 403);

    // Pre-038 role with zero Phase 6 permissions -> fallback allows CASHIER
    let statusPre038 = null;
    mw(
      { user: { id: CASHIER_ID, role: 'CASHIER', permissions: ['order:create'] }, id: 'r2' },
      { status: (c) => ({ json: () => { statusPre038 = c; } }) },
      () => { statusPre038 = 200; }
    );
    assert.equal(statusPre038, 200);
  });

  it('validates DB_STATEMENT_TIMEOUT_MS in validateEnv', () => {
    const valid = validateEnv({
      NODE_ENV: 'development',
      DB_HOST: 'localhost',
      DB_NAME: 'cafe_dev',
      DB_USER: 'postgres',
      DB_PASSWORD: 'secret',
      DB_STATEMENT_TIMEOUT_MS: '15000'
    });
    assert.equal(valid.db.statement_timeout, 15000);

    assert.throws(
      () => validateEnv({
        NODE_ENV: 'development',
        DB_HOST: 'localhost',
        DB_NAME: 'cafe_dev',
        DB_USER: 'postgres',
        DB_PASSWORD: 'secret',
        DB_STATEMENT_TIMEOUT_MS: '250'
      }),
      /DB_STATEMENT_TIMEOUT_MS/
    );
  });

  it('exposes pool metrics on /api/v1/health/ready and maps PG 57014 statement_timeout to 504 safely', async () => {
    const app = createApp({
      dbPool: createAuthMockPool(),
      dbCheck: async () => true
    });
    const res = await request(app).get('/api/v1/health/ready');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'ready');
    assert.ok(res.body.data.pool);
    assert.equal(typeof res.body.data.pool.totalCount, 'number');

    const poolStats = getPoolMetrics({ totalCount: 5, idleCount: 3, waitingCount: 1 });
    assert.deepEqual(poolStats, { totalCount: 5, idleCount: 3, waitingCount: 1 });

    // Logger sanitization redacts secrets & connection strings
    const cleaned = sanitize({
      password: 'secret',
      token: 'jwt-123',
      databaseUrl: 'postgres://user:mysecret@db.internal:5432/prod'
    });
    assert.equal(cleaned.password, '[REDACTED]');
    assert.equal(cleaned.token, '[REDACTED]');
    assert.equal(cleaned.databaseUrl, '[REDACTED]');
    assert.equal(sanitize('postgres://user:mysecret@db.internal:5432/prod'), 'postgres://user:***@db.internal:5432/prod');

    // Error handler maps PG 57014 without leaking SQL
    const errApp = require('../src/middleware/error-handler');
    let outStatus = null;
    let outBody = null;
    errApp(
      { code: '57014', message: 'canceling statement due to statement timeout' },
      { method: 'GET', originalUrl: '/api/v1/reports/cashier-wise', id: 'req_1' },
      { status: (c) => ({ json: (b) => { outStatus = c; outBody = b; } }) },
      () => {}
    );
    assert.equal(outStatus, 504);
    assert.equal(outBody.error.code, 'QUERY_TIMEOUT');
    assert.ok(!outBody.error.message.includes('SELECT'));
  });

  it('verifies migrations 038 and 039 are transaction-safe and have valid rollback scripts', () => {
    const migDir = path.join(__dirname, '../../database/migrations');
    for (const prefix of [
      '038_cashier_reports_parcel_reopen_and_cancellations',
      '039_performance_indexes'
    ]) {
      const upSql = fs.readFileSync(path.join(migDir, `${prefix}.up.sql`), 'utf8');
      const downSql = fs.readFileSync(path.join(migDir, `${prefix}.down.sql`), 'utf8');
      const strippedUpSql = upSql.replace(/--[^\n]*/g, '');
      assert.ok(!/CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY/i.test(strippedUpSql), `${prefix} must not use CREATE INDEX CONCURRENTLY inside migrate.js tx`);
      assert.ok(sanitizeMigrationSql(upSql).length > 0);
      assert.ok(sanitizeMigrationSql(downSql).length > 0);
    }

    const up039 = fs.readFileSync(path.join(migDir, '039_performance_indexes.up.sql'), 'utf8');
    const down039 = fs.readFileSync(path.join(migDir, '039_performance_indexes.down.sql'), 'utf8');
    assert.ok(up039.includes('idx_invoices_company_cashier_created'));
    assert.ok(up039.includes('idx_refund_vouchers_company_status_created'));
    assert.ok(up039.includes('idx_parcel_orders_company_created'));
    assert.ok(up039.includes('idx_kots_parcel_unbilled'));
    assert.ok(up039.includes('idx_table_sessions_company_open'));
    assert.ok(down039.includes('DROP INDEX IF EXISTS idx_invoices_company_cashier_created'));
    assert.ok(down039.includes('DROP INDEX IF EXISTS idx_table_sessions_company_open'));
  });
});
