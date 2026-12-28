import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { getEnv } from '../../src/config/env';
import { ConversationsService } from '../../src/modules/conversations/conversations.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';

vi.mock('../../src/queues', () => ({ enqueueMessageJob: vi.fn(async () => undefined) }));

type Row = Record<string, any>;

function setup() {
  const messages: Row[] = [];
  const conversation: Row = {
    id: 'conv-1',
    customerId: 'cust-1',
    channel: 'WhatsApp',
    externalContactId: '15550100001',
    optedOut: false,
    lastInboundAt: null, // outside the 24h window
  };
  const db = {
    channelAccount: { findFirst: async () => ({ id: 'ch' }) },
    conversation: { upsert: async () => conversation, findFirst: async () => conversation },
    message: {
      create: async ({ data }: Row) => {
        const row = { id: `msg-${messages.length + 1}`, metadata: null, ...data };
        messages.push(row);
        return { ...row };
      },
      update: async ({ where, data }: Row) => {
        const row = messages.find((m) => m.id === where.id)!;
        Object.assign(row, data);
        return { ...row };
      },
      findFirst: async ({ where }: Row) => messages.find((m) => m.id === where.id) ?? null,
      updateMany: async ({ where, data }: Row) => {
        const hit = messages.filter((m) => m.id === where.id && m.status === where.status);
        hit.forEach((m) => Object.assign(m, data));
        return { count: hit.length };
      },
      findUnique: async ({ where }: Row) => {
        const row = messages.find((m) => m.id === where.id);
        return row ? { ...row, conversation } : null;
      },
    },
    $transaction: (fn: (tx: unknown) => unknown): unknown => fn(db),
  } as unknown as PrismaClient;

  let failNext = true;
  const meta = {
    sendWhatsAppMessage: vi.fn(async (_input: Row) => {
      if (failNext) {
        failNext = false;
        throw new Error('provider down');
      }
      return { externalMessageId: 'wamid.retry' };
    }),
  };
  const wallet = {
    deductForMessage: vi.fn(async (_input: Row) => ({ ok: true, deducted: 0.05 })),
    refundMessageDeduction: vi.fn(async () => undefined),
  };
  const quota = {
    reserve: vi.fn(async () => ({ ok: true })),
    assertReserved: vi.fn(async () => undefined),
    consume: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
  };
  const dispatch = new WhatsAppDispatchService(
    () => db,
    getEnv(),
    meta as never,
    wallet as never,
    { maxAttempts: 1, baseRetryDelayMs: 1 },
    quota as never
  );
  vi.spyOn(dispatch, 'resolveWorkspaceCredentials').mockResolvedValue({
    channelAccountId: 'ch', phoneNumberId: 'pn', wabaId: null, accessToken: 'tok',
  });
  const conversations = new ConversationsService(() => db);
  (conversations as unknown as { quotaService: unknown }).quotaService = quota;
  return { messages, meta, wallet, dispatch, conversations };
}

const actor = {
  userId: 'admin-1',
  role: ACTIVE_ROLES.CUSTOMER_ADMIN,
  dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
  tenantCustomerId: 'cust-1',
} as never;

describe('retrying a failed template message', () => {
  it('resends the same template, not plain text, even outside the 24h window', async () => {
    const { messages, meta, wallet, dispatch, conversations } = setup();
    const components = [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }] }];

    const first = await dispatch.sendDirectMessage({
      customerId: 'cust-1',
      phone: '+15550100001',
      type: 'template',
      body: 'Hello Asha',
      templateName: 'welcome_offer',
      templateLanguage: 'en_US',
      templateComponents: components,
    });
    expect(first.ok).toBe(false);
    expect(messages[0].status).toBe('failed');

    await conversations.retryMessage(first.messageId, actor);
    await dispatch.dispatchQueuedMessage(first.messageId);

    expect(meta.sendWhatsAppMessage.mock.calls[1][0]).toMatchObject({
      type: 'template',
      templateName: 'welcome_offer',
      templateLanguage: 'en_US',
      templateComponents: components,
    });
    expect(wallet.deductForMessage.mock.calls[1][0]).toMatchObject({ category: 'Marketing' });
    expect(messages[0].status).toBe('sent');
  });

  it('refuses an old template message that has no saved template details', async () => {
    const { messages, meta, conversations } = setup();
    messages.push({
      id: 'old', customerId: 'cust-1', conversationId: 'conv-1',
      messageType: 'template', body: 'Hello', status: 'failed', metadata: null,
    });

    await expect(conversations.retryMessage('old', actor)).rejects.toThrow('Send the template again');
    expect(messages[0].status).toBe('failed');
    expect(meta.sendWhatsAppMessage).not.toHaveBeenCalled();
  });
});
