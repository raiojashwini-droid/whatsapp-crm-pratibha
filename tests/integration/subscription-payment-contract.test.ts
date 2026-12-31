/**
 * Task 2 — Complete Subscription Payment Frontend/Backend Contract & Integration Tests.
 * Covers online Razorpay checkout, signed webhook activation, custom pricing, coupons
 * (valid/invalid/expired/concurrent limit), offline submission + Super Admin approve/reject,
 * AuditLog recording, end-of-month expiry math, delayed webhook overview refresh,
 * tenant ownership, and expired-workspace self-renewal allowlist.
 */
import crypto from 'node:crypto';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createEnforceSubscription } from '../../src/middleware/enforceSubscription';
import { addSubscriptionAdminRoutes, addSubscriptionWorkspaceRoutes } from '../../src/modules/subscriptions/subscriptionBilling.routes';
import { SubscriptionBillingService } from '../../src/modules/subscriptions/subscriptionBilling.service';
import { SubscriptionService } from '../../src/modules/subscriptions/subscription.service';
import { addMonthsUtc } from '../../src/modules/subscriptions/subscription.utils';
import { WalletController } from '../../src/modules/wallet/wallet.controller';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { signAccessToken } from '../../src/common/utils/jwt';
import * as envConfig from '../../src/config/env';
import type { AppEnv } from '../../src/config/env';

const TEST_ENV = {
  NODE_ENV: 'test',
  JWT_ACCESS_SECRET: 'test-access-secret-at-least-32-chars-long',
  JWT_REFRESH_SECRET: 'test-refresh-secret-at-least-32-chars-long',
  JWT_ACCESS_EXPIRES_IN: '15m',
  JWT_REFRESH_EXPIRES_IN: '7d',
  RAZORPAY_KEY_ID: 'rzp_test_sub123456',
  RAZORPAY_KEY_SECRET: 'rzp_test_secret_sub_999999',
  RAZORPAY_WEBHOOK_SECRET: 'whsec_test_sub_888888',
  SUBSCRIPTION_ENFORCEMENT_ENABLED: true,
} as unknown as AppEnv;

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const ADMIN_USER = '33333333-3333-4333-8333-333333333333';
const SUPER_ADMIN = '44444444-4444-4444-8444-444444444444';

