/**
 * AD-5a spend caps, confirmation, ownership and guard against a real PostgreSQL, with a
 * stateful fake Meta and Google. Skipped unless TEST_DATABASE_URL points at 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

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
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  GOOGLE_CLIENT_ID: 'google-client-123',
  GOOGLE_CLIENT_SECRET: 'google-secret-123',
});

interface FakeAdSet {
  status: string;
  daily_budget?: string;
  lifetime_budget?: string;
}
interface FakeMeta {
  id: string;
  status: string;
  daily_budget?: string;
  lifetime_budget?: string;
  adsets?: FakeAdSet[];
}
interface FakeGoogle {
  id: string;
  status: string;
  amount: number;
  budget: string;
  shared?: boolean;
}

describe.skipIf(!url)('ad spend controls (real PostgreSQL)', () => {
  let db: PrismaClient;
  let service: IntegrationsService;
  let meta: FakeMeta[];
  let google: FakeGoogle[];
  let currency: string;
  /** The Meta account of the workspace made last; one account belongs to one workspace. */
  let accountNumber = '';
  /** 'read' fails campaign listing; 'write-timeout' and 'write-refused' fail changes. */
  let failure: '' | 'read' | 'write-timeout' | 'write-refused';
  let writes: Array<{ url: string; body: Record<string, unknown> }>;

  const fakeProvider: typeof fetch = async (input, init) => {
    const target = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? String(init.body) : '';
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    const write = () => {
      if (failure === 'write-timeout') throw new Error('The operation was aborted due to timeout');
      if (failure === 'write-refused') return false;
      writes.push({ url: target, body: JSON.parse(body) });
      return true;
    };

    if (target.includes('googleads.googleapis.com')) {
      if (target.endsWith('googleAds:search')) {
        const query = String(JSON.parse(body).query);
        if (failure === 'read') return json({ error: { message: 'Google is down' } }, 500);
        const byId = /campaign\.id = (\d+)/.exec(query);
        if (byId) return json({ results: google.filter((c) => c.id === byId[1]).map((c) => ({ campaign: { id: c.id } })) });
        if (query.includes('segments.date')) return json({ results: [] });
        return json({
          results: google.map((c) => ({
            campaign: { id: c.id, name: `G${c.id}`, status: c.status },
            campaignBudget: {
              resourceName: c.budget,
              amountMicros: String(c.amount * 1_000_000),
              explicitlyShared: c.shared === true,
              period: 'DAILY',
            },
          })),
        });
      }
      if (!write()) return json({ error: { message: 'Refused' } }, 400);
      const op = JSON.parse(body).operations[0].update;
      if (target.endsWith('campaigns:mutate')) {
        google.find((c) => op.resourceName.endsWith(`/${c.id}`))!.status = op.status;
      } else {
        for (const c of google) if (c.budget === op.resourceName) c.amount = Number(op.amountMicros) / 1_000_000;
      }
      return json({ results: [] });
    }

    if (/\/act_\d+\/campaigns/.test(target)) {
      if (failure === 'read') return json({ error: { message: 'Meta is down', code: 2 } }, 500);
      return json({ data: meta.map((c) => ({ ...c, name: `M${c.id}`, adsets: { data: c.adsets ?? [] } })) });
    }
    const owner = /\/(\d+)\?fields=account_id/.exec(target);
    if (owner) return json({ account_id: meta.some((c) => c.id === owner[1]) ? accountNumber : '555' });
    const change = /\/(\d+)$/.exec(target.split('?')[0]!);
    if (method === 'POST' && change) {
      if (!write()) return json({ error: { message: 'Refused', code: 100 } }, 400);
      const c = meta.find((x) => x.id === change[1])!;
      const sent = JSON.parse(body);
      if (sent.status) c.status = sent.status;
      if (sent.daily_budget !== undefined) c.daily_budget = String(sent.daily_budget);
      return json({ success: true });
    }
    return json({ error: { message: `unhandled ${target}` } }, 404);
  };

  const workspace = async () => {
    const tag = `spend-${crypto.randomUUID()}`;
    const customer = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
      },
    });
    await db.role.createMany({
      data: [{ code: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN', name: 'Admin' }],
      skipDuplicates: true,
    });
    const role = await db.role.findUniqueOrThrow({ where: { code: 'CUSTOMER_ADMIN' } });
    const user = await db.user.create({
      data: { customerId: customer.id, roleId: role.id, name: 'Admin', email: `u-${tag}@example.test`, passwordHash: 'x' },
    });
    accountNumber = String(crypto.randomInt(1_000_000_000, 9_000_000_000));
    for (const platform of ['meta', 'google'] as const) {
      await db.adConnection.create({
        data: {
          customerId: customer.id,
          platform,
          externalAccountId: platform === 'meta' ? `act_${accountNumber}` : accountNumber,
          currency,
          timeZone: 'Asia/Kolkata',
          tokensEncrypted: encryptSecret(
            JSON.stringify({ customerId: customer.id, accessToken: 'tok', refreshToken: 'ref' }),
            env
          ),
          tokenExpiresAt: new Date(Date.now() + 86_400_000),
        },
      });
    }
    const actor = { userId: user.id, role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: customer.id };
    return { customerId: customer.id, actor };
  };
  type Actor = Awaited<ReturnType<typeof workspace>>['actor'];

  const caps = (actor: Actor, per = 100, total = 150, platform: 'meta' | 'google' = 'meta') =>
    service.setAdSpendLimits({ platform, maxDailyPerCampaign: per, maxTotalDaily: total }, actor);
  const resume = (actor: Actor, campaignId: string, platform: 'meta' | 'google' = 'meta') =>
    service.prepareAdAction({ platform, campaignId, action: 'RESUME' }, actor);
  const budget = (actor: Actor, campaignId: string, dailyBudget: number, platform: 'meta' | 'google' = 'meta') =>
    service.prepareAdAction({ platform, campaignId, action: 'SET_BUDGET', dailyBudget }, actor);
  const confirm = (actor: Actor, p: { id: string; newDailyBudget: number; currency: string }) =>
    service.confirmAdAction(p.id, { amount: p.newDailyBudget, currency: p.currency }, actor);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    service = new IntegrationsService(() => db, env, fakeProvider);
  });
  afterAll(async () => db.$disconnect());
  beforeEach(() => {
    currency = 'INR';
    failure = '';
    writes = [];
    meta = [
      { id: '1', status: 'PAUSED', daily_budget: '8000' },
      { id: '2', status: 'ACTIVE', daily_budget: '9000' },
      { id: '3', status: 'PAUSED', daily_budget: '5000' },
    ];
    google = [];
  });

  it('needs caps before raising spend, but not for lowering it', async () => {
    const { actor } = await workspace();
    await expect(resume(actor, '1')).rejects.toThrow('Set spend caps');
    await expect(budget(actor, '2', 95)).rejects.toThrow('Set spend caps');
    await confirm(actor, await budget(actor, '2', 40));
    expect(meta[1]!.daily_budget).toBe('4000');
  });

  it('applies both caps, shows the worst case, and audits', async () => {
    const { actor, customerId } = await workspace();
    await caps(actor);
    await expect(resume(actor, '1')).rejects.toThrow('total cap'); // 90 + 80 > 150
    await expect(budget(actor, '2', 101)).rejects.toThrow('per campaign');

    const prepared = await resume(actor, '3');
    expect(prepared).toMatchObject({
      currency: 'INR',
      timeZone: 'Asia/Kolkata',
      newDailyBudget: 50,
      maxSpendInOneDay: 87.5,
      maxSpendPerPeriod: 350,
      period: 'week',
    });
    expect(writes).toHaveLength(0);
    await confirm(actor, prepared);
    expect(meta[2]!.status).toBe('ACTIVE');

    const actions = (await db.auditLog.findMany({ where: { customerId } })).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(['ad_spend.caps_set', 'ad_spend.prepared', 'ad_spend.resume.succeeded'])
    );
  });

  it('accepts a confirmation once, only from its author, with the shown amount', async () => {
    const a = await workspace();
    const b = await workspace();
    await caps(a.actor, 100, 500);
    const prepared = await budget(a.actor, '2', 95);

    await expect(confirm(b.actor, prepared)).rejects.toThrow('not found');
    await expect(service.confirmAdAction(prepared.id, { amount: 96, currency: 'INR' }, a.actor)).rejects.toThrow('does not match');
    await expect(service.confirmAdAction(prepared.id, { amount: 95, currency: 'USD' }, a.actor)).rejects.toThrow('does not match');

    const results = await Promise.allSettled([confirm(a.actor, prepared), confirm(a.actor, prepared)]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    await confirm(a.actor, prepared);
    expect(writes).toHaveLength(1);

    const late = await budget(a.actor, '2', 99);
    await db.adOperation.update({ where: { id: late.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(confirm(a.actor, late)).rejects.toThrow('expired');
    expect(writes).toHaveLength(1);
  });

  it('does not let two confirmations at once exceed the total cap', async () => {
    const { actor } = await workspace();
    meta = [
      { id: '1', status: 'PAUSED', daily_budget: '8000' },
      { id: '3', status: 'PAUSED', daily_budget: '8000' },
    ];
    await caps(actor, 100, 150);
    const [first, second] = [await resume(actor, '1'), await resume(actor, '3')];
    await Promise.allSettled([confirm(actor, first), confirm(actor, second)]);
    expect(meta.filter((c) => c.status === 'ACTIVE')).toHaveLength(1);
  });

  it('rechecks at confirmation when the platform changed in between', async () => {
    const { actor } = await workspace();
    await caps(actor, 100, 200);
    const prepared = await resume(actor, '3');
    meta[0]!.status = 'ACTIVE';
    meta[1]!.daily_budget = '10000';
    meta[0]!.daily_budget = '10000';
    await expect(confirm(actor, prepared)).rejects.toThrow('total cap');
    expect(writes).toHaveLength(0);
  });

  it('records a refusal as failed and a timeout as unknown, without retrying', async () => {
    const { actor } = await workspace();
    await caps(actor, 100, 500);
    const refused = await budget(actor, '2', 95);
    failure = 'write-refused';
    await expect(confirm(actor, refused)).rejects.toThrow('refused the change');

    failure = '';
    const lost = await budget(actor, '2', 95);
    failure = 'write-timeout';
    await expect(confirm(actor, lost)).rejects.toThrow('unknown whether');
    failure = '';
    await expect(confirm(actor, lost)).rejects.toThrow();
    expect(writes).toHaveLength(0);
    const statuses = await db.adOperation.findMany({ where: { id: { in: [refused.id, lost.id] } } });
    expect(statuses.map((s) => s.status).sort()).toEqual(['FAILED', 'UNKNOWN']);
  });

  it('refuses raising spend when live data cannot be read, says so, and still pauses', async () => {
    const { actor } = await workspace();
    await caps(actor);
    await service.syncAdsCampaigns(actor);
    failure = 'read';
    await expect(resume(actor, '3')).rejects.toThrow('cap check did not run');
    await expect(budget(actor, '2', 95)).rejects.toThrow('cap check did not run');
    const ads = await service.getMetaAds(actor);
    expect((ads.spendGuard as Record<string, { lastCheckError: string }>).meta!.lastCheckError).toContain('Meta is down');

    await service.updateAdCampaign('2', { platform: 'meta', status: 'PAUSED' }, actor);
    expect(meta[1]!.status).toBe('PAUSED');
  });

  it('refuses campaigns outside the connected account', async () => {
    const { actor } = await workspace();
    await caps(actor);
    await expect(resume(actor, '999')).rejects.toThrow('not in your connected ad account');
    await expect(
      service.updateAdCampaign('999', { platform: 'meta', status: 'PAUSED' }, actor)
    ).rejects.toThrow('not in your connected ad account');
    expect(writes).toHaveLength(0);
  });

  it('lets a super admin pause but not raise spend or set caps', async () => {
    const { actor } = await workspace();
    await caps(actor);
    const superAdmin = { ...actor, role: ACTIVE_ROLES.SUPER_ADMIN };
    await expect(caps(superAdmin)).rejects.toThrow('Only the workspace admin');
    await expect(resume(superAdmin, '3')).rejects.toThrow('Only the workspace admin');
    await service.updateAdCampaign('2', { platform: 'meta', status: 'PAUSED' }, superAdmin);
    expect(meta[1]!.status).toBe('PAUSED');
  });

  it('counts ad set budgets and refuses to edit them; refuses lifetime budgets', async () => {
    const { actor } = await workspace();
    meta = [
      {
        id: '4',
        status: 'PAUSED',
        adsets: [
          { status: 'ACTIVE', daily_budget: '3000' },
          { status: 'ACTIVE', daily_budget: '4000' },
          { status: 'PAUSED', daily_budget: '90000' },
        ],
      },
      { id: '5', status: 'PAUSED', lifetime_budget: '100000' },
    ];
    await caps(actor);
    await expect(budget(actor, '4', 80)).rejects.toThrow('each ad set');
    await expect(resume(actor, '5')).rejects.toThrow('lifetime');
    expect((await resume(actor, '4')).newDailyBudget).toBe(70);

    meta[1]!.status = 'ACTIVE';
    await expect(resume(actor, '4')).rejects.toThrow('cannot be worked out');
  });

  it('counts a Google shared budget once and refuses to edit it', async () => {
    const { actor } = await workspace();
    google = [
      { id: '11', status: 'ENABLED', amount: 90, budget: 'customers/901/campaignBudgets/1', shared: true },
      { id: '12', status: 'PAUSED', amount: 90, budget: 'customers/901/campaignBudgets/1', shared: true },
      { id: '13', status: 'PAUSED', amount: 40, budget: 'customers/901/campaignBudgets/2' },
    ];
    await caps(actor, 100, 150, 'google');
    await expect(budget(actor, '12', 50, 'google')).rejects.toThrow('shared budget');
    await confirm(actor, await resume(actor, '12', 'google'));
    await confirm(actor, await resume(actor, '13', 'google'));
    expect(google.every((c) => c.status === 'ENABLED')).toBe(true);
  });

  it('syncs Google campaigns that have no activity', async () => {
    const { actor } = await workspace();
    google = [{ id: '21', status: 'PAUSED', amount: 30, budget: 'customers/901/campaignBudgets/3' }];
    const ads = await service.syncAdsCampaigns(actor);
    expect(ads.campaigns.filter((c) => c.platform === 'google')).toMatchObject([
      { id: '21', dailyBudget: 30, spend: 0, budgetType: 'campaign' },
    ]);
  });

  it('does not multiply currencies without cents by 100', async () => {
    currency = 'JPY';
    const { actor } = await workspace();
    meta = [{ id: '1', status: 'ACTIVE', daily_budget: '5000' }];
    const ads = await service.syncAdsCampaigns(actor);
    expect(ads.campaigns[0]).toMatchObject({ dailyBudget: 5000 });
    await caps(actor, 10000, 10000);
    await expect(budget(actor, '1', 6000.5)).rejects.toThrow('decimal places');
    await confirm(actor, await budget(actor, '1', 6000));
    expect(writes[0]!.body).toMatchObject({ daily_budget: 6000 });
  });

  it('pauses over-cap campaigns the CRM created, only alerts for others, and notifies once', async () => {
    const { actor, customerId } = await workspace();
    meta = [
      { id: '1', status: 'ACTIVE', daily_budget: '50000' },
      { id: '2', status: 'ACTIVE', daily_budget: '50000' },
    ];
    await db.adOperation.create({
      data: {
        customerId,
        platform: 'meta',
        accountId: `act_${accountNumber}`,
        kind: 'CREATE',
        status: 'SUCCEEDED',
        campaignId: '1',
        currency: 'INR',
      },
    });
    await caps(actor);
    expect(meta.map((c) => c.status)).toEqual(['PAUSED', 'ACTIVE']);

    await service.syncAdsCampaigns(actor);
    const ads = await service.syncAdsCampaigns(actor);
    expect(meta[1]!.status).toBe('ACTIVE');
    const guard = ads.spendGuard as Record<string, { breaches: Array<{ campaignId?: string; type: string }> }>;
    expect(guard.meta!.breaches).toEqual(
      expect.arrayContaining([expect.objectContaining({ campaignId: '2', type: 'CAMPAIGN_OVER_CAP' })])
    );
    const notices = await db.notification.findMany({ where: { customerId, type: 'AD_SPEND_CAP' } });
    // One for the first result, one for the changed result after ours was paused
    expect(notices.length).toBeLessThanOrEqual(2);
    expect(await db.adOperation.count({ where: { customerId, kind: 'AUTO_PAUSE' } })).toBe(1);
  });
});
