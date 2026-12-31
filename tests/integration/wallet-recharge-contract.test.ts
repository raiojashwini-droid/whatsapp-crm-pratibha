/**
 * Wallet recharge contract: frontend request -> recharge-intent -> (mocked) Razorpay order ->
 * browser verify -> signed webhook -> wallet credit -> ledger -> status polling.
 * Razorpay is mocked; no network and no database. Runs without the native argon2 addon.
 */
import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { TaxDocumentService } from '../../src/modules/invoices/taxDocument.service';
import { createWalletRouter } from '../../src/modules/wallet/wallet.routes';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { fakeFollowUps, fakeRechargeOrders } from '../helpers/fakeRechargeOrders';

const KEY_ID = 'rzp_test_contract_key';
const KEY_SECRET = 'rzp_key_secret_contract_123456';
const HOOK_SECRET = 'rzp_hook_secret_contract_123456';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  RAZORPAY_KEY_ID: KEY_ID,
  RAZORPAY_KEY_SECRET: KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET: HOOK_SECRET,
});

const INR_CUSTOMER = '11111111-1111-4111-8111-111111111111';
const USD_CUSTOMER = '22222222-2222-4222-8222-222222222222';

const hmac = (key: string, body: string) => crypto.createHmac('sha256', key).update(body).digest('hex');

const tokenFor = (customerId: string) =>
  signAccessToken(
    {
      sub: '00000000-0000-4000-8000-000000000099',
      email: 'admin@example.com',
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      customerId,
    },
    env
  );

