import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import {
  createTelegramCommandHandler,
  parseTelegramCommand,
} from '../../src/modules/webhooks/telegramCommands';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

type Row = Record<string, any>;
const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});
const CHANNEL = '33333333-3333-4333-8333-333333333333';
const PHONE = '+919876500001';
const day = (date: string) => new Date(`${date}T00:00:00Z`);

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return (value as Row[]).some((w) => matches(row, w));
    if (value && typeof value === 'object') {
      if ('in' in value) return (value.in as unknown[]).includes(row[key]);
      return true;
    }
    return value === null ? row[key] == null : row[key] === value;
  });

function setup() {
  const table = (rows: Row[]) => ({
    rows,
    findMany: async ({ where = {} }: { where?: Row } = {}) => rows.filter((r) => matches(r, where)),
    findFirst: async ({ where }: { where: Row }) => rows.find((r) => matches(r, where)) ?? null,
  });
  const invoice = { customerId: 'c1', contactId: 'k1', phone: PHONE, totalAmount: 1000, paidAmount: 400, outstandingAmount: 600, currency: 'INR', status: 'Partially_Paid', dueDate: day('2027-03-20'), invoiceNumber: 'INV-1' };
  const booking = { customerId: 'c1', contactId: 'k1', phone: PHONE, status: 'Confirmed', scheduledTime: '10:00', appointmentType: 'Consultation', timezone: null };
  const prisma = {
    customer: table([{ id: 'c1', brandingConfig: null }]),
    contact: {
      ...table([{ id: 'k1', customerId: 'c1', phone: PHONE, channel: 'WhatsApp', telegramChatId: '555', consentStatus: 'Opted_In', deletedAt: null }]),
      update: async () => ({}),
    },
    paymentInvoice: table([
      invoice,
      { ...invoice, invoiceNumber: 'PAID', status: 'Paid', paidAmount: 1000, outstandingAmount: 0 },
      { ...invoice, invoiceNumber: 'OTHER', contactId: 'k2', phone: '+910000000000' },
    ]),
    appointment: table([
      { ...booking, scheduledDate: '2027-04-02' },
      { ...booking, scheduledDate: '2027-01-02' },
      { ...booking, scheduledDate: '2027-04-03', status: 'Cancelled' },
    ]),
    conversation: {
      upsert: async () => ({ id: 'v1', optedOut: false, aiPaused: false }),
    },
  };
  const db = () => prisma as unknown as PrismaClient;
  const send = vi.fn(async (_m: Row) => ({ ok: true as const }));
  const answer = vi.fn(async () => {});
  const handler = createTelegramCommandHandler(
    db,
    { sendAutomationMessage: send, answerCallback: answer },
    () => day('2027-03-01')
  );
  const ask = async (command: 'help' | 'appointments' | 'dues', chatId = '555', isPrivate = true) => {
    await handler({ customerId: 'c1', chatId, isPrivate, command });
    return send.mock.calls.at(-1)![0].text as string;
  };
  return { prisma, send, answer, ask, handler, db };
}

describe('Telegram commands', () => {
  it('recognises only its own commands', () => {
    expect(parseTelegramCommand('/dues@MyBot')).toBe('dues');
    expect(parseTelegramCommand(' /Help ')).toBe('help');
    for (const text of ['/duesx', 'dues', '/price', 'my /dues']) {
      expect(parseTelegramCommand(text)).toBeNull();
    }
  });

  it('shows only the unpaid balance of the linked contact', async () => {
    expect(await setup().ask('dues')).toBe('Your unpaid balance:\nInvoice INV-1: INR 600.00 (due 2027-03-20)');
  });

  it.each([
    ['amounts that do not add up', { outstandingAmount: 100 }],
    ['an unclear due date', { dueDate: new Date('2027-03-20T11:20:00Z') }],
    ['another number', { phone: '+919999999999' }],
    ['paid with a balance', { status: 'Paid' }],
  ])('shows no figures at all for %s', async (_label, change) => {
    const s = setup();
    s.prisma.paymentInvoice.rows.push({ ...s.prisma.paymentInvoice.rows[0], ...change });
    const text = await s.ask('dues');
    expect(text).toMatch(/contact the team/);
    expect(text).not.toMatch(/INR|600/);
  });

  it('lists only upcoming active appointments', async () => {
    expect(await setup().ask('appointments')).toBe(
      'Your upcoming appointments:\n2027-04-02 10:00 - Consultation'
    );
  });

  it('gives nothing personal to a group or an unlinked chat, but still helps', async () => {
    const s = setup();
    for (const command of ['dues', 'appointments'] as const) {
      expect(await s.ask(command, '-100', false)).toMatch(/private chat/);
      expect(await s.ask(command, '999')).toMatch(/not linked/);
    }
    expect(await s.ask('help', '999')).toMatch(/\/dues/);
  });

  it('offers menu buttons, and checks the contact again on every press', async () => {
    const s = setup();
    const service = new WebhooksService(s.db, env);
    Object.assign(s.prisma, {
      channelAccount: { findFirst: async () => ({ id: CHANNEL, customerId: 'c1' }) },
    });
    service.setTelegramCommandHandler(s.handler);
    const press = (updateId: number, data: string, from = 555) =>
      service.ingestTelegramWebhook(CHANNEL, {
        update_id: updateId,
        callback_query: {
          id: `cb${updateId}`,
          data,
          from: { id: from },
          message: { chat: { id: 555, type: 'private' } },
        },
      });
    const reply = () => s.send.mock.calls.at(-1)![0];

    await press(1, 'menu:dues');
    expect(reply().text).toMatch(/600\.00/);
    expect(reply().replyMarkup.inline_keyboard[0]).toHaveLength(3);
    expect(s.answer).toHaveBeenCalledWith('c1', CHANNEL, 'cb1');

    s.prisma.contact.rows[0]!.telegramChatId = null;
    await press(2, 'menu:dues');
    expect(reply().text).toMatch(/not linked/);

    s.prisma.contact.rows[0]!.telegramChatId = '555';
    await press(3, 'menu:dues', 999);
    expect(reply().text).toMatch(/private chat/);

    await press(4, 'pay:now');
    expect(s.send).toHaveBeenCalledTimes(3);
  });

  it('answers known commands itself and passes everything else to the AI', async () => {
    const s = setup();
    const service = new WebhooksService(s.db, env);
    const ai = vi.fn(async () => {});
    const commands = vi.fn(async () => {});
    Object.assign(s.prisma, {
      channelAccount: { findFirst: async () => ({ id: CHANNEL, customerId: 'c1' }) },
      message: { create: async () => ({}), findFirst: async () => null },
    });
    service.setInboundTelegramMessageHandler(ai);
    service.setTelegramCommandHandler(commands);
    const send = (updateId: number, text: string) =>
      service.ingestTelegramWebhook(CHANNEL, {
        update_id: updateId,
        message: { message_id: updateId, text, chat: { id: 555, type: 'private' } },
      });
    await send(1, '/dues');
    expect(commands).toHaveBeenCalledWith({ customerId: 'c1', chatId: '555', isPrivate: true, command: 'dues' });
    expect(ai).not.toHaveBeenCalled();
    await send(2, '/price');
    expect(ai).toHaveBeenCalledTimes(1);
    expect(commands).toHaveBeenCalledTimes(1);
  });
});
