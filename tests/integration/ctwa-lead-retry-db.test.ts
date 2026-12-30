/**
 * Click-to-WhatsApp: a failed lead or click save is retried with the webhook event, without
 * repeating the message. Skipped unless TEST_DATABASE_URL points at a database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { parseEnv } from '../../src/config/env';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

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
});

describe.skipIf(!url)('Click-to-WhatsApp lead capture retry (real PostgreSQL)', () => {
  let db: PrismaClient;

  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  /** A client whose next `model.method` call fails once. */
  function failingOnce(model: 'lead' | 'adClick', method: 'create' | 'createMany') {
    let failed = false;
    return db.$extends({
      query: {
        [model]: {
          async [method]({ args, query }: { args: unknown; query: (a: unknown) => unknown }) {
            if (!failed) {
              failed = true;
              throw new Error('database unavailable');
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;
  }

  async function workspace() {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
      },
    });
    const phoneNumberId = tag.slice(0, 32);
    await db.channelAccount.create({
      data: {
        customerId: id,
        channelType: 'WhatsApp',
        status: 'connected',
        businessName: 'Test',
        phoneOrUsername: '+10000000000',
        phoneNumberId,
      },
    });
    const from = `9198${crypto.randomInt(10_000_000, 99_999_999)}`;
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: phoneNumberId },
                contacts: [{ wa_id: from, profile: { name: 'Asha' } }],
                messages: [
                  {
                    id: `wamid.${crypto.randomUUID()}`,
                    from,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: 'Is this offer open?' },
                    referral: { source_id: '120001', source_type: 'ad', ctwa_clid: `clid-${tag}` },
                  },
                ],
              },
            },
          ],
        },
      ],
    } as never;
    const counts = async () => ({
      leads: await db.lead.count({ where: { customerId: id } }),
      clicks: await db.adClick.count({ where: { customerId: id } }),
      messages: await db.message.count({ where: { customerId: id } }),
    });
    const conversation = () => db.conversation.findFirstOrThrow({ where: { customerId: id } });
    return { id, payload, counts, conversation };
  }

  it.each([
    ['lead', 'create', { leads: 0, clicks: 0, messages: 1 }],
    ['adClick', 'createMany', { leads: 1, clicks: 0, messages: 1 }],
  ] as const)('retries a failed %s save once, with no duplicates', async (model, method, first) => {
    const w = await workspace();
    const flaky = failingOnce(model, method);
    const service = new WebhooksService(() => flaky, env, {} as never);

    await expect(service.processMetaWebhook(w.payload)).rejects.toThrow();
    expect(await w.counts()).toEqual(first);

    await service.processMetaWebhook(w.payload);
    await service.processMetaWebhook(w.payload);
    expect(await w.counts()).toEqual({ leads: 1, clicks: 1, messages: 1 });
    const chat = await w.conversation();
    expect(chat.unreadCount).toBe(1);
    expect(chat.leadId).not.toBeNull();
    const message = await db.message.findFirstOrThrow({ where: { customerId: w.id } });
    expect((message.metadata as Record<string, unknown> | null)?.adLeadPending).toBeUndefined();
  });
});