function signWebhook(rawBody: string, secret = TEST_ENV.RAZORPAY_WEBHOOK_SECRET!) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function signCheckout(orderId: string, paymentId: string, secret = TEST_ENV.RAZORPAY_KEY_SECRET!) {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function createInMemoryPrisma() {
  const customers = new Map<string, any>([
    [
      CUST_A,
      {
        id: CUST_A,
        companyName: 'Acme Pvt Ltd',
        currency: 'INR',
        planTier: 'Starter',
        status: 'Active',
        deletedAt: null,
        subscriptionStartDate: null,
        subscriptionDurationMonths: null,
        subscriptionExpiresAt: null,
        subscriptionStatus: null,
        contractAmount: null,
        customSubscriptionPrices: null,
      },
    ],
    [
      CUST_B,
      {
        id: CUST_B,
        companyName: 'Beta Corp',
        currency: 'INR',
        planTier: 'Starter',
        status: 'Active',
        deletedAt: null,
        subscriptionStartDate: null,
        subscriptionDurationMonths: null,
        subscriptionExpiresAt: null,
        subscriptionStatus: null,
        contractAmount: null,
        customSubscriptionPrices: null,
      },
    ],
  ]);

  const settings = new Map<string, any>([
    ['billing.subscription', { key: 'billing.subscription', value: { monthlyPrice: { INR: 1999 } } }],
  ]);
  const coupons = new Map<string, any>();
  const payments = new Map<string, any>();
  const followUps: any[] = [];
  const auditLogs: any[] = [];

  const tx: any = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: CUST_A }]),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?');
      if (sql.includes('UPDATE "Coupon"')) {
        const couponId = values[0];
        const c = [...coupons.values()].find((x) => x.id === couponId);
        if (!c || !c.active) return 0;
        if (c.usageLimit !== null && c.usedCount >= c.usageLimit) return 0;
        c.usedCount += 1;
        return 1;
      }
      return 0;
    }),
    platformSetting: {
      findUnique: vi.fn(async ({ where }: any) => settings.get(where.key) ?? null),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const next = { key: where.key, value: update.value ?? create.value };
        settings.set(where.key, next);
        return next;
      }),
    },
    customer: {
      findFirst: vi.fn(async ({ where }: any) => {
        const c = customers.get(where.id);
        return c && c.deletedAt === null ? { ...c } : null;
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const c = customers.get(where.id);
        return c ? { ...c } : null;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const c = customers.get(where.id);
        const updated = { ...c, ...data };
        customers.set(where.id, updated);
        return { ...updated };
      }),
    },
    coupon: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.code) return coupons.get(where.code) ?? null;
        return [...coupons.values()].find((x) => x.id === where.id) ?? null;
      }),
      findMany: vi.fn(async () => [...coupons.values()]),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), active: true, usedCount: 0, createdAt: new Date(), ...data };
        coupons.set(row.code, row);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const c = [...coupons.values()].find((x) => x.id === where.id);
        if (!c) return { count: 0 };
        Object.assign(c, data);
        return { count: 1 };
      }),
    },
    subscriptionPayment: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.id) return payments.get(where.id) ?? null;
        if (where.orderReference) {
          return [...payments.values()].find((p) => p.orderReference === where.orderReference) ?? null;
        }
        if (where.customerId_reference) {
          return (
            [...payments.values()].find(
              (p) =>
                p.customerId === where.customerId_reference.customerId &&
                p.reference === where.customerId_reference.reference
            ) ?? null
          );
        }
        return null;
      }),
      findMany: vi.fn(async ({ where }: any = {}) =>
        [...payments.values()]
          .filter((p) => (!where?.customerId || p.customerId === where.customerId) && (!where?.status || p.status === where.status))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map((p) => ({
            ...p,
            customer: { companyName: customers.get(p.customerId)?.companyName, planTier: customers.get(p.customerId)?.planTier },
          }))
      ),
      create: vi.fn(async ({ data }: any) => {
        const row = {
          id: crypto.randomUUID(),
          createdAt: new Date(),
          failedAttempts: [],
          gatewayPaymentId: null,
          reviewedAt: null,
          reviewedByUserId: null,
          rejectionReason: null,
          ...data,
        };
        payments.set(row.id, row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const p = payments.get(where.id);
        const updated = { ...p, ...data };
        payments.set(where.id, updated);
        return { ...updated };
      }),
    },
    rechargeOrder: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    walletTransaction: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    paymentFollowUp: {
      upsert: vi.fn(async ({ create }: any) => {
        const exists = followUps.find(
          (f) => f.eventReference === create.eventReference && f.reason === create.reason
        );
        if (!exists) followUps.push(create);
        return exists ?? create;
      }),
    },
    auditLog: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        auditLogs.push(row);
        return row;
      }),
    },
  };

  const prisma: any = {
    ...tx,
    $transaction: vi.fn(async (fn: any) => fn(tx)),
    _state: { customers, settings, coupons, payments, followUps, auditLogs },
  };
  return prisma;
}

function buildTestApp(
  prisma: any,
  fetchMock: typeof fetch,
  tenantIdRef: { current: string },
  roleRef: { current: string }
) {
  const subService = new SubscriptionBillingService(() => prisma, TEST_ENV, fetchMock);
  const walletService = new WalletService(() => prisma, TEST_ENV, fetchMock);
  const walletController = new WalletController(walletService);

  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.post('/api/v1/wallet/webhook', (req, res, next) => {
    walletController.handleWebhook(req, res).catch(next);
  });

  const walletRouter = express.Router();
  walletRouter.use((req: any, _res, next) => {
    req.user = {
      userId: roleRef.current === 'SUPER_ADMIN' ? SUPER_ADMIN : ADMIN_USER,
      role: roleRef.current,
      customerId: tenantIdRef.current,
    };
    req.tenantCustomerId = tenantIdRef.current;
    next();
  });
  addSubscriptionWorkspaceRoutes(walletRouter, subService);
  app.use('/api/v1/wallet', walletRouter);

  const billingRouter = express.Router();
  billingRouter.use((req: any, _res, next) => {
    req.user = { userId: SUPER_ADMIN, role: 'SUPER_ADMIN' };
    next();
  });
  addSubscriptionAdminRoutes(billingRouter, subService);
  app.use('/api/v1/billing', billingRouter);

  app.use(createErrorHandler(pino({ level: 'silent' })));
  return { app, subService, walletService };
}

