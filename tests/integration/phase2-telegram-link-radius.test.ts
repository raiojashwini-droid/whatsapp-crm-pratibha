import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  createTelegramLinkToken,
  parseTelegramLinkToken,
} from '../../src/common/utils/telegramLinkToken';
import { parseEnv } from '../../src/config/env';
import { GoogleService } from '../../src/modules/google/google.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  GOOGLE_PLACES_API_KEY: 'AIzaTestOfficialKey123456',
});
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const CHANNEL = '33333333-3333-4333-8333-333333333333';
const CONTACT = '55555555-5555-4555-8555-555555555555';

type Row = Record<string, any>;

function telegramDb() {
  const contacts: Row[] = [
    { id: CONTACT, customerId: CUSTOMER, name: 'Asha', phone: '+919800000001', channel: 'WhatsApp', consentStatus: 'Pending', leadId: null, telegramChatId: null, deletedAt: null },
  ];
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'groupMemberships') return true;
      if (v && typeof v === 'object') {
        if ('in' in v) return v.in.includes(row[k]);
        if ('not' in v) return row[k] !== v.not;
      }
      return (row[k] ?? null) === v;
    });
  const prisma = {
    channelAccount: { findFirst: async () => ({ id: CHANNEL, customerId: CUSTOMER }) },
    conversation: { upsert: async () => ({}) },
    contact: {
      findFirst: async ({ where }: Row) => contacts.find((c) => matches(c, where)) ?? null,
      create: async ({ data }: Row) => (contacts.push({ id: 'new', deletedAt: null, ...data }), data),
      update: async ({ where, data }: Row) => Object.assign(contacts.find((c) => c.id === where.id)!, data),
      updateMany: async ({ where, data }: Row) => {
        contacts.filter((c) => matches(c, where)).forEach((c) => Object.assign(c, data));
        return { count: 0 };
      },
    },
  };
  return { prisma: prisma as unknown as PrismaClient, contacts };
}

const start = (updateId: number, chatId: number, payload: string) => ({
  update_id: updateId,
  message: { message_id: updateId, text: `/start ${payload}`, chat: { id: chatId, first_name: 'Tg' } },
});

describe('TG-2 personal Telegram link', () => {
  const token = createTelegramLinkToken(env.ENCRYPTION_KEY!, {
    customerId: CUSTOMER,
    contactId: CONTACT,
    expiresAt: new Date(Date.now() + 60_000),
    linkedChatId: null,
  });

  it('fits the Telegram start parameter and carries the contact id', () => {
    expect(token).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(parseTelegramLinkToken(token)?.contactId).toBe(CONTACT);
  });

  it('links the chat to the existing contact once, keeping its phone and consent', async () => {
    const db = telegramDb();
    const service = new WebhooksService(() => db.prisma, env);

    await service.ingestTelegramWebhook(CHANNEL, start(1, 777, token));
    expect(db.contacts).toHaveLength(1);
    expect(db.contacts[0]).toMatchObject({ telegramChatId: '777', phone: '+919800000001', name: 'Asha', consentStatus: 'Pending' });

    // forwarded to someone else after use: ignored
    const reused = await service.ingestTelegramWebhook(CHANNEL, start(2, 888, token));
    expect(reused.action).toBe('ignored');
    expect(db.contacts[0]!.telegramChatId).toBe('777');
  });

  it.each([
    [-100123, 'group'],
    [-100456, 'supergroup'],
    [-100789, 'channel'],
  ])('never links a contact to chat %i (%s)', async (chatId, type) => {
    const db = telegramDb();
    const update = start(1, chatId, token);
    Object.assign(update.message.chat, { type });
    const result = await new WebhooksService(() => db.prisma, env).ingestTelegramWebhook(CHANNEL, update);
    expect(result.action).toBe('ignored');
    expect(db.contacts).toHaveLength(1);
    expect(db.contacts[0]!.telegramChatId).toBeNull();
  });

  it('ignores a tampered token', async () => {
    const db = telegramDb();
    const forged = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    const result = await new WebhooksService(() => db.prisma, env).ingestTelegramWebhook(CHANNEL, start(1, 777, forged));
    expect(result.action).toBe('ignored');
    expect(db.contacts[0]!.telegramChatId).toBeNull();
  });
});

describe('LF-1 search radius', () => {
  const lookup = (fetchImpl: typeof fetch) => {
    const service = new GoogleService(() => ({}) as PrismaClient, env, { fetchImpl });
    return (service as unknown as {
      lookupSearchArea(key: string, location: string, radius: number): Promise<any>;
    }).lookupSearchArea('k', 'Pune', 5000);
  };

  it('builds a box of the requested size around the location', async () => {
    const area = await lookup(async () =>
      new Response(JSON.stringify({ places: [{ location: { latitude: 18.52, longitude: 73.85 } }] }))
    );
    expect(area.high.latitude - area.low.latitude).toBeCloseTo(10000 / 111320, 5);
  });

  it('returns null when the lookup fails, so the normal search runs', async () => {
    expect(await lookup(async () => new Response('', { status: 500 }))).toBeNull();
    expect(await lookup(async () => Promise.reject(new Error('down')))).toBeNull();
  });
});
