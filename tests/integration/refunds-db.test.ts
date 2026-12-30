/**
 * Refunds against a real PostgreSQL, with Razorpay faked.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { parseEnv } from '../../src/config/env';
import { DEFAULT_GST_SETTINGS } from '../../src/modules/invoices/gst';
import { TaxDocumentService } from '../../src/modules/invoices/taxDocument.service';
import { RefundService } from '../../src/modules/refunds/refund.service';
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

type Reply = { status: number; body: object } | 'no-reply';

describe.skipIf(!url)('wallet refunds (real PostgreSQL)', () => {
  let db: PrismaClient;
  let wallet: WalletService;
  let refunds: RefundService;
  let actor: { userId: string };
  const calls: Array<{ url: string; key: string; amount: number }> = [];
  const replies: Reply[] = [];

  const gateway = vi.fn(async (target: string, init: { body: string; headers: Record<string, string> }) => {
    const body = JSON.parse(init.body) as { amount: number; currency?: string };
    if (!target.endsWith('/refund')) {
      return { ok: true, status: 200, json: async () => ({ id: `order_${crypto.randomUUID()}`, ...body }) };
    }
    calls.push({ url: target, key: init.headers['X-Refund-Idempotency']!, amount: body.amount });
    const reply = replies.shift() ?? { status: 200, body: { id: `rfnd_${crypto.randomUUID()}`, status: 'processed' } };
    if (reply === 'no-reply') throw new Error('timeout');
    return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    wallet = new WalletService(() => db, env, gateway as never);
    refunds = new RefundService(() => db, env, gateway as never);
    const role = await db.role.upsert({
      where: { code: 'SUPER_ADMIN' },
      update: {},
      create: { code: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', name: 'Super' },
    });
    const user = await db.user.create({
      data: { roleId: role.id, name: 'S', email: `${crypto.randomUUID()}@x.test`, passwordHash: 'x' },
    });
    actor = { userId: user.id };
    await new TaxDocumentService(() => db).saveSettings({
      ...DEFAULT_GST_SETTINGS,
      gstRatePercent: 18,
      sacCode: '998314',
      taxMode: 'EXCLUSIVE',
    });
  });

  afterAll(async () => {
    await db?.platformSetting.deleteMany({ where: { key: 'billing.gst' } });
    await db?.$disconnect();
  });

  /** A workspace with one paid recharge per amount, oldest first. */
  const funded = async (...amounts: number[]) => {
    const { id } = await db.customer.create({
      data: {
        workspaceCode: `rf-${crypto.randomUUID()}`,
        companyName: 'Refund Co',
        contactPerson: 'R',
        email: 'r@x.test',
        phone: '9999999999',
      },
    });
    for (const amount of amounts) {
      const order = await wallet.createRechargeIntent(id, { amount, paymentMethod: 'Razorpay' });
      await wallet.processWebhook({
        gatewayReference: `pay_${crypto.randomUUID()}`,
        orderId: order.gatewayReference,
        amount: order.amount,
        currency: 'INR',
        paymentMethod: 'Razorpay',
        status: 'Success',
      });
    }
    return id;
  };
  const balance = async (id: string) =>
    Number((await db.customer.findUniqueOrThrow({ where: { id } })).walletBalance);

  it('refunds newest first with the GST share, one credit note each, and only once', async () => {
    const id = await funded(100, 50);
    calls.length = 0;
    await expect(refunds.request(id, { amount: 151 }, actor)).rejects.toThrow('150.00');
    const request = await refunds.request(id, { amount: 80 }, actor);
    await expect(refunds.request(id, { amount: 1 }, actor)).rejects.toThrow('already open');

    const both = await Promise.allSettled([refunds.approve(request.id, actor), refunds.approve(request.id, actor)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

    expect(calls.map((c) => c.amount)).toEqual([5900, 3540]); // 50 and 30 rupees plus 18%
    expect(new Set(calls.map((c) => c.key)).size).toBe(2);
    expect(await balance(id)).toBe(70);
    // Money sent back to the card is not usage.
    expect(await wallet.getWalletSummary(id)).toMatchObject({ totalDeductions: 0, totalRefundedOut: 80 });
    const statement = await wallet.getStatement(id, { format: 'json' });
    expect(statement.summary).toMatchObject({ totalDeductions: 0, totalRefunds: 0, totalRefundedOut: 80, closingBalance: 70 });
    expect((await refunds.overview(id)).refundable).toBe(70);
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Completed');
    const notes = await db.taxDocument.findMany({ where: { customerId: id, type: 'CREDIT_NOTE' } });
    expect(notes.map((n) => Number(n.total)).sort()).toEqual([35.4, 59]);

    // The gateway's webhook for our own refund changes nothing further.
    const item = await db.refundItem.findFirstOrThrow({ where: { refundRequestId: request.id } });
    const event = {
      id: item.gatewayRefundId!,
      payment_id: item.paymentId,
      amount: Math.round(Number(item.gatewayAmount) * 100),
    };
    expect(await refunds.handleGatewayRefund(event, false)).toBe(true);
    expect(await refunds.handleGatewayRefund({ id: 'rfnd_dashboard', amount: 100 }, false)).toBe(false);
    expect(await db.taxDocument.count({ where: { customerId: id, type: 'CREDIT_NOTE' } })).toBe(2);
    expect(await balance(id)).toBe(70);
  });

  it('puts the money back when the gateway refuses or later fails the refund', async () => {
    const id = await funded(100);
    replies.push({ status: 400, body: { error: { description: 'Refund not allowed' } } });
    const first = await refunds.request(id, { amount: 40 }, actor);
    expect((await refunds.approve(first.id, actor))!.status).toBe('Failed');
    expect(await balance(id)).toBe(100);

    replies.push({ status: 200, body: { id: `rfnd_${crypto.randomUUID()}`, status: 'pending' } });
    const second = await refunds.request(id, { amount: 40 }, actor);
    const approved = await refunds.approve(second.id, actor);
    expect(approved!.status).toBe('Processing');
    expect(await balance(id)).toBe(60);
    const event = { id: approved!.items[0]!.gatewayRefundId! };
    await refunds.handleGatewayRefund(event, true);
    await refunds.handleGatewayRefund(event, true);
    expect(await balance(id)).toBe(100);
    expect(await db.taxDocument.count({ where: { customerId: id, type: 'CREDIT_NOTE' } })).toBe(0);
  });

  it('retries an unanswered refund with the same key and never guesses the outcome', async () => {
    const id = await funded(100);
    calls.length = 0;
    replies.push('no-reply');
    const request = await refunds.request(id, { amount: 25 }, actor);
    expect((await refunds.approve(request.id, actor))!.status).toBe('Processing');
    expect(await balance(id)).toBe(75);

    replies.push({ status: 400, body: { error: { description: 'Already refunded' } } });
    await refunds.runSweep(new Date(Date.now() + 120_000));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.key).toBe(calls[0]!.key);
    const item = await db.refundItem.findFirstOrThrow({ where: { refundRequestId: request.id } });
    expect(item.status).toBe('Review');
    expect(await balance(id)).toBe(75);

    await refunds.resolve(item.id, true);
    expect((await db.refundRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Completed');
    await expect(refunds.resolve(item.id, false)).rejects.toThrow('not waiting');
  });

  it('moves nothing when a request is rejected, and a new one can then be made', async () => {
    const id = await funded(100);
    calls.length = 0;
    const request = await refunds.request(id, { amount: 40 }, actor);
    await refunds.reject(request.id, 'Not this month', actor);
    await expect(refunds.approve(request.id, actor)).rejects.toThrow('no longer waiting');
    expect(calls).toHaveLength(0);
    expect(await balance(id)).toBe(100);
    expect(await db.refundItem.count({ where: { refundRequestId: request.id } })).toBe(0);
    expect((await refunds.overview(id)).requests[0]).toMatchObject({ status: 'Rejected', decisionNote: 'Not this month' });
    await expect(refunds.request(id, { amount: 40 }, actor)).resolves.toBeTruthy();
  });

  it('keeps out money held for messages and payments already refunded at the gateway', async () => {
    const id = await funded(100, 50);
    await db.customer.update({ where: { id }, data: { reservedBalance: 120 } });
    expect((await refunds.overview(id)).refundable).toBe(30);
    await db.customer.update({ where: { id }, data: { reservedBalance: 0 } });
    const newest = await db.walletTransaction.findFirstOrThrow({
      where: { customerId: id, type: 'Recharge', amount: 50 },
    });
    await wallet.recordPaymentEvent({
      orderReference: null,
      paymentReference: newest.gatewayReference!,
      eventReference: `rfnd_${crypto.randomUUID()}`,
      amount: 59,
      currency: 'INR',
      reason: 'Refunded',
    });
    expect((await refunds.overview(id)).refundable).toBe(100);
  });
});
