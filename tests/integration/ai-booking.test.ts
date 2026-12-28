import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env';
import { AiAgentService } from '../../src/modules/ai-agent/aiAgent.service';
import { isClearYes } from '../../src/modules/ai-agent/aiBooking';
import { AiProviderRegistry } from '../../src/modules/ai-agent/providers/aiProvider.registry';
import { AppointmentsService } from '../../src/modules/appointments/appointments.service';
import type { AutomationsService } from '../../src/modules/automations/automations.service';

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
const SETTINGS = {
  enabled: true,
  workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '11:00' },
  slotMinutes: 30,
};
// 2030-03-04 is a Monday.
const DATE = '2030-03-04';

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return (value as Row[]).some((w) => matches(row, w));
    if (value && typeof value === 'object') {
      return 'in' in value ? (value.in as unknown[]).includes(row[key]) : true;
    }
    return value === null ? row[key] == null : row[key] === value;
  });

let clock = Date.now();
function table(rows: Row[]) {
  const newest = (list: Row[]) => [...list].sort((a, b) => b.createdAt - a.createdAt);
  const select = (where: Row, orderBy?: Row) => {
    const found = rows.filter((r) => matches(r, where));
    return orderBy?.createdAt === 'desc' ? newest(found) : found;
  };
  return {
    rows,
    findMany: async (q: Row = {}) => select(q.where ?? {}, q.orderBy).map((r) => ({ ...r })),
    findFirst: async (q: Row = {}) => {
      const found = select(q.where ?? {}, q.orderBy)[0];
      return found ? { ...found } : null;
    },
    findUnique: async () => rows[0] ?? null,
    create: async ({ data }: { data: Row }) => {
      const row = { id: `n${(clock += 1)}`, createdAt: new Date(clock), deletedAt: null, status: 'Scheduled', ...data };
      rows.push(row);
      return { ...row };
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = rows.find((r) => r.id === where.id)!;
      Object.assign(row, data);
      return { ...row };
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const found = rows.filter((r) => matches(r, where));
      found.forEach((r) => Object.assign(r, data));
      return { count: found.length };
    },
  };
}

function world(aiTools: Row = SETTINGS) {
  const person = (id: string, phone: string, name: string) => ({
    id, customerId: 'c1', phone, name, channel: 'WhatsApp', telegramChatId: null, consentStatus: 'Opted_In', deletedAt: null,
  });
  const chat = (id: string, phone: string) => ({ id, customerId: 'c1', channel: 'WhatsApp', externalContactId: phone });
  const config = { customerId: 'c1', agentEnabled: true, monthlySpendCapUsd: 50, settings: { aiTools } };
  const prisma: Row = {
    aiAgentConfig: table([config]),
    aiKnowledgeItem: table([]),
    aiActivityLog: table([]),
    customer: table([{ id: 'c1', companyName: 'Clinic', deletedAt: null, brandingConfig: { timezone: 'Asia/Kolkata' } }]),
    message: table([]),
    conversation: table([chat('v1', '919876500001'), chat('v2', '919876500002')]),
    contact: table([person('k1', '+919876500001', 'Asha'), person('k2', '+919876500002', 'Ravi')]),
    appointment: table([]),
  };
  // Stands in for the database lock: whoever takes it holds it until the transaction ends.
  let queue: Promise<void> = Promise.resolve();
  prisma.$transaction = async (run: (tx: Row) => Promise<unknown>) => {
    let release = () => {};
    const tx = {
      ...prisma,
      $executeRaw: async () => {
        const before = queue;
        queue = new Promise<void>((done) => (release = done));
        await before;
      },
    };
    try {
      return await run(tx);
    } finally {
      release();
    }
  };

  const automations = {
    handleAppointmentBooked: vi.fn(async () => {}),
    handleAppointmentRescheduled: vi.fn(async () => {}),
    handleAppointmentCancelled: vi.fn(async () => {}),
  };
  const client = prisma as unknown as PrismaClient;
  const appointments = new AppointmentsService(() => client, automations as unknown as AutomationsService);
  const calls: Row[] = [];
  const next: Array<[string, Row] | string> = [];
  const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
    calls.push(JSON.parse(String(init?.body)));
    const answer = next.shift() ?? 'Okay.';
    const message =
      typeof answer === 'string'
        ? { content: answer }
        : { content: null, tool_calls: [{ id: 't', type: 'function', function: { name: answer[0], arguments: JSON.stringify(answer[1]) } }] };
    return new Response(JSON.stringify({ choices: [{ message }], usage: {} }));
  }) as unknown as typeof fetch;
  const service = new AiAgentService(
    () => client,
    env,
    new AiProviderRegistry('gpt-4o-mini', fetchImpl),
    undefined,
    undefined,
    appointments
  );

  const add = (conversationId: string, senderType: string, body: string) =>
    prisma.message.create({ data: { customerId: 'c1', conversationId, senderType, body, isInternalNote: false, status: 'sent' } });
  /** One customer message, and the reply saved as the dispatcher saves it. */
  const say = async (text: string, conversationId = 'v1') => {
    await add(conversationId, 'Customer', text);
    const result = (await service.generateReplyForCustomer({ customerId: 'c1', conversationId, userMessage: text })) as Row;
    if (result.generated) await add(conversationId, 'Agent', result.reply);
    return result;
  };
  const propose = (args: Row = { date: DATE, time: '10:00' }, conversationId = 'v1', name = 'propose_booking') => {
    next.push([name, args]);
    return say('I want that time', conversationId);
  };
  const book = (row: Row) =>
    prisma.appointment.create({ data: { customerId: 'c1', appointmentType: 'Visit', timezone: null, ...row } });
  return { prisma, automations, calls, next, service, say, add, propose, book };
}

