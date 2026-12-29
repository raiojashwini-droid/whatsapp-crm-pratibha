/**
 * AD-1 login CSRF: a provider link sent to someone else must not attach their ad account to the
 * sender's workspace. Fake database and fake Meta/Google.
 */
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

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

const CUST_A = '11111111-1111-4111-8111-111111111111';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const ATTACKER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const VICTIM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const COLLEAGUE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type Row = Record<string, unknown>;

function fakePrisma() {
  const sessions: Row[] = [];
  const match = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);
  const prisma = {
    adConnectSession: {
      deleteMany: async () => ({ count: 0 }),
      create: async ({ data }: { data: Row }) => {
        const row = { id: `00000000-0000-4000-8000-00000000000${sessions.length}`, consumedAt: null, tokensEncrypted: null, ...data };
        sessions.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: Row }) => sessions.find((s) => match(s, where)) ?? null,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = sessions.filter((s) => match(s, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
      update: async ({ where, data }: { where: Row; data: Row }) =>
        Object.assign(sessions.find((s) => match(s, where))!, data),
    },
    metaAdsWorkspace: { findFirst: async () => null },
    leadSource: { findFirst: async () => null },
  };
  return { prisma: prisma as unknown as PrismaClient, sessions };
}

const token = (userId: string, customerId: string, role = ACTIVE_ROLES.CUSTOMER_ADMIN, tier = DASHBOARD_TIERS.CUSTOMER_ADMIN) =>
  `Bearer ${signAccessToken(
    { sub: userId, customerId, role: role as never, dashboardTier: tier as never, email: `${userId}@test.local` },
    env
  )}`;

describe.each([
  { platform: 'meta', urlPath: '/api/v1/meta-ads/meta/oauth/url', callback: 'meta-ads' },
  { platform: 'google', urlPath: '/api/v1/meta-ads/google/oauth/url', callback: 'google-ads' },
])('AD-1 OAuth state ($platform)', ({ platform, urlPath, callback }) => {
  let db: ReturnType<typeof fakePrisma>;
  let providerCalls: string[];

  const fakeProvider: typeof fetch = async (input) => {
    const url = String(input);
    providerCalls.push(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.includes('/oauth/access_token')) return json({ access_token: 'meta-token', expires_in: 5184000 });
    if (url.includes('/me/adaccounts')) return json({ data: [{ id: 'act_1', account_id: '1', name: 'One' }] });
    if (url.includes('oauth2.googleapis.com/token'))
      return json({ access_token: 'g-token', refresh_token: 'g-refresh', expires_in: 3600 });
    if (url.includes('listAccessibleCustomers')) return json({ resourceNames: ['customers/1'] });
    if (url.includes('googleAds:search')) return json({ results: [{ customerClient: { id: '1', manager: false } }] });
    return new Response('{}', { status: 404 });
  };

  const app = () => createApp({ env, integrationsService: new IntegrationsService(() => db.prisma, env, fakeProvider) });

  const startAsAttacker = async () => {
    const res = await request(app()).get(urlPath).set('Authorization', token(ATTACKER, CUST_A));
    expect(res.status).toBe(200);
    return new URL(res.body.data.url).searchParams.get('state')!;
  };

  const exchange = (authorization: string, state: string) =>
    request(app())
      .post('/api/v1/meta-ads/connect/exchange')
      .set('Authorization', authorization)
      .send({ code: 'victim-code-123', state });

  beforeEach(() => {
    db = fakePrisma();
    providerCalls = [];
  });

  it('public callback only forwards code and state in the fragment', async () => {
    const state = await startAsAttacker();
    const res = await request(app()).get(
      `/api/v1/lead-sources/${callback}/oauth/callback?code=victim-code-123&state=${state}`
    );

    expect(res.status).toBe(302);
    const location = new URL(res.headers.location!);
    expect(location.origin + location.pathname).toBe('http://localhost:3000/ads-connect');
    expect(location.search).toBe('');
    expect(Object.fromEntries(new URLSearchParams(location.hash.slice(1)))).toEqual({
      platform,
      code: 'victim-code-123',
      state,
    });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(providerCalls).toEqual([]);
    expect(db.sessions[0]!.consumedAt).toBeNull();
  });

  it('reports a cancelled sign-in to the frontend', async () => {
    const res = await request(app()).get(`/api/v1/lead-sources/${callback}/oauth/callback?error=access_denied`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`http://localhost:3000/ads-connect#platform=${platform}&error=cancelled`);
  });

  it('refuses a victim finishing a flow the attacker started, without exchanging the code', async () => {
    const state = await startAsAttacker();

    // The victim opens the attacker's link, authorizes, and their own session sends the result
    for (const victim of [token(VICTIM, CUST_B), token(COLLEAGUE, CUST_A), token(ATTACKER, CUST_B)]) {
      const res = await exchange(victim, state);
      expect(res.status).toBe(403);
    }
    const anonymous = await request(app())
      .post('/api/v1/meta-ads/connect/exchange')
      .send({ code: 'victim-code-123', state });
    expect(anonymous.status).toBe(401);

    expect(providerCalls).toEqual([]);
    expect(db.sessions[0]!.tokensEncrypted).toBeNull();
    expect(db.sessions[0]!.consumedAt).toBeNull();
  });

  it('exchanges once for the user who started, and never returns the tokens', async () => {
    const state = await startAsAttacker();

    const res = await exchange(token(ATTACKER, CUST_A), state);
    expect(res.status).toBe(200);
    expect(res.body.data.accounts).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toMatch(/meta-token|g-token|g-refresh/);
    expect(String(db.sessions[0]!.tokensEncrypted)).not.toMatch(/meta-token|g-token|g-refresh/);

    const calls = providerCalls.length;
    const replay = await exchange(token(ATTACKER, CUST_A), state);
    expect(replay.status).toBe(400);
    expect(providerCalls).toHaveLength(calls);
  });

  it('rejects an expired or unknown state', async () => {
    const state = await startAsAttacker();
    db.sessions[0]!.expiresAt = new Date(Date.now() - 1000);
    expect((await exchange(token(ATTACKER, CUST_A), state)).status).toBe(400);
    expect((await exchange(token(ATTACKER, CUST_A), 'x'.repeat(43))).status).toBe(403);
    expect(providerCalls).toEqual([]);
  });

  it('does not let an agent start or finish a connection', async () => {
    const agent = token(VICTIM, CUST_A, ACTIVE_ROLES.AGENT, DASHBOARD_TIERS.AGENT);
    expect((await request(app()).get(urlPath).set('Authorization', agent)).status).toBe(403);
    expect((await exchange(agent, 'x'.repeat(43))).status).toBe(403);
  });
});
