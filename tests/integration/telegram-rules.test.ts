import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { TelegramBotError, type TelegramBotClient } from '../../src/common/services/telegramBotClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { TelegramDispatchService } from '../../src/modules/campaigns/telegramDispatch.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

type Row = Record<string, any>;
const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});
const actor = { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: 'c1' };
const PHONE = '+919876500001';

const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object') {
      if ('in' in value) return (value.in as unknown[]).includes(row[key]);
      return true;
    }
    return value === null ? row[key] == null : row[key] === value;
  });

function setup(send: () => Promise<Row> = async () => ({ messageId: 7, chatId: '555' })) {
  const table = (rows: Row[]) => ({
    rows,
    findMany: async ({ where = {} }: { where?: Row } = {}) => rows.filter((r) => matches(r, where)),
    findFirst: async ({ where }: { where: Row }) => rows.find((r) => matches(r, where)) ?? null,
    create: async ({ data }: { data: Row }) => {
      const row = { id: `id${rows.length + 1}`, executedAt: new Date(), deletedAt: null, ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Row }) =>
      Object.assign(rows.find((r) => r.id === where.id)!, data),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const hits = rows.filter((r) => matches(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    },
  });
  const prisma = {
    automation: table([]),
    automationExecution: table([]),
    message: table([]),
    lead: table([]),
    scheduledAutomationJob: table([]),
    contact: table([
      { id: 'k1', customerId: 'c1', name: 'Asha', phone: PHONE, channel: 'WhatsApp', telegramChatId: '555', consentStatus: 'Consent_Pending', deletedAt: null },
    ]),
    conversation: table([
      { id: 'v1', customerId: 'c1', channel: 'Telegram', externalContactId: '555', channelAccountId: 'a1', optedOut: false },
    ]),
    channelAccount: table([
      { id: 'a1', customerId: 'c1', channelType: 'Telegram', status: 'connected', botTokenEncrypted: encryptSecret('TOKEN', env) },
    ]),
  };
  const db = () => prisma as unknown as PrismaClient;
  const sendMessage = vi.fn(async () => send());
  const telegram = new TelegramDispatchService(db, env, { sendMessage } as unknown as TelegramBotClient, {
    redisClient: null,
  });
  const sendDirectMessage = vi.fn(async (_message: Row) => ({ ok: true }));
  const service = new AutomationsService(
    db,
    { sendDirectMessage } as unknown as WhatsAppDispatchService,
    { env, telegram }
  );
  return { prisma, service, sendMessage, sendDirectMessage };
}
type Setup = ReturnType<typeof setup>;

const rule = (s: Setup, conditions: Row = {}) =>
  s.prisma.automation.create({
    data: {
      customerId: 'c1',
      name: 'Dues',
      type: 'payment_reminder',
      status: 'Active',
      conditions: { channel: 'Telegram', telegramText: 'Hi {{name}}, {{amount}} is due', ...conditions },
    },
  });
const fire = (s: Setup, extra: Row = {}) =>
  s.service.fireEventTrigger({
    customerId: 'c1',
    eventType: 'payment.due',
    recipientName: 'Asha',
    recipientPhone: PHONE,
    duplicateKey: 'inv1',
    variables: { amount: 'INR 600' },
    deferIfQuietHours: false,
    ...extra,
  } as never);
const last = (s: Setup) => s.prisma.automationExecution.rows.at(-1)!;

describe('Telegram channel for automation rules', () => {
  it('sends once to the linked chat, keeps it in the inbox and never uses WhatsApp', async () => {
    const s = setup();
    await rule(s);
    await fire(s);
    await fire(s);
    expect(s.sendMessage.mock.calls).toEqual([['TOKEN', '555', 'Hi Asha, INR 600 is due']]);
    expect(s.sendDirectMessage).not.toHaveBeenCalled();
    expect(s.prisma.message.rows[0]).toMatchObject({ conversationId: 'v1', status: 'sent' });
  });

  it.each([
    ['not linked', (s: Setup) => Object.assign(s.prisma.contact.rows[0]!, { telegramChatId: null }), /not linked/],
    ['a group chat', (s: Setup) => Object.assign(s.prisma.contact.rows[0]!, { telegramChatId: '-100' }), /not linked/],
    ['stopped', (s: Setup) => Object.assign(s.prisma.conversation.rows[0]!, { optedOut: true }), /opted out/],
    ['deleted', (s: Setup) => Object.assign(s.prisma.contact.rows[0]!, { deletedAt: new Date() }), /not linked/],
  ])('skips a contact who is %s, with no WhatsApp fallback', async (_label, change, reason) => {
    const s = setup();
    await rule(s);
    change(s);
    await fire(s);
    expect(s.sendMessage).not.toHaveBeenCalled();
    expect(s.sendDirectMessage).not.toHaveBeenCalled();
    expect(last(s).reason).toMatch(reason);
  });

  it('skips a message with a missing value', async () => {
    const s = setup();
    await rule(s);
    await fire(s, { variables: {} });
    expect(s.sendMessage).not.toHaveBeenCalled();
    expect(last(s).reason).toMatch(/missing/);
  });

  it('waits and retries when Telegram asks, at most 3 times', async () => {
    const s = setup(async () => {
      throw new TelegramBotError('slow down', 429, 429, 1);
    });
    await rule(s);
    await fire(s);
    expect(s.sendMessage).toHaveBeenCalledTimes(3);
    expect(last(s).status).toBe('Failed');
  });

  it('never resends when delivery could not be confirmed', async () => {
    const s = setup(async () => {
      throw new TelegramBotError('timed out', 502);
    });
    await rule(s);
    await fire(s);
    await fire(s);
    expect(s.sendMessage).toHaveBeenCalledTimes(1);
    expect(s.prisma.automationExecution.rows[0]!.reason).toMatch(/not confirmed/);
  });

  it('opts the chat out when the bot is blocked', async () => {
    const s = setup(async () => {
      throw new TelegramBotError('blocked', 403, 403);
    });
    await rule(s);
    await fire(s);
    expect(s.prisma.conversation.rows[0]!.optedOut).toBe(true);
    expect(s.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('leaves a rule without a channel on WhatsApp, with WhatsApp consent', async () => {
    const s = setup();
    await s.prisma.automation.create({
      data: { customerId: 'c1', name: 'Old', type: 'payment_reminder', status: 'Active', conditions: {} },
    });
    await fire(s);
    expect(last(s).reason).toMatch(/WhatsApp opt-in/);
    s.prisma.contact.rows[0]!.consentStatus = 'Opted_In';
    await fire(s);
    expect(s.sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(s.sendMessage).not.toHaveBeenCalled();
  });

  it('requires a message and refuses recipes and workflows on Telegram', async () => {
    const s = setup();
    const create = (conditions: Row) =>
      s.service.create(
        { name: 'R', type: 'payment_reminder', triggerType: 'EXTERNAL_EVENT', status: 'Draft', conditions } as never,
        actor
      );
    await expect(create({ channel: 'Telegram' })).rejects.toThrow(/Telegram message/);
    await expect(create({ channel: 'Email' })).rejects.toThrow(/Channel/);
    await expect(create({ channel: 'Telegram', telegramText: 'x', recipe: {} })).rejects.toThrow(/not available/);
  });

  it('cancels only Telegram follow-ups on a Telegram reply', async () => {
    const s = setup();
    await rule(s);
    const job = { customerId: 'c1', status: 'Pending', eventType: 'lead.created', recipientPhone: PHONE };
    await s.prisma.scheduledAutomationJob.create({ data: { ...job, automationId: 'id1' } });
    await s.prisma.scheduledAutomationJob.create({ data: { ...job, automationId: 'whatsapp-rule' } });
    await s.service.cancelPendingFollowUpsForLead({ customerId: 'c1', phone: PHONE, channel: 'Telegram' });
    expect(s.prisma.scheduledAutomationJob.rows.map((r) => r.status)).toEqual(['Cancelled', 'Pending']);
  });
});
