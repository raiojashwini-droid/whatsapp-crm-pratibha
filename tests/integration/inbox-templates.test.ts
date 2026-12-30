import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/utils/jwt';
import { parseEnv } from '../../src/config/env';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { TemplatesService } from '../../src/modules/templates/templates.service';

const testEnv = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});

const UUID_CUST_1 = '11111111-1111-4111-8111-111111111111';
const UUID_CUST_2 = '22222222-2222-4222-8222-222222222222';
const UUID_ADMIN_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_AGENT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UUID_AGENT_OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const UUID_CONV_1 = '70000000-0000-4000-8000-000000000001';
const UUID_CONV_2 = '70000000-0000-4000-8000-000000000002';
const UUID_CONV_T2 = '70000000-0000-4000-8000-000000000099';
const UUID_MSG_FAILED = '80000000-0000-4000-8000-000000000001';

function createMockPrisma() {
  const conversations = [
    {
      id: UUID_CONV_1,
      customerId: UUID_CUST_1,
      channelAccountId: 'chan-1',
      leadId: null,
      assignedTo: UUID_AGENT_1,
      channel: 'WhatsApp',
      lastInboundAt: new Date(),
      externalContactId: '+919900000001',
      tags: ['VIP'],
      optedOut: false,
      aiPaused: false,
      unreadCount: 2,
      lastMessagePreview: 'Hi there',
      lastMessageAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: UUID_CONV_2,
      customerId: UUID_CUST_1,
      channelAccountId: 'chan-1',
      leadId: null,
      assignedTo: UUID_AGENT_OTHER,
      channel: 'WhatsApp',
      lastInboundAt: new Date(),
      externalContactId: '+919900000002',
      tags: [],
      optedOut: true,
      aiPaused: false,
      unreadCount: 0,
      lastMessagePreview: 'STOP',
      lastMessageAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: UUID_CONV_T2,
      customerId: UUID_CUST_2,
      channelAccountId: 'chan-2',
      leadId: null,
      assignedTo: null,
      channel: 'WhatsApp',
      lastInboundAt: new Date(),
      externalContactId: '+919900000099',
      tags: [],
      optedOut: false,
      aiPaused: false,
      unreadCount: 1,
      lastMessagePreview: 'Other tenant',
      lastMessageAt: new Date(),
      updatedAt: new Date(),
    },
  ];

  const messages: Array<Record<string, unknown>> = [
    {
      id: UUID_MSG_FAILED,
      customerId: UUID_CUST_1,
      conversationId: UUID_CONV_1,
      senderUserId: UUID_AGENT_1,
      senderType: 'Agent',
      messageType: 'text',
      body: 'Failed outbound message',
      status: 'failed',
      errorReason: 'Rate limit',
      isInternalNote: false,
      createdAt: new Date(),
    },
  ];

  const templates: Array<Record<string, unknown>> = [];

  const filterConvs = (where: Record<string, unknown>) =>
    conversations.filter((c) => {
      if (where.id && c.id !== where.id) return false;
      if (where.customerId && c.customerId !== where.customerId) return false;
      if (Array.isArray(where.AND)) {
        const orRule = (where.AND[0] as { OR: Array<{ assignedTo: string | null }> }).OR;
        if (!orRule.some((r) => c.assignedTo === r.assignedTo)) return false;
      }
      if (Array.isArray(where.OR)) {
        const allowed = (where.OR as Array<{ assignedTo?: string | null }>).some(
          (r) => c.assignedTo === r.assignedTo
        );
        if (!allowed) return false;
      }
      return true;
    });

  const mockPrisma = {
    conversation: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => filterConvs(where),
      count: async ({ where }: { where: Record<string, unknown> }) => filterConvs(where).length,
      findFirst: async ({ where }: { where: Record<string, unknown> }) => filterConvs(where)[0] ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = conversations.find((c) => c.id === where.id);
        if (!found) throw new Error('Conv not found');
        Object.assign(found, data);
        return found;
      },
    },
    message: {
      findMany: async ({ where }: { where: { conversationId: string; customerId: string } }) =>
        messages.filter(
          (m) => m.conversationId === where.conversationId && m.customerId === where.customerId
        ),
      count: async ({ where }: { where: { conversationId: string; customerId: string } }) =>
        messages.filter(
          (m) => m.conversationId === where.conversationId && m.customerId === where.customerId
        ).length,
      findFirst: async ({ where }: { where: { id: string; customerId?: string } }) =>
        messages.find(
          (m) => m.id === where.id && (!where.customerId || m.customerId === where.customerId)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `80000000-0000-4000-8000-00000000000${messages.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        messages.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = messages.find((m) => m.id === where.id);
        if (!found) throw new Error('Message not found');
        Object.assign(found, data);
        return found;
      },
      updateMany: async ({ where, data }: { where: { id: string; status: string }; data: Record<string, unknown> }) => {
        const hit = messages.filter((m) => m.id === where.id && m.status === where.status);
        hit.forEach((m) => Object.assign(m, data));
        return { count: hit.length };
      },
    },
    whatsAppTemplate: {
      findMany: async ({ where }: { where: { customerId?: string; deletedAt: null } }) =>
        templates.filter(
          (t) => t.deletedAt === null && (!where.customerId || t.customerId === where.customerId)
        ),
      count: async ({ where }: { where: { customerId?: string; deletedAt: null } }) =>
        templates.filter(
          (t) => t.deletedAt === null && (!where.customerId || t.customerId === where.customerId)
        ).length,
      findFirst: async ({
        where,
      }: {
        where: { id?: string; customerId?: string; metaTemplateId?: string; name?: string; language?: string; deletedAt?: null };
      }) =>
        templates.find(
          (t) =>
            (where.deletedAt === undefined || t.deletedAt === where.deletedAt) &&
            (!where.id || t.id === where.id) &&
            (!where.customerId || t.customerId === where.customerId) &&
            (!where.metaTemplateId || t.metaTemplateId === where.metaTemplateId) &&
            (!where.name || t.name === where.name) &&
            (!where.language || t.language === where.language)
        ) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `60000000-0000-4000-8000-00000000000${templates.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          ...data,
        };
        templates.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const found = templates.find((t) => t.id === where.id);
        if (!found) throw new Error('Template not found');
        Object.assign(found, data, { updatedAt: new Date() });
        return found;
      },
    },
    channelAccount: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        if (where.customerId === UUID_CUST_1 && where.channelType === 'WhatsApp') {
          return {
            id: 'chan-1',
            customerId: UUID_CUST_1,
            channelType: 'WhatsApp',
            status: 'connected',
            wabaId: 'waba-123',
            phoneNumberId: 'phone-123',
            accessTokenEncrypted: encryptSecret('wa-meta-token-123', testEnv),
          };
        }
        return null;
      },
    },
    $transaction: async <T>(arg: (tx: unknown) => Promise<T>) => arg(mockPrisma),
  };

  return { prisma: mockPrisma as unknown as PrismaClient, conversations, messages, templates };
}

