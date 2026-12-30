/** WhatsApp audit fixes. Meta, the queue and the database are all fakes. */
import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { NOT_QUEUED_REASON } from '../../src/common/constants/outbound';
import type { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import { TelegramDispatchService } from '../../src/modules/campaigns/telegramDispatch.service';
import { ChannelsService } from '../../src/modules/channels/channels.service';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import type { QuotaService } from '../../src/modules/quota/quota.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import * as queues from '../../src/queues';
import { memoryPrisma, type Row } from '../helpers/memoryPrisma';

const base = {
  LOG_LEVEL: 'silent',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};
const env = parseEnv({ NODE_ENV: 'test', ...base });
const CUST = 'cust-1';
const actor = {
  userId: 'u1',
  role: ACTIVE_ROLES.CUSTOMER_ADMIN,
  dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
  tenantCustomerId: CUST,
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => vi.restoreAllMocks());

describe('internal notes', () => {
  const setup = () => {
    const db = memoryPrisma({ conversation: [{ id: 'conv', customerId: CUST, channel: 'WhatsApp' }] });
    const enqueue = vi.spyOn(queues, 'enqueueMessageJob');
    return { db, enqueue, service: new ConversationsService(() => db.prisma, env) };
  };

  it('saves only the new note, returns it, and queues nothing', async () => {
    const { db, enqueue, service } = setup();
    await service.update('conv', { notes: 'first' }, actor);
    const second = await service.update('conv', { notes: 'second' }, actor);
    expect(db.rows('message').map((m) => m.body)).toEqual(['first', 'second']);
    expect(second.note).toMatchObject({ body: 'second', isInternalNote: true });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('reports a note that could not be saved', async () => {
    const { db, service } = setup();
    (db.prisma as unknown as { message: Row }).message.create = async () => {
      throw new Error('write failed');
    };
    await expect(service.update('conv', { notes: 'lost?' }, actor)).rejects.toThrow('write failed');
  });
});

describe('campaign test send', () => {
  it.each(['Draft', 'Pending', 'Rejected', 'Paused'])('refuses a %s template', async (status) => {
    const db = memoryPrisma({
      whatsAppTemplate: [{ id: 'tpl', customerId: CUST, name: 't', body: 'Hi', status, variables: [] }],
    });
    const send = vi.fn();
    const service = new CampaignsService(() => db.prisma, {
      sendDirectMessage: send,
    } as unknown as WhatsAppDispatchService);
    await expect(
      service.testSend({ phone: '+919876500001', name: 'A', templateId: 'tpl' } as never, actor)
    ).rejects.toThrow(/approved/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('manual WhatsApp connect', () => {
  const connect = async (getWabaPhoneNumbers: () => Promise<unknown>) => {
    const db = memoryPrisma();
    const meta = {
      verifyManualPhoneToken: async () => ({ id: 'pn' }),
      subscribeWabaWebhook: async () => ({ success: true }),
      getWabaPhoneNumbers,
    } as unknown as MetaGraphClient;
    const service = new ChannelsService(
      () => db.prisma,
      parseEnv({ NODE_ENV: 'development', ...base }),
      meta
    );
    await service.connectWhatsApp(
      CUST,
      { businessName: 'Acme', phoneOrUsername: '+911', wabaId: 'w', phoneNumberId: 'pn', accessToken: 'fake-token-value' } as never,
      actor
    );
    return db.rows('channelAccount')[0]!;
  };

  it('saves the tier Meta reports for this number', async () => {
    const saved = await connect(async () => [
      { id: 'other', messaging_limit_tier: 'TIER_100K' },
      { id: 'pn', messaging_limit_tier: 'TIER_1K' },
    ]);
    expect(saved).toMatchObject({ status: 'connected', messagingLimit: 'TIER_1K' });
  });

  it('still connects when the tier cannot be read', async () => {
    const saved = await connect(async () => {
      throw new Error('Meta unavailable');
    });
    expect(saved).toMatchObject({ status: 'connected', messagingLimit: 'UNKNOWN' });
  });
});

describe('inbound workflows', () => {
  const HIDDEN = 'IN.13491208655302741918';
  const DIGITS = '13491208655302741918';
  const node = (id: string, type: string, config: Row = {}) => ({ id, type, label: id, config });
  const flow = () => ({
    customerId: CUST,
    name: 'Flow',
    status: 'Active',
    templateId: null,
    quietHours: null,
    conditions: {
      workflowLive: { since: 'x' },
      workflowGraph: {
        version: 1,
        nodes: [node('t', 'trigger', { eventType: 'inbound.message' }), node('a', 'action', { message: 'Hi' })],
        edges: [{ id: 'e', source: 't', target: 'a', condition: 'default' }],
      },
    },
  });
  const setup = (seed: Record<string, Row[]> = {}) => {
    const db = memoryPrisma({ automation: [flow()], ...seed });
    const send = vi.fn(async (_p: Row) => ({ ok: true }));
    const service = new AutomationsService(() => db.prisma, {
      sendDirectMessage: send,
    } as unknown as WhatsAppDispatchService);
    return { db, send, service };
  };

  it('runs once a day for a hidden number, keyed by the user ID and never its digits', async () => {
    // Someone else's opted-in number happens to be those digits.
    const { db, send, service } = setup({
      contact: [{ customerId: CUST, phone: `+${DIGITS}`, consentStatus: 'Opted_In' }],
    });
    const input = { customerId: CUST, phone: HIDDEN, text: 'hello' };
    await service.handleWorkflowReply(input);
    await service.handleWorkflowReply(input);
    expect(db.rows('workflowRun')).toHaveLength(1);
    expect(db.rows('workflowRun')[0]!.contactKey).toBe(HIDDEN);
    // No consent is on record for this person, so nothing is sent to anyone.
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps a normal number as digits and sends as before', async () => {
    const { db, send, service } = setup({
      contact: [{ customerId: CUST, phone: '+919876500001', consentStatus: 'Opted_In' }],
      conversation: [{ customerId: CUST, channel: 'WhatsApp', externalContactId: '919876500001', lastInboundAt: new Date() }],
    });
    await service.handleWorkflowReply({ customerId: CUST, phone: '919876500001', text: 'hello' });
    expect(db.rows('workflowRun')[0]!.contactKey).toBe('919876500001');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ phone: '+919876500001' }));
  });

  it.each([
    ['a button with only a payload', '919876500001', { type: 'button', button: { payload: 'BOOK' } }, ''],
    ['a hidden-number message', HIDDEN, { type: 'text', text: { body: 'hello' } }, 'hello'],
  ])('passes %s to the workflow once', async (_name, from, message, text) => {
    const db = memoryPrisma({
      channelAccount: [{ customerId: CUST, channelType: 'WhatsApp', phoneNumberId: 'pn', status: 'connected' }],
    });
    const webhooks = new WebhooksService(() => db.prisma, env);
    const workflow = vi.fn(async (_p: Row) => false);
    webhooks.setInboundWorkflowHandler(workflow);
    const hidden = from === HIDDEN;
    const payload = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: 'pn' },
        contacts: [hidden ? { user_id: from, profile: { name: 'Asha' } } : { wa_id: from, profile: { name: 'Asha' } }],
        messages: [{ id: 'wamid.1', timestamp: '1900000000', ...(hidden ? { from_user_id: from } : { from }), ...message }],
      } }] }],
    };
    const receive = () =>
      (webhooks as unknown as { processMetaWebhook: (p: unknown) => Promise<unknown> }).processMetaWebhook(payload);
    await receive();
    await receive(); // Meta redelivers
    expect(workflow).toHaveBeenCalledTimes(1);
    expect(workflow).toHaveBeenCalledWith(expect.objectContaining({ phone: from, text }));
  });
});

