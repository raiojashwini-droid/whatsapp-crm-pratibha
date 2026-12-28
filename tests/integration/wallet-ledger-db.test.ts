/**
 * WL-2 ledger and recharge rules against a real PostgreSQL. The append-only triggers from
 * docs/WALLET_LEDGER.md are applied for this file, so every flow below runs under them.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { parseEnv } from '../../src/config/env';
import { BillingService } from '../../src/modules/billing/billing.service';
import { ledgerEntryType } from '../../src/modules/wallet/ledgerEntry';
import { WalletService } from '../../src/modules/wallet/wallet.service';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

const base = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
};
const env = parseEnv(base);
const rzpEnv = parseEnv({ ...base, RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: 'rzp_secret_123456' });

/** Statements of one marked SQL block in the ledger document. */
function docSql(name: string): string[] {
  const doc = readFileSync('docs/WALLET_LEDGER.md', 'utf8').replace(/\r\n/g, '\n');
  const block = new RegExp(`<!-- sql:${name} -->\\n\`\`\`sql\\n([\\s\\S]*?)\`\`\``).exec(doc);
  if (!block?.[1]) throw new Error(`No SQL block ${name}`);
  return block[1].split(/;\s*\n(?=CREATE|DROP|ALTER|INSERT|DELETE|$)/).filter((s) => s.trim());
}