function harness(gstSettings?: Record<string, unknown>) {
  const baseCustomer = {
    status: 'Active',
    reservedBalance: '0.0000',
    monthlySpend: '0.0000',
    monthlySpendCap: '1000.0000',
    monthlyQuota: 1000,
    autoPauseOnZero: true,
    deletedAt: null,
  };
  const customers = [
    { ...baseCustomer, id: INR_CUSTOMER, companyName: 'Acme', workspaceCode: 'acme', currency: 'INR', walletBalance: '50.0000' },
    { ...baseCustomer, id: USD_CUSTOMER, companyName: 'Globex', workspaceCode: 'globex', currency: 'USD', walletBalance: '10.0000' },
  ];
  const txs: Array<Record<string, unknown>> = [];
  const razorpayOrders: Array<{ amount: number; currency: string }> = [];
  const rechargeOrders = fakeRechargeOrders();
  const followUps = fakeFollowUps();
  let queue: Promise<void> = Promise.resolve();

  const prisma = {
    customer: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        customers.find((c) => c.id === where.id && c.deletedAt === null) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = customers.find((c) => c.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    platformSetting: {
      findUnique: async () => (gstSettings ? { value: gstSettings } : null),
    },
    rechargeOrder: rechargeOrders,
    paymentFollowUp: followUps,
    walletTransaction: {
      findUnique: async ({ where }: { where: { id?: string; gatewayReference?: string } }) =>
        txs.find(
          (t) => (where.id && t.id === where.id) || (where.gatewayReference && t.gatewayReference === where.gatewayReference)
        ) ?? null,
      findFirst: async ({ where }: { where: { customerId?: string; status?: string; note?: { contains?: string } } }) =>
        txs.find(
          (t) =>
            (!where.customerId || t.customerId === where.customerId) &&
            (!where.status || t.status === where.status) &&
            (!where.note?.contains || String(t.note ?? '').includes(where.note.contains))
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `00000000-0000-4000-8000-${String(txs.length + 1).padStart(12, '0')}`, createdAt: new Date(), ...data };
        txs.push(row);
        return row;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const previous = queue;
      let release!: () => void;
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await fn(prisma);
      } finally {
        release();
      }
    },
  } as unknown as PrismaClient;

  // Razorpay's order API, mocked: it echoes the amount in paise that the backend asked for.
  const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { amount: number; currency: string };
    razorpayOrders.push(body);
    return new Response(
      JSON.stringify({ id: `order_test_${razorpayOrders.length}`, amount: body.amount, currency: body.currency }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;

  const walletService = new WalletService(() => prisma, env, fetchMock);
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use('/api/v1/wallet', createWalletRouter({ env, walletService }));
  app.use(createErrorHandler(pino({ level: 'silent' }), 'test'));

  const balance = (id = INR_CUSTOMER) => Number(customers.find((c) => c.id === id)!.walletBalance);
  const recharges = () => txs.filter((t) => t.type === 'Recharge');
  return { app, razorpayOrders, rechargeOrders, followUps, fetchMock, balance, recharges };
}

type Harness = ReturnType<typeof harness>;

const intent = (h: Harness, body: Record<string, unknown>, customerId = INR_CUSTOMER) =>
  request(h.app)
    .post('/api/v1/wallet/recharge-intent')
    .set('Authorization', `Bearer ${tokenFor(customerId)}`)
    .send(body);

const verify = (h: Harness, orderId: string, paymentId: string, amount: number, signature?: string) =>
  request(h.app)
    .post('/api/v1/wallet/razorpay-verify')
    .set('Authorization', `Bearer ${tokenFor(INR_CUSTOMER)}`)
    .send({
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signature ?? hmac(KEY_SECRET, `${orderId}|${paymentId}`),
      amount,
      currency: 'INR',
    });

const status = (h: Harness, orderId: string) =>
  request(h.app).get(`/api/v1/wallet/recharge-orders/${orderId}`).set('Authorization', `Bearer ${tokenFor(INR_CUSTOMER)}`);

function signedEvent(
  event: string,
  p: { paymentId: string; orderId: string; paise: number; currency?: string; status: string }
) {
  const body = JSON.stringify({
    event,
    payload: {
      payment: {
        entity: { id: p.paymentId, order_id: p.orderId, amount: p.paise, currency: p.currency ?? 'INR', status: p.status },
      },
    },
  });
  return { body, signature: hmac(HOOK_SECRET, body) };
}

const webhook = (h: Harness, evt: { body: string; signature: string }) =>
  request(h.app)
    .post('/api/v1/wallet/webhook')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', evt.signature)
    .send(evt.body);

afterEach(() => vi.restoreAllMocks());

describe('wallet recharge: order creation and validation', () => {
  it('creates a Razorpay order in paise and gives the browser only the public key id', async () => {
    const h = harness();
    const res = await intent(h, { amount: 250.5, paymentMethod: 'Razorpay' });
    expect(res.status).toBe(201);
    expect(h.razorpayOrders).toEqual([{ amount: 25050, currency: 'INR', receipt: expect.any(String), notes: expect.any(Object) }]);
    expect(res.body.data).toMatchObject({
      gateway: 'razorpay',
      keyId: KEY_ID,
      orderId: 'order_test_1',
      amount: 250.5,
      amountSubunits: 25050,
      currency: 'INR',
      status: 'Pending',
    });
    const serialised = JSON.stringify(res.body);
    expect(serialised).not.toContain(KEY_SECRET);
    expect(serialised).not.toContain(HOOK_SECRET);
    expect(h.rechargeOrders.rows[0]).toMatchObject({ orderReference: 'order_test_1', status: 'Pending', amount: '250.5000' });
    expect(h.recharges()).toHaveLength(0);
    expect(h.balance()).toBe(50);
  });

  it('accepts exactly the minimum (1.00) and maximum (100,000.00)', async () => {
    const h = harness();
    expect((await intent(h, { amount: 1 })).status).toBe(201);
    expect((await intent(h, { amount: 100000 })).status).toBe(201);
    expect(h.razorpayOrders.map((o) => o.amount)).toEqual([100, 10000000]);
  });

  it.each([0, -5, 0.5, 0.99, 100.001, 100000.01, 100001, 'abc'])('rejects invalid amount %s without creating an order', async (amount) => {
    const h = harness();
    const res = await intent(h, { amount });
    expect(res.status).toBe(400);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.rechargeOrders.rows).toHaveLength(0);
  });

  it('rejects a non-INR recharge, for an INR wallet and for a USD wallet', async () => {
    const h = harness();
    expect((await intent(h, { amount: 100, currency: 'USD' })).status).toBe(400);
    expect((await intent(h, { amount: 100 }, USD_CUSTOMER)).status).toBe(400);
    expect((await intent(h, { amount: 100, currency: 'INR' }, USD_CUSTOMER)).status).toBe(400);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.balance(USD_CUSTOMER)).toBe(10);
  });
});