describe('Subscription Payment E2E Contract (Mocked Razorpay)', () => {
  let prisma: ReturnType<typeof createInMemoryPrisma>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let tenantRef: { current: string };
  let roleRef: { current: string };
  let app: express.Express;
  let subService: SubscriptionBillingService;
  let rzpOrderCounter: number;

  beforeEach(() => {
    prisma = createInMemoryPrisma();
    rzpOrderCounter = 0;
    fetchMock = vi.fn(async (_url: any, init: any) => {
      rzpOrderCounter += 1;
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `order_sub_test_${rzpOrderCounter}`,
          amount: body.amount,
          currency: body.currency,
        }),
      } as any;
    });
    tenantRef = { current: CUST_A };
    roleRef = { current: 'SUPER_ADMIN' };
    const built = buildTestApp(prisma, fetchMock as any, tenantRef, roleRef);
    app = built.app;
    subService = built.subService;
  });

  it('creates standard INR Razorpay checkout order, returns only public keyId, and keeps verify report-only', async () => {
    const res = await request(app)
      .post('/api/v1/wallet/subscription/checkout')
      .send({ months: 2, planTier: 'Pro' });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      gateway: 'razorpay',
      keyId: TEST_ENV.RAZORPAY_KEY_ID,
      orderId: 'order_sub_test_1',
      currency: 'INR',
      unitPrice: 1999,
      grossAmount: 3998,
      discountAmount: 0,
      netAmount: 3998,
      amountSubunits: 399800,
      status: 'Pending',
    });
    expect(JSON.stringify(res.body)).not.toContain(TEST_ENV.RAZORPAY_KEY_SECRET);
    expect(JSON.stringify(res.body)).not.toContain(TEST_ENV.RAZORPAY_WEBHOOK_SECRET);

    const paymentId = 'pay_sub_rzp_1';
    const verifyRes = await request(app)
      .post('/api/v1/wallet/subscription/verify')
      .send({
        razorpayOrderId: 'order_sub_test_1',
        razorpayPaymentId: paymentId,
        razorpaySignature: signCheckout('order_sub_test_1', paymentId),
      });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data).toMatchObject({
      orderId: 'order_sub_test_1',
      status: 'Pending',
      activated: false,
    });
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt).toBeNull();
  });

  it('supports custom per-business price override and reverts to global price when cleared', async () => {
    const setRes = await request(app)
      .put(`/api/v1/billing/customers/${CUST_A}/subscription-price`)
      .send({ currency: 'INR', monthlyPrice: 1499 });
    expect(setRes.status).toBe(200);

    const customQuote = await request(app)
      .post('/api/v1/wallet/subscription/quote')
      .send({ months: 3 });
    expect(customQuote.status).toBe(200);
    expect(customQuote.body.data).toMatchObject({
      unitPrice: 1499,
      isCustomPrice: true,
      netAmount: 4497,
    });

    const clearRes = await request(app)
      .put(`/api/v1/billing/customers/${CUST_A}/subscription-price`)
      .send({ currency: 'INR', monthlyPrice: null });
    expect(clearRes.status).toBe(200);

    const globalQuote = await request(app)
      .post('/api/v1/wallet/subscription/quote')
      .send({ months: 1 });
    expect(globalQuote.body.data).toMatchObject({
      unitPrice: 1999,
      isCustomPrice: false,
      netAmount: 1999,
    });
  });

  it('validates valid, invalid, and expired coupons', async () => {
    await request(app)
      .post('/api/v1/billing/coupons')
      .send({ code: 'SAVE10', type: 'PERCENT', value: 10, usageLimit: 5 });
    await request(app)
      .post('/api/v1/billing/coupons')
      .send({ code: 'OLD2020', type: 'FIXED', value: 200, currency: 'INR', expiresOn: '2020-01-01' });

    const validRes = await request(app)
      .post('/api/v1/wallet/subscription/quote')
      .send({ months: 1, couponCode: 'save10' });
    expect(validRes.status).toBe(200);
    expect(validRes.body.data).toMatchObject({
      grossAmount: 1999,
      discountAmount: 199.9,
      netAmount: 1799.1,
    });

    const invalidRes = await request(app)
      .post('/api/v1/wallet/subscription/quote')
      .send({ months: 1, couponCode: 'NO_SUCH_CODE' });
    expect(invalidRes.status).toBe(400);

    const expiredRes = await request(app)
      .post('/api/v1/wallet/subscription/quote')
      .send({ months: 1, couponCode: 'OLD2020' });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.error?.message || expiredRes.body.message).toMatch(/expired/i);
  });

  it('enforces coupon usageLimit under concurrent webhook activations', async () => {
    await request(app)
      .post('/api/v1/billing/coupons')
      .send({ code: 'ONEUSE', type: 'FIXED', value: 500, currency: 'INR', usageLimit: 1 });

    const c1 = await request(app)
      .post('/api/v1/wallet/subscription/checkout')
      .send({ months: 1, couponCode: 'ONEUSE' });
    tenantRef.current = CUST_B;
    const c2 = await request(app)
      .post('/api/v1/wallet/subscription/checkout')
      .send({ months: 1, couponCode: 'ONEUSE' });

    const results = await Promise.allSettled([
      subService.processWebhook({
        orderId: c1.body.data.orderId,
        gatewayReference: 'pay_conc_1',
        status: 'Success',
        amount: 1499,
        currency: 'INR',
      }),
      subService.processWebhook({
        orderId: c2.body.data.orderId,
        gatewayReference: 'pay_conc_2',
        status: 'Success',
        amount: 1499,
        currency: 'INR',
      }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(prisma._state.coupons.get('ONEUSE').usedCount).toBe(1);
  });

  it('activates subscription via signed webhook, reflects delayed activation on overview poll, and deduplicates repeat webhooks', async () => {
    const checkout = await request(app)
      .post('/api/v1/wallet/subscription/checkout')
      .send({ months: 2, planTier: 'Growth' });
    const orderId = checkout.body.data.orderId;

    // Before webhook: overview poll sees Pending
    const beforePoll = await request(app).get('/api/v1/wallet/subscription');
    expect(beforePoll.status).toBe(200);
    expect(beforePoll.body.data.payments[0]).toMatchObject({ orderReference: orderId, status: 'Pending' });
    expect(beforePoll.body.data.expiresAt).toBeNull();

    // Signed webhook arrives
    const webhookPayload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_sub_captured_1',
            order_id: orderId,
            amount: 399800,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    const wh1 = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(webhookPayload))
      .send(webhookPayload);
    expect(wh1.status).toBe(200);
    expect(wh1.body.data).toMatchObject({ idempotent: false, status: 'Approved' });

    const firstExpiry = prisma._state.customers.get(CUST_A).subscriptionExpiresAt;
    expect(firstExpiry).toBeInstanceOf(Date);
    expect(prisma._state.customers.get(CUST_A).planTier).toBe('Growth');

    // After delayed webhook: frontend overview poll sees Approved + updated expiry & planTier
    const afterPoll = await request(app).get('/api/v1/wallet/subscription');
    expect(afterPoll.status).toBe(200);
    expect(afterPoll.body.data.planTier).toBe('Growth');
    expect(afterPoll.body.data.expiresAt).toBe(firstExpiry.toISOString());
    expect(afterPoll.body.data.payments[0]).toMatchObject({ orderReference: orderId, status: 'Approved' });

    // Duplicate webhook must NOT extend again
    const wh2 = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(webhookPayload))
      .send(webhookPayload);
    expect(wh2.status).toBe(200);
    expect(wh2.body.data).toMatchObject({ idempotent: true, status: 'Approved' });
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt.getTime()).toBe(firstExpiry.getTime());
  });

  it('rejects invalid webhook signature and invalid checkout verify signature', async () => {
    const body = JSON.stringify({ event: 'payment.captured', payload: {} });
    const badWh = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', 'deadbeef')
      .send(body);
    expect(badWh.status).toBe(401);

    const badVerify = await request(app)
      .post('/api/v1/wallet/subscription/verify')
      .send({
        razorpayOrderId: 'order_any',
        razorpayPaymentId: 'pay_any',
        razorpaySignature: 'invalid_sig_value',
      });
    expect(badVerify.status).toBe(401);
  });

  it('creates PaymentFollowUp on amount mismatch and unknown order without activating', async () => {
    const checkout = await request(app)
      .post('/api/v1/wallet/subscription/checkout')
      .send({ months: 1 });
    const orderId = checkout.body.data.orderId;

    const mismatchBody = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: { id: 'pay_mismatch_1', order_id: orderId, amount: 100000, currency: 'INR', status: 'captured' },
        },
      },
    });
    const res1 = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(mismatchBody))
      .send(mismatchBody);
    expect(res1.status).toBe(200);
    expect(res1.body.data).toMatchObject({ followUp: true, status: 'Pending' });
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt).toBeNull();
    expect(prisma._state.followUps.some((f) => f.reason === 'AmountMismatch')).toBe(true);

    const unknownBody = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: { id: 'pay_unknown_1', order_id: 'order_unknown_999', amount: 199900, currency: 'INR', status: 'captured' },
        },
      },
    });
    const res2 = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(unknownBody))
      .send(unknownBody);
    expect(res2.status).toBe(200);
    expect(prisma._state.followUps.some((f) => f.reason === 'UnknownOrder')).toBe(true);
  });

  it('records payment.failed webhook without activating subscription', async () => {
    const checkout = await request(app)
      .post('/api/v1/wallet/subscription/checkout')
      .send({ months: 1 });
    const orderId = checkout.body.data.orderId;

    const failedBody = JSON.stringify({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_failed_1',
            order_id: orderId,
            amount: 199900,
            currency: 'INR',
            status: 'failed',
            error_description: 'Insufficient funds',
          },
        },
      },
    });
    const res = await request(app)
      .post('/api/v1/wallet/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(failedBody))
      .send(failedBody);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ recordedFailure: true, status: 'Pending' });
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt).toBeNull();
  });

  it('calculates expiry from purchase/activation date (not old expiry), handles 31/12/2026 + 1m => 31/01/2027, and clamps month-end/leap-year dates', async () => {
    // Active subscription with old expiry 2027-03-31: purchasing 1 month on 2026-12-31 => 2027-01-31
    const purchaseDate = new Date('2026-12-31T10:00:00Z');
    prisma._state.customers.get(CUST_A).subscriptionExpiresAt = new Date('2027-03-31T00:00:00Z');
    prisma._state.customers.get(CUST_A).subscriptionStartDate = new Date('2026-12-31T00:00:00Z');
    prisma._state.customers.get(CUST_A).subscriptionDurationMonths = 3;

    const quote = await subService.quote(CUST_A, 1, undefined, purchaseDate);
    expect(quote.newExpiresAt.toISOString()).toBe('2027-01-31T00:00:00.000Z');

    const cActive = await subService.createOnlineCheckout(CUST_A, { months: 1 }, { userId: ADMIN_USER }, purchaseDate);
    // Pending checkout must NOT change existing expiry
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt.toISOString()).toBe('2027-03-31T00:00:00.000Z');

    const activeRes = await subService.processWebhook(
      { orderId: cActive.orderId, gatewayReference: 'pay_act_1', status: 'Success', amount: 1999, currency: 'INR' },
      purchaseDate
    );
    expect(activeRes?.subscriptionExpiresAt?.toISOString()).toBe('2027-01-31T00:00:00.000Z');

    // Expired subscription activation (expired 2025-01-01, renewed on 2026-05-01 + 1 month => 2026-06-01)
    const now = new Date('2026-05-01T10:00:00Z');
    prisma._state.customers.get(CUST_B).subscriptionExpiresAt = new Date('2025-01-01T00:00:00Z');
    const cExp = await subService.createOnlineCheckout(CUST_B, { months: 1 }, { userId: ADMIN_USER }, now);
    const expRes = await subService.processWebhook(
      { orderId: cExp.orderId, gatewayReference: 'pay_exp_1', status: 'Success', amount: 1999, currency: 'INR' },
      now
    );
    expect(expRes?.subscriptionExpiresAt?.toISOString()).toBe('2026-06-01T00:00:00.000Z');

    // End-of-month and leap-year clamping
    expect(addMonthsUtc(new Date('2026-01-31T00:00:00Z'), 1).toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(addMonthsUtc(new Date('2028-01-31T00:00:00Z'), 1).toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(addMonthsUtc(new Date('2026-12-31T00:00:00Z'), 1).toISOString()).toBe('2027-01-31T00:00:00.000Z');
  });

  it('handles offline submission, Super Admin approval with AuditLog, duplicate approval block, and rejection with AuditLog', async () => {
    const sub1 = await request(app)
      .post('/api/v1/wallet/subscription/offline')
      .send({
        months: 1,
        planTier: 'Enterprise',
        method: 'NEFT',
        reference: 'UTR-OFFLINE-001',
        proofUrl: 'https://example.com/receipt.pdf',
        proofNote: 'Paid via HDFC',
      });
    expect(sub1.status).toBe(201);
    expect(sub1.body.data.status).toBe('Pending');
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt).toBeNull();

    const paymentId1 = sub1.body.data.id;
    const approve1 = await request(app)
      .post(`/api/v1/billing/subscription-payments/${paymentId1}/approve`)
      .send({});
    expect(approve1.status).toBe(200);
    expect(approve1.body.data.status).toBe('Approved');
    expect(prisma._state.customers.get(CUST_A).planTier).toBe('Enterprise');
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt).toBeInstanceOf(Date);
    expect(prisma._state.auditLogs.some((a) => a.action === 'CUSTOMER_SUBSCRIPTION_RENEW')).toBe(true);

    // Duplicate approval must fail without extending again
    const expiryAfterApprove = prisma._state.customers.get(CUST_A).subscriptionExpiresAt.getTime();
    const approveDup = await request(app)
      .post(`/api/v1/billing/subscription-payments/${paymentId1}/approve`)
      .send({});
    expect(approveDup.status).toBe(400);
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt.getTime()).toBe(expiryAfterApprove);

    // Second offline submission -> rejected (no expiry change + AuditLog recorded)
    const sub2 = await request(app)
      .post('/api/v1/wallet/subscription/offline')
      .send({ months: 2, method: 'UPI', reference: 'UTR-OFFLINE-002' });
    expect(sub2.status).toBe(201);

    const rejectRes = await request(app)
      .post(`/api/v1/billing/subscription-payments/${sub2.body.data.id}/reject`)
      .send({ rejectionReason: 'UTR not found in bank statement' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data).toMatchObject({
      status: 'Rejected',
      rejectionReason: 'UTR not found in bank statement',
    });
    expect(prisma._state.customers.get(CUST_A).subscriptionExpiresAt.getTime()).toBe(expiryAfterApprove);
    expect(
      prisma._state.auditLogs.some(
        (a) => a.action === 'SUBSCRIPTION_PAYMENT_REJECTED' && a.resourceId === sub2.body.data.id
      )
    ).toBe(true);
  });

  it('allows CUSTOMER_ADMIN to pay/renew current plan while blocking planTier changes (403) and enforcing tenant isolation', async () => {
    const checkout = await request(app)
      .post('/api/v1/wallet/subscription/checkout')
      .send({ months: 1 });
    const orderId = checkout.body.data.orderId;

    // CUSTOMER_ADMIN and ADMIN can quote/checkout/verify/offline for their current plan (no planTier change),
    // but attempting to pass planTier (upgrade/downgrade) is rejected with 403.
    for (const companyRole of ['CUSTOMER_ADMIN', 'ADMIN']) {
      roleRef.current = companyRole;

      const q = await request(app).post('/api/v1/wallet/subscription/quote').send({ months: 1 });
      expect(q.status).toBe(200);

      const renewOwn = await request(app)
        .post('/api/v1/wallet/subscription/checkout')
        .send({ months: 1 });
      expect(renewOwn.status).toBe(201);

      const upgradeBlocked = await request(app)
        .post('/api/v1/wallet/subscription/checkout')
        .send({ months: 1, planTier: 'Enterprise' });
      expect(upgradeBlocked.status).toBe(403);

      const offlineUpgradeBlocked = await request(app)
        .post('/api/v1/wallet/subscription/offline')
        .send({ months: 1, planTier: 'Enterprise', method: 'UPI', reference: `UTR-${companyRole}` });
      expect(offlineUpgradeBlocked.status).toBe(403);
    }

    // CUSTOMER_ADMIN can view read-only subscription overview
    roleRef.current = 'CUSTOMER_ADMIN';
    const overviewRes = await request(app).get('/api/v1/wallet/subscription');
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.data.planTier).toBe('Starter');

    // Cross-tenant isolation on verify
    roleRef.current = 'CUSTOMER_ADMIN';
    tenantRef.current = CUST_B;
    const crossTenant = await request(app)
      .post('/api/v1/wallet/subscription/verify')
      .send({
        razorpayOrderId: orderId,
        razorpayPaymentId: 'pay_cross_1',
        razorpaySignature: signCheckout(orderId, 'pay_cross_1'),
      });
    expect(crossTenant.status).toBe(403);

    // Expired workspace: /wallet/subscription/* is allowlisted for renewal; /campaigns is blocked (403)
    prisma._state.customers.get(CUST_A).subscriptionExpiresAt = new Date('2020-01-01T00:00:00Z');
    const guardApp = express();
    const subGuardService = new SubscriptionService(() => prisma);
    guardApp.use('/api/v1', createEnforceSubscription(subGuardService, TEST_ENV));
    guardApp.get('/api/v1/wallet/subscription', (_req, res) => res.json({ allowed: true }));
    guardApp.post('/api/v1/wallet/subscription/checkout', (_req, res) => res.json({ allowed: true }));
    guardApp.get('/api/v1/campaigns', (_req, res) => res.json({ allowed: true }));
    guardApp.use(createErrorHandler(pino({ level: 'silent' })));

    const token = signAccessToken(
      {
        sub: ADMIN_USER,
        role: 'CUSTOMER_ADMIN',
        dashboardTier: 'CUSTOMER_ADMIN',
        email: 'admin@acme.test',
        customerId: CUST_A,
      },
      TEST_ENV
    );

    const envSpy = vi.spyOn(envConfig, 'getEnv').mockReturnValue(TEST_ENV);
    try {
      const renewGet = await request(guardApp)
        .get('/api/v1/wallet/subscription')
        .set('Authorization', `Bearer ${token}`);
      expect(renewGet.status).toBe(200);

      const renewPost = await request(guardApp)
        .post('/api/v1/wallet/subscription/checkout')
        .set('Authorization', `Bearer ${token}`);
      expect(renewPost.status).toBe(200);

      const blockedCampaigns = await request(guardApp)
        .get('/api/v1/campaigns')
        .set('Authorization', `Bearer ${token}`);
      expect(blockedCampaigns.status).toBe(403);
    } finally {
      envSpy.mockRestore();
    }
  });
});
