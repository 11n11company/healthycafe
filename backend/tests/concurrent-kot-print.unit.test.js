/**
 * Concurrent KOT Enqueue & Per-Printer Claim Serialization Tests
 * Verifies that simultaneous Waiter + Cashier KOT print clicks:
 * 1. Serialize per-printer enqueue with clock_timestamp() microsecond ordering.
 * 2. Serialize claimNextPrintJobs per physical printer so two agents never collide on TCP 9100.
 * 3. Queue and print both KOTs cleanly in strict FIFO order.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');

const { pool } = require('../src/config/database');
const { dispatchKotToKitchenPrinters } = require('../src/services/kot.service');
const { claimNextPrintJobs, getActivePrintAlerts, retryPrintJob } = require('../src/services/printer.service');
const { createApiRateLimiter } = require('../src/middleware/rate-limiter');
const { signAccessToken } = require('../src/utils/jwt');

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const KITCHEN_PRINTER_ID = 'aaaa2222-2222-4222-8222-222222222222';
const WAITER_AGENT_ID = 'bbbb3333-3333-4333-8333-333333333333';
const CASHIER_AGENT_ID = 'cccc4444-4444-4444-8444-444444444444';

describe('Simultaneous Waiter & Cashier KOT Print Queue Serialization', () => {
  it('enqueues simultaneous Waiter + Cashier KOTs with per-printer lock and clock_timestamp()', async () => {
    const locks = [];
    const insertedJobs = [];
    let tick = 1000;

    const mockClient = {
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.includes('pg_advisory_xact_lock')) {
          locks.push(params[0]);
          return { rows: [] };
        }
        if (s.includes('FROM printers')) {
          return {
            rows: [{
              id: KITCHEN_PRINTER_ID,
              printer_code: 'KIT1',
              printer_name: 'Kitchen Printer',
              printer_role: 'KITCHEN_KOT',
              ip_address: '192.168.1.100',
              port: 9100,
              paper_width_mm: 80,
              characters_per_line: 48,
              is_default: true
            }]
          };
        }
        if (s.includes('FROM category_printer_mappings')) {
          return { rows: [] };
        }
        if (s.includes('INSERT INTO print_jobs')) {
          assert.match(s, /clock_timestamp\(\)/);
          insertedJobs.push({ id: params[0], kotId: params[2], printerId: params[3], seqTs: ++tick });
          return { rows: [] };
        }
        return { rows: [] };
      }
    };

    const [waiterRes, cashierRes] = await Promise.all([
      dispatchKotToKitchenPrinters(mockClient, {
        companyId: COMPANY_ID,
        kotId: 'kot-waiter-1',
        kotNumber: 'KOT-T1-B1-0001',
        orderType: 'DINE_IN',
        tableNumber: 'Table 1',
        waiterName: 'Naseem',
        items: [{ brandName: '8it Cafe', itemName: 'Caffe Latte', quantity: 1 }]
      }),
      dispatchKotToKitchenPrinters(mockClient, {
        companyId: COMPANY_ID,
        kotId: 'kot-cashier-1',
        kotNumber: 'KOT-PCL-00001',
        orderType: 'PARCEL',
        parcelOrderNumber: 'PCL-20261215-0001',
        cashierName: 'Shibil',
        items: [{ brandName: '8it Cafe', itemName: 'Club Sandwich', quantity: 1 }]
      })
    ]);

    assert.strictEqual(waiterRes.printJobs.length, 1);
    assert.strictEqual(cashierRes.printJobs.length, 1);
    assert.strictEqual(locks.length, 2);
    assert.strictEqual(locks[0], locks[1], 'Both KOTs targeting the same printer must acquire the same printer lock');
    assert.strictEqual(insertedJobs.length, 2);
  });

  it('prevents two agents from claiming jobs for the same printer simultaneously and delivers both in FIFO order', async () => {
    const jobs = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        company_id: COMPANY_ID,
        printer_id: KITCHEN_PRINTER_ID,
        job_type: 'KOT',
        status: 'PENDING',
        attempts_count: 0,
        max_attempts: 3,
        claimed_by_agent_id: null,
        lock_expires_at: null,
        created_at: 1000
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        company_id: COMPANY_ID,
        printer_id: KITCHEN_PRINTER_ID,
        job_type: 'KOT',
        status: 'PENDING',
        attempts_count: 0,
        max_attempts: 3,
        claimed_by_agent_id: null,
        lock_expires_at: null,
        created_at: 1001
      }
    ];

    const capturedSql = [];
    const origConnect = pool.connect;
    pool.connect = async () => ({
      query: async (sql, params = []) => {
        const s = String(sql);
        capturedSql.push(s);

        if (s.includes('FROM print_jobs pj') && s.includes('FOR UPDATE OF pj SKIP LOCKED')) {
          assert.match(s, /NOT EXISTS\s*\(/);
          assert.match(s, /active\.printer_id = pj\.printer_id/);
          assert.match(s, /ORDER BY pj\.created_at ASC, pj\.id ASC/);

          const hasActivePrinterLease = jobs.some(
            (j) => j.printer_id === KITCHEN_PRINTER_ID && j.status === 'CLAIMED'
          );
          if (hasActivePrinterLease) {
            return { rows: [] };
          }
          const next = jobs
            .filter((j) => j.status === 'PENDING')
            .sort((a, b) => a.created_at - b.created_at)
            .slice(0, 1);
          return { rows: next.map((j) => ({ id: j.id })) };
        }

        if (s.includes('UPDATE print_jobs') && s.includes("SET status = 'CLAIMED'")) {
          const jobId = params[3];
          const job = jobs.find((j) => j.id === jobId);
          job.status = 'CLAIMED';
          job.claimed_by_agent_id = params[0];
          job.attempts_count += 1;
          return { rows: [{ ...job, claim_token: params[2], lock_expires_at: new Date(Date.now() + 60000).toISOString() }] };
        }

        if (s.includes('FROM printers') && s.includes('ANY($1::uuid[])')) {
          return {
            rows: [{
              id: KITCHEN_PRINTER_ID,
              printer_code: 'KIT1',
              printer_name: 'Kitchen Printer',
              printer_role: 'KITCHEN_KOT',
              ip_address: '192.168.1.100',
              port: 9100,
              paper_width_mm: 80,
              characters_per_line: 48,
              is_active: true
            }]
          };
        }
        return { rows: [] };
      },
      release: () => {}
    });

    try {
      // 1. Waiter agent claims first KOT
      const waiterClaim = await claimNextPrintJobs({
        companyId: COMPANY_ID,
        agentId: WAITER_AGENT_ID,
        agentDeviceType: 'WAITER_TABLET',
        limit: 1
      });
      assert.strictEqual(waiterClaim.length, 1);
      assert.strictEqual(waiterClaim[0].id, '00000000-0000-4000-8000-000000000001');

      // 2. Cashier agent polling while Waiter's job is actively printing on Kitchen Printer receives []
      const cashierClaimWhileBusy = await claimNextPrintJobs({
        companyId: COMPANY_ID,
        agentId: CASHIER_AGENT_ID,
        agentDeviceType: 'CASHIER_TABLET',
        limit: 1
      });
      assert.strictEqual(cashierClaimWhileBusy.length, 0);

      // 3. Waiter finishes printing Job #1 -> Cashier agent immediately claims Job #2
      jobs[0].status = 'COMPLETED';
      const cashierClaimAfterDone = await claimNextPrintJobs({
        companyId: COMPANY_ID,
        agentId: CASHIER_AGENT_ID,
        agentDeviceType: 'CASHIER_TABLET',
        limit: 1
      });
      assert.strictEqual(cashierClaimAfterDone.length, 1);
      assert.strictEqual(cashierClaimAfterDone[0].id, '00000000-0000-4000-8000-000000000002');
      assert.ok(capturedSql.some((s) => s.includes('pg_advisory_xact_lock')));
    } finally {
      pool.connect = origConnect;
    }
  });

  it('queues and prints all 6 KOTs when 5 waiters and 1 cashier fire simultaneously in the same millisecond', async () => {
    const jobs = [];
    let tick = 5000;

    const mockClient = {
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.includes('FROM printers')) {
          return {
            rows: [{
              id: KITCHEN_PRINTER_ID,
              printer_code: 'KIT1',
              printer_name: 'Kitchen Printer',
              printer_role: 'KITCHEN_KOT',
              ip_address: '192.168.1.100',
              port: 9100,
              paper_width_mm: 80,
              characters_per_line: 48,
              is_default: true
            }]
          };
        }
        if (s.includes('INSERT INTO print_jobs')) {
          jobs.push({
            id: params[0],
            company_id: params[1],
            kot_id: params[2],
            printer_id: params[3],
            job_type: 'KOT',
            status: 'PENDING',
            attempts_count: 0,
            max_attempts: 3,
            claimed_by_agent_id: null,
            lock_expires_at: null,
            created_at: ++tick
          });
          return { rows: [] };
        }
        return { rows: [] };
      }
    };

    // 5 Waiters + 1 Cashier click Print KOT at the exact same instant
    const results = await Promise.all([
      dispatchKotToKitchenPrinters(mockClient, { companyId: COMPANY_ID, kotId: 'k-w1', kotNumber: 'KOT-T1-01', orderType: 'DINE_IN', tableNumber: 'T1', waiterName: 'W1', items: [{ brandName: '8it', itemName: 'Latte', quantity: 1 }] }),
      dispatchKotToKitchenPrinters(mockClient, { companyId: COMPANY_ID, kotId: 'k-w2', kotNumber: 'KOT-T2-02', orderType: 'DINE_IN', tableNumber: 'T2', waiterName: 'W2', items: [{ brandName: '8it', itemName: 'Brownie', quantity: 1 }] }),
      dispatchKotToKitchenPrinters(mockClient, { companyId: COMPANY_ID, kotId: 'k-w3', kotNumber: 'KOT-T3-03', orderType: 'DINE_IN', tableNumber: 'T3', waiterName: 'W3', items: [{ brandName: '8it', itemName: 'Sandwich', quantity: 1 }] }),
      dispatchKotToKitchenPrinters(mockClient, { companyId: COMPANY_ID, kotId: 'k-w4', kotNumber: 'KOT-T4-04', orderType: 'DINE_IN', tableNumber: 'T4', waiterName: 'W4', items: [{ brandName: '8it', itemName: 'Cold Brew', quantity: 1 }] }),
      dispatchKotToKitchenPrinters(mockClient, { companyId: COMPANY_ID, kotId: 'k-w5', kotNumber: 'KOT-T5-05', orderType: 'DINE_IN', tableNumber: 'T5', waiterName: 'W5', items: [{ brandName: '8it', itemName: 'Cupcake', quantity: 1 }] }),
      dispatchKotToKitchenPrinters(mockClient, { companyId: COMPANY_ID, kotId: 'k-c1', kotNumber: 'KOT-PCL-06', orderType: 'PARCEL', parcelOrderNumber: 'PCL-06', cashierName: 'Cashier', items: [{ brandName: '8it', itemName: 'Panini', quantity: 1 }] })
    ]);

    assert.strictEqual(results.length, 6);
    assert.strictEqual(jobs.length, 6, 'All 6 simultaneous KOTs must be queued without dropping any');

    const origConnect = pool.connect;
    pool.connect = async () => ({
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.includes('FROM print_jobs pj') && s.includes('FOR UPDATE OF pj SKIP LOCKED')) {
          const hasActive = jobs.some((j) => j.printer_id === KITCHEN_PRINTER_ID && j.status === 'CLAIMED');
          if (hasActive) return { rows: [] };
          const next = jobs.filter((j) => j.status === 'PENDING').sort((a, b) => a.created_at - b.created_at).slice(0, 1);
          return { rows: next.map((j) => ({ id: j.id })) };
        }
        if (s.includes('UPDATE print_jobs') && s.includes("SET status = 'CLAIMED'")) {
          const job = jobs.find((j) => j.id === params[3]);
          job.status = 'CLAIMED';
          job.claimed_by_agent_id = params[0];
          return { rows: [{ ...job, claim_token: params[2], lock_expires_at: new Date(Date.now() + 60000).toISOString() }] };
        }
        if (s.includes('FROM printers') && s.includes('ANY($1::uuid[])')) {
          return { rows: [{ id: KITCHEN_PRINTER_ID, printer_name: 'Kitchen', printer_role: 'KITCHEN_KOT', ip_address: '192.168.1.100', port: 9100, is_active: true }] };
        }
        return { rows: [] };
      },
      release: () => {}
    });

    try {
      const printedOrder = [];
      for (let i = 0; i < 6; i++) {
        const agentId = i % 2 === 0 ? WAITER_AGENT_ID : CASHIER_AGENT_ID;
        const claimed = await claimNextPrintJobs({ companyId: COMPANY_ID, agentId, agentDeviceType: 'CASHIER_TABLET', limit: 1 });
        assert.strictEqual(claimed.length, 1);
        printedOrder.push(claimed[0].kot_id);
        const row = jobs.find((j) => j.id === claimed[0].id);
        row.status = 'COMPLETED';
      }
      assert.deepStrictEqual(printedOrder, ['k-w1', 'k-w2', 'k-w3', 'k-w4', 'k-w5', 'k-c1']);
    } finally {
      pool.connect = origConnect;
    }
  });

  it('isolates apiRateLimiter buckets per authenticated device on shared cafe Wi-Fi IP while rejecting spoofed headers', async () => {
    const app = express();
    app.use('/api', createApiRateLimiter({ max: 2, windowMs: 60000 }), (req, res) => res.json({ ok: true }));

    const waiter1Jwt = signAccessToken({ sub: WAITER_AGENT_ID, userId: WAITER_AGENT_ID, companyId: COMPANY_ID, role: 'WAITER', tokenVersion: 1 });
    const waiter2Jwt = signAccessToken({ sub: CASHIER_AGENT_ID, userId: CASHIER_AGENT_ID, companyId: COMPANY_ID, role: 'CASHIER', tokenVersion: 1 });

    // Device 1 exhausts its 2-request limit using a cryptographically signed JWT
    assert.strictEqual((await request(app).get('/api').set('Authorization', `Bearer ${waiter1Jwt}`)).status, 200);
    assert.strictEqual((await request(app).get('/api').set('Authorization', `Bearer ${waiter1Jwt}`)).status, 200);
    assert.strictEqual((await request(app).get('/api').set('Authorization', `Bearer ${waiter1Jwt}`)).status, 429);

    // Device 2 with its own valid signed JWT on the exact same Wi-Fi IP is unaffected
    assert.strictEqual((await request(app).get('/api').set('Authorization', `Bearer ${waiter2Jwt}`)).status, 200);

    // Spoofed/unsigned Authorization headers share the unauthenticated IP bucket and cannot bypass rate limits
    assert.strictEqual((await request(app).get('/api').set('Authorization', 'Bearer spoofed-token-a')).status, 200);
    assert.strictEqual((await request(app).get('/api').set('Authorization', 'Bearer spoofed-token-b')).status, 200);
    assert.strictEqual((await request(app).get('/api').set('Authorization', 'Bearer spoofed-token-c')).status, 429);
  });

  it('filters RECEIPT alerts from waiters and blocks waiters from retrying RECEIPT jobs', async () => {
    const origQuery = pool.query;
    const origConnect = pool.connect;
    let capturedIsWaiter = null;

    pool.query = async (sql, params = []) => {
      if (String(sql).includes('FROM print_jobs pj')) {
        capturedIsWaiter = params[1];
        return {
          rows: [{
            id: '00000000-0000-4000-8000-000000000099',
            job_type: 'KOT',
            status: 'FAILED',
            last_error: 'Printer offline',
            printer_name: 'Kitchen Printer',
            kot_number: 'KOT-T1-0001'
          }]
        };
      }
      return { rows: [] };
    };

    pool.connect = async () => ({
      query: async (sql) => {
        if (String(sql).includes('FROM print_jobs pj')) {
          return {
            rows: [{
              id: '00000000-0000-4000-8000-000000000088',
              company_id: COMPANY_ID,
              status: 'FAILED',
              attempts_count: 3,
              printer_id: KITCHEN_PRINTER_ID,
              job_type: 'RECEIPT',
              printer_role: 'COUNTER_RECEIPT'
            }]
          };
        }
        return { rows: [] };
      },
      release: () => {}
    });

    try {
      const waiterAlerts = await getActivePrintAlerts(COMPANY_ID, { isWaiter: true });
      assert.strictEqual(capturedIsWaiter, true);
      assert.strictEqual(waiterAlerts.length, 1);

      await assert.rejects(
        () => retryPrintJob(COMPANY_ID, '00000000-0000-4000-8000-000000000088', WAITER_AGENT_ID, { isWaiter: true }),
        (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_RECEIPT_QUEUE'
      );
    } finally {
      pool.query = origQuery;
      pool.connect = origConnect;
    }
  });
});