describe('clear yes', () => {
  it('accepts only a plain yes', () => {
    for (const text of ['yes', 'YES!', 'yes please', 'confirm', 'haan ji']) expect(isClearYes(text)).toBe(true);
    for (const text of ['ok', 'no', 'yes but at 11', 'yes?', 'not yes', 'sure']) expect(isClearYes(text)).toBe(false);
  });
});

describe('booking', () => {
  it('saves only after a yes to the shown time, once, without asking the model', async () => {
    const w = world();
    const shown = await w.propose({ date: DATE, time: '10:00', service: 'Checkup' });
    expect(shown.reply).toBe('Please confirm: book Checkup on Monday 2030-03-04 at 10:00 (Asia/Kolkata). Reply YES to confirm.');
    expect(w.prisma.appointment.rows).toHaveLength(0);

    const before = w.calls.length;
    const done = await w.say('yes');
    expect(done.reply).toMatch(/^Done\./);
    expect(w.calls).toHaveLength(before);
    expect(w.prisma.appointment.rows).toMatchObject([
      { contactId: 'k1', phone: '+919876500001', scheduledDate: DATE, scheduledTime: '10:00', timezone: 'Asia/Kolkata', source: 'AI Agent' },
    ]);
    expect(w.automations.handleAppointmentBooked).toHaveBeenCalledTimes(1);

    await w.say('yes');
    expect(w.prisma.appointment.rows).toHaveLength(1);
  });

  it.each(['ok', 'yes but make it 10:30', 'no'])('saves nothing for "%s"', async (text) => {
    const w = world();
    await w.propose();
    await w.say(text);
    await w.say('yes');
    expect(w.prisma.appointment.rows).toHaveLength(0);
  });

  const spoil: Array<[string, (w: ReturnType<typeof world>) => unknown]> = [
    ['something else was sent since', (w) => w.add('v1', 'Agent', 'Would you like our newsletter?')],
    ['it is over 30 minutes old', (w) => (w.prisma.aiActivityLog.rows.at(-1)!.createdAt = new Date(Date.now() - 31 * 60_000))],
    ['it never reached the customer', (w) => (w.prisma.message.rows.at(-1)!.status = 'failed')],
  ];
  it.each(spoil)('ignores a yes when %s', async (_label, change) => {
    const w = world();
    await w.propose();
    await change(w);
    await w.say('yes');
    expect(w.prisma.appointment.rows).toHaveLength(0);
  });

  it.each([
    ['a past date', { date: '2020-03-02', time: '10:00' }],
    ['a closed day', { date: '2030-03-03', time: '10:00' }],
    ['outside working hours', { date: DATE, time: '18:00' }],
    ['between slots', { date: DATE, time: '10:10' }],
    ['a taken slot', { date: DATE, time: '09:30' }],
  ])('does not offer %s', async (_label, args) => {
    const w = world();
    await w.book({ contactId: 'k2', scheduledDate: DATE, scheduledTime: '09:30' });
    await w.propose(args);
    expect(w.prisma.aiActivityLog.rows.filter((r: Row) => r.activityType === 'BookingProposal')).toHaveLength(0);
  });

  it('checks the slot again before saving', async () => {
    const w = world();
    await w.propose();
    await w.book({ contactId: 'k2', scheduledDate: DATE, scheduledTime: '10:00' });
    const result = await w.say('yes');
    expect(result.reply).toMatch(/no longer available/);
    expect(w.prisma.appointment.rows).toHaveLength(1);
    expect(w.automations.handleAppointmentBooked).not.toHaveBeenCalled();
  });

  it('gives one slot to only one of two customers confirming at once', async () => {
    const w = world();
    await w.propose(undefined, 'v1');
    await w.propose(undefined, 'v2');
    const replies = await Promise.all([w.say('yes', 'v1'), w.say('yes', 'v2')]);
    expect(w.prisma.appointment.rows).toHaveLength(1);
    expect(replies.filter((r) => /no longer available/.test(r.reply))).toHaveLength(1);
    expect(w.automations.handleAppointmentBooked).toHaveBeenCalledTimes(1);
  });

  it('books once when the same yes arrives twice together', async () => {
    const w = world();
    await w.propose();
    const replies = await Promise.all([w.say('yes'), w.say('yes')]);
    expect(w.prisma.appointment.rows).toHaveLength(1);
    expect(replies.filter((r) => r.generated === false)).toHaveLength(1);
  });

  it('hands over when the number belongs to two contacts', async () => {
    const w = world();
    w.prisma.contact.rows[1]!.phone = '+919876500001';
    expect(await w.propose()).toMatchObject({ handoverNeeded: true });
    expect(w.prisma.aiActivityLog.rows.filter((r: Row) => r.activityType === 'BookingProposal')).toHaveLength(0);
  });
});

