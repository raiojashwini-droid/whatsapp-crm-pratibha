/**
 * AD-5b campaign creation against a real PostgreSQL, with a stateful fake Meta.
 * Skipped unless TEST_DATABASE_URL points at 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { createAdCampaignDtoSchema } from '../../src/modules/integrations/adCreate';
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
});

type Kind = 'campaign' | 'adSet' | 'creative' | 'ad';
interface FakeObject {
  kind: Kind;
  body: Record<string, any>;
}
const EDGES: Record<string, Kind> = { campaigns: 'campaign', adsets: 'adSet', adcreatives: 'creative', ads: 'ad' };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200)]).toString('base64');

describe.skipIf(!url)('Click-to-WhatsApp campaign creation (real PostgreSQL)', () => {
  let db: PrismaClient;
  let service: IntegrationsService;
  let objects: Map<string, FakeObject>;
  let permissions: string[];
  let currency: string;
  let accountNumber = '';
  let nextId = 1000;
  /** Fails the creation of one kind: 'refuse' answers 400; 'timeout' makes it but never answers. */
  let failure: { at: Kind | 'image'; how: 'refuse' | 'timeout' } | null;
  let deleteFails: boolean;
  let calls: string[];

  const of = (kind: Kind) => [...objects.entries()].filter(([, o]) => o.kind === kind);

  const fakeMeta: typeof fetch = async (input, init) => {
    const target = new URL(String(input));
    const path = target.pathname.replace(/^\/v[\d.]+/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    calls.push(`${method} ${path}`);

    if (path === '/me/permissions') {
      return json({ data: permissions.map((permission) => ({ permission, status: 'granted' })) });
    }
    if (path === '/me/accounts') return json({ data: [{ id: '555001', name: 'Test Page', tasks: ['ADVERTISE'] }] });
    if (path.endsWith('/minimum_budgets')) return json({ data: [{ currency, min_daily_budget_imp: 9000 }] });
    if (path.endsWith('/adimages')) {
      if (failure?.at === 'image') return json({ error: { message: 'Bad image', code: 100 } }, 400);
      return json({ images: { bytes: { hash: 'abc123' } } });
    }

    const edge = /^\/act_\d+\/(campaigns|adsets|adcreatives|ads)$/.exec(path);
    if (edge && method === 'POST') {
      const kind = EDGES[edge[1]!]!;
      if (body.execution_options) return json({ success: true });
      if (failure?.at === kind && failure.how === 'refuse') {
        return json({ error: { message: 'Invalid parameter', code: 100, error_user_msg: `No ${kind}` } }, 400);
      }
      const id = String(nextId++);
      objects.set(id, { kind, body });
      if (failure?.at === kind) throw new Error('The operation was aborted due to timeout');
      return json({ id });
    }
    if (edge && edge[1] === 'campaigns') {
      return json({
        data: of('campaign').map(([id, o]) => ({
          id,
          name: o.body.name,
          status: o.body.status,
          daily_budget: String(o.body.daily_budget),
          adsets: { data: [] },
        })),
      });
    }

    const child = /^\/(\d+)\/(adsets|ads)$/.exec(path);
    if (child) {
      const sets = of('adSet').filter(([, o]) => o.body.campaign_id === child[1]);
      const rows = child[2] === 'adsets' ? sets : of('ad').filter(([, o]) => sets.some(([id]) => id === o.body.adset_id));
      return json({ data: rows.map(([id]) => ({ id })) });
    }

    const id = path.slice(1);
    const found = objects.get(id);
    if (method === 'DELETE') {
      if (deleteFails) return json({ error: { message: 'Cannot delete now', code: 2 } }, 400);
      objects.delete(id);
      return json({ success: true });
    }
    if (target.searchParams.get('fields') === 'account_id') {
      return json({ account_id: found ? accountNumber : '1' });
    }
    if (method === 'POST' && found) {
      Object.assign(found.body, body);
      return json({ success: true });
    }
    return json({ error: { message: `unhandled ${method} ${path}` } }, 404);
  };

  const workspace = async (withCaps = true) => {
    const tag = `create-${crypto.randomUUID()}`;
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
    await db.adConnection.create({
      data: {
        customerId: customer.id,
        platform: 'meta',
        externalAccountId: `act_${accountNumber}`,
        currency,
        timeZone: 'Asia/Kolkata',
        tokensEncrypted: encryptSecret(
          JSON.stringify({ customerId: customer.id, accessToken: 'tok', refreshToken: '' }),
          env
        ),
        tokenExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const actor = { userId: user.id, role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: customer.id };
    if (withCaps) {
      await service.setAdSpendLimits({ platform: 'meta', maxDailyPerCampaign: 500, maxTotalDaily: 1000 }, actor);
    }
    return { customerId: customer.id, actor };
  };

  const form = (extra: Record<string, unknown> = {}) =>
    createAdCampaignDtoSchema.parse({
      requestKey: crypto.randomUUID(),
      name: 'Diwali offer',
      pageId: '555001',
      countries: ['IN'],
      ageMin: 21,
      ageMax: 45,
      message: 'Message us on WhatsApp',
      headline: 'Offer inside',
      imageBase64: JPEG,
      dailyBudget: 200,
      spendCap: 10000,
      noSpecialCategory: true,
      ...extra,
    });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    service = new IntegrationsService(() => db, env, fakeMeta);
  });
  afterAll(async () => db.$disconnect());
  beforeEach(() => {
    objects = new Map();
    permissions = ['ads_management', 'ads_read', 'pages_show_list', 'pages_read_engagement', 'pages_manage_ads'];
    currency = 'INR';
    failure = null;
    deleteFails = false;
    calls = [];
  });

  it('creates everything paused, with a campaign budget and a lifetime spend cap', async () => {
    const { actor, customerId } = await workspace();
    const result = await service.createAdCampaign(form(), actor);

    expect(of('campaign')).toHaveLength(1);
    expect(of('campaign')[0]![1].body).toMatchObject({
      objective: 'OUTCOME_ENGAGEMENT',
      special_ad_categories: [],
      status: 'PAUSED',
      daily_budget: 20000,
      spend_cap: 1000000,
    });
    expect(of('adSet')[0]![1].body).toMatchObject({
      destination_type: 'WHATSAPP',
      optimization_goal: 'CONVERSATIONS',
      billing_event: 'IMPRESSIONS',
      promoted_object: { page_id: '555001' },
      status: 'PAUSED',
    });
    expect(of('creative')[0]![1].body.object_story_spec.link_data.call_to_action.type).toBe('WHATSAPP_MESSAGE');
    expect(of('ad')[0]![1].body).toMatchObject({ status: 'PAUSED' });
    const op = await db.adOperation.findFirstOrThrow({ where: { customerId, kind: 'CREATE' } });
    expect(op).toMatchObject({ status: 'SUCCEEDED', campaignId: result.campaignId });
    expect(await db.auditLog.count({ where: { customerId, action: 'ad_create.succeeded' } })).toBe(1);
  });

  it('requires a spend cap, caps, a budget inside them and Meta minimums', async () => {
    const { actor } = await workspace();
    expect(() => form({ spendCap: undefined })).toThrow();
    expect(() => form({ spendCap: 100 })).toThrow('lifetime spend cap');
    expect(() => form({ noSpecialCategory: false })).toThrow();
    await expect(service.createAdCampaign(form({ dailyBudget: 600 }), actor)).rejects.toThrow('over your cap');
    await expect(service.createAdCampaign(form({ dailyBudget: 50 }), actor)).rejects.toThrow('minimum daily budget');
    await expect(service.createAdCampaign(form({ countries: ['DE'] }), actor)).rejects.toThrow('EU');
    await expect(
      service.createAdCampaign(form({ imageBase64: Buffer.alloc(200).toString('base64') }), actor)
    ).rejects.toThrow('JPEG or PNG');

    const { actor: uncapped } = await workspace(false);
    await expect(service.createAdCampaign(form(), uncapped)).rejects.toThrow('Set spend caps');
    currency = 'USD';
    const { actor: dollars } = await workspace();
    await expect(service.createAdCampaign(form({ spendCap: 99 * 2, dailyBudget: 99 }), dollars)).resolves.toBeTruthy();
    await expect(service.createAdCampaign(form({ spendCap: 99, dailyBudget: 99 }), dollars)).rejects.toThrow('USD 100');
    await expect(
      service.createAdCampaign(form(), { ...dollars, role: ACTIVE_ROLES.SUPER_ADMIN })
    ).rejects.toThrow('workspace admin');
    expect(of('campaign')).toHaveLength(1);
  });

  it('makes one campaign for a double click, a retry, or two tabs at once', async () => {
    const { actor } = await workspace();
    const once = form();
    const twice = await Promise.allSettled([
      service.createAdCampaign(once, actor),
      service.createAdCampaign(once, actor),
    ]);
    expect(twice.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    expect(await service.createAdCampaign(once, actor)).toMatchObject({ repeated: true });
    expect(of('campaign')).toHaveLength(1);

    objects = new Map();
    const { actor: other } = await workspace();
    await Promise.allSettled([service.createAdCampaign(form(), other), service.createAdCampaign(form(), other)]);
    expect(of('campaign').length).toBeLessThanOrEqual(2);
  });

  it.each(['campaign', 'adSet', 'creative', 'ad'] as const)(
    'deletes what was made when Meta refuses the %s step',
    async (at) => {
      const { actor, customerId } = await workspace();
      failure = { at, how: 'refuse' };
      const sent = form();
      await expect(service.createAdCampaign(sent, actor)).rejects.toThrow(`No ${at}`);
      expect(objects.size).toBe(0);
      expect(await db.adOperation.findFirstOrThrow({ where: { customerId, kind: 'CREATE' } })).toMatchObject({
        status: 'FAILED',
      });
      failure = null;
      await expect(service.createAdCampaign(sent, actor)).rejects.toThrow(`No ${at}`);
      expect(objects.size).toBe(0);
      // A new submission is a new attempt.
      await expect(service.createAdCampaign(form(), actor)).resolves.toBeTruthy();
    }
  );

  it('cleans up after a refused image upload', async () => {
    const { actor } = await workspace();
    failure = { at: 'image', how: 'refuse' };
    await expect(service.createAdCampaign(form(), actor)).rejects.toThrow('Bad image');
    expect(objects.size).toBe(0);
  });

  it.each(['campaign', 'adSet', 'creative', 'ad'] as const)(
    'does not create again after no answer at the %s step, and cleans up when asked',
    async (at) => {
      const { actor, customerId } = await workspace();
      failure = { at, how: 'timeout' };
      const sent = form();
      await expect(service.createAdCampaign(sent, actor)).rejects.toThrow('unknown what was created');
      failure = null;
      const made = objects.size;
      await expect(service.createAdCampaign(sent, actor)).rejects.toThrow('Check and clean up');
      await expect(service.createAdCampaign(form(), actor)).rejects.toThrow('unknown result');
      expect(objects.size).toBe(made);

      const options = await service.getAdCreateOptions(actor);
      expect(options.unresolved).toHaveLength(1);
      await service.resolveAdCampaignCreation(options.unresolved[0]!.id, actor);
      // The image library keeps the upload, and a creative whose id never arrived cannot be found.
      expect([...objects.values()].filter((o) => o.kind !== 'creative')).toHaveLength(0);
      expect(await db.adOperation.findFirstOrThrow({ where: { customerId, kind: 'CREATE' } })).toMatchObject({
        status: 'FAILED',
      });
      await expect(service.createAdCampaign(form(), actor)).resolves.toBeTruthy();
    }
  );

  it('keeps a failed cleanup on the list, and finishes it later', async () => {
    const { actor } = await workspace();
    failure = { at: 'ad', how: 'refuse' };
    deleteFails = true;
    await expect(service.createAdCampaign(form(), actor)).rejects.toThrow('Cleanup is unfinished');
    failure = null;
    deleteFails = false;
    const options = await service.getAdCreateOptions(actor);
    expect(options.unresolved).toHaveLength(1);
    await expect(service.resolveAdCampaignCreation(options.unresolved[0]!.id, actor)).resolves.toMatchObject({
      cleaned: true,
    });
    expect(objects.size).toBe(0);
  });

  it('closes a record that stopped before anything was sent', async () => {
    const { actor, customerId } = await workspace();
    const op = await db.adOperation.create({
      data: { customerId, platform: 'meta', accountId: `act_${accountNumber}`, kind: 'CREATE', status: 'UNKNOWN', campaignId: '', currency: 'INR' },
    });
    calls = [];
    await expect(service.resolveAdCampaignCreation(op.id, actor)).resolves.toMatchObject({ cleaned: true });
    expect(calls).toHaveLength(0);
    await expect(service.createAdCampaign(form(), actor)).resolves.toBeTruthy();
  });

  it('disables only creation when Page permissions are missing', async () => {
    const { actor } = await workspace();
    await service.createAdCampaign(form(), actor);
    const [campaignId] = of('campaign')[0]!;
    permissions = ['ads_management', 'ads_read'];

    const options = await service.getAdCreateOptions(actor);
    expect(options).toMatchObject({ available: false, code: 'RECONNECT' });
    expect((options as { message: string }).message).toContain('Reconnect Meta Ads');
    await expect(service.createAdCampaign(form(), actor)).rejects.toMatchObject({ code: 'AD_RECONNECT_REQUIRED' });

    const ads = await service.getMetaAds(actor);
    expect(ads.connections.meta).toMatchObject({ connected: true, needsReconnect: false });
    await service.updateAdCampaign(campaignId, { platform: 'meta', status: 'PAUSED' }, actor);
    const prepared = await service.prepareAdAction({ platform: 'meta', campaignId, action: 'RESUME' }, actor);
    await service.confirmAdAction(prepared.id, { amount: 200, currency: 'INR' }, actor);
    expect(objects.get(campaignId)!.body.status).toBe('ACTIVE');
  });

  it('switches on the ad and ad set only through the confirmation, before the campaign', async () => {
    const { actor } = await workspace();
    const { campaignId } = await service.createAdCampaign(form(), actor);
    const prepared = await service.prepareAdAction({ platform: 'meta', campaignId, action: 'RESUME' }, actor);
    expect(prepared).toMatchObject({ newDailyBudget: 200, lifetimeSpendCap: 10000 });
    expect([...objects.values()].filter((o) => o.body.status === 'ACTIVE')).toHaveLength(0);

    calls = [];
    await service.confirmAdAction(prepared.id, { amount: 200, currency: 'INR' }, actor);
    const [adId] = of('ad')[0]!;
    const [adSetId] = of('adSet')[0]!;
    expect(calls.filter((c) => c.startsWith('POST '))).toEqual([`POST /${adId}`, `POST /${adSetId}`, `POST /${campaignId}`]);

    // Someone pauses the ad on purpose; a later resume leaves it paused.
    objects.get(adId)!.body.status = 'PAUSED';
    await service.updateAdCampaign(campaignId, { platform: 'meta', status: 'PAUSED' }, actor);
    const again = await service.prepareAdAction({ platform: 'meta', campaignId, action: 'RESUME' }, actor);
    await service.confirmAdAction(again.id, { amount: 200, currency: 'INR' }, actor);
    expect(objects.get(adId)!.body.status).toBe('PAUSED');
  });

  it('pauses an over-cap campaign that the CRM created, after a change made in Meta', async () => {
    const { actor, customerId } = await workspace();
    const { campaignId } = await service.createAdCampaign(form(), actor);
    const prepared = await service.prepareAdAction({ platform: 'meta', campaignId, action: 'RESUME' }, actor);
    await service.confirmAdAction(prepared.id, { amount: 200, currency: 'INR' }, actor);
    objects.set('9', { kind: 'campaign', body: { name: 'Made in Meta', status: 'ACTIVE', daily_budget: 90000 } });
    objects.get(campaignId)!.body.daily_budget = 80000; // raised in Ads Manager, over the 500 cap

    await service.syncAdsCampaigns(actor);
    expect(objects.get(campaignId)!.body.status).toBe('PAUSED');
    expect(objects.get('9')!.body.status).toBe('ACTIVE');
    expect(
      await db.adOperation.findFirstOrThrow({ where: { customerId, kind: 'AUTO_PAUSE' } })
    ).toMatchObject({ status: 'SUCCEEDED', campaignId });
    expect(await db.notification.count({ where: { customerId, type: 'AD_SPEND_CAP' } })).toBeGreaterThan(0);
  });
});
