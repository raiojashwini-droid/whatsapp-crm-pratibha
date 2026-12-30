import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { SENDING_MARKER } from '../../src/common/constants/outbound';
import { TelegramBotError } from '../../src/common/services/telegramBotClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { getEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { TelegramDispatchService } from '../../src/modules/campaigns/telegramDispatch.service';
import { inboundEventDtoSchema, IngestService } from '../../src/modules/ingest/ingest.service';
import { sheetColumnName } from '../../src/modules/integrations/integrations.service';
import { upsertMetaTemplatesForCustomer } from '../../src/modules/templates/templates.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma, type Row } from '../helpers/memoryPrisma';

const env = getEnv();

/** memoryPrisma, with a message's conversation attached as an include would. */
function messageDb(conversation: Row, message: Row = {}) {
  const db = memoryPrisma({
    conversation: [{ id: 'conv', customerId: 'c1', optedOut: false, ...conversation }],
    message: [{ id: 'm1', customerId: 'c1', conversationId: 'conv', body: 'Hi', status: 'queued', errorReason: null, messageType: 'text', isInternalNote: false, ...message }],
    channelAccount: [{ id: 'a1', customerId: 'c1', channelType: 'Telegram', status: 'connected', botTokenEncrypted: encryptSecret('123456:TOKEN', env) }],
  });
  const prisma = db.prisma as any;
  const attach = async (args: unknown) => {
    const row = db.rows('message')[0];
    void args;
    return row ? { ...row, conversation: db.rows('conversation')[0] } : null;
  };
  prisma.message.findFirst = attach;
  prisma.message.findUnique = attach;
  return { db, prisma: prisma as PrismaClient, message: () => db.rows('message')[0]! };
}

function telegram(send: () => Promise<{ messageId: number }>) {
  const t = messageDb({ channel: 'Telegram', channelAccountId: 'a1', externalContactId: '9001' });
  const sendMessage = vi.fn(send);
  const requeue = vi.fn(async (_data: unknown, _options?: { delayMs?: number }) => ({ queued: true }));
  const service = new TelegramDispatchService(() => t.prisma, env, { sendMessage } as never, {
    redisClient: null,
    requeue,
  });
  return { ...t, service, sendMessage, requeue };
}