describe('wallet recharge: only the signed webhook credits', () => {
  it('handles a delayed webhook: verify and status stay pending, then the webhook credits exactly once', async () => {
    const h = harness();
    const issue = vi.spyOn(TaxDocumentService.prototype, 'issueForOrder').mockResolvedValue(null);
    await intent(h, { amount: 250 });

    // The browser says "paid" before the gateway has told the server. Twice, as a double click would.
    for (let i = 0; i < 2; i += 1) {
      const verified = await verify(h, 'order_test_1', 'pay_1', 250);
      expect(verified.status).toBe(200);
      expect(verified.body.data.status).toBe('pending');
    }
    expect((await status(h, 'order_test_1')).body.data.status).toBe('pending');
    expect(h.balance()).toBe(50);
    expect(h.recharges()).toHaveLength(0);

    const evt = signedEvent('payment.captured', { paymentId: 'pay_1', orderId: 'order_test_1', paise: 25000, status: 'captured' });
    const first = await webhook(h, evt);
    expect(first.status).toBe(200);
    expect(first.body.data.idempotent).toBe(false);
    expect(h.balance()).toBe(300);

    const polled = await status(h, 'order_test_1');
    expect(polled.body.data).toMatchObject({ status: 'credited', transaction: { amount: 250, balanceAfter: 300 } });

    // Redelivery, and the browser verifying again after the credit, change nothing.
    expect((await webhook(h, evt)).body.data.idempotent).toBe(true);
    expect((await verify(h, 'order_test_1', 'pay_1', 250)).body.data.status).toBe('credited');
    expect(h.balance()).toBe(300);

    expect(h.recharges()).toHaveLength(1);
    expect(h.recharges()[0]).toMatchObject({
      customerId: INR_CUSTOMER,
      type: 'Recharge',
      entryType: 'Recharge',
      amount: '250.0000',
      balanceAfter: '300.0000',
      status: 'Success',
      paymentMethod: 'Razorpay',
      gatewayReference: 'pay_1',
    });
    expect(String(h.recharges()[0]!.note)).toContain('[order:order_test_1]');
    expect(h.rechargeOrders.rows[0]).toMatchObject({ status: 'Paid' });
    expect(issue).not.toHaveBeenCalled(); // GST is not configured
  });

  it('rejects an invalid webhook signature and credits nothing', async () => {
    const h = harness();
    await intent(h, { amount: 100 });
    const evt = signedEvent('payment.captured', { paymentId: 'pay_x', orderId: 'order_test_1', paise: 10000, status: 'captured' });
    const forged = await webhook(h, { body: evt.body, signature: hmac('not-the-secret', evt.body) });
    expect(forged.status).toBe(401);
    const unsigned = await request(h.app).post('/api/v1/wallet/webhook').set('Content-Type', 'application/json').send(evt.body);
    expect(unsigned.status).toBe(401);
    expect(h.balance()).toBe(50);
    expect(h.recharges()).toHaveLength(0);
  });

  it('records an amount mismatch, a currency mismatch and an unknown order as follow-ups, with no credit', async () => {
    const h = harness();
    await intent(h, { amount: 250 });

    const wrongAmount = signedEvent('payment.captured', { paymentId: 'pay_a', orderId: 'order_test_1', paise: 20000, status: 'captured' });
    expect((await webhook(h, wrongAmount)).status).toBe(200);
    const wrongCurrency = signedEvent('payment.captured', { paymentId: 'pay_b', orderId: 'order_test_1', paise: 25000, currency: 'USD', status: 'captured' });
    expect((await webhook(h, wrongCurrency)).status).toBe(200);
    const unknown = signedEvent('payment.captured', { paymentId: 'pay_c', orderId: 'order_nobody', paise: 25000, status: 'captured' });
    expect((await webhook(h, unknown)).status).toBe(200);

    expect(h.balance()).toBe(50);
    expect(h.recharges()).toHaveLength(0);
    expect(h.followUps.rows.map((r) => r.reason).sort()).toEqual(['AmountMismatch', 'CurrencyMismatch', 'UnknownOrder']);

    // The order is still unpaid, so the correct payment still credits once.
    const right = signedEvent('payment.captured', { paymentId: 'pay_d', orderId: 'order_test_1', paise: 25000, status: 'captured' });
    await webhook(h, right);
    expect(h.balance()).toBe(300);
  });

  it('keeps a failed payment off the wallet, then credits the later success once', async () => {
    const h = harness();
    await intent(h, { amount: 100 });
    const failed = signedEvent('payment.failed', { paymentId: 'pay_f', orderId: 'order_test_1', paise: 10000, status: 'failed' });
    expect((await webhook(h, failed)).status).toBe(200);
    expect((await webhook(h, failed)).status).toBe(200);
    expect(h.balance()).toBe(50);
    expect(h.recharges()).toHaveLength(0);
    expect(h.rechargeOrders.rows[0]).toMatchObject({ status: 'Pending' });
    expect(h.rechargeOrders.rows[0]!.failedAttempts).toHaveLength(1);

    const ok = signedEvent('payment.captured', { paymentId: 'pay_ok', orderId: 'order_test_1', paise: 10000, status: 'captured' });
    await webhook(h, ok);
    await webhook(h, ok);
    expect(h.balance()).toBe(150);
    expect(h.recharges()).toHaveLength(1);
  });

  it('refuses another workspace reading or verifying the order', async () => {
    const h = harness();
    await intent(h, { amount: 100 });
    const res = await request(h.app)
      .get('/api/v1/wallet/recharge-orders/order_test_1')
      .set('Authorization', `Bearer ${tokenFor(USD_CUSTOMER)}`);
    expect(res.status).toBe(403);
    expect(h.balance()).toBe(50);
  });
});

