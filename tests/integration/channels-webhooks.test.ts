import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { decryptSecret, encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ChannelsService } from '../../src/modules/channels/channels.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const META_SECRET = 'meta-app-secret-for-tests-123456';
const VERIFY_TOKEN = 'meta-verify-token-12345';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  META_APP_SECRET: META_SECRET,
  META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createMockPrisma() {
  const channelAccounts: Array<Record<string, unknown>> = [];
  const conversations: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    channelAccount: {
      findMany: async ({ where }: { where: { customerId: string } }) =>
        channelAccounts
          .filter((c) => c.customerId === where.customerId)
          .map(({ accessTokenEncrypted: _a, botTokenEncrypted: _b, ...safe }) => safe),
      findFirst: async ({
        where,
      }: {
        where: { customerId?: string; channelType?: string; phoneNumberId?: string; id?: string };
      }) =>
        channelAccounts.find(
          (c) =>
            (!where.id || c.id === where.id) &&
            (!where.customerId || c.customerId === where.customerId) &&
            (!where.channelType || c.channelType === where.channelType) &&
            (!where.phoneNumberId || c.phoneNumberId === where.phoneNumberId)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `chan-${channelAccounts.length + 1}`,
          botTokenEncrypted: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        channelAccounts.push(created);
        const { accessTokenEncrypted: _a, botTokenEncrypted: _b, ...safe } = created;
        return safe;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = channelAccounts.find((c) => c.id === where.id);
        if (!found) throw new Error('ChannelAccount not found');
        Object.assign(found, data, { updatedAt: new Date() });
        const { accessTokenEncrypted: _a, botTokenEncrypted: _b, ...safe } = found;
        return safe;
      },
    },
    conversation: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: {
          customerId_channel_externalContactId: {
            customerId: string;
            channel: string;
            externalContactId: string;
          };
        };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const key = where.customerId_channel_externalContactId;
        const existing = conversations.find(
          (c) =>
            c.customerId === key.customerId &&
            c.channel === key.channel &&
            c.externalContactId === key.externalContactId
        );
        if (existing) {
          Object.assign(existing, {
            ...update,
            unreadCount: (existing.unreadCount as number) + 1,
          });
          return existing;
        }
        const created = { id: `conv-${conversations.length + 1}`, ...create };
        conversations.push(created);
        return created;
      },
    },
    message: {
      findUnique: async ({ where }: { where: { externalMessageId: string } }) =>
        messages.find((m) => m.externalMessageId === where.externalMessageId) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `msg-${messages.length + 1}`, ...data };
        messages.push(created);
        return created;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { externalMessageId: string };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const m of messages) {
          if (m.externalMessageId === where.externalMessageId) {
            Object.assign(m, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return {
    prisma: mockPrisma as unknown as PrismaClient,
    channelAccounts,
    conversations,
    messages,
    auditLogs,
  };
}

describe('Channels & Meta Webhooks Integration', () => {
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let agentToken: string;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    mockStore = createMockPrisma();
    app = createApp({
      env: testEnv,
      channelsService: new ChannelsService(() => mockStore.prisma, testEnv),
      webhooksService: new WebhooksService(() => mockStore.prisma, testEnv),
    });

    adminToken = signAccessToken(
      {
        sub: UUID_ADMIN_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.CUSTOMER_ADMIN,
        dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
        email: 'admin@acme.com',
      },
      testEnv
    );
    agentToken = signAccessToken(
      {
        sub: UUID_AGENT_1,
        customerId: UUID_CUST_1,
        role: ACTIVE_ROLES.AGENT,
        dashboardTier: DASHBOARD_TIERS.AGENT,
        email: 'agent@acme.com',
      },
      testEnv
    );
  });

  it('encrypts secrets with AES-256-GCM and manages WhatsApp channel lifecycle safely', async () => {
    const encrypted = encryptSecret('EAAB-raw-meta-token', testEnv);
    expect(encrypted).not.toContain('EAAB-raw-meta-token');
    expect(decryptSecret(encrypted, testEnv)).toBe('EAAB-raw-meta-token');

    const agentBlocked = await request(app)
      .post('/api/v1/channels/whatsapp/connect')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({
        businessName: 'Acme WA',
        phoneOrUsername: '+919876543210',
        wabaId: 'waba-1',
        phoneNumberId: 'pn-1',
        accessToken: 'EAAB_live_secret_token_12345',
      });
    expect(agentBlocked.status).toBe(403);

    const connectRes = await request(app)
      .post('/api/v1/channels/whatsapp/connect')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        businessName: 'Acme WA',
        phoneOrUsername: '+919876543210',
        wabaId: 'waba-1',
        phoneNumberId: 'pn-1',
        accessToken: 'EAAB_live_secret_token_12345',
      });
    expect(connectRes.status).toBe(200);
    expect(connectRes.body.data.status).toBe('connected');
    expect(connectRes.body.data.accessTokenEncrypted).toBeUndefined();
    expect(mockStore.channelAccounts[0].accessTokenEncrypted).toBeTypeOf('string');
    expect(mockStore.channelAccounts[0].accessTokenEncrypted).not.toBe('EAAB_live_secret_token_12345');

    const listRes = await request(app)
      .get('/api/v1/channels')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0].accessTokenEncrypted).toBeUndefined();

    const disconnectRes = await request(app)
      .post('/api/v1/channels/whatsapp/disconnect')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(disconnectRes.status).toBe(200);
    expect(disconnectRes.body.data.status).toBe('disconnected');
    expect(mockStore.channelAccounts[0].accessTokenEncrypted).toBeNull();
  });

  it('verifies Meta webhook challenge and X-Hub-Signature-256 for inbound messages & statuses', async () => {
    // First connect channel so phone_number_id resolves
    await request(app)
      .post('/api/v1/channels/whatsapp/connect')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        businessName: 'Acme WA',
        phoneOrUsername: '+919876543210',
        wabaId: 'waba-1',
        phoneNumberId: 'pn-live-123',
        accessToken: 'EAAB_live_secret_token_12345',
      });

    const badChallenge = await request(app)
      .get('/api/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1234');
    expect(badChallenge.status).toBe(403);

    const okChallenge = await request(app)
      .get(`/api/v1/webhooks/meta?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=98765`);
    expect(okChallenge.status).toBe(200);
    expect(okChallenge.text).toBe('98765');

    const webhookPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'pn-live-123' },
                messages: [
                  {
                    id: 'wamid.inbound.001',
                    from: '919988776655',
                    type: 'text',
                    text: { body: 'Hello from WhatsApp!' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const raw = JSON.stringify(webhookPayload);
    const sig = `sha256=${crypto.createHmac('sha256', META_SECRET).update(raw).digest('hex')}`;

    const badSigRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', 'sha256=deadbeef')
      .send(raw);
    expect(badSigRes.status).toBe(401);

    const okRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.processedMessages).toBe(1);
    expect(mockStore.conversations).toHaveLength(1);
    expect(mockStore.messages).toHaveLength(1);

    // Replay same message -> idempotent!
    const replayRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(raw);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.data.processedMessages).toBe(0);
    expect(mockStore.messages).toHaveLength(1);
  });

  it('extracts button, system, order, and unsupported WhatsApp message types and honours Stop/Start buttons', async () => {
    await request(app)
      .post('/api/v1/channels/whatsapp/connect')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        businessName: 'Acme WA',
        phoneOrUsername: '+919876543210',
        wabaId: 'waba-1',
        phoneNumberId: 'pn-live-123',
        accessToken: 'EAAB_live_secret_token_12345',
      });

    const postWebhook = async (messages: Array<Record<string, unknown>>) => {
      const payload = {
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ value: { metadata: { phone_number_id: 'pn-live-123' }, messages } }] }],
      };
      const raw = JSON.stringify(payload);
      const sig = `sha256=${crypto.createHmac('sha256', META_SECRET).update(raw).digest('hex')}`;
      return request(app)
        .post('/api/v1/webhooks/meta')
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sig)
        .send(raw);
    };

    const res1 = await postWebhook([
      {
        id: 'wamid.btn.1',
        from: '919988772513',
        type: 'button',
        button: { text: 'Confirm Booking', payload: 'CONFIRM_123' },
      },
      {
        id: 'wamid.btn.2',
        from: '919988772513',
        type: 'button',
        button: { payload: 'PAYLOAD_ONLY' },
      },
      {
        id: 'wamid.sys.1',
        from: '919988772513',
        type: 'system',
        system: { body: 'User changed their phone number', new_wa_id: '919988772514' },
      },
      {
        id: 'wamid.ord.1',
        from: '919988772513',
        type: 'order',
        order: {
          text: 'Deliver tomorrow',
          product_items: [
            { product_retailer_id: 'sku-1', quantity: 2 },
            { product_retailer_id: 'sku-2', quantity: 1 },
          ],
        },
      },
      {
        id: 'wamid.unsup.1',
        from: '919988772513',
        type: 'unsupported',
      },
      {
        id: 'wamid.poll.1',
        from: '919988772513',
        type: 'poll',
      },
    ]);

    expect(res1.status).toBe(200);
    expect(res1.body.data.processedMessages).toBe(6);

    const byId = new Map(mockStore.messages.map((m) => [m.externalMessageId, m]));
    expect(byId.get('wamid.btn.1')).toMatchObject({
      messageType: 'interactive',
      body: 'Confirm Booking',
      metadata: { text: 'Confirm Booking', payload: 'CONFIRM_123' },
    });
    expect(byId.get('wamid.btn.2')).toMatchObject({
      messageType: 'interactive',
      body: 'PAYLOAD_ONLY',
      metadata: { payload: 'PAYLOAD_ONLY' },
    });
    expect(byId.get('wamid.sys.1')).toMatchObject({
      messageType: 'text',
      body: 'User changed their phone number',
    });
    expect(byId.get('wamid.ord.1')).toMatchObject({
      messageType: 'interactive',
      body: 'Order (2 items): Deliver tomorrow',
    });
    expect(byId.get('wamid.unsup.1')).toMatchObject({
      messageType: 'unsupported',
      body: 'Message type not supported by WhatsApp API',
      metadata: { rawType: 'unsupported' },
    });
    expect(byId.get('wamid.poll.1')).toMatchObject({
      messageType: 'unsupported',
      body: 'Message type not supported by WhatsApp API',
      metadata: { rawType: 'poll' },
    });

    // Stop button opts out, Start button opts back in
    const stopRes = await postWebhook([
      {
        id: 'wamid.btn.stop',
        from: '919988772513',
        type: 'button',
        button: { text: 'Stop', payload: 'OPT_OUT' },
      },
    ]);
    expect(stopRes.status).toBe(200);
    expect(mockStore.conversations[0].optedOut).toBe(true);

    const startRes = await postWebhook([
      {
        id: 'wamid.btn.start',
        from: '919988772513',
        type: 'button',
        button: { text: 'Start', payload: 'OPT_IN' },
      },
    ]);
    expect(startRes.status).toBe(200);
    expect(mockStore.conversations[0].optedOut).toBe(false);

    // Future Meta timestamp is clamped to <= receivedAt so AI reply never sorts above customer message
    const futureSeconds = Math.floor(Date.now() / 1000) + 120;
    const futureRes = await postWebhook([
      {
        id: 'wamid.future.ts',
        from: '919988772513',
        timestamp: String(futureSeconds),
        type: 'text',
        text: { body: 'Question with clock skew' },
      },
    ]);
    expect(futureRes.status).toBe(200);
    const futureMsg = mockStore.messages.find((m) => m.externalMessageId === 'wamid.future.ts');
    expect(futureMsg).toBeDefined();
    expect((futureMsg?.providerTimestamp as Date).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });
});
