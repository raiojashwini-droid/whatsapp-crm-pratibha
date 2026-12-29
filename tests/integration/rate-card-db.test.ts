/**
 * WL-4 versioned rate card against a real PostgreSQL.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { parseEnv } from '../../src/config/env';
import { resolveRate } from '../../src/modules/rates/rateCard';
import { RateCardService } from '../../src/modules/rates/rateCard.service';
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
});

const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

describe.skipIf(!url)('rate card (real PostgreSQL)', () => {
  let db: PrismaClient;
  const getDb = () => db;
  let actor: { userId: string };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    await db.messagePricing.upsert({
      where: { category: 'Utility' },
      update: { unitPrice: 0.5 },
      create: { category: 'Utility', unitPrice: 0.5, description: 'Utility' },
    });
    const role = await db.role.upsert({
      where: { code: 'SUPER_ADMIN' },
      update: {},
      create: { code: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', name: 'Super Admin' },
    });
    const user = await db.user.create({
      data: { roleId: role.id, name: 'Owner', email: `owner-${crypto.randomUUID()}@example.test`, passwordHash: 'x' },
    });
    actor = { userId: user.id };
    // Versions are standard (no customer), so a shared test database must start clean.
    await db.rateCardVersion.deleteMany({ where: { category: 'Utility' } });
  });

  afterAll(async () => {
    await db?.rateCardVersion.deleteMany({ where: { category: 'Utility' } });
    await db?.$disconnect();
  });

  async function workspace() {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Rate Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
        walletBalance: 100,
      },
    });
    return id;
  }

  it('changes a price only with notice, keeps old charges, and applies custom rates', async () => {
    const service = new RateCardService(getDb, env);
    const wallet = new WalletService(getDb, env);
    const standardClient = await workspace();
    const customClient = await workspace();
    const at = (offset: number) => new Date(Date.now() + offset * DAY);
    const price = async (customerId: string, offset = 0) =>
      (await resolveRate(db, { category: 'Utility', customerId, at: at(offset) }))?.price;

    const charge = () =>
      wallet.deductForMessage({
        customerId: standardClient,
        category: 'Utility',
        idempotencyKey: `rate-test:${crypto.randomUUID()}`,
      });
    const first = await charge();
    expect(first).toMatchObject({ ok: true, unitPrice: 0.5 });

    const change = { category: 'Utility' as const, currency: 'INR', metaCost: 0.12, margin: 0.25 };
    await expect(service.publish(change, actor)).rejects.toThrow(/notice/);
    await expect(service.publish({ ...change, effectiveFrom: day(14) }, actor)).rejects.toThrow(/notice/);
    await service.publish({ ...change, effectiveFrom: day(20) }, actor);

    expect(await price(standardClient)).toBe(0.5);
    expect(await price(standardClient, 21)).toBe(0.37);
    expect(await db.notification.count({ where: { customerId: standardClient, type: 'RATE_CARD_CHANGE' } })).toBe(1);

    // A custom margin that follows the standard Meta cost.
    await service.publish(
      { category: 'Utility', currency: 'INR', customerId: customClient, margin: 0.1, effectiveFrom: day(20) },
      actor
    );
    expect(await price(customClient, 21)).toBe(0.22);
    expect(await price(standardClient, 21)).toBe(0.37);

    // Old charges keep the price they were made at.
    const rows = await db.walletTransaction.findMany({ where: { customerId: standardClient } });
    expect(rows.map((r) => Number(r.unitPrice))).toEqual([0.5]);
  });

  it('charges a non-INR wallet only at a rate in its own currency', async () => {
    const service = new RateCardService(getDb, env);
    const wallet = new WalletService(getDb, env);
    const client = await workspace();
    await db.customer.update({ where: { id: client }, data: { currency: 'USD' } });
    const charge = () =>
      wallet.deductForMessage({ customerId: client, category: 'Utility', idempotencyKey: `usd:${crypto.randomUUID()}` });

    // No USD rate: nothing is charged, and the INR price is not borrowed.
    expect(await charge()).toMatchObject({ ok: false, reason: 'NO_RATE' });

    // A first rate needs no notice.
    await service.publish({ category: 'Utility', currency: 'USD', metaCost: 0.01, margin: 0.003 }, actor);
    expect(await charge()).toMatchObject({ ok: true, unitPrice: 0.013 });
    expect((await wallet.getWalletSummary(client)).currency).toBe('USD');

    await expect(
      wallet.createRechargeIntent(client, { amount: 10, currency: 'INR', paymentMethod: 'Test' })
    ).rejects.toThrow(/USD/);
    expect(await wallet.createRechargeIntent(client, { amount: 10, paymentMethod: 'Test' })).toMatchObject({
      currency: 'USD',
    });
    await expect(
      service.publish({ category: 'Utility', currency: 'INR', customerId: client, metaCost: 1, margin: 1 }, actor)
    ).rejects.toThrow(/USD/);
  });

  it('charges a USD client their own rate once it starts, and other USD clients the standard one', async () => {
    const service = new RateCardService(getDb, env);
    const wallet = new WalletService(getDb, env);
    const own = await workspace();
    const other = await workspace();
    await db.customer.updateMany({ where: { id: { in: [own, other] } }, data: { currency: 'USD' } });
    await db.rateCardVersion.deleteMany({ where: { category: 'Utility', currency: 'USD' } });
    await db.messagePricing.upsert({ where: { category: 'Utility' }, update: {}, create: { category: 'Utility', unitPrice: 0.5, description: 'Utility' } });
    await service.publish({ category: 'Utility', currency: 'USD', metaCost: 0.01, margin: 0.003 }, actor);
    await service.publish(
      { category: 'Utility', currency: 'USD', customerId: own, metaCost: 0.01, margin: 0.001, effectiveFrom: day(20) },
      actor
    );
    const charge = (customerId: string) =>
      wallet.deductForMessage({ customerId, category: 'Utility', idempotencyKey: `usd-custom:${crypto.randomUUID()}` });
    expect(await charge(own)).toMatchObject({ ok: true, unitPrice: 0.013 });
    // Move the custom rate's start into the past instead of waiting out the notice period.
    await db.rateCardVersion.updateMany({ where: { customerId: own }, data: { effectiveFrom: new Date(Date.now() - 1000) } });
    expect(await charge(own)).toMatchObject({ ok: true, unitPrice: 0.011 });
    expect(await charge(other)).toMatchObject({ ok: true, unitPrice: 0.013 });
    // A category with no USD rate is reported as not set, not as free.
    await db.rateCardVersion.deleteMany({ where: { category: 'Utility', currency: 'USD' } });
    const summary = await wallet.getWalletSummary(other);
    expect(summary.pricing.find((p) => p.category === 'Utility')?.unitPrice).toBeNull();
  });

  it('cancels only a rate that has not started, and never charges for AI', async () => {
    const service = new RateCardService(getDb, env);
    const client = await workspace();
    const version = await service.publish(
      { category: 'Utility', currency: 'INR', customerId: client, metaCost: 1, margin: 1, effectiveFrom: day(30) },
      actor
    );
    await service.cancel(version.id, actor);
    await expect(service.cancel(version.id, actor)).rejects.toThrow(/not started/);
    expect((await resolveRate(db, { category: 'Utility', customerId: client, at: new Date(Date.now() + 31 * DAY) }))?.source).not.toBe('custom');
    expect((await resolveRate(db, { category: 'AI_Chat', customerId: client }))?.price).toBe(0);
    await expect(
      service.publish({ category: 'AI_Chat', currency: 'INR', metaCost: 1, margin: 1, effectiveFrom: day(20) }, actor)
    ).rejects.toThrow(/free/);
  });
});
