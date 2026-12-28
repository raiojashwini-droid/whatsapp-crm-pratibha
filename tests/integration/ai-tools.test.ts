import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import { AiAgentService, upsertAiAgentDtoSchema } from '../../src/modules/ai-agent/aiAgent.service';
import { runAiTool } from '../../src/modules/ai-agent/aiTools';
import { OpenAiProvider } from '../../src/modules/ai-agent/providers/openAi.provider';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';

type Row = Record<string, any>;
const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  OPENAI_API_KEY: 'test-openai-key-not-real',
});
const PHONE = '+919876500001';
const SETTINGS = {
  enabled: true,
  workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '11:00' },
  slotMinutes: 30,
};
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

function db(options: { aiTools?: unknown; contacts?: Row[]; chat?: Row } = {}) {
  const table = (rows: Row[]) => ({
    rows,
    findMany: async ({ where = {} }: { where?: Row } = {}) => rows.filter((r) => matches(r, where)),
    findFirst: async ({ where }: { where: Row }) => rows.find((r) => matches(r, where)) ?? null,
    findUnique: async () => rows[0] ?? null,
    create: async ({ data }: { data: Row }) => {
      rows.push({ id: `n${rows.length}`, deletedAt: null, ...data });
      return rows.at(-1)!;
    },
  });
  const invoice = { customerId: 'c1', contactId: 'k1', phone: PHONE, totalAmount: 1000, paidAmount: 400, outstandingAmount: 600, currency: 'INR', status: 'Partially_Paid', dueDate: day('2030-03-20'), invoiceNumber: 'INV-1' };
  const prisma = {
    aiAgentConfig: table([
      { customerId: 'c1', agentEnabled: true, monthlySpendCapUsd: 50, settings: options.aiTools ? { aiTools: options.aiTools } : null },
    ]),
    aiKnowledgeItem: table([]),
    aiActivityLog: table([]),
    customer: table([{ id: 'c1', companyName: 'Clinic', deletedAt: null, brandingConfig: { timezone: 'Asia/Kolkata' } }]),
    message: table([]),
    conversation: table([options.chat ?? { id: 'v1', customerId: 'c1', channel: 'WhatsApp', externalContactId: '919876500001' }]),
    contact: table(
      options.contacts ?? [
        { id: 'k1', customerId: 'c1', name: 'Asha', phone: PHONE, channel: 'WhatsApp', telegramChatId: null, consentStatus: 'Opted_In', deletedAt: null },
      ]
    ),
    paymentInvoice: table([invoice, { ...invoice, contactId: 'k2', phone: '+910000000000', invoiceNumber: 'SECRET', outstandingAmount: 999 }]),
    appointment: table([
      { customerId: 'c1', scheduledDate: '2030-03-04', scheduledTime: '09:30', status: 'Confirmed', timezone: null, customerName: 'Someone Else' },
    ]),
    lead: table([]),
  };
  return { prisma, client: prisma as unknown as PrismaClient };
}

type Reply = { content?: string; tool?: [string, Row] };
function model(replies: Reply[], failMain = false) {
  const bodies: Row[] = [];
  const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Row;
    bodies.push(body);
    if (failMain && body.model === 'gpt-4o-mini') return new Response('{}', { status: 503 });
    const next = replies.shift()!;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: next.content ?? null,
              ...(next.tool
                ? { tool_calls: [{ id: 't1', type: 'function', function: { name: next.tool[0], arguments: JSON.stringify(next.tool[1]) } }] }
                : {}),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })
    );
  });
  return { bodies, fetchImpl: fetchImpl as unknown as typeof fetch };
}

function ask(store: ReturnType<typeof db>, ai: ReturnType<typeof model>, conversationId: string | undefined = 'v1') {
  const registry = new AiProviderRegistry('gpt-4o-mini', ai.fetchImpl);
  const service = new AiAgentService(() => store.client, env, registry);
  return service.generateReplyForCustomer({ customerId: 'c1', conversationId, userMessage: 'hello' });
}
const tool = (store: ReturnType<typeof db>, name: string, args: Row = {}) =>
  runAiTool({
    prisma: store.client,
    customerId: 'c1',
    conversationId: 'v1',
    settings: SETTINGS,
    call: { id: 't', name, arguments: JSON.stringify(args) },
    now: day('2030-03-01'),
  });

describe('OpenAI tool calling', () => {
  const request = {
    apiKey: 'test',
    messages: [{ role: 'user' as const, content: 'hi' }],
    tools: [{ name: 'show_dues', description: 'd', parameters: { type: 'object' } }],
  };

  it('returns tool calls, and gives the fallback model the same tools', async () => {
    const ai = model([{ tool: ['show_dues', {}] }], true);
    const result = await new OpenAiProvider('gpt-4o-mini', ai.fetchImpl).generateCompletion(request);
    expect(result.toolCalls).toEqual([{ id: 't1', name: 'show_dues', arguments: '{}' }]);
    expect(ai.bodies.map((b) => b.model)).toEqual(['gpt-4o-mini', 'gpt-6-luna']);
    expect(ai.bodies[1]!.tools).toEqual(ai.bodies[0]!.tools);
  });
});

