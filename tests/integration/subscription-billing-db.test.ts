/**
 * WL-4 coupons and manual subscription payments against a real PostgreSQL.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { SubscriptionBillingService } from '../../src/modules/subscriptions/subscriptionBilling.service';
import { isSubscriptionBlocked } from '../../src/modules/subscriptions/subscription.utils';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

describe.skipIf(!url)('subscription billing (real PostgreSQL)', () => {
  let db: PrismaClient;
  let actor: { userId: string };
  const getDb = () => db;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    const role = await db.role.upsert({
      where: { code: 'SUPER_ADMIN' },
      update: {},
      create: { code: 'SUPER_ADMIN', dashboardTier: 'SUPER_ADMIN', name: 'Super Admin' },
    });
    const user = await db.user.create({
      data: { roleId: role.id, name: 'Owner', email: `owner-${crypto.randomUUID()}@example.test`, passwordHash: 'x' },
    });
    actor = { userId: user.id };
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  async function workspace() {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Sub Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
      },
    });
    return id;
  }

  it('applies a coupon, records a payment once and extends the subscription', async () => {
    const service = new SubscriptionBillingService(getDb);
    const client = await workspace();
    const code = `T${crypto.randomBytes(4).toString('hex')}`.toUpperCase();
    await service.createCoupon({ code, type: 'PERCENT', value: 10, usageLimit: 1 });

    expect(await service.quote(client, 2, code.toLowerCase())).toMatchObject({
      grossAmount: 3998,
      discountAmount: 399.8,
      netAmount: 3598.2,
    });
    const paid = await service.recordPayment(client, { months: 2, couponCode: code, method: 'Bank', reference: 'UTR-1' }, actor);
    expect(paid.netAmount).toBe(3598.2);
    expect(paid.subscriptionExpiresAt!.getTime()).toBeGreaterThan(Date.now());

    await expect(
      service.recordPayment(client, { months: 2, method: 'Bank', reference: 'UTR-1' }, actor)
    ).rejects.toThrow(/already recorded/);
    await expect(
      service.recordPayment(client, { months: 1, couponCode: code, method: 'Bank', reference: 'UTR-2' }, actor)
    ).rejects.toThrow(/no uses left/);
    expect(await db.subscriptionPayment.count({ where: { customerId: client } })).toBe(1);
  });

  it('gives the last coupon use to only one of two payments, and refuses an expired one', async () => {
    const service = new SubscriptionBillingService(getDb);
    const code = `L${crypto.randomBytes(4).toString('hex')}`.toUpperCase();
    await service.createCoupon({ code, type: 'FIXED', value: 5000, currency: 'INR', usageLimit: 1 });
    const pay = async () =>
      service.recordPayment(await workspace(), { months: 1, couponCode: code, method: 'Cash', reference: 'R-1' }, actor);
    const results = await Promise.allSettled([pay(), pay()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await db.coupon.findUniqueOrThrow({ where: { code } })).usedCount).toBe(1);

    const old = `E${crypto.randomBytes(4).toString('hex')}`.toUpperCase();
    await service.createCoupon({ code: old, type: 'PERCENT', value: 5, expiresOn: '2020-01-01' });
    await expect(service.quote(await workspace(), 1, old)).rejects.toThrow(/expired/);
  });

  it('blocks nothing on expiry unless switched on', () => {
    expect(isSubscriptionBlocked(new Date('2020-01-01'))).toBe(false);
  });
});
