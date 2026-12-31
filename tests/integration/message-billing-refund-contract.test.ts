/**
 * Task 4 — Complete WhatsApp Message Billing, Wallet Holds, Refunds, Retry & LeadFinder Contract Tests.
 * Uses mocked Meta API and isolated in-memory Prisma store (no live messages, no DB writes).
 */
import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { parseEnv } from '../../src/config/env';
import { WalletService, messageChargeKey } from '../../src/modules/wallet/wallet.service';

const BASE_ENV = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  WALLET_HOLDS_ENABLED: 'false',
  WALLET_HOLD_EXPIRY_DAYS: '7',
});

const HOLDS_ENV = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  WALLET_HOLDS_ENABLED: 'true',
  WALLET_HOLD_EXPIRY_DAYS: '7',
});

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const CAMP_1 = '33333333-3333-4333-8333-333333333333';

function createInMemoryBillingDb() {
  const customers = new Map<string, any>([
    [
      CUST_A,
      {
        id: CUST_A,
        currency: 'INR',
        status: 'Active',
        deletedAt: null,
        walletBalance: '50.0000',
        reservedBalance: '0.0000',
        monthlySpend: '0.0000',
      },
    ],
    [
      CUST_B,
      {
        id: CUST_B,
        currency: 'INR',
        status: 'Active',
        deletedAt: null,
        walletBalance: '0.1000',
        reservedBalance: '0.0000',
        monthlySpend: '0.0000',
      },
    ],
  ]);

  const versions: any[] = [
    {
      id: 'rc-mkt',
      category: 'Marketing',
      currency: 'INR',
      countryCode: null,
      customerId: null,
      metaCost: '0.8000',
      margin: '1.0000',
      platformFeeOnly: true,
      isActive: true,
      useStandard: false,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      cancelledAt: null,
    },
    {
      id: 'rc-util',
      category: 'Utility',
      currency: 'INR',
      countryCode: null,
      customerId: null,
      metaCost: '0.3000',
      margin: '0.2500',
      platformFeeOnly: true,
      isActive: true,
      useStandard: false,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      cancelledAt: null,
    },
    {
      id: 'rc-lf',
      category: 'LeadFinder_Search',
      currency: 'INR',
      countryCode: null,
      customerId: null,
      metaCost: null,
      margin: '2.0000',
      platformFeeOnly: true,
      isActive: true,
      useStandard: false,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      cancelledAt: null,
    },
  ];

  const messages = new Map<string, any>();
  const holds = new Map<string, any>();
  const transactions: any[] = [];
  const followUps: any[] = [];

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
      update: vi.fn(async ({ where, data }: any) => {
        const c = customers.get(where.id);
        const next = { ...c, ...data };
        customers.set(where.id, next);
        return { ...next };
      }),
    },
    rateCardVersion: {
      findMany: vi.fn(async ({ where }: any) =>
        versions.filter(
          (v) =>
            v.category === where.category &&
            v.currency === where.currency &&
            v.cancelledAt === null &&
            v.isActive === true
        )
      ),
    },
    message: {
      findFirst: vi.fn(async ({ where }: any) => {
        for (const m of messages.values()) {
          if (where.id && m.id !== where.id) continue;
          if (where.customerId && m.customerId !== where.customerId) continue;
          if (where.externalMessageId && m.externalMessageId !== where.externalMessageId) continue;
          if (where.status && m.status !== where.status) continue;
          return { ...m };
        }
        return null;
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const m = messages.get(where.id);
        return m ? { ...m } : null;
      }),
    },
    messageHold: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.id) return holds.get(where.id) ?? null;
        if (where.chargeKey) {
          return [...holds.values()].find((h) => h.chargeKey === where.chargeKey) ?? null;
        }
        return null;
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const list = [...holds.values()].filter(
          (h) =>
            (!where.chargeKey || h.chargeKey === where.chargeKey) &&
            (!where.messageId || h.messageId === where.messageId) &&
            (!where.customerId || h.customerId === where.customerId)
        );
        return list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
      }),
      findMany: vi.fn(async ({ where }: any) =>
        [...holds.values()].filter(
          (h) =>
            (!where.status || h.status === where.status) &&
            (!where.expiresAt?.lte || h.expiresAt <= where.expiresAt.lte)
        )
      ),
      create: vi.fn(async ({ data }: any) => {
        const row = {
          id: crypto.randomUUID(),
          status: 'Held',
          metaBillable: null,
          releaseReason: null,
          createdAt: new Date(Date.now() + holds.size),
          ...data,
        };
        holds.set(row.id, row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const h = holds.get(where.id);
        const next = { ...h, ...data };
        holds.set(where.id, next);
        return { ...next };
      }),
    },
    walletTransaction: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.gatewayReference) {
          return transactions.find((t) => t.gatewayReference === where.gatewayReference) ?? null;
        }
        return null;
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        transactions.push(row);
        return { ...row };
      }),
    },
    paymentFollowUp: {
      upsert: vi.fn(async ({ create }: any) => {
        followUps.push(create);
        return create;
      }),
    },
  };

  const prisma: any = {
    ...tx,
    $transaction: vi.fn(async (fn: any) => fn(tx)),
    _state: { customers, messages, holds, transactions, followUps },
  };
  return prisma;
}