describe('a send the queue refuses', () => {
  const setup = (message: Row | null = null, channel = 'WhatsApp') => {
    const db = memoryPrisma({
      conversation: [{ id: 'conv', customerId: CUST, channel, externalContactId: '919876500001', lastInboundAt: new Date() }],
      message: message ? [message] : [],
    });
    const quota = {
      reserve: vi.fn(async () => ({ ok: true })),
      release: vi.fn(async () => {}),
      releaseForRetry: vi.fn(async () => {}),
      assertReserved: vi.fn(async () => ({})),
    };
    const refund = vi
      .spyOn(WalletService.prototype, 'refundLatestMessageCharge')
      .mockResolvedValue({ refunded: 0 });
    const enqueue = vi.spyOn(queues, 'enqueueMessageJob').mockRejectedValue(new Error('redis down'));
    const service = new ConversationsService(
      () => db.prisma,
      env,
      undefined,
      quota as unknown as QuotaService
    );
    return { db, quota, refund, enqueue, service };
  };

  it('fails the message, releases quota and charge, and lets one retry through', async () => {
    const { db, quota, refund, enqueue, service } = setup();
    const sent = await service.sendMessage('conv', { body: 'Hi', messageType: 'text', isInternalNote: false }, actor);
    await flush();
    const stored = db.rows('message')[0]!;
    expect(stored).toMatchObject({ status: 'failed', errorReason: NOT_QUEUED_REASON });
    expect(quota.release).toHaveBeenCalledWith(sent.id);
    expect(refund).toHaveBeenCalledWith(expect.objectContaining({ messageId: sent.id, expect: { status: 'queued' } }));

    enqueue.mockResolvedValue({ queued: true });
    await service.retryMessage(sent.id, actor);
    expect(stored.status).toBe('queued');
    await expect(service.retryMessage(sent.id, actor)).rejects.toThrow(/Only failed/);
    expect(db.rows('message')).toHaveLength(1);
  });

  it('fails a retry the same way and can be retried again', async () => {
    const { db, quota, service } = setup({
      id: 'm1', customerId: CUST, conversationId: 'conv', messageType: 'text', body: 'Hi', status: 'failed', externalMessageId: 'wamid.old',
    });
    await service.retryMessage('m1', actor);
    await flush();
    expect(db.rows('message')[0]).toMatchObject({ status: 'failed', errorReason: NOT_QUEUED_REASON, externalMessageId: 'wamid.old' });
    expect(quota.release).toHaveBeenCalledWith('m1');
  });

  it('leaves a message that a worker has already sent', async () => {
    const { db, quota, enqueue, service } = setup();
    enqueue.mockImplementation(async (job) => {
      db.rows('message').find((m) => m.id === job.messageId)!.status = 'sent';
      throw new Error('reply lost');
    });
    await service.sendMessage('conv', { body: 'Hi', messageType: 'text', isInternalNote: false }, actor);
    await flush();
    expect(db.rows('message')[0]!.status).toBe('sent');
    expect(quota.release).not.toHaveBeenCalled();
  });

  it('a late Telegram job does not send a message given up on', async () => {
    const db = memoryPrisma();
    const update = vi.fn();
    const message = {
      status: 'failed',
      errorReason: NOT_QUEUED_REASON,
      conversation: { channel: 'Telegram', optedOut: true },
    };
    const prisma = { message: { findFirst: async () => message, update } } as unknown as PrismaClient;
    await new TelegramDispatchService(() => prisma, env).dispatchQueuedMessage('m1');
    expect(update).not.toHaveBeenCalled();
    expect(db.rows('message')).toHaveLength(0);
  });
});
