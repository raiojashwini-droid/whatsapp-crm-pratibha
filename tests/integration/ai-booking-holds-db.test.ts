/** Upstream AI tools and booking with wallet holds, on a local PostgreSQL with a fake model and Meta. */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));
vi.mock('../../src/queues', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/queues')>()),
  enqueueMessageJob: vi.fn(async () => ({ queued: true })),
}));

import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import { AppointmentsService } from '../../src/modules/appointments/appointments.service';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { WalletService } from '../../src/modules/wallet/wallet.service';
import { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

const url = process.env.TEST_DATABASE_URL;
if (url && new URL(url).hostname !== '127.0.0.1') throw new Error('local database only');
if (url) process.env.DATABASE_URL = url;

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  OPENAI_API_KEY: 'test-openai-key-not-real',
  WALLET_HOLDS_ENABLED: 'true',
});

describe.skipIf(!url)('AI tools and booking with wallet holds', () => {
  let db: PrismaClient;
  const getDb = () => db;
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    for (const category of ['Service', 'Utility'] as const) {
      await db.messagePricing.upsert({
        where: { category },
        update: { unitPrice: 1 },
        create: { category, unitPrice: 1, description: category },
      });
    }
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  async function world(balance: number) {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: {
        workspaceCode: tag, companyName: 'Clinic', contactPerson: 'T', email: `${tag}@example.test`,
        phone: '+10000000000', walletBalance: balance, brandingConfig: { timezone: 'Asia/Kolkata' },
      },
    });
    const account = await db.channelAccount.create({
      data: {
        customerId: id, channelType: 'WhatsApp', status: 'connected', businessName: 'T',
        phoneOrUsername: '+10000000000', phoneNumberId: tag.slice(0, 32),
      },
    });
    const phone = '+919876500001';
    await db.contact.create({
      data: { customerId: id, name: 'Asha', phone, consentStatus: 'Opted_In' } as never,
    });
    const conversation = await db.conversation.create({
      data: {
        customerId: id, channelAccountId: account.id, channel: 'WhatsApp',
        externalContactId: phone.slice(1), lastInboundAt: new Date(),
      },
    });
    await db.aiAgentConfig.create({
      data: {
        customerId: id, agentEnabled: true,
        settings: {
          aiTools: {
            enabled: true,
            workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '11:00' },
            slotMinutes: 30,
          },
        },
      } as never,
    });
    const template = await db.whatsAppTemplate.create({
      data: {
        customerId: id, name: `tpl_${tag.slice(0, 8)}`, title: 'Booked', language: 'en_US',
        body: 'Hi {{1}}', status: 'Approved', category: 'Utility',
      } as never,
    });
    const message = { templateId: template.id, variableMappings: { '1': { source: 'name' } } };
    await db.automation.create({
      data: {
        customerId: id, name: 'Appointment', type: 'recipe_appointment',
        triggerType: 'EVENT_RELATIVE', status: 'Active',
        conditions: {
          recipe: {
            kind: 'appointment',
            confirmation: { enabled: true, ...message },
            early: { enabled: false, hoursBefore: 24, ...message },
            late: { enabled: false, hoursBefore: 2, ...message },
            effectiveFrom: '2026-01-01T00:00:00.000Z',
          },
        },
      } as never,
    });

    const meta = {
      sendWhatsAppMessage: vi.fn(async () => ({ externalMessageId: `wamid.${crypto.randomUUID()}` })),
    };
    const wallet = new WalletService(getDb, env);
    const dispatch = new WhatsAppDispatchService(getDb, env, meta as never, wallet, { maxAttempts: 1 });
    vi.spyOn(dispatch, 'resolveWorkspaceCredentials').mockResolvedValue({
      channelAccountId: account.id, phoneNumberId: tag.slice(0, 32), wabaId: null, accessToken: 'fake',
    });
    const next: Array<[string, Record<string, unknown>]> = [];
    const fetchImpl = (async () => {
      const call = next.shift();
      const reply = call
        ? { content: null, tool_calls: [{ id: 't', type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
        : { content: 'Okay.' };
      return new Response(JSON.stringify({ choices: [{ message: reply }], usage: {} }));
    }) as unknown as typeof fetch;
    const automations = new AutomationsService(getDb, dispatch, { env });
    const ai = new AiAgentService(
      getDb, env, new AiProviderRegistry('gpt-4o-mini', fetchImpl), dispatch, undefined,
      new AppointmentsService(getDb, automations)
    );
    const say = async (bodyText: string) => {
      await db.message.create({
        data: {
          customerId: id, conversationId: conversation.id, senderType: 'Customer',
          messageType: 'text', body: bodyText, status: 'delivered',
        },
      });
      await ai.handleInboundWhatsAppMessage({
        customerId: id, conversationId: conversation.id, fromPhone: phone.slice(1), bodyText,
        messageType: 'text', aiPaused: false, optedOut: false,
      }).catch((err: Error) => {
        if (!/Insufficient wallet balance/.test(err.message)) throw err;
      });
    };
    const money = async () => {
      const row = await db.customer.findUniqueOrThrow({ where: { id } });
      return [Number(row.walletBalance), Number(row.reservedBalance)];
    };
    const conversations = () => db.conversation.count({ where: { customerId: id } });
    const outbound = () =>
      db.message.findMany({
        where: { customerId: id, senderType: { not: 'Customer' } }, orderBy: { createdAt: 'asc' },
      });
    const book = () => {
      next.push(['propose_booking', { date: '2030-03-04', time: '10:00' }]);
      return say('Book 10am please');
    };
    return { id, next, say, book, money, outbound, conversations, automations, wallet, meta };
  }

  it('holds for the proposal, the recipe confirmation and the AI reply; nothing is debited early', async () => {
    const w = await world(100);
    await w.book();
    expect(await w.money()).toEqual([100, 1]);
    await w.say('yes');
    await w.automations.processDueScheduledJobs(new Date(Date.now() + 60_000));
    expect(await db.appointment.count({ where: { customerId: w.id } })).toBe(1);
    expect((await w.outbound()).map((m) => m.status)).toEqual(['sent', 'sent', 'sent']);
    expect(await w.money()).toEqual([100, 3]);
    expect(await w.conversations()).toBe(1);
    expect(await db.messageHold.count({ where: { customerId: w.id, status: 'Held' } })).toBe(3);
  });

  it('a read tool answer is one held message', async () => {
    const w = await world(100);
    w.next.push(['check_free_slots', { date: '2030-03-04' }]);
    await w.say('What is free on 4 March?');
    expect(await w.money()).toEqual([100, 1]);
    expect(w.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(1);
  });

  it('with no available balance the proposal fails and a yes books nothing', async () => {
    const w = await world(0);
    await w.book();
    await w.say('yes');
    expect(await db.appointment.count({ where: { customerId: w.id } })).toBe(0);
    expect(w.meta.sendWhatsAppMessage).not.toHaveBeenCalled();
    expect(await w.money()).toEqual([0, 0]);
  });

  it('when the balance runs out after the proposal, the yes still books but sends nothing', async () => {
    const w = await world(1);
    await w.book();
    await w.say('yes');
    expect(await db.appointment.count({ where: { customerId: w.id } })).toBe(1);
    expect(w.meta.sendWhatsAppMessage).toHaveBeenCalledTimes(1);
    expect((await w.outbound()).slice(1).every((m) => m.status === 'failed')).toBe(true);
    expect(await w.money()).toEqual([1, 1]);
  });
});
