/**
 * GST invoices against a real PostgreSQL, with Razorpay faked.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { parseEnv } from '../../src/config/env';
import { DEFAULT_GST_SETTINGS, financialYear, quoteRecharge } from '../../src/modules/invoices/gst';
import { TaxDocumentService, documentLines } from '../../src/modules/invoices/taxDocument.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  RAZORPAY_KEY_ID: 'rzp_test_key',
  RAZORPAY_KEY_SECRET: 'rzp_secret_123456',
  RAZORPAY_WEBHOOK_SECRET: 'whsec_test_123456',
});
const settings = { ...DEFAULT_GST_SETTINGS, gstRatePercent: 18, sacCode: '998314', taxMode: 'EXCLUSIVE' as const };

describe('GST sums', () => {
  it('adds tax on top or takes it from the amount, and does nothing until configured', () => {
    expect(quoteRecharge(settings, 'INR', 100)).toMatchObject({ payable: 118, walletCredit: 100 });
    expect(quoteRecharge({ ...settings, taxMode: 'INCLUSIVE' }, 'INR', 118).snapshot).toMatchObject({
      taxableValue: 100,
      taxAmount: 18,
      total: 118,
    });
    expect(quoteRecharge(DEFAULT_GST_SETTINGS, 'INR', 100).snapshot).toBeNull();
    expect(quoteRecharge(settings, 'USD', 100).snapshot).toBeNull();
  });

  it('starts the financial year on 1 April, Indian time', () => {
    expect(financialYear(new Date('2027-03-31T18:29:00Z'))).toBe('26-27');
    expect(financialYear(new Date('2027-03-31T18:30:00Z'))).toBe('27-28');
  });
});

describe.skipIf(!url)('GST invoices (real PostgreSQL)', () => {
  let db: PrismaClient;
  let wallet: WalletService;
  let taxes: TaxDocumentService;

  const gateway = vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}') as { amount: number; currency: string };
    return { ok: true, json: async () => ({ id: `order_${crypto.randomUUID()}`, ...body }) };
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    wallet = new WalletService(() => db, env, gateway as never);
    taxes = new TaxDocumentService(() => db);
  });

  afterAll(async () => {
    await db?.platformSetting.deleteMany({ where: { key: 'billing.gst' } });
    await db?.$disconnect();
  });

  const customer = (billingDetails?: object) =>
    db.customer.create({
      data: {
        workspaceCode: `gst-${crypto.randomUUID()}`,
        companyName: 'Buyer Co',
        contactPerson: 'B',
        email: 'b@x.test',
        phone: '9999999999',
        ...(billingDetails ? { billingDetails } : {}),
      },
    });

  const recharge = async (customerId: string, amount: number) => {
    const order = await wallet.createRechargeIntent(customerId, { amount, paymentMethod: 'Razorpay' });
    const pay = () =>
      wallet.processWebhook({
        gatewayReference: `pay_${order.gatewayReference}`,
        orderId: order.gatewayReference,
        amount: order.amount,
        currency: 'INR',
        paymentMethod: 'Razorpay',
        status: 'Success',
      });
    await pay();
    return { order, pay };
  };

  it('issues nothing until rate, SAC and mode are set', async () => {
    const { id } = await customer();
    await db.platformSetting.deleteMany({ where: { key: 'billing.gst' } });
    const { order } = await recharge(id, 100);
    expect(order.amount).toBe(100);
    expect(await db.taxDocument.count({ where: { customerId: id } })).toBe(0);
    const row = await db.walletTransaction.findFirstOrThrow({ where: { customerId: id } });
    expect(row.invoiceNumber).toBeNull();
  });

  it('numbers invoices in order, credits the amount without tax, and caps credit notes', async () => {
    await taxes.saveSettings(settings);
    const local = await customer();
    const other = await customer({ legalName: 'Mumbai Buyer', gstin: '27AAAAA0000A1Z5' });
    const { order, pay } = await recharge(local.id, 100);
    await pay(); // the same webhook again
    await recharge(other.id, 200);

    expect(order.amount).toBe(118);
    expect(Number((await db.customer.findUniqueOrThrow({ where: { id: local.id } })).walletBalance)).toBe(100);
    const [first] = await db.taxDocument.findMany({ where: { customerId: local.id } });
    const [second] = await db.taxDocument.findMany({ where: { customerId: other.id } });
    const seq = (n: string) => Number(n.split('/')[2]);
    expect(first!.number).toMatch(/^INV\/\d\d-\d\d\/\d{6}$/);
    expect(seq(second!.number)).toBe(seq(first!.number) + 1);
    expect(first!.snapshot).toMatchObject({ cgst: 9, sgst: 9, igst: 0 });
    expect(second!.snapshot).toMatchObject({ cgst: 0, sgst: 0, igst: 36 });
    expect(await db.taxDocument.count({ where: { customerId: local.id } })).toBe(1);

    const note = await taxes.issueCreditNote(first!.id, 59, 'Part refund');
    expect(note.number).toMatch(/^CN\//);
    expect(Number(note.taxableValue)).toBe(50);
    await expect(taxes.issueCreditNote(first!.id, 59.01, 'Too much')).rejects.toThrow('59.00');
    const after = await taxes.issueCreditNote(first!.id, 59, 'The rest');
    expect(seq(after.number)).toBe(seq(note.number) + 1); // the refused one left no gap

    const pdf = await taxes.pdf(first!.id, local.id);
    expect(pdf.content.subarray(0, 8).toString()).toBe('%PDF-1.4');
    expect(documentLines(first!).map((l) => l.text)).toContain('DORFIE LABS PRIVATE LIMITED');
    expect(documentLines(second!).map((l) => l.text)).toEqual(
      expect.arrayContaining(['State: Delhi (07)', 'Place of supply: Maharashtra (27)'])
    );
    expect(documentLines(note).map((l) => l.text)).toContain('Place of supply: Delhi (07)');
    await expect(taxes.pdf(first!.id, other.id)).rejects.toThrow('not found');

    const listed = await wallet.listTransactions(local.id, { page: 1, limit: 10 });
    expect(listed.items[0]).toMatchObject({ invoiceNumber: first!.number, taxDocumentId: first!.id });
  });

  it('issues a missed invoice from the sweep', async () => {
    await taxes.saveSettings(settings);
    const { id } = await customer();
    const spy = vi.spyOn(TaxDocumentService.prototype, 'issueForOrder').mockRejectedValueOnce(new Error('down'));
    await recharge(id, 100);
    spy.mockRestore();
    expect(await db.taxDocument.count({ where: { customerId: id } })).toBe(0);
    await taxes.issuePending();
    expect(await db.taxDocument.count({ where: { customerId: id } })).toBe(1);
  });
});
