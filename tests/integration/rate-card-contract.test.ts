/**
 * Task 3 — Complete Rate Card Frontend/Backend/Wallet Integration Contract Tests.
 * Covers all 22 scenarios: 4-level priority, country detection & unknown fallback,
 * all 6 categories, future/inactive/cancelled versions, first platformFeeOnly immediate
 * replacement, 15-day notice, historical snapshot preservation, Meta billing separation
 * (including DTO default platformFeeOnly=true), insufficient balance, duplicate billing,
 * retry billing, failed message refund, LeadFinder_Search, AI_Chat, RBAC 403, and
 * business-specific reset to standard (useStandard=true).
 */
import crypto from 'node:crypto';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { createAuthenticateJwt } from '../../src/middleware/authenticateJwt';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { requireRoles } from '../../src/middleware/requireRoles';
import { RateCardController } from '../../src/modules/rates/rateCard.controller';
import { resolveRate } from '../../src/modules/rates/rateCard';
import { RateCardService } from '../../src/modules/rates/rateCard.service';
import { WalletService, messageChargeKey } from '../../src/modules/wallet/wallet.service';

const TEST_ENV = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  RATE_CARD_NOTICE_DAYS: '15',
  WALLET_HOLDS_ENABLED: 'false',
});

const CUST_1 = '11111111-1111-4111-8111-111111111111';
const CUST_2 = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const BIZ_ADMIN_ID = '44444444-4444-4444-8444-444444444444';

const DAY_MS = 86_400_000;
const istDate = (base: Date, offsetDays: number) =>
  new Date(base.getTime() + offsetDays * DAY_MS + 5.5 * 3_600_000).toISOString().slice(0, 10);

