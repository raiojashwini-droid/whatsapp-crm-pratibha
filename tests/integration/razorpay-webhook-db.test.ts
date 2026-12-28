/**
 * WL-1 over HTTP against a real PostgreSQL: only the signed webhook credits. Razorpay is faked.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { BillingService } from '../../src/modules/billing/billing.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

const KEY_SECRET = 'rzp_secret_123456';
const HOOK_SECRET = 'whsec_test_123456';
const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  RAZORPAY_KEY_ID: 'rzp_test_key',
  RAZORPAY_KEY_SECRET: KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET: HOOK_SECRET,
});
const hmac = (key: string, body: string) => crypto.createHmac('sha256', key).update(body).digest('hex');

describe.skipIf(!url)('razorpay webhook is the only credit (real PostgreSQL)', () => {
  let db: PrismaClient;
  let app: ReturnType<typeof createApp>;
  let superUserId: string;
  const orderRequests: Array<Record<string, unknown>> = [];
  const gateway = vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
    orderRequests.push(body);
    return {
      ok: true,
      json: async () => ({ id: `order_${crypto.randomUUID()}`, amount: body.amount, currency: body.currency }),
    };
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    app = createApp({
      env,
      walletService: new WalletService(() => db, env, gateway as never),
      billingService: new BillingService(() => db),
    });
    const role = await db.role.upsert({
      where: { code: 'SUPER_ADMIN' },
      update: {},
      create: { code: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', name: 'Super' },
    });
    superUserId = (
      await db.user.create({
        data: { roleId: role.id, name: 'S', email: `${crypto.randomUUID()}@x.test`, passwordHash: 'x' },
      })
    ).id;
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  const token = (role: 'SUPER_ADMIN' | 'CUSTOMER_ADMIN', customerId: string | null) =>
    `Bearer ${signAccessToken(
      {
        sub: role === 'SUPER_ADMIN' ? superUserId : crypto.randomUUID(),
        customerId,
        role: ACTIVE_ROLES[role],
        dashboardTier: DASHBOARD_TIERS[role],
        email: 'a@x.test',
      },
      env
    )}`;

  /** Posts exactly these bytes, signed, the way Razorpay does. */
  const post = (body: string, signature = hmac(HOOK_SECRET, body)) =>
    request(app)
      .post('/api/v1/wallet/webhook')
      .set('content-type', 'application/json')
      .set('x-razorpay-signature', signature)
      .send(body);

  async function workspace() {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: { workspaceCode: tag, companyName: 'Test Co', contactPerson: 'T', email: `${tag}@x.test`, phone: '+1', walletBalance: 100 },
    });
    const auth = token('CUSTOMER_ADMIN', id);
    const order = async (amount: number) => {
      const res = await request(app)
        .post('/api/v1/wallet/recharge-intent')
        .set('authorization', auth)
        .send({ amount, paymentMethod: 'Razorpay', currency: 'INR' });
      expect(res.status).toBe(201);
      return res.body.data.orderId as string;
    };
    /** A payment event as Razorpay sends it: no workspace anywhere in the notes. */
    const event = (name: string, orderId: string | null, payId: string, paise = 5000, currency = 'INR') =>
      JSON.stringify({
        event: name,
        payload: {
          payment: {
            entity: {
              id: payId,
              order_id: orderId,
              amount: paise,
              currency,
              status: name === 'payment.failed' ? 'failed' : 'captured',
              notes: [],
            },
          },
          ...(name === 'order.paid' ? { order: { entity: { id: orderId, notes: [] } } } : {}),
        },
      });
    const balance = async () =>
      Number((await db.customer.findUniqueOrThrow({ where: { id } })).walletBalance);
    const credits = () => db.walletTransaction.count({ where: { customerId: id } });
    const verify = (orderId: string, payId: string, amount = 50) =>
      request(app)
        .post('/api/v1/wallet/razorpay-verify')
        .set('authorization', auth)
        .send({
          razorpayOrderId: orderId,
          razorpayPaymentId: payId,
          razorpaySignature: hmac(KEY_SECRET, `${orderId}|${payId}`),
          amount,
          currency: 'INR',
        });
    const status = (orderId: string) =>
      request(app).get(`/api/v1/wallet/recharge-orders/${orderId}`).set('authorization', auth);
    const items = () =>
      db.paymentFollowUp.findMany({ where: { customerId: id }, orderBy: { createdAt: 'asc' } });
    return { id, auth, order, event, balance, credits, verify, status, items };
  }

  const pay = () => `pay_${crypto.randomUUID()}`;

  it('browser verify reports pending, writes nothing and never calls the gateway', async () => {
    const w = await workspace();
    const orderId = await w.order(50);
    const calls = gateway.mock.calls.length;
    const payId = pay();

    const before = await w.verify(orderId, payId);
    expect(before.status).toBe(200);
    expect(before.body.data.status).toBe('pending');
    expect((await w.status(orderId)).body.data.status).toBe('pending');
    expect(await w.balance()).toBe(100);
    expect(await w.credits()).toBe(0);
    expect(gateway.mock.calls.length).toBe(calls);

    expect((await post(w.event('order.paid', orderId, payId))).status).toBe(200);

    const after = await w.verify(orderId, payId);
    expect(after.body.data).toMatchObject({ status: 'credited', transaction: { balanceAfter: 150 } });
    expect((await w.status(orderId)).body.data.status).toBe('credited');
  });

  it('another workspace cannot read or verify an order', async () => {
    const w = await workspace();
    const other = await workspace();
    const orderId = await w.order(50);
    expect((await other.status(orderId)).status).toBe(403);
    expect((await other.verify(orderId, pay())).status).toBe(403);
    expect((await w.status('order_missing')).status).toBe(404);
  });

  it('checks the signature against the raw bytes', async () => {
    const w = await workspace();
    const orderId = await w.order(50);
    const body = w.event('order.paid', orderId, pay());
    const spaced = JSON.stringify(JSON.parse(body), null, 3);

    expect((await post(body, 'deadbeef')).status).toBe(401);
    expect((await post(body, hmac('another_secret_value', body))).status).toBe(401);
    // Same JSON, different bytes: a signature over one does not cover the other.
    expect((await post(spaced, hmac(HOOK_SECRET, body))).status).toBe(401);
    const unsigned = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('content-type', 'application/json')
      .send(body);
    expect(unsigned.status).not.toBe(200);
    expect(await w.balance()).toBe(100);

    expect((await post(spaced)).status).toBe(200);
    expect(await w.balance()).toBe(150);
  });

  it('order.paid and payment.captured, duplicated and in parallel, credit once', async () => {
    for (let trial = 0; trial < 10; trial += 1) {
      const w = await workspace();
      const orderId = await w.order(50);
      const payId = pay();
      const paid = w.event('order.paid', orderId, payId);
      const captured = w.event('payment.captured', orderId, payId);

      const results = await Promise.all([
        post(paid),
        w.verify(orderId, payId),
        post(captured),
        post(paid),
        w.verify(orderId, payId),
      ]);

      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(await w.balance()).toBe(150);
      expect(await w.credits()).toBe(1);
      expect(await w.items()).toHaveLength(0);
    }
  });

  it('handles events out of order', async () => {
    const w = await workspace();
    const orderId = await w.order(50);
    const first = pay();
    const second = pay();

    await post(w.event('payment.failed', orderId, first));
    await post(w.event('payment.captured', orderId, second));
    await post(w.event('payment.failed', orderId, second));
    await post(w.event('payment.failed', orderId, first));

    expect(await w.balance()).toBe(150);
    expect(await w.credits()).toBe(1);
    const order = await db.rechargeOrder.findUniqueOrThrow({ where: { orderReference: orderId } });
    expect(order.failedAttempts).toMatchObject([{ reference: first }]);
  });

  it('ignores events it does not handle', async () => {
    const res = await post(JSON.stringify({ event: 'payment.authorized', payload: {} }));
    expect(res.status).toBe(200);
    expect(res.body.data.ignored).toBe(true);
  });

  it('converts paise to rupees exactly for decimal amounts', async () => {
    for (const [rupees, paise] of [
      [0.29, 29],
      [1.15, 115],
      [4.35, 435],
      [19.99, 1999],
      [1234.56, 123456],
      [99999.99, 9999999],
    ] as const) {
      const w = await workspace();
      const orderId = await w.order(rupees);
      expect(orderRequests.at(-1)?.amount).toBe(paise);

      await post(w.event('order.paid', orderId, pay(), paise + 1));
      await post(w.event('order.paid', orderId, pay(), paise - 1));
      expect(await w.balance()).toBe(100);

      await post(w.event('order.paid', orderId, pay(), paise));
      const row = await db.walletTransaction.findFirstOrThrow({ where: { customerId: w.id } });
      expect(row.amount.toString()).toBe(String(rupees));
      expect(await w.balance()).toBeCloseTo(100 + rupees, 4);
    }
  });

  it('accepts only INR amounts with at most two decimals', async () => {
    const w = await workspace();
    const intent = (body: Record<string, unknown>) =>
      request(app)
        .post('/api/v1/wallet/recharge-intent')
        .set('authorization', w.auth)
        .send({ paymentMethod: 'Razorpay', currency: 'INR', amount: 10, ...body });
    expect((await intent({ amount: 10.005 })).status).toBe(400);
    expect((await intent({ currency: 'USD' })).status).toBe(400);
  });

  it('records each payment that cannot be credited once, and answers 200', async () => {
    const w = await workspace();
    const orderId = await w.order(50);
    const paidPay = pay();
    const wrongAmount = w.event('order.paid', orderId, pay(), 100);
    const wrongCurrency = w.event('order.paid', orderId, pay(), 5000, 'USD');
    for (const body of [wrongAmount, wrongAmount, wrongCurrency]) {
      expect((await post(body)).status).toBe(200);
    }
    expect((await w.status(orderId)).body.data.status).toBe('needs_review');

    await post(w.event('order.paid', orderId, paidPay));
    const second = w.event('payment.captured', orderId, pay());
    await post(second);
    await post(second);

    const refund = JSON.stringify({
      event: 'refund.processed',
      payload: {
        refund: { entity: { id: `rfnd_${w.id}`, payment_id: paidPay, amount: 1050, currency: 'INR' } },
        payment: { entity: { id: paidPay, order_id: orderId, amount: 5000, currency: 'INR' } },
      },
    });
    const dispute = JSON.stringify({
      event: 'payment.dispute.created',
      payload: {
        dispute: { entity: { id: `disp_${w.id}`, payment_id: paidPay, amount: 5000, currency: 'INR' } },
        payment: { entity: { id: paidPay, order_id: orderId } },
      },
    });
    for (const body of [refund, refund, dispute]) expect((await post(body)).status).toBe(200);

    const unknown = w.event('order.paid', `order_nobody_${w.id}`, `pay_nobody_${w.id}`);
    expect((await post(unknown)).status).toBe(200);
    const orphan = await db.paymentFollowUp.findFirstOrThrow({ where: { paymentReference: `pay_nobody_${w.id}` } });
    expect(orphan).toMatchObject({ reason: 'UnknownOrder', customerId: null });

    expect((await w.items()).map((i) => [i.reason, Number(i.amount)])).toEqual([
      ['AmountMismatch', 1],
      ['CurrencyMismatch', 50],
      ['SecondPayment', 50],
      ['Refunded', 10.5],
      ['Disputed', 50],
    ]);
    // Refunds and disputes are listed only; the wallet is not debited.
    expect(await w.balance()).toBe(150);
    expect(await w.credits()).toBe(1);
  });

  it('records a payment for a removed workspace instead of failing', async () => {
    const w = await workspace();
    const orderId = await w.order(50);
    await db.customer.update({ where: { id: w.id }, data: { deletedAt: new Date() } });
    expect((await post(w.event('order.paid', orderId, pay()))).status).toBe(200);
    expect((await w.items()).map((i) => i.reason)).toEqual(['WorkspaceUnavailable']);
    expect(await w.balance()).toBe(100);
  });

  it('follow-ups are for the super admin only, and resolving is audited', async () => {
    const w = await workspace();
    const orderId = await w.order(50);
    await post(w.event('order.paid', orderId, pay(), 100));
    const [item] = await w.items();
    const admin = token('SUPER_ADMIN', null);
    const path = `/api/v1/billing/payment-followups`;
    const resolve = (auth: string, body: Record<string, unknown>) =>
      request(app).post(`${path}/${item!.id}/resolve`).set('authorization', auth).send(body);

    expect((await request(app).get(path)).status).toBe(401);
    expect((await request(app).get(path).set('authorization', w.auth)).status).toBe(403);
    expect((await resolve(w.auth, { note: 'mine' })).status).toBe(403);

    const list = await request(app).get(path).set('authorization', admin);
    expect(list.body.data.some((i: { id: string }) => i.id === item!.id)).toBe(true);
    expect((await resolve(admin, { note: '' })).status).toBe(400);
    expect((await resolve(admin, { note: 'credited by hand', settleOrder: true })).status).toBe(200);
    expect((await resolve(admin, { note: 'again' })).status).toBe(400);

    const logs = await db.auditLog.findMany({ where: { resourceId: item!.id } });
    expect(logs).toMatchObject([
      { action: 'PAYMENT_FOLLOWUP_RESOLVE', actorUserId: superUserId, customerId: w.id },
    ]);

    // Settled by hand: a later correct payment on this order is listed, not credited.
    await post(w.event('order.paid', orderId, pay()));
    expect(await w.balance()).toBe(100);
    expect((await w.items()).map((i) => [i.reason, i.status])).toEqual([
      ['AmountMismatch', 'Resolved'],
      ['SecondPayment', 'Open'],
    ]);
  });

  it('will not settle an order that was already credited', async () => {
    const w = await workspace();
    const orderId = await w.order(50);
    await post(w.event('order.paid', orderId, pay()));
    await post(w.event('order.paid', orderId, pay()));
    const [item] = await w.items();
    const res = await request(app)
      .post(`/api/v1/billing/payment-followups/${item!.id}/resolve`)
      .set('authorization', token('SUPER_ADMIN', null))
      .send({ note: 'x y', settleOrder: true });
    expect(res.status).toBe(400);
    expect((await w.items())[0]!.status).toBe('Open');
  });
});