describe.skipIf(!url)('wallet ledger and recharge (real PostgreSQL, append-only)', () => {
  let db: PrismaClient;
  let wallet: WalletService;
  const run = async (name: string) => {
    for (const statement of docSql(name)) await db.$executeRawUnsafe(statement);
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    wallet = new WalletService(() => db, env);
    for (const category of ['Service', 'LeadFinder_Search'] as const) {
      await db.messagePricing.upsert({
        where: { category },
        update: { unitPrice: 1 },
        create: { category, unitPrice: 1, description: category },
      });
    }
    await run('append-only');
  });

  afterAll(async () => {
    await run('drop-append-only');
    await db?.$disconnect();
  });

  async function workspace() {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
        walletBalance: 100,
      },
    });
    const balance = async () =>
      Number((await db.customer.findUniqueOrThrow({ where: { id } })).walletBalance);
    const ledger = () =>
      db.walletTransaction.findMany({ where: { customerId: id }, orderBy: { createdAt: 'asc' } });
    const order = async (amount = 50) =>
      (await wallet.createRechargeIntent(id, { amount, currency: 'INR', paymentMethod: 'Test' }))
        .gatewayReference;
    const pay = (orderId: string, extra: Record<string, unknown> = {}) =>
      wallet.processWebhook({
        customerId: id,
        orderId,
        gatewayReference: `pay_${crypto.randomUUID()}`,
        amount: 50,
        currency: 'INR',
        paymentMethod: 'Test',
        status: 'Success',
        ...extra,
      });
    const getOrder = (orderReference: string) =>
      db.rechargeOrder.findUnique({ where: { orderReference } });
    const history = async () =>
      (await wallet.listTransactions(id, { page: 1, limit: 100 } as never)).items;
    return { id, balance, ledger, order, pay, getOrder, history };
  }

  /** A pending order as the previous release wrote it: a 'Held' ledger row. */
  async function legacyOrder(customerId: string) {
    const ref = `order_old_${crypto.randomUUID()}`;
    const row = await db.walletTransaction.create({
      data: {
        customerId,
        type: 'Recharge',
        amount: 50,
        balanceAfter: 100,
        status: 'Held',
        paymentMethod: 'Razorpay',
        gatewayReference: ref,
        note: 'Pending Razorpay order (currency: INR)',
      },
    });
    return { ref, row };
  }

  it('recharge: the intent writes no ledger row; success appends exactly one', async () => {
    const w = await workspace();
    const ref = await w.order();
    expect(await w.ledger()).toHaveLength(0);
    expect(await w.history()).toHaveLength(0);

    await w.pay(ref);

    expect(await w.balance()).toBe(150);
    const rows = await w.ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'Recharge', entryType: 'Recharge', status: 'Success' });
    expect(await w.getOrder(ref)).toMatchObject({ status: 'Paid', transactionId: rows[0]!.id });
  });

  it('a failed attempt is kept on the order only, and a later success credits once', async () => {
    const w = await workspace();
    const ref = await w.order();
    const failed = { status: 'Failed', gatewayReference: `pay_failed_${ref}`, note: 'declined' };

    await w.pay(ref, failed);
    await w.pay(ref, failed);

    expect(await w.ledger()).toHaveLength(0);
    expect(await w.balance()).toBe(100);
    const order = await w.getOrder(ref);
    expect(order?.status).toBe('Pending');
    expect(order?.failedAttempts).toMatchObject([{ reference: `pay_failed_${ref}`, reason: 'declined' }]);

    await w.pay(ref);
    await w.pay(ref);
    // A late failure after the credit changes nothing.
    await w.pay(ref, { status: 'Failed' });

    expect(await w.balance()).toBe(150);
    expect(await w.ledger()).toHaveLength(1);
  });

  it('a success on the very payment that was first reported failed still credits once', async () => {
    const w = await workspace();
    const ref = await w.order();
    const payment = { gatewayReference: `pay_late_${ref}` };
    await w.pay(ref, { ...payment, status: 'Failed' });
    await w.pay(ref, payment);
    await w.pay(ref, payment);
    expect(await w.balance()).toBe(150);
    expect(await w.ledger()).toHaveLength(1);
  });

  it('parallel duplicate and competing webhooks credit once', async () => {
    const w = await workspace();
    const ref = await w.order();
    const same = { gatewayReference: `pay_dup_${ref}` };

    await Promise.all([w.pay(ref, same), w.pay(ref, same), w.pay(ref), w.pay(ref), w.pay(ref, same)]);

    expect(await w.balance()).toBe(150);
    expect(await w.ledger()).toHaveLength(1);
  });

  it('checkout verify and webhook together credit once', async () => {
    const w = await workspace();
    const orderId = `order_${crypto.randomUUID()}`;
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: orderId, amount: 5000, currency: 'INR' }),
    }));
    const rzp = new WalletService(() => db, rzpEnv, fetchMock as never);
    await rzp.createRechargeIntent(w.id, { amount: 50, currency: 'INR', paymentMethod: 'Razorpay' });
    const paymentId = `pay_${crypto.randomUUID()}`;
    const razorpaySignature = crypto
      .createHmac('sha256', 'rzp_secret_123456')
      .update(`${orderId}|${paymentId}`)
      .digest('hex');
    const verify = () =>
      rzp.verifyRazorpayPayment(w.id, {
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
        razorpaySignature,
        amount: 50,
        currency: 'INR',
      });

    await Promise.all([verify(), w.pay(orderId, { gatewayReference: paymentId }), verify()]);

    expect(await w.balance()).toBe(150);
    expect(await w.ledger()).toHaveLength(1);
  });

  it('does not credit a wrong amount or currency or an unknown order; it records them', async () => {
    const w = await workspace();
    const other = await workspace();
    const ref = await w.order();

    await w.pay(ref, { amount: 500 });
    await w.pay(ref, { amount: 49.99 });
    await w.pay(ref, { currency: 'USD' });
    await w.pay(ref, { currency: undefined });
    const unknown = await w.pay(`order_unknown_${w.id}`);
    await expect(other.pay(ref)).rejects.toThrow('another workspace');

    expect(unknown).toMatchObject({ recorded: true, followUp: 'UnknownOrder' });
    expect(await w.balance()).toBe(100);
    expect(await other.balance()).toBe(100);
    expect(await w.ledger()).toHaveLength(0);
    const items = await db.paymentFollowUp.findMany({
      where: { customerId: w.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(items.map((x) => x.reason)).toEqual([
      'AmountMismatch',
      'AmountMismatch',
      'CurrencyMismatch',
      'CurrencyMismatch',
    ]);
  });

  it('old pending rows: credited once by appending, never changed, hidden from history', async () => {
    const w = await workspace();
    const { ref, row } = await legacyOrder(w.id);
    expect(await w.history()).toHaveLength(0);

    await w.pay(ref, { status: 'Failed' });
    expect(await w.pay(ref, { amount: 60 })).toMatchObject({ followUp: 'AmountMismatch' });
    await w.pay(ref);
    await w.pay(ref);

    expect(await w.balance()).toBe(150);
    expect(await db.walletTransaction.findUnique({ where: { id: row.id } })).toEqual(row);
    expect(await w.history()).toHaveLength(1);
  });

  it('old test-gateway rows paid with their own reference get a suffixed new row', async () => {
    const w = await workspace();
    const { ref } = await legacyOrder(w.id);
    const own = { orderId: undefined, gatewayReference: ref };

    await w.pay(ref, own);
    await w.pay(ref, own);

    expect(await w.balance()).toBe(150);
    expect((await w.ledger()).map((r) => r.gatewayReference)).toEqual([ref, `${ref}:paid`]);
  });

  it("an old 'Held' recharge row is never a message hold", async () => {
    const w = await workspace();
    const { row } = await legacyOrder(w.id);
    expect(ledgerEntryType(row)).toBe('Recharge');
    await expect(
      db.walletTransaction.create({
        data: {
          customerId: w.id,
          type: 'Recharge',
          entryType: 'Hold',
          amount: 1,
          balanceAfter: 100,
          status: 'Held',
        },
      })
    ).rejects.toThrow('WalletTransaction_hold_check');
  });

  it('adjustment records amount, reason and actor, and the database requires them', async () => {
    const w = await workspace();
    const role = await db.role.upsert({
      where: { code: 'SUPER_ADMIN' },
      update: {},
      create: { code: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', name: 'Super' },
    });
    const user = await db.user.create({
      data: {
        roleId: role.id,
        name: 'Admin',
        email: `${crypto.randomUUID()}@example.test`,
        passwordHash: 'x',
      },
    });
    const billing = new BillingService(() => db);

    await billing.adjustBalance(
      { customerId: w.id, type: 'Credit', amount: 10, note: 'goodwill' },
      { userId: user.id }
    );
    await billing.adjustBalance(
      { customerId: w.id, type: 'Debit', amount: 4, note: 'correction' },
      { userId: user.id }
    );

    expect(await w.balance()).toBe(106);
    const rows = await w.ledger();
    expect(rows.map((r) => [r.entryType, r.type, Number(r.amount), r.note, r.actorUserId])).toEqual([
      ['Adjustment', 'Credit', 10, 'goodwill', user.id],
      ['Adjustment', 'Debit', 4, 'correction', user.id],
    ]);

    const bad = { customerId: w.id, type: 'Credit', entryType: 'Adjustment', amount: 1, balanceAfter: 1, status: 'Success' } as const;
    await expect(db.walletTransaction.create({ data: { ...bad, note: 'x' } })).rejects.toThrow('adjustment_check');
    await expect(db.walletTransaction.create({ data: { ...bad, actorUserId: user.id, note: '  ' } })).rejects.toThrow('adjustment_check');

    // Deleting the actor must not blank them out of the ledger.
    await expect(db.user.delete({ where: { id: user.id } })).rejects.toThrow();
  });

  it('message and lead-search refunds append Refund rows once', async () => {
    const w = await workspace();
    const charge = await wallet.deductForMessage({ customerId: w.id, category: 'Service', idempotencyKey: `wa_msg_${w.id}`, usageReference: 'test' });
    expect(charge.ok).toBe(true);
    const refund = () =>
      wallet.refundMessageDeduction({ customerId: w.id, amount: 1, idempotencyKey: `wa_msg_${w.id}` });
    await refund();
    await refund();
    const search = () => wallet.refundSearchDeduction({ customerId: w.id, searchId: w.id, amount: 2 });
    await search();
    await search();

    expect(await w.balance()).toBe(102);
    expect((await w.ledger()).map((r) => r.entryType)).toEqual(['Debit', 'Refund', 'Refund']);
  });

  it('the database blocks UPDATE, DELETE, TRUNCATE and cascaded changes', async () => {
    const w = await workspace();
    const campaign = await db.campaign.create({
      data: { customerId: w.id, name: 'c', audienceSource: 'manual' },
    });
    const row = await db.walletTransaction.create({
      data: { customerId: w.id, campaignId: campaign.id, type: 'Deduction', entryType: 'Debit', amount: 1, balanceAfter: 99, status: 'Success', usageReference: 'test' },
    });

    await expect(db.walletTransaction.update({ where: { id: row.id }, data: { note: 'x' } })).rejects.toThrow('append-only: UPDATE');
    await expect(db.walletTransaction.delete({ where: { id: row.id } })).rejects.toThrow('append-only: DELETE');
    await expect(db.$executeRawUnsafe('TRUNCATE "WalletTransaction" CASCADE')).rejects.toThrow('append-only: TRUNCATE');
    await expect(db.campaign.delete({ where: { id: campaign.id } })).rejects.toThrow();
    await expect(db.customer.delete({ where: { id: w.id } })).rejects.toThrow();

    expect(await db.walletTransaction.findUnique({ where: { id: row.id } })).toEqual(row);
  });

  it('rollback SQL appends old-style pending rows for unpaid orders only, and is repeatable', async () => {
    const w = await workspace();
    const paid = await w.order();
    await w.pay(paid);
    const unpaid = await w.order(70);

    await run('rollback-pending-orders');
    await run('rollback-pending-orders');

    const held = (await w.ledger()).filter((r) => r.status === 'Held');
    expect(held.map((r) => [r.gatewayReference, Number(r.amount), r.note])).toEqual([
      [unpaid, 70, 'Pending recharge order (currency: INR)'],
    ]);
    expect(await w.balance()).toBe(150);
  });

  it('the documented undo of migration 0023 runs (rolled back here)', async () => {
    const done = new Error('rollback');
    await expect(
      db.$transaction(async (tx) => {
        for (const statement of docSql('drop-append-only')) await tx.$executeRawUnsafe(statement);
        for (const statement of docSql('undo-0023')) await tx.$executeRawUnsafe(statement);
        throw done;
      })
    ).rejects.toBe(done);
  });
});