describe('Telegram inbox and AI sends', () => {
  it('marks a blocked subscriber and does not retry', async () => {
    const s = telegram(async () => {
      throw new TelegramBotError('Forbidden: bot was blocked by the user', 403, 403);
    });
    await expect(s.service.dispatchQueuedMessage('m1')).resolves.toBeUndefined();
    await s.service.dispatchQueuedMessage('m1');
    expect(s.sendMessage).toHaveBeenCalledTimes(1);
    expect(s.requeue).not.toHaveBeenCalled();
    expect(s.db.rows('conversation')[0]!.optedOut).toBe(true);
    expect(s.message().status).toBe('failed');
  });

  it('keeps the message pending for retry_after, then sends it exactly once', async () => {
    let limited = true;
    const s = telegram(async () => {
      if (limited) throw new TelegramBotError('Too Many Requests', 429, 429, 45);
      return { messageId: 7 };
    });
    await s.service.dispatchQueuedMessage('m1');
    expect(s.message()).toMatchObject({ status: 'queued', errorReason: null });
    expect(s.requeue).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm1', channel: 'Telegram' }), { delayMs: 45_000 });

    limited = false;
    await s.service.dispatchQueuedMessage('m1');
    await s.service.dispatchQueuedMessage('m1');
    expect(s.sendMessage).toHaveBeenCalledTimes(2);
    expect(s.message().status).toBe('sent');
  });

  it('two jobs at once send one message', async () => {
    const s = telegram(async () => ({ messageId: 7 }));
    await Promise.all([s.service.dispatchQueuedMessage('m1'), s.service.dispatchQueuedMessage('m1')]);
    expect(s.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('WhatsApp queued sends', () => {
  function whatsapp(send: () => Promise<{ externalMessageId: string }>) {
    const t = messageDb({ channel: 'WhatsApp', externalContactId: '919876500001' });
    const sendWhatsAppMessage = vi.fn(send);
    const refund = vi.fn(async () => ({}));
    const quota = { reserve: vi.fn(async () => ({ ok: true })), consume: vi.fn(async () => { throw new Error('db down'); }), release: vi.fn() };
    const wallet = { deductForMessage: vi.fn(async () => ({ ok: true, deducted: 1 })), refundMessageDeduction: refund };
    const service = new WhatsAppDispatchService(
      () => t.prisma,
      env,
      { sendWhatsAppMessage } as never,
      wallet as never,
      {},
      quota as never
    );
    vi.spyOn(service, 'resolveWorkspaceCredentials').mockResolvedValue({
      channelAccountId: 'a1', phoneNumberId: 'p', wabaId: 'w', accessToken: 't',
    });
    return { ...t, service, sendWhatsAppMessage, refund };
  }

  it('two jobs at once send one message, and a later failure to record it never refunds or resends', async () => {
    const s = whatsapp(async () => ({ externalMessageId: 'wamid.1' }));
    await Promise.all([s.service.dispatchQueuedMessage('m1'), s.service.dispatchQueuedMessage('m1')]);
    await s.service.dispatchQueuedMessage('m1');
    expect(s.sendWhatsAppMessage).toHaveBeenCalledTimes(1);
    expect(s.refund).not.toHaveBeenCalled();
    expect(s.message().status).toBe('sent');
  });

  it('a message already being sent is left alone', async () => {
    const s = whatsapp(async () => ({ externalMessageId: 'wamid.1' }));
    s.message().errorReason = SENDING_MARKER;
    await s.service.dispatchQueuedMessage('m1');
    expect(s.sendWhatsAppMessage).not.toHaveBeenCalled();
  });
});

describe('template sync', () => {
  it('keeps a locally deleted template deleted, but shows one recreated on Meta', async () => {
    const db = memoryPrisma({
      whatsAppTemplate: [{ id: 't1', customerId: 'c1', name: 'offer', language: 'en', metaTemplateId: 'old', category: 'Utility', deletedAt: new Date() }],
    });
    const remote = (id: string) => [{ id, name: 'offer', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [] }];
    const sync = (id: string) => upsertMetaTemplatesForCustomer(db.prisma as unknown as PrismaClient, 'c1', remote(id) as never);
    await sync('old');
    expect(db.rows('whatsAppTemplate')[0]!.deletedAt).toBeInstanceOf(Date);
    await sync('new');
    expect(db.rows('whatsAppTemplate')[0]).toMatchObject({ deletedAt: null, metaTemplateId: 'new' });
  });
});

describe('sheet columns', () => {
  it('names columns past Z', () => {
    expect([0, 25, 26, 27, 51, 52, 701, 702].map(sheetColumnName)).toEqual(['A', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
  });
});

describe('ingest payments by externalId', () => {
  function ingest(invoices: Row[] = []) {
    const db = memoryPrisma({ paymentInvoice: invoices });
    const prisma = () => db.prisma as unknown as PrismaClient;
    const service = new IngestService(prisma, undefined, new AutomationsService(prisma));
    let n = 0;
    const push = (eventType: string, data: Record<string, unknown>) =>
      service.processInboundEvent({
        customerId: 'c1',
        dto: inboundEventDtoSchema.parse({ externalEventId: `e${(n += 1)}`, eventType, data: { name: 'Asha', phone: '+919876500001', ...data } }),
      });
    return { db, push };
  }
  const base = { totalAmount: '100.0000', paidAmount: '0.0000', outstandingAmount: '100.0000', currency: 'INR', dueDate: new Date('2030-01-15T00:00:00Z'), status: 'Pending', clientName: 'Asha', phone: '+919876500001' };

  it('updates one invoice across events and never touches another workspace', async () => {
    const other = { id: 'x', customerId: 'c2', invoiceNumber: 'N-1', externalId: 'E-1', ...base };
    const s = ingest([other]);
    await s.push('payment.due', { externalId: 'E-1', amount: 100, dueDate: '2030-01-15' });
    await s.push('payment.due', { externalId: 'E-1', amount: 150 });
    await s.push('payment.received', { externalId: 'E-1', amount: 50 });

    const mine = s.db.rows('paymentInvoice').filter((i) => i.customerId === 'c1');
    expect(mine).toHaveLength(1);
    expect(Number(mine[0]!.outstandingAmount)).toBe(100);
    expect(s.db.rows('paymentInvoice').find((i) => i.id === 'x')).toMatchObject(other);
  });

  it('finds an invoice whose number differs, and refuses an ambiguous match', async () => {
    const s = ingest([
      { id: 'a', customerId: 'c1', invoiceNumber: 'N-1', externalId: 'E-1', ...base },
      { id: 'b', customerId: 'c1', invoiceNumber: 'N-2', externalId: 'E-2', ...base },
    ]);
    await s.push('payment.received', { externalId: 'E-1', amount: 100 });
    expect(s.db.rows('paymentInvoice')).toHaveLength(2);
    expect(s.db.rows('paymentInvoice')[0]).toMatchObject({ status: 'Paid' });
    await expect(s.push('payment.due', { externalId: 'E-1', invoiceNumber: 'N-2' })).rejects.toThrow(/Ambiguous/);
  });
});
