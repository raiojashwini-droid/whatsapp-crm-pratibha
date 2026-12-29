/**
 * Super Admin totals against a real PostgreSQL.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { BillingService } from '../../src/modules/billing/billing.service';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

describe.skipIf(!url)('Super Admin billing totals (real PostgreSQL)', () => {
  let db: PrismaClient;

  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  const workspace = async (currency: string) =>
    (
      await db.customer.create({
        data: {
          workspaceCode: `tot-${crypto.randomUUID()}`,
          companyName: `Totals ${currency}`,
          contactPerson: 'T',
          email: 't@x.test',
          phone: '9999999999',
          currency,
          walletBalance: 10,
        },
      })
    ).id;

  const rows = (
    customerId: string,
    count: number,
    row: { type: 'Recharge' | 'Debit' | 'Credit'; amount: number; status?: 'Success' | 'Failed'; paymentMethod?: string }
  ) =>
    db.walletTransaction.createMany({
      data: Array.from({ length: count }, () => ({ customerId, balanceAfter: 0, status: 'Success' as const, ...row })),
    });

  it('sums every row, not the latest 50, and keeps currencies apart', async () => {
    const service = new BillingService(() => db);
    const before = (await service.getOverview()).summary.byCurrency;

    const inr = await workspace('INR');
    const usd = await workspace('USD');
    await rows(inr, 60, { type: 'Recharge', amount: 10 });
    await rows(inr, 55, { type: 'Debit', amount: 2 });
    await rows(inr, 3, { type: 'Credit', amount: 1 });
    await rows(inr, 4, { type: 'Debit', amount: 100, status: 'Failed' });
    await rows(inr, 2, { type: 'Debit', amount: 25, paymentMethod: 'Razorpay Refund' });
    await rows(usd, 70, { type: 'Recharge', amount: 3 });
    await rows(usd, 51, { type: 'Debit', amount: 1 });

    const overview = await service.getOverview();
    expect(overview.recentTransactions).toHaveLength(50);
    expect(overview.customers.find((c) => c.id === inr)!.totals).toEqual({
      totalRecharged: 600,
      totalDeductions: 110,
      totalRefunds: 3,
      totalRefundedOut: 50,
      completedTopupsCount: 60,
      billedMessages: 0,
      failedCount: 4,
    });
    expect(overview.customers.find((c) => c.id === usd)!.totals).toMatchObject({
      totalRecharged: 210,
      totalDeductions: 51,
    });

    const delta = (currency: string, key: 'totalRecharged' | 'totalDeductions' | 'walletBalance') =>
      overview.summary.byCurrency[currency]![key] - (before[currency]?.[key] ?? 0);
    expect(delta('INR', 'totalRecharged')).toBe(600);
    expect(delta('INR', 'totalDeductions')).toBe(110);
    expect(delta('USD', 'totalRecharged')).toBe(210);
    expect(delta('USD', 'totalDeductions')).toBe(51);
    expect(delta('USD', 'walletBalance')).toBe(10);
  });
});