describe('Inbox (Conversations & Messages) & Templates Integration', () => {
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let agentToken: string;
  let mockStore: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    mockStore = createMockPrisma();
    const metaClient = new MetaGraphClient(testEnv);
    vi.spyOn(metaClient, 'submitWhatsAppTemplate').mockResolvedValue({
      externalTemplateId: 'meta-created-1',
      status: 'PENDING',
    });
    vi.spyOn(metaClient, 'deleteWhatsAppTemplate').mockResolvedValue();
    app = createApp({
      env: testEnv,
      conversationsService: new ConversationsService(() => mockStore.prisma),
      templatesService: new TemplatesService(() => mockStore.prisma, testEnv, metaClient),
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

  it('scopes conversations by tenant & agent, sends messages, blocks opted-out outbound, and retries failed messages', async () => {
    const agentList = await request(app)
      .get('/api/v1/conversations')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentList.status).toBe(200);
    expect(agentList.body.data).toHaveLength(1);
    expect(agentList.body.data[0].id).toBe(UUID_CONV_1);

    const crossConv = await request(app)
      .get(`/api/v1/conversations/${UUID_CONV_T2}/messages`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crossConv.status).toBe(404);

    // Opted-out contact cannot receive outbound text
    const optedOutRes = await request(app)
      .post(`/api/v1/conversations/${UUID_CONV_2}/messages`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ body: 'Promo message' });
    expect(optedOutRes.status).toBe(400);

    // Valid outbound message
    const sendRes = await request(app)
      .post(`/api/v1/conversations/${UUID_CONV_1}/messages`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ body: 'Hello! How can I help you?' });
    expect(sendRes.status).toBe(201);
    expect(sendRes.body.data.status).toBe('queued');

    // Retry failed message
    const retryRes = await request(app)
      .post(`/api/v1/messages/${UUID_MSG_FAILED}/retry`)
      .set('Authorization', `Bearer ${agentToken}`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.status).toBe('queued');
  });

  it('lets AGENT list templates of their workspace only, and keeps every change for admins', async () => {
    const agentList = await request(app)
      .get('/api/v1/templates')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agentList.status).toBe(200);
    const other = await request(app)
      .get('/api/v1/templates?customerId=99999999-9999-4999-8999-999999999999')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(other.status).toBe(403);
    for (const [method, path] of [
      ['post', '/api/v1/templates'],
      ['post', '/api/v1/templates/sync'],
      ['post', '/api/v1/templates/media-sample'],
      ['patch', '/api/v1/templates/x'],
      ['post', '/api/v1/templates/x/submit'],
      ['delete', '/api/v1/templates/x'],
    ] as const) {
      const denied = await request(app)[method](path).set('Authorization', `Bearer ${agentToken}`).send({});
      expect(denied.status, `${method} ${path}`).toBe(403);
    }

    const createRes = await request(app)
      .post('/api/v1/templates')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'welcome_offer_v1',
        title: 'Welcome Offer',
        category: 'Marketing',
        language: 'en_US',
        body: 'Hi {{1}}, welcome to Acme!',
      });
    expect(createRes.status).toBe(201);
    const tplId = createRes.body.data.id as string;

    const submitRes = await request(app)
      .post(`/api/v1/templates/${tplId}/submit`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.data.status).toBe('Pending');

    const delRes = await request(app)
      .delete(`/api/v1/templates/${tplId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);
  });

  it('upserts new and existing templates from Meta Graph API via POST /templates/sync with zero env fallback', async () => {
    mockStore.templates.push({
      id: '60000000-0000-4000-8000-000000000090',
      customerId: UUID_CUST_1,
      metaTemplateId: 'meta-existing-1',
      name: 'appointment_reminder',
      title: 'Appointment Reminder',
      category: 'Utility',
      language: 'en_US',
      status: 'Pending',
      body: 'Old body',
      footer: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const mockMetaClient = new MetaGraphClient(testEnv);
    vi.spyOn(mockMetaClient, 'listWhatsAppTemplates').mockResolvedValue([
      {
        id: 'meta-existing-1',
        name: 'appointment_reminder',
        status: 'APPROVED',
        category: 'UTILITY',
        language: 'en_US',
        components: [
          { type: 'BODY', text: 'Hi {{1}}, your appointment is tomorrow at {{2}}.' },
          { type: 'FOOTER', text: 'Reply STOP to opt out' },
        ],
      },
      {
        id: 'meta-new-2',
        name: 'payment_received_receipt',
        status: 'APPROVED',
        category: 'UTILITY',
        language: 'en',
        components: [
          { type: 'HEADER', format: 'TEXT', text: 'Payment Confirmation' },
          { type: 'BODY', text: 'Thank you {{1}}, payment of {{2}} received.' },
        ],
      },
    ]);

    const syncApp = createApp({
      env: testEnv,
      conversationsService: new ConversationsService(() => mockStore.prisma),
      templatesService: new TemplatesService(() => mockStore.prisma, testEnv, mockMetaClient),
    });

    const syncRes = await request(syncApp)
      .post('/api/v1/templates/sync')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.data).toEqual({
      syncedFromMeta: 2,
      createdTemplates: 1,
      updatedTemplates: 1,
    });

    const createdTpl = mockStore.templates.find((t) => t.name === 'payment_received_receipt');
    expect(createdTpl).toBeDefined();
    expect(createdTpl?.status).toBe('Approved');
    expect(createdTpl?.title).toBe('Payment Received Receipt');
    expect(createdTpl?.body).toBe('Thank you {{1}}, payment of {{2}} received.');
  });

  it('preserves default asc/limit=20 message ordering, puts null providerTimestamp last on desc, and sets providerTimestamp on notes', async () => {
    const findManyCalls: Array<Record<string, unknown>> = [];
    const origFindMany = mockStore.prisma.message.findMany;
    mockStore.prisma.message.findMany = (async (args: Record<string, unknown>) => {
      findManyCalls.push(args);
      return origFindMany(args as never);
    }) as typeof mockStore.prisma.message.findMany;

    const defaultRes = await request(app)
      .get(`/api/v1/conversations/${UUID_CONV_1}/messages`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(defaultRes.status).toBe(200);
    expect(findManyCalls[0]).toMatchObject({
      take: 20,
      orderBy: [
        { providerTimestamp: { sort: 'asc', nulls: 'first' } },
        { createdAt: 'asc' },
      ],
    });

    const descRes = await request(app)
      .get(`/api/v1/conversations/${UUID_CONV_1}/messages?limit=100&order=desc`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(descRes.status).toBe(200);
    expect(findManyCalls[1]).toMatchObject({
      take: 100,
      orderBy: [
        { providerTimestamp: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ],
    });

    const noteRes = await request(app)
      .patch(`/api/v1/conversations/${UUID_CONV_1}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notes: 'Follow up tomorrow' });
    expect(noteRes.status).toBe(200);
    const createdNote = mockStore.messages.find((m) => m.isInternalNote === true);
    expect(createdNote).toBeDefined();
    expect(createdNote?.providerTimestamp).toBeInstanceOf(Date);
  });

  it('normalizes manual WhatsApp phone numbers to digits and reuses existing + or digits-only conversations without changing Telegram/BSUID', async () => {
    const localConvs: Array<Record<string, unknown>> = [
      {
        id: 'conv-digits',
        customerId: UUID_CUST_1,
        channelAccountId: 'chan-1',
        leadId: null,
        assignedTo: null,
        channel: 'WhatsApp',
        externalContactId: '919876543210',
        deletedAt: null,
      },
      {
        id: 'conv-plus',
        customerId: UUID_CUST_1,
        channelAccountId: 'chan-1',
        leadId: null,
        assignedTo: null,
        channel: 'WhatsApp',
        externalContactId: '+919811112222',
        deletedAt: null,
      },
    ];
    const svcPrisma = {
      customer: { findFirst: async () => ({ id: UUID_CUST_1 }) },
      channelAccount: { findFirst: async () => ({ id: 'chan-1' }) },
      contact: { findFirst: async () => null, create: async () => ({ id: 'ct-1' }) },
      conversation: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          const or = (where.OR as Array<Record<string, unknown>> | undefined) ?? [];
          return (
            localConvs.find((c) => {
              if (c.customerId !== where.customerId || c.channel !== where.channel) return false;
              return or.some((cond) => {
                const ext = cond.externalContactId as { in?: string[] } | string | undefined;
                if (typeof ext === 'string') return c.externalContactId === ext;
                if (ext && Array.isArray(ext.in)) return ext.in.includes(String(c.externalContactId));
                return false;
              });
            }) ?? null
          );
        },
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const created = { id: `conv-${localConvs.length + 1}`, ...data };
          localConvs.push(created);
          return created;
        },
      },
    } as unknown as PrismaClient;

    const svc = new ConversationsService(() => svcPrisma);
    const adminActor = {
      userId: UUID_ADMIN_1,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      tenantCustomerId: UUID_CUST_1,
    };

    // 1. Existing digits-only chat is reused when opening with '+'
    const reuseDigits = await svc.create(
      { channel: 'WhatsApp', externalContactId: '+919876543210' },
      adminActor
    );
    expect(reuseDigits.created).toBe(false);
    expect(reuseDigits.conversation.id).toBe('conv-digits');

    // 2. Existing '+' chat is reused when opening with digits-only
    const reusePlus = await svc.create(
      { channel: 'WhatsApp', externalContactId: '919811112222' },
      adminActor
    );
    expect(reusePlus.created).toBe(false);
    expect(reusePlus.conversation.id).toBe('conv-plus');

    // 3. Brand new WhatsApp number with '+' is stored as digits-only
    const createdWa = await svc.create(
      { channel: 'WhatsApp', externalContactId: '+919800001111' },
      adminActor
    );
    expect(createdWa.created).toBe(true);
    expect(createdWa.conversation.externalContactId).toBe('919800001111');

    // 4. Telegram & WhatsApp user ID (BSUID) remain untouched
    const createdTg = await svc.create(
      { channel: 'Telegram', externalContactId: '-100998877' },
      adminActor
    );
    expect(createdTg.conversation.externalContactId).toBe('-100998877');

    const createdBsuid = await svc.create(
      { channel: 'WhatsApp', externalContactId: 'US.123456789' },
      adminActor
    );
    expect(createdBsuid.conversation.externalContactId).toBe('US.123456789');
  });
});
