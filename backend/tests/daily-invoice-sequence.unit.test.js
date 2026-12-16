/**
 * Daily Invoice Number Reset Tests (12:00 AM Asia/Kolkata)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { generateInvoiceNumber } = require('../src/services/billing.service');

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';

function makeMockClient(existingInvoices = []) {
  return {
    query: async (sql, params = []) => {
      const s = String(sql);
      if (s.includes('FROM invoices') && s.includes('LIKE $2')) {
        const prefix = String(params[1]).replace(/%$/, '');
        const matching = existingInvoices
          .filter((n) => n.startsWith(prefix))
          .sort((a, b) => b.localeCompare(a));
        return { rows: matching.length > 0 ? [{ invoice_number: matching[0] }] : [] };
      }
      return { rows: [] };
    }
  };
}

describe('Daily Invoice Numbering (12:00 AM IST Reset)', () => {
  it('increments sequentially within the same IST day', async () => {
    const dayTime = new Date('2026-12-15T12:22:00.000Z'); // 17:52 IST on 15 Dec 2026
    const inv1 = await generateInvoiceNumber(makeMockClient([]), COMPANY_ID, dayTime);
    assert.strictEqual(inv1, 'INV-20261215-00001');

    const inv36 = await generateInvoiceNumber(
      makeMockClient(['INV-20261215-00035']),
      COMPANY_ID,
      dayTime
    );
    assert.strictEqual(inv36, 'INV-20261215-00036');
  });

  it('resets back to 00001 at exactly 12:00 AM IST (18:30 UTC)', async () => {
    const beforeMidnightIst = new Date('2026-12-15T18:29:59.000Z'); // 23:59:59 IST on Dec 15
    const atMidnightIst = new Date('2026-12-15T18:30:00.000Z');     // 00:00:00 IST on Dec 16

    const existing = ['INV-20261215-00042'];

    const lastOfDec15 = await generateInvoiceNumber(makeMockClient(existing), COMPANY_ID, beforeMidnightIst);
    assert.strictEqual(lastOfDec15, 'INV-20261215-00043');

    const firstOfDec16 = await generateInvoiceNumber(makeMockClient(existing), COMPANY_ID, atMidnightIst);
    assert.strictEqual(firstOfDec16, 'INV-20261216-00001');
  });
});