describe('AI tools setting', () => {
  it.each([
    ['not set', undefined],
    ['switched off', { ...SETTINGS, enabled: false }],
  ])('sends the same request as before when %s', async (_label, aiTools) => {
    const ai = model([{ content: 'Hi' }]);
    await ask(db({ aiTools }), ai);
    expect(ai.bodies).toHaveLength(1);
    expect(ai.bodies[0]).not.toHaveProperty('tools');
    expect(ai.bodies[0]!.messages[0].content).not.toMatch(/Tools \(/);
  });

  it('offers no tools without a conversation', async () => {
    const ai = model([{ content: 'Hi' }]);
    await ask(db({ aiTools: SETTINGS }), ai, '');
    expect(ai.bodies[0]).not.toHaveProperty('tools');
  });

  it('accepts only complete, sensible working hours', () => {
    const save = (aiTools: unknown) => upsertAiAgentDtoSchema.safeParse({ settings: { aiTools } }).success;
    expect(save(SETTINGS)).toBe(true);
    expect(save({ ...SETTINGS, workingHours: { days: [1], start: '18:00', end: '09:00' } })).toBe(false);
    expect(save({ ...SETTINGS, slotMinutes: 0 })).toBe(false);
  });
});

describe('free slots', () => {
  it('lists only open times and no names, without booking', async () => {
    const store = db();
    const result = (await tool(store, 'check_free_slots', { date: '2030-03-04' })) as { content: string };
    expect(result.content).toContain('09:00, 10:00, 10:30.');
    expect(result.content).not.toMatch(/Someone|09:30/);
    expect(store.prisma.appointment.rows).toHaveLength(1);
  });

  it('knows closed days, and hands over when a booking cannot be read', async () => {
    const store = db();
    expect(await tool(store, 'check_free_slots', { date: '2030-03-03' })).toMatchObject({ content: /closed/ });
    store.prisma.appointment.rows[0]!.scheduledTime = 'after lunch';
    expect(await tool(store, 'check_free_slots', { date: '2030-03-04' })).toEqual({ kind: 'handover' });
  });
});

describe('dues and identity', () => {
  it('sends the chat owner their own balance word for word, whatever the model asks', async () => {
    const ai = model([{ tool: ['show_dues', { phone: '+910000000000', contactId: 'k2' }] }]);
    const result = await ask(db({ aiTools: SETTINGS }), ai);
    expect(result).toMatchObject({
      reply: 'Your unpaid balance:\nInvoice INV-1: INR 600.00 (due 2030-03-20)',
      handoverNeeded: false,
    });
    expect(ai.bodies).toHaveLength(1);
  });

  const twin = { customerId: 'c1', name: 'Twin', phone: PHONE, channel: 'WhatsApp', telegramChatId: null, consentStatus: 'Opted_In', deletedAt: null };
  it.each([
    ['nobody has the number', { contacts: [] }],
    ['two contacts share it', { contacts: [{ ...twin, id: 'k1' }, { ...twin, id: 'k9' }] }],
    ['the number is hidden', { chat: { id: 'v1', customerId: 'c1', channel: 'WhatsApp', externalContactId: 'IN.abc123' } }],
    ['it is a Telegram group', { chat: { id: 'v1', customerId: 'c1', channel: 'Telegram', externalContactId: '-100' } }],
  ])('hands over when %s', async (_label, options) => {
    const ai = model([{ tool: ['show_dues', {}] }]);
    const result = await ask(db({ aiTools: SETTINGS, ...options }), ai);
    expect(result).toMatchObject({ handoverNeeded: true });
    expect((result as { reply: string }).reply).not.toMatch(/INR|INV/);
  });

  it('finds a Telegram customer by the linked chat', async () => {
    const linked = db({ chat: { id: 'v1', customerId: 'c1', channel: 'Telegram', externalContactId: '555' } });
    expect(await tool(linked, 'show_dues')).toEqual({ kind: 'handover' });
    linked.prisma.contact.rows[0]!.telegramChatId = '555';
    expect(await tool(linked, 'show_dues')).toMatchObject({ kind: 'reply', text: /600\.00/ });
  });
});

describe('capture lead', () => {
  it('uses the number of the chat, then lets the model answer', async () => {
    const ai = model([
      { tool: ['capture_lead', { requirement: 'Wants a demo', phone: '+910000000000', name: 'Mallory' }] },
      { content: 'Thanks, noted. [LEAD_QUALIFIED: demo]' },
    ]);
    const store = db({ aiTools: SETTINGS });
    const result = await ask(store, ai);
    expect(store.prisma.lead.rows).toHaveLength(1);
    expect(store.prisma.lead.rows[0]).toMatchObject({ phone: PHONE, name: 'Asha' });
    expect(result).toMatchObject({ reply: 'Thanks, noted.', qualifiedRequirement: null, promptTokens: 20 });
    expect(ai.bodies[1]!.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 't1' });
  });

  it('offers no more tools in the last round', async () => {
    const again: Reply = { tool: ['check_free_slots', { date: '2030-03-04' }] };
    const ai = model([again, again, { content: 'Which time suits you?' }]);
    const result = await ask(db({ aiTools: SETTINGS }), ai);
    expect(ai.bodies).toHaveLength(3);
    expect(ai.bodies[2]).not.toHaveProperty('tools');
    expect(result).toMatchObject({ reply: 'Which time suits you?', handoverNeeded: false });
  });
});