describe('Message Billing, Holds, Refunds, Retries & LeadFinder Contract', () => {
  let db: ReturnType<typeof createInMemoryBillingDb>;

  beforeEach(() => {
    db = createInMemoryBillingDb();
  });

  it('handles direct send debit, BullMQ duplicate queue execution, sync failure refund with messageId link, and insufficient balance', async () => {
    const wallet = new WalletService(() => db, BASE_ENV);
    const msgId = 'msg-direct-1';

    // Campaign / Automation / Inbox debit
    const d1 = await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Marketing',
      campaignId: CAMP_1,
      messageId: msgId,
      idempotencyKey: messageChargeKey(msgId, 1),
      recipientPhone: '+919876543210',
    });
    expect(d1).toMatchObject({ ok: true, unitPrice: 1.0, deducted: 1.0, balanceAfter: 49 });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(49);

    // Queue retry / duplicate job execution reuses chargeKey without double debit
    const d1Dup = await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Marketing',
      campaignId: CAMP_1,
      messageId: msgId,
      idempotencyKey: messageChargeKey(msgId, 1),
      recipientPhone: '+919876543210',
    });
    expect(d1Dup).toMatchObject({ ok: true, alreadyCharged: true, balanceAfter: 49 });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(49);

    // Sync send failure or final timeout refunds once and links messageId
    const r1 = await wallet.refundMessageDeduction({
      customerId: CUST_A,
      idempotencyKey: messageChargeKey(msgId, 1),
      amount: 1.0,
      category: 'Marketing',
      campaignId: CAMP_1,
      messageId: msgId,
      note: 'Meta sync rejection',
    });
    expect(r1).toMatchObject({ ok: true, refunded: 1.0, balanceAfter: 50 });
    const refundRow = db._state.transactions.find((t) => t.entryType === 'Refund');
    expect(refundRow.messageId).toBe(msgId);
    expect(refundRow.campaignId).toBe(CAMP_1);

    // Duplicate refund attempt is idempotent
    const r1Dup = await wallet.refundMessageDeduction({
      customerId: CUST_A,
      idempotencyKey: messageChargeKey(msgId, 1),
      amount: 1.0,
      messageId: msgId,
    });
    expect(r1Dup).toMatchObject({ ok: true, refunded: 0, alreadyRefunded: true });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(50);

    // Insufficient wallet balance on CUST_B (0.10 < 1.00)
    const insuff = await wallet.deductForMessage({
      customerId: CUST_B,
      category: 'Marketing',
      messageId: 'msg-insuff-1',
      idempotencyKey: messageChargeKey('msg-insuff-1', 1),
    });
    expect(insuff).toMatchObject({ ok: false, reason: 'INSUFFICIENT_BALANCE' });
    expect(Number(db._state.customers.get(CUST_B).walletBalance)).toBe(0.1);
  });

  it('refunds failed retry attempt 2 on async Meta failure webhook and prevents double refund or cross-tenant refund', async () => {
    const wallet = new WalletService(() => db, BASE_ENV);
    const msgId = 'msg-retry-2';

    // Attempt 1: charged, failed, refunded
    db._state.messages.set(msgId, {
      id: msgId,
      customerId: CUST_A,
      status: 'failed',
      externalMessageId: 'wamid.attempt1',
      chargeAttempt: 1,
    });
    await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Utility',
      messageId: msgId,
      idempotencyKey: messageChargeKey(msgId, 1),
    });
    const ref1 = await wallet.refundLatestMessageCharge({
      customerId: CUST_A,
      messageId: msgId,
      expect: { status: 'failed', externalMessageId: 'wamid.attempt1' },
      note: 'Attempt 1 async failed',
    });
    expect(ref1).toEqual({ refunded: 0.25 });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(50);

    // Retry Attempt 2: chargeAttempt incremented to 2, charged under :attempt_2
    db._state.messages.set(msgId, {
      id: msgId,
      customerId: CUST_A,
      status: 'failed',
      externalMessageId: 'wamid.attempt2',
      chargeAttempt: 2,
    });
    const d2 = await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Utility',
      messageId: msgId,
      idempotencyKey: messageChargeKey(msgId, 2),
    });
    expect(d2).toMatchObject({ ok: true, deducted: 0.25, balanceAfter: 49.75 });

    // Cross-tenant refund attempt (CUST_B trying to refund CUST_A's message) is ignored
    const crossTenant = await wallet.refundLatestMessageCharge({
      customerId: CUST_B,
      messageId: msgId,
      expect: { status: 'failed', externalMessageId: 'wamid.attempt2' },
      note: 'Cross-tenant attempt',
    });
    expect(crossTenant).toEqual({ refunded: 0 });

    // Async Meta failure webhook refunds Attempt 2 cleanly and links messageId
    const ref2 = await wallet.refundLatestMessageCharge({
      customerId: CUST_A,
      messageId: msgId,
      expect: { status: 'failed', externalMessageId: 'wamid.attempt2' },
      note: 'Attempt 2 async failed',
    });
    expect(ref2).toEqual({ refunded: 0.25 });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(50);
    expect(
      db._state.transactions.find((t) => t.gatewayReference === `${messageChargeKey(msgId, 2)}:refund`)
        ?.messageId
    ).toBe(msgId);

    // Duplicate failed webhook for Attempt 2 must NOT refund twice
    const ref2Dup = await wallet.refundLatestMessageCharge({
      customerId: CUST_A,
      messageId: msgId,
      expect: { status: 'failed', externalMessageId: 'wamid.attempt2' },
      note: 'Attempt 2 duplicate failed webhook',
    });
    expect(ref2Dup).toEqual({ refunded: 0 });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(50);
  });

  it('supports atomic hold creation, reservedBalance reconciliation, delivery settlement, duplicate delivery protection, failed/non-billable release, and expired hold sweep', async () => {
    const wallet = new WalletService(() => db, HOLDS_ENV);

    // 1. Delivered hold lifecycle
    const msgDelivered = 'msg-hold-deliv';
    db._state.messages.set(msgDelivered, {
      id: msgDelivered,
      customerId: CUST_A,
      status: 'sent',
      externalMessageId: 'wamid.hold1',
      chargeAttempt: 1,
    });
    const h1 = await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Marketing',
      messageId: msgDelivered,
      idempotencyKey: messageChargeKey(msgDelivered, 1),
    });
    expect(h1).toMatchObject({ ok: true, deducted: 0, held: 1.0, balanceAfter: 50 });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(50);
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(1);

    // Duplicate send while held does NOT double-hold
    const h1Dup = await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Marketing',
      messageId: msgDelivered,
      idempotencyKey: messageChargeKey(msgDelivered, 1),
    });
    expect(h1Dup).toMatchObject({ ok: true, alreadyCharged: true, held: 1.0 });
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(1);

    // Delivery webhook settles hold once
    await wallet.applyDeliveryStatus({
      customerId: CUST_A,
      externalMessageId: 'wamid.hold1',
      status: 'delivered',
      billable: true,
    });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(49);
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(0);

    // Duplicate delivered/read webhook does NOT double-debit
    await wallet.applyDeliveryStatus({
      customerId: CUST_A,
      externalMessageId: 'wamid.hold1',
      status: 'read',
      billable: true,
    });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(49);
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(0);

    // 2. Failed delivery releases hold without debiting or creating extra refund
    const msgFailed = 'msg-hold-fail';
    db._state.messages.set(msgFailed, {
      id: msgFailed,
      customerId: CUST_A,
      status: 'sent',
      externalMessageId: 'wamid.hold2',
      chargeAttempt: 1,
    });
    await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Utility',
      messageId: msgFailed,
      idempotencyKey: messageChargeKey(msgFailed, 1),
    });
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(0.25);

    await wallet.applyDeliveryStatus({
      customerId: CUST_A,
      externalMessageId: 'wamid.hold2',
      status: 'failed',
    });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(49);
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(0);

    // Unknown externalMessageId is safely ignored
    await wallet.applyDeliveryStatus({
      customerId: CUST_A,
      externalMessageId: 'wamid.does_not_exist',
      status: 'failed',
    });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(49);

    // 3. Expired hold sweep releases undelivered stale hold
    const msgExpired = 'msg-hold-exp';
    db._state.messages.set(msgExpired, {
      id: msgExpired,
      customerId: CUST_A,
      status: 'sent',
      externalMessageId: 'wamid.hold3',
      chargeAttempt: 1,
    });
    await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'Utility',
      messageId: msgExpired,
      idempotencyKey: messageChargeKey(msgExpired, 1),
    });
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(0.25);

    const settledCount = await wallet.expireHolds(new Date(Date.now() + 8 * 86_400_000));
    expect(settledCount).toBe(1);
    expect(Number(db._state.customers.get(CUST_A).reservedBalance)).toBe(0);
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(49);
  });

  it('bills LeadFinder_Search separately without Meta cost and refunds idempotently on failed search', async () => {
    const wallet = new WalletService(() => db, BASE_ENV);
    const searchId = 'search-001';

    const d = await wallet.deductForMessage({
      customerId: CUST_A,
      category: 'LeadFinder_Search',
      usageReference: `google_search:${searchId}`,
      idempotencyKey: `google_search:${searchId}`,
    });
    expect(d).toMatchObject({ ok: true, unitPrice: 2.0, deducted: 2.0, balanceAfter: 48 });

    const tx = db._state.transactions.find((t) => t.category === 'LeadFinder_Search');
    expect(tx.usageReference).toBe(`google_search:${searchId}`);
    expect(tx.messageId).toBeNull();
    expect(tx.rateSnapshot).toMatchObject({ platformFee: 2.0, metaCostInfo: null, platformFeeOnly: true });

    // Failed search refund is idempotent
    const ref1 = await wallet.refundSearchDeduction({ customerId: CUST_A, searchId, amount: 2.0 });
    expect(ref1).toMatchObject({ ok: true, idempotent: false, balanceAfter: 50 });

    const ref2 = await wallet.refundSearchDeduction({ customerId: CUST_A, searchId, amount: 2.0 });
    expect(ref2).toMatchObject({ ok: true, idempotent: true, balanceAfter: 50 });
    expect(Number(db._state.customers.get(CUST_A).walletBalance)).toBe(50);
  });
});