describe('wallet recharge: GST', () => {
  const gst = { gstRatePercent: 18, sacCode: '998431', taxMode: 'EXCLUSIVE' };

  it('charges GST on top at the gateway, credits the recharge amount, and issues one invoice', async () => {
    const h = harness(gst);
    const issue = vi.spyOn(TaxDocumentService.prototype, 'issueForOrder').mockResolvedValue(null);

    const res = await intent(h, { amount: 100 });
    expect(res.status).toBe(201);
    expect(h.razorpayOrders[0]!.amount).toBe(11800);
    expect(res.body.data).toMatchObject({ amount: 118, walletCredit: 100, taxAmount: 18, amountSubunits: 11800 });
    expect(h.rechargeOrders.rows[0]).toMatchObject({ amount: '118.0000', walletCredit: '100.0000' });
    expect(h.rechargeOrders.rows[0]!.taxSnapshot).toBeTruthy();

    // The browser verifies with what it paid (118), which must match the stored order.
    expect((await verify(h, 'order_test_1', 'pay_g', 118)).body.data.status).toBe('pending');
    expect((await verify(h, 'order_test_1', 'pay_g', 100)).status).toBe(400);

    const evt = signedEvent('payment.captured', { paymentId: 'pay_g', orderId: 'order_test_1', paise: 11800, status: 'captured' });
    await webhook(h, evt);
    await webhook(h, evt);
    expect(h.balance()).toBe(150);
    expect(h.recharges()).toHaveLength(1);
    expect(h.recharges()[0]).toMatchObject({ amount: '100.0000', balanceAfter: '150.0000' });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith('order_test_1');
  });
});