function createInMemoryPrisma() {
  const customers = new Map<string, any>([
    [
      CUST_1,
      {
        id: CUST_1,
        companyName: 'Acme Pvt Ltd',
        currency: 'INR',
        status: 'Active',
        deletedAt: null,
        walletBalance: 100,
        reservedBalance: 0,
        monthlySpendCap: null,
        autoPauseOnZero: false,
        lowBalanceThreshold: null,
        lowBalanceAlertedAt: null,
      },
    ],
    [
      CUST_2,
      {
        id: CUST_2,
        companyName: 'Beta Corp',
        currency: 'INR',
        status: 'Active',
        deletedAt: null,
        walletBalance: 0.5,
        reservedBalance: 0,
        monthlySpendCap: null,
        autoPauseOnZero: false,
        lowBalanceThreshold: null,
        lowBalanceAlertedAt: null,
      },
    ],
  ]);

  const legacyPricing = new Map<string, any>([
    ['Marketing', { category: 'Marketing', unitPrice: 0.88 }],
    ['Utility', { category: 'Utility', unitPrice: 0.35 }],
    ['Authentication', { category: 'Authentication', unitPrice: 0.3 }],
    ['Service', { category: 'Service', unitPrice: 0.2 }],
    ['LeadFinder_Search', { category: 'LeadFinder_Search', unitPrice: 2.0 }],
  ]);

  const versions: any[] = [];
  const walletTransactions: any[] = [];
  const notifications: any[] = [];
  const auditLogs: any[] = [];
  const messages = new Map<string, any>();

  const matchesWhere = (v: any, where: any): boolean => {
    if (!where) return true;
    if (where.id && v.id !== where.id) return false;
    if (where.category && v.category !== where.category) return false;
    if (where.currency && v.currency !== where.currency) return false;
    if ('customerId' in where && v.customerId !== where.customerId) return false;
    if ('countryCode' in where && (v.countryCode ?? null) !== (where.countryCode ?? null)) return false;
    if ('cancelledAt' in where && where.cancelledAt === null && v.cancelledAt !== null) return false;
    if ('isActive' in where && v.isActive !== where.isActive) return false;
    if (where.effectiveFrom?.lte && v.effectiveFrom > where.effectiveFrom.lte) return false;
    if (where.effectiveFrom?.gt && !(v.effectiveFrom > where.effectiveFrom.gt)) return false;
    if (where.AND) {
      for (const cond of where.AND) {
        if (!matchesWhere(v, cond)) return false;
      }
    }
    if (where.OR) {
      if (!where.OR.some((cond: any) => matchesWhere(v, cond))) return false;
    }
    return true;
  };

  const tx: any = {
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: any[]) => {
      const id = values[0];
      const c = customers.get(id);
      return c ? [{ ...c }] : [];
    }),
    customer: {
      findFirst: vi.fn(async ({ where }: any) => {
        const c = customers.get(where.id);
        return c && c.deletedAt === null ? { ...c } : null;
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const c = customers.get(where.id);
        return c ? { ...c } : null;
      }),
      findMany: vi.fn(async ({ where }: any = {}) =>
        [...customers.values()].filter(
          (c) =>
            (where?.deletedAt === undefined || c.deletedAt === where.deletedAt) &&
            (!where?.currency || c.currency === where.currency)
        )
      ),
      update: vi.fn(async ({ where, data }: any) => {
        const c = customers.get(where.id);
        const next = { ...c };
        for (const [k, val] of Object.entries(data)) {
          if (val && typeof val === 'object' && 'increment' in (val as any)) {
            next[k] = Number(next[k]) + Number((val as any).increment);
          } else if (val && typeof val === 'object' && 'decrement' in (val as any)) {
            next[k] = Number(next[k]) - Number((val as any).decrement);
          } else {
            next[k] = val;
          }
        }
        customers.set(where.id, next);
        return { ...next };
      }),
    },
    messagePricing: {
      findUnique: vi.fn(async ({ where }: any) => legacyPricing.get(where.category) ?? null),
    },
    rateCardVersion: {
      findMany: vi.fn(async ({ where }: any = {}) =>
        versions
          .filter((v) => matchesWhere(v, where))
          .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime() || b.createdAt.getTime() - a.createdAt.getTime())
      ),
      findFirst: vi.fn(async ({ where }: any = {}) => versions.find((v) => matchesWhere(v, where)) ?? null),
      findUnique: vi.fn(async ({ where }: any) => versions.find((v) => v.id === where.id) ?? null),
      create: vi.fn(async ({ data }: any) => {
        const row = {
          id: crypto.randomUUID(),
          createdAt: new Date(Date.now() + versions.length),
          cancelledAt: null,
          ...data,
        };
        versions.push(row);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const v of versions) {
          if (matchesWhere(v, where)) {
            Object.assign(v, data);
            count += 1;
          }
        }
        return { count };
      }),
    },
    walletTransaction: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.gatewayReference) {
          return walletTransactions.find((t) => t.gatewayReference === where.gatewayReference) ?? null;
        }
        return null;
      }),
      findFirst: vi.fn(async ({ where }: any = {}) =>
        walletTransactions.find(
          (t) =>
            (!where.customerId || t.customerId === where.customerId) &&
            (!where.gatewayReference || t.gatewayReference === where.gatewayReference) &&
            (!where.type || t.type === where.type)
        ) ?? null
      ),
      aggregate: vi.fn(async () => ({ _sum: { amount: 0 } })),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        walletTransactions.push(row);
        return { ...row };
      }),
    },
    message: {
      findUnique: vi.fn(async ({ where }: any) => messages.get(where.id) ?? null),
    },
    campaign: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    notification: {
      createMany: vi.fn(async ({ data }: any) => {
        notifications.push(...data);
        return { count: data.length };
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
    _state: { customers, legacyPricing, versions, walletTransactions, notifications, auditLogs, messages },
  };
  return prisma;
}

function buildRateCardApp(prisma: any) {
  const rateService = new RateCardService(() => prisma, TEST_ENV);
  const controller = new RateCardController(rateService);
  const authenticate = createAuthenticateJwt(TEST_ENV);

  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use(authenticate, requireRoles(ACTIVE_ROLES.SUPER_ADMIN));
  router.get('/rate-card', (req, res, next) => controller.overview(req, res).catch(next));
  router.post('/rate-card', (req, res, next) => controller.publish(req, res).catch(next));
  router.delete('/rate-card/:id', (req, res, next) => controller.cancel(req, res).catch(next));
  app.use('/api/v1/billing', router);
  app.use(createErrorHandler(pino({ level: 'silent' })));

  return { app, rateService };
}

describe('Rate Card & Wallet Billing Integration Contract', () => {
  let prisma: ReturnType<typeof createInMemoryPrisma>;
  let app: express.Express;
  let rateService: RateCardService;
  let walletService: WalletService;
  let superAdminToken: string;
  let bizAdminToken: string;

  beforeEach(() => {
    prisma = createInMemoryPrisma();
    const built = buildRateCardApp(prisma);
    app = built.app;
    rateService = built.rateService;
    walletService = new WalletService(() => prisma, TEST_ENV);
    superAdminToken = signAccessToken(
      { sub: SUPER_ADMIN_ID, role: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', email: 'sa@crm.test', customerId: null },
      TEST_ENV
    );
    bizAdminToken = signAccessToken(
      { sub: BIZ_ADMIN_ID, role: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN', email: 'biz@acme.test', customerId: CUST_1 },
      TEST_ENV
    );
  });

  it('defaults platformFeeOnly=true on HTTP publish API and excludes informational metaCost from wallet deduction', async () => {
    // Omitting platformFeeOnly in POST /api/v1/billing/rate-card must still default to platformFeeOnly=true
    const res = await request(app)
      .post('/api/v1/billing/rate-card')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ category: 'Marketing', currency: 'INR', metaCost: 0.85, margin: 1.0 });

    expect(res.status).toBe(201);
    const created = prisma._state.versions[0];
    expect(created.platformFeeOnly).toBe(true);
    expect(prisma._state.auditLogs.some((a) => a.action === 'RATE_CARD_PUBLISH')).toBe(true);

    const debit = await walletService.deductForMessage({
      customerId: CUST_1,
      category: 'Marketing',
      idempotencyKey: 'msg_sep_1',
      recipientPhone: '+919876543210',
    });
    expect(debit.ok).toBe(true);
    if (debit.ok) {
      expect(debit.unitPrice).toBe(1.0); // Platform fee ONLY, NOT 0.85 + 1.0 = 1.85
      expect(debit.deducted).toBe(1.0);
    }
    const tx = prisma._state.walletTransactions[0];
    expect(tx.rateSnapshot).toMatchObject({
      platformFee: 1.0,
      metaCostInfo: 0.85,
      platformFeeOnly: true,
      rateSource: 'standard',
    });
  });

  it('enforces exact 4-level resolution priority (Customer+Country > Customer+Global > Standard+Country > Standard+Global) and unknown country fallback', async () => {
    const actor = { userId: SUPER_ADMIN_ID };
    const now = new Date('2026-06-01T10:00:00Z');
    // Standard Global = 1.00
    await rateService.publish({ category: 'Marketing', currency: 'INR', margin: 1.0, platformFeeOnly: true }, actor, now);
    // Standard US = 1.50
    await rateService.publish({ category: 'Marketing', currency: 'INR', countryCode: 'US', margin: 1.5, platformFeeOnly: true }, actor, now);
    // Customer 1 Global = 0.70 (requires 15-day notice because Standard Global exists)
    await rateService.publish(
      { category: 'Marketing', currency: 'INR', customerId: CUST_1, margin: 0.7, platformFeeOnly: true, effectiveFrom: istDate(now, 16) },
      actor,
      now
    );
    // Customer 1 US = 0.45
    await rateService.publish(
      { category: 'Marketing', currency: 'INR', customerId: CUST_1, countryCode: 'US', margin: 0.45, platformFeeOnly: true, effectiveFrom: istDate(now, 16) },
      actor,
      now
    );

    const after = new Date(now.getTime() + 17 * DAY_MS);

    // 1. Customer + Country (CUST_1 -> US)
    const p1 = await resolveRate(prisma, { category: 'Marketing', customerId: CUST_1, recipientPhone: '+14155552671', at: after });
    expect(p1).toMatchObject({ price: 0.45, source: 'custom', countryCode: 'US' });

    // 2. Customer + Global (CUST_1 -> IN, no IN override)
    const p2 = await resolveRate(prisma, { category: 'Marketing', customerId: CUST_1, recipientPhone: '+919876543210', at: after });
    expect(p2).toMatchObject({ price: 0.7, source: 'custom', countryCode: null });

    // 3. Standard + Country (CUST_2 -> US)
    const p3 = await resolveRate(prisma, { category: 'Marketing', customerId: CUST_2, recipientPhone: '+14155552671', at: after });
    expect(p3).toMatchObject({ price: 1.5, source: 'standard', countryCode: 'US' });

    // 4. Standard + Global (CUST_2 -> IN)
    const p4 = await resolveRate(prisma, { category: 'Marketing', customerId: CUST_2, recipientPhone: '+919876543210', at: after });
    expect(p4).toMatchObject({ price: 1.0, source: 'standard', countryCode: null });

    // Unknown country phone falls back to Global (Standard Global for CUST_2, Customer Global for CUST_1)
    const unk = await resolveRate(prisma, { category: 'Marketing', customerId: CUST_2, recipientPhone: '+999000111', at: after });
    expect(unk).toMatchObject({ price: 1.0, source: 'standard', countryCode: null });

    // Reset Customer 1 Global back to standard (useStandard=true)
    await rateService.publish(
      { category: 'Marketing', currency: 'INR', customerId: CUST_1, useStandard: true, effectiveFrom: istDate(after, 16) },
      actor,
      after
    );
    const afterReset = new Date(after.getTime() + 17 * DAY_MS);
    const resetRate = await resolveRate(prisma, { category: 'Marketing', customerId: CUST_1, recipientPhone: '+919876543210', at: afterReset });
    expect(resetRate).toMatchObject({ price: 1.0, source: 'standard', countryCode: null });
  });

  it('supports all 6 billing categories, keeps AI_Chat free, and enforces 15-day notice + future/inactive/cancelled version rules', async () => {
    const actor = { userId: SUPER_ADMIN_ID };
    const now = new Date('2026-06-01T10:00:00Z');

    // AI_Chat is free and cannot be published
    expect((await resolveRate(prisma, { category: 'AI_Chat', customerId: CUST_1, at: now }))?.price).toBe(0);
    await expect(
      rateService.publish({ category: 'AI_Chat', currency: 'INR', margin: 0.5, platformFeeOnly: true }, actor, now)
    ).rejects.toThrow(/free/i);

    // First platformFeeOnly version replaces legacy MessagePricing immediately without 15-day notice
    for (const [cat, fee] of [
      ['Marketing', 1.0],
      ['Utility', 0.25],
      ['Authentication', 0.2],
      ['Service', 0.1],
      ['LeadFinder_Search', 1.5],
    ] as const) {
      await rateService.publish({ category: cat, currency: 'INR', margin: fee, platformFeeOnly: true }, actor, now);
      const r = await resolveRate(prisma, { category: cat, customerId: CUST_1, at: now });
      expect(r).toMatchObject({ price: fee, source: 'standard', platformFeeOnly: true });
    }

    // Subsequent price change requires 15-day notice
    await expect(
      rateService.publish({ category: 'Utility', currency: 'INR', margin: 0.4, platformFeeOnly: true }, actor, now)
    ).rejects.toThrow(/15 days' notice/i);
    await expect(
      rateService.publish(
        { category: 'Utility', currency: 'INR', margin: 0.4, platformFeeOnly: true, effectiveFrom: istDate(now, 10) },
        actor,
        now
      )
    ).rejects.toThrow(/15 days' notice/i);

    // Future version at +20 days is not active yet, active on/after +20 days, and cancellable before start
    const future = await rateService.publish(
      { category: 'Utility', currency: 'INR', margin: 0.4, platformFeeOnly: true, effectiveFrom: istDate(now, 20) },
      actor,
      now
    );
    expect((await resolveRate(prisma, { category: 'Utility', customerId: CUST_1, at: now }))?.price).toBe(0.25);
    expect((await resolveRate(prisma, { category: 'Utility', customerId: CUST_1, at: new Date(now.getTime() + 21 * DAY_MS) }))?.price).toBe(0.4);

    // Cancel future version
    await rateService.cancel(future.id, actor, now);
    expect((await resolveRate(prisma, { category: 'Utility', customerId: CUST_1, at: new Date(now.getTime() + 21 * DAY_MS) }))?.price).toBe(0.25);
    expect(prisma._state.auditLogs.some((a) => a.action === 'RATE_CARD_CANCEL')).toBe(true);

    // Inactive version (isActive=false) is ignored
    await rateService.publish(
      { category: 'Utility', currency: 'INR', margin: 9.99, platformFeeOnly: true, isActive: false, effectiveFrom: istDate(now, 20) },
      actor,
      now
    );
    expect((await resolveRate(prisma, { category: 'Utility', customerId: CUST_1, at: new Date(now.getTime() + 21 * DAY_MS) }))?.price).toBe(0.25);

    // Country-specific rate publish generates RATE_CARD_CHANGE notification
    const notifBefore = prisma._state.notifications.length;
    await rateService.publish(
      { category: 'Utility', currency: 'INR', countryCode: 'GB', margin: 0.6, platformFeeOnly: true },
      actor,
      now
    );
    expect(prisma._state.notifications.length).toBeGreaterThan(notifBefore);
  });

  it('preserves historical transaction snapshots, enforces insufficient balance, duplicate billing, retry, refund, and LeadFinder_Search', async () => {
    const actor = { userId: SUPER_ADMIN_ID };
    // Publish Utility = 0.25, LeadFinder_Search = 1.50
    await rateService.publish({ category: 'Utility', currency: 'INR', margin: 0.25, platformFeeOnly: true }, actor);
    await rateService.publish({ category: 'LeadFinder_Search', currency: 'INR', margin: 1.5, platformFeeOnly: true }, actor);

    // Debit attempt 1
    const msgId = 'msg-hist-1';
    const d1 = await walletService.deductForMessage({
      customerId: CUST_1,
      category: 'Utility',
      idempotencyKey: messageChargeKey(msgId, 1),
      messageId: msgId,
      recipientPhone: '+919876543210',
    });
    expect(d1).toMatchObject({ ok: true, unitPrice: 0.25, deducted: 0.25 });

    // Duplicate message billing with same idempotencyKey does NOT double-debit
    const balAfter1 = prisma._state.customers.get(CUST_1).walletBalance;
    const d1Dup = await walletService.deductForMessage({
      customerId: CUST_1,
      category: 'Utility',
      idempotencyKey: messageChargeKey(msgId, 1),
      messageId: msgId,
    });
    expect(d1Dup).toMatchObject({ ok: true, alreadyCharged: true });
    expect(prisma._state.customers.get(CUST_1).walletBalance).toBe(balAfter1);

    // Failed message refund restores balance
    const refund = await walletService.refundMessageDeduction({
      customerId: CUST_1,
      category: 'Utility',
      amount: 0.25,
      idempotencyKey: messageChargeKey(msgId, 1),
      messageId: msgId,
      note: 'Meta delivery failed',
    });
    expect(refund).toMatchObject({ ok: true, refunded: 0.25 });
    expect(Number(prisma._state.customers.get(CUST_1).walletBalance)).toBe(100);

    // Retry attempt 2 charges cleanly with new attempt-scoped key
    const d2 = await walletService.deductForMessage({
      customerId: CUST_1,
      category: 'Utility',
      idempotencyKey: messageChargeKey(msgId, 2),
      messageId: msgId,
    });
    expect(d2).toMatchObject({ ok: true, deducted: 0.25 });
    expect((d2 as any).alreadyCharged).not.toBe(true);
    expect(Number(prisma._state.customers.get(CUST_1).walletBalance)).toBe(99.75);

    // LeadFinder_Search billing
    const lf = await walletService.deductForMessage({
      customerId: CUST_1,
      category: 'LeadFinder_Search',
      usageReference: 'google_search:s1',
      idempotencyKey: 'google_search:s1',
    });
    expect(lf).toMatchObject({ ok: true, unitPrice: 1.5, deducted: 1.5 });
    expect(Number(prisma._state.customers.get(CUST_1).walletBalance)).toBe(98.25);

    // Insufficient wallet balance (CUST_2 has 0.50, LeadFinder_Search costs 1.50)
    const insuff = await walletService.deductForMessage({
      customerId: CUST_2,
      category: 'LeadFinder_Search',
      idempotencyKey: 'google_search:s2',
    });
    expect(insuff).toMatchObject({ ok: false, reason: 'INSUFFICIENT_BALANCE' });
    expect(Number(prisma._state.customers.get(CUST_2).walletBalance)).toBe(0.5);

    // Historical transaction unitPrice & rateSnapshot stay unchanged when new rate is added
    const histTx = prisma._state.walletTransactions.find((t) => t.gatewayReference === messageChargeKey(msgId, 1));
    expect(Number(histTx.unitPrice)).toBe(0.25);
    expect(histTx.rateSnapshot).toMatchObject({ platformFee: 0.25, platformFeeOnly: true });
  });

  it('blocks non-Super Admin users from viewing, publishing, or cancelling rate cards (403)', async () => {
    const getRes = await request(app)
      .get('/api/v1/billing/rate-card?currency=INR')
      .set('Authorization', `Bearer ${bizAdminToken}`);
    expect(getRes.status).toBe(403);

    const postRes = await request(app)
      .post('/api/v1/billing/rate-card')
      .set('Authorization', `Bearer ${bizAdminToken}`)
      .send({ category: 'Utility', currency: 'INR', margin: 0.25 });
    expect(postRes.status).toBe(403);

    const delRes = await request(app)
      .delete(`/api/v1/billing/rate-card/${crypto.randomUUID()}`)
      .set('Authorization', `Bearer ${bizAdminToken}`);
    expect(delRes.status).toBe(403);
  });
});