describe('rescheduling', () => {
  const move = { date: DATE, time: '10:30' };

  it('moves their own appointment after a yes and runs the reschedule steps once', async () => {
    const w = world();
    await w.book({ contactId: 'k1', scheduledDate: DATE, scheduledTime: '09:00' });
    const shown = await w.propose(move, 'v1', 'propose_reschedule');
    expect(shown.reply).toContain('from Monday 2030-03-04 at 09:00 to Monday 2030-03-04 at 10:30');
    expect(w.prisma.appointment.rows[0]!.scheduledTime).toBe('09:00');
    await w.say('yes');
    expect(w.prisma.appointment.rows).toMatchObject([{ scheduledTime: '10:30', status: 'Rescheduled' }]);
    expect(w.automations.handleAppointmentRescheduled).toHaveBeenCalledTimes(1);
    expect(w.automations.handleAppointmentBooked).not.toHaveBeenCalled();
  });

  it("never touches another customer's appointment", async () => {
    const w = world();
    await w.book({ contactId: 'k2', scheduledDate: DATE, scheduledTime: '09:00' });
    await w.propose({ ...move, current_date: DATE, current_time: '09:00' }, 'v1', 'propose_reschedule');
    await w.say('yes');
    expect(w.prisma.appointment.rows).toMatchObject([{ scheduledTime: '09:00', status: 'Scheduled' }]);
  });

  it('asks which one when there are two, and leaves a cancelled one alone', async () => {
    const w = world();
    await w.book({ contactId: 'k1', scheduledDate: DATE, scheduledTime: '09:00' });
    await w.book({ contactId: 'k1', scheduledDate: '2030-03-05', scheduledTime: '09:00' });
    await w.propose(move, 'v1', 'propose_reschedule');
    expect(JSON.stringify(w.calls.at(-1)!.messages)).toContain('Ask which appointment');
    await w.propose({ ...move, current_date: '2030-03-05' }, 'v1', 'propose_reschedule');
    w.prisma.appointment.rows[1]!.status = 'Cancelled';
    expect((await w.say('yes')).reply).toMatch(/nothing was changed/);
    expect(w.automations.handleAppointmentRescheduled).not.toHaveBeenCalled();
  });
});

describe('switching off and limits', () => {
  it('does nothing with a yes once the tools are off', async () => {
    const w = world();
    await w.propose();
    w.prisma.aiAgentConfig.rows[0]!.settings = { aiTools: { ...SETTINGS, enabled: false } };
    await w.say('yes');
    expect(w.prisma.appointment.rows).toHaveLength(0);
    expect(w.calls.at(-1)).not.toHaveProperty('tools');
  });

  it('offers no way to cancel, and keeps proposals out of the activity list', async () => {
    const w = world();
    await w.propose();
    const names = w.calls[0]!.tools.map((t: Row) => t.function.name);
    expect(names).toContain('propose_booking');
    expect(names.join()).not.toMatch(/cancel/);
    const logs = await w.service.listLogs({ userId: 'u', role: 'ADMIN', tenantCustomerId: 'c1' });
    expect(logs.map((l) => l.activityType)).not.toContain('BookingProposal');
  });
});
