/**
 * AD-1 connect, pick, use and disconnect against a real PostgreSQL, with fake Meta and Google.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { decryptSecret, encryptSecret } from '../../src/common/utils/crypto';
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
  META_APP_ID: 'meta-app-123',
  META_APP_SECRET: 'meta-app-secret-for-tests-123456',
  META_ADS_REDIRECT_URI: 'http://localhost:4000/api/v1/lead-sources/meta-ads/oauth/callback',
  GOOGLE_CLIENT_ID: 'google-client-123',
  GOOGLE_CLIENT_SECRET: 'google-secret-123',
  GOOGLE_ADS_REDIRECT_URI: 'http://localhost:4000/api/v1/lead-sources/google-ads/oauth/callback',
});

describe.skipIf(!url)('ad connections (real PostgreSQL)', () => {
  let db: PrismaClient;
  let service: IntegrationsService;
  let refreshFails = false;
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];

  const fakeProvider: typeof fetch = async (input, init) => {
    const target = String(input);
    const body = init?.body ? String(init.body) : '';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: target, headers, body });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

    if (target.includes('/oauth/access_token')) return json({ access_token: 'meta-ads-token', expires_in: 5184000 });
    if (target.includes('/me/adaccounts'))
      return json({ data: [{ id: 'act_100', account_id: '100', name: 'Acme', currency: 'INR', timezone_name: 'Asia/Kolkata' }] });
    if (target.includes('oauth2.googleapis.com/token')) {
      if (body.includes('grant_type=refresh_token')) {
        return refreshFails ? json({ error: 'invalid_grant' }, 400) : json({ access_token: 'g-new', expires_in: 3600 });
      }
      return json({ access_token: 'g-token', refresh_token: 'g-refresh', expires_in: 3600 });
    }
    // The user can reach one manager account, which holds one client account
    if (target.includes('listAccessibleCustomers')) return json({ resourceNames: ['customers/900'] });
    if (target.includes('googleAds:search')) {
      if (body.includes('FROM customer_client')) {
        return json({
          results: [
            { customerClient: { id: '900', manager: true, descriptiveName: 'Agency' } },
            { customerClient: { id: '901', manager: false, descriptiveName: 'Client', currencyCode: 'INR' } },
          ],
        });
      }
      return json({ results: [{ campaign: { id: '5', name: 'Search', status: 'ENABLED' } }] });
    }
    if (target.includes('/campaigns?') || target.includes('/act_100/')) return json({ data: [] });
    return json({ error: { message: `unhandled ${target}` } }, 404);
  };

  const workspace = async () => {
    const tag = `ad-${crypto.randomUUID()}`;
    const customer = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
      },
    });
    // Another test file may be seeding the same role
    await db.role.createMany({
      data: [{ code: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN', name: 'Admin' }],
      skipDuplicates: true,
    });
    const role = await db.role.findUniqueOrThrow({ where: { code: 'CUSTOMER_ADMIN' } });
    const user = await db.user.create({
      data: { customerId: customer.id, roleId: role.id, name: 'Admin', email: `u-${tag}@example.test`, passwordHash: 'x' },
    });
    const actor = { userId: user.id, role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: customer.id };
    return { customerId: customer.id, actor };
  };
  type Actor = Awaited<ReturnType<typeof workspace>>['actor'];

  const signIn = async (platform: 'meta' | 'google', actor: Actor) => {
    const started =
      platform === 'meta' ? await service.getMetaAdsMarketingOAuthUrl(actor) : await service.getGoogleAdsOAuthUrl(actor);
    const state = new URL(started.url).searchParams.get('state')!;
    return service.exchangeAdCode({ code: 'auth-code-1', state }, actor);
  };

  const source = (customerId: string, sourceKey: string) =>
    db.leadSource.findUnique({ where: { customerId_sourceKey: { customerId, sourceKey } } });
  const creds = (row: { credentialsEncrypted: unknown } | null) =>
    JSON.parse(decryptSecret((row!.credentialsEncrypted as { encrypted: string }).encrypted, env));
  const sealed = (value: unknown) => ({ encrypted: encryptSecret(JSON.stringify(value), env) });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    service = new IntegrationsService(() => db, env, fakeProvider);
  });
  afterAll(async () => db.$disconnect());

  it('saves the picked Meta account encrypted, and one account belongs to one workspace', async () => {
    const a = await workspace();
    const b = await workspace();

    const first = await signIn('meta', a.actor);
    await expect(
      service.confirmAdAccount({ sessionId: first.sessionId, accountId: 'act_999' }, a.actor)
    ).rejects.toThrow('Choose one of the accounts');
    await expect(
      service.confirmAdAccount({ sessionId: first.sessionId, accountId: 'act_100' }, b.actor)
    ).rejects.toThrow('not started by you');

    const ads = await service.confirmAdAccount({ sessionId: first.sessionId, accountId: 'act_100' }, a.actor);
    expect(ads.connections.meta).toMatchObject({
      connected: true,
      method: 'oauth',
      adAccountId: 'act_100',
      currency: 'INR',
      needsReconnect: false,
    });
    const row = await db.adConnection.findFirstOrThrow({ where: { customerId: a.customerId } });
    expect(row.tokensEncrypted).not.toContain('meta-ads-token');
    await expect(
      service.confirmAdAccount({ sessionId: first.sessionId, accountId: 'act_100' }, a.actor)
    ).rejects.toThrow('expired');

    const second = await signIn('meta', b.actor);
    expect(second.accounts[0]!.inUseElsewhere).toBe(true);
    await expect(
      service.confirmAdAccount({ sessionId: second.sessionId, accountId: 'act_100' }, b.actor)
    ).rejects.toThrow('another workspace');
    // The partial index holds even if two confirms race past the check
    await expect(
      db.adConnection.create({ data: { customerId: b.customerId, platform: 'meta', externalAccountId: 'act_100' } })
    ).rejects.toMatchObject({ code: 'P2002' });

    expect(await db.auditLog.count({ where: { customerId: a.customerId, action: 'ad_connection.connected' } })).toBe(1);

    // Once disconnected the account is free again
    await service.disconnectAdAccount('meta', a.actor);
    const third = await signIn('meta', b.actor);
    await service.confirmAdAccount({ sessionId: third.sessionId, accountId: 'act_100' }, b.actor);
    await service.disconnectAdAccount('meta', b.actor);
  });

  it('keeps the Facebook Page when a pasted-token Meta ads connection is disconnected', async () => {
    const { customerId, actor } = await workspace();
    await db.leadSource.create({
      data: {
        customerId,
        sourceKey: 'meta_ads',
        name: 'Meta Ads',
        connected: true,
        externalAccountId: 'page_1',
        metadata: { pageId: 'page_1', adAccountId: 'act_300', pixelId: 'px-1' },
        credentialsEncrypted: sealed({
          accessToken: 'page-token',
          pageAccessToken: 'page-token',
          marketingAccessToken: 'pasted-token',
        }),
      },
    });
    expect((await service.getMetaAds(actor)).connections.meta).toMatchObject({ method: 'token', adAccountId: 'act_300' });

    const after = await service.disconnectAdAccount('meta', actor);

    expect(after.connections.meta.connected).toBe(false);
    expect(after.connected).toBe(false);
    const row = await source(customerId, 'meta_ads');
    expect(row).toMatchObject({ connected: true, externalAccountId: 'page_1' });
    expect(row!.metadata).toEqual({ pageId: 'page_1', pixelId: 'px-1' });
    expect(creds(row)).toEqual({ accessToken: 'page-token', pageAccessToken: 'page-token' });
  });

  it('lists accounts under a Google manager, calls through it, and keeps the webhook key', async () => {
    const { customerId, actor } = await workspace();
    await service.getOrInitGoogleAdsWebhookConfig(actor);
    const webhookKey = creds(await source(customerId, 'google_ads')).webhookKey;
    // A webhook key alone is not an ad account
    expect((await service.getMetaAds(actor)).connections.google.connected).toBe(false);

    const found = await signIn('google', actor);
    expect(found.accounts.map((a) => a.id)).toEqual(['901']);
    await service.confirmAdAccount({ sessionId: found.sessionId, accountId: '901' }, actor);

    calls.length = 0;
    const synced = await service.syncAdsCampaigns(actor);
    expect(synced.syncErrors).toEqual([]);
    expect(synced.campaigns).toHaveLength(1);
    const search = calls.find((c) => c.url.includes('/v26/customers/901/googleAds:search'))!;
    expect(search.headers['login-customer-id']).toBe('900');
    expect(search.headers).not.toHaveProperty('developer-token');
    expect(creds(await source(customerId, 'google_ads')).webhookKey).toBe(webhookKey);

    // Withdrawn access marks the connection for reconnect instead of failing silently
    await db.adConnection.updateMany({ where: { customerId }, data: { tokenExpiresAt: new Date(0) } });
    refreshFails = true;
    const failed = await service.syncAdsCampaigns(actor);
    refreshFails = false;
    expect(failed.syncErrors[0]!.message).toContain('reconnect');
    expect(failed.connections.google.needsReconnect).toBe(true);

    const after = await service.disconnectAdAccount('google', actor);
    expect(after.campaigns).toEqual([]);
    expect(after.connected).toBe(false);
    const row = await db.adConnection.findFirstOrThrow({ where: { customerId } });
    expect(row).toMatchObject({ status: 'Disconnected', tokensEncrypted: null, externalAccountId: null });
    expect(await source(customerId, 'google_ads')).toMatchObject({ connected: true, enabled: true });
    expect(creds(await source(customerId, 'google_ads'))).toEqual({ webhookKey });
  });
});
