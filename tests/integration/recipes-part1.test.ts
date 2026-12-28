import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { DEFAULT_QUIET_HOURS } from '../../src/common/utils/quietDefaults';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { isBirthdayOn } from '../../src/modules/automations/recipes';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

type Row = Record<string, any>;
const actor = { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: 'c1' };
const T1 = '11111111-1111-4111-8111-111111111111';

const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object') {
      if ('in' in value) return (value.in as unknown[]).includes(row[key]);
      if ('startsWith' in value) return String(row[key]).startsWith(value.startsWith);
      return true;
    }
    return value === null ? row[key] == null : row[key] === value;
  });

/** IST wall-clock time on a date. */
const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);

function setup(options: { send?: () => Promise<Row>; consent?: string } = {}) {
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
      const found = rows.filter((r) => matches(r, where));
      found.forEach((r) => Object.assign(r, data));
      return { count: found.length };
    },
  });
  const contact = {
    id: 'k1',
    customerId: 'c1',
    name: 'Asha',
    phone: '+919876500001',
    dateOfBirth: new Date('1990-03-10T00:00:00Z'),
    consentStatus: options.consent ?? 'Opted_In',
    deletedAt: null,
  };
  const prisma = {
    automation: table([]),
    automationExecution: table([]),
    appointment: table([]),
    contact: table([contact]),
    conversation: table([]),
    whatsAppTemplate: table([
      { id: T1, customerId: 'c1', name: 'tpl', body: 'Hi {{1}}', status: 'Approved', category: 'Utility', deletedAt: null },
    ]),
  };
  const sendDirectMessage = vi.fn(options.send ?? (async () => ({ ok: true })));
  const service = new AutomationsService(
    () => prisma as unknown as PrismaClient,
    { sendDirectMessage } as unknown as WhatsAppDispatchService
  );
  return { prisma, service, sendDirectMessage, contact };
}
type Setup = ReturnType<typeof setup>;

const message = { templateId: T1, variableMappings: { '1': { source: 'name' } } };
const create = (s: Setup, recipe: Row, status = 'Active') =>
  s.service.create(
    { name: 'R', type: 'x', triggerType: 'EVENT_RELATIVE', status, conditions: { recipe } } as never,
    actor
  );

/** Creates a recipe and switches it on as if at the given time. */
async function activate(s: Setup, recipe: Row, at: Date) {
  const rule = (await create(s, recipe)) as Row;
  vi.useFakeTimers({ now: at, toFake: ['Date'] });
  await s.service.update(rule.id, { status: 'Active' } as never, actor);
  vi.useRealTimers();
  return rule.id as string;
}
const birthday = { kind: 'birthday', ...message };
const appointmentRecipe = {
  kind: 'appointment',
  confirmation: { enabled: true, ...message },
  early: { enabled: true, hoursBefore: 24, ...message },
  late: { enabled: true, hoursBefore: 2, ...message },
};
const book = (s: Setup, date: string, time: string, createdAt: Date) =>
  s.prisma.appointment.create({
    data: {
      customerId: 'c1',
      customerName: 'Asha',
      phone: '+919876500001',
      appointmentType: 'Visit',
      scheduledDate: date,
      scheduledTime: time,
      timezone: 'Asia/Kolkata',
      status: 'Scheduled',
      createdAt,
    },
  });

/** Ticks the poller every `step` minutes and returns the IST times at which something was sent. */
async function run(s: Setup, from: Date, to: Date, step = 5) {
  const sentAt: string[] = [];
  for (let t = from.getTime(); t <= to.getTime(); t += step * 60_000) {
    const before = s.sendDirectMessage.mock.calls.length;
    await s.service.processDueScheduledJobs(new Date(t));
    for (let i = before; i < s.sendDirectMessage.mock.calls.length; i += 1) {
      sentAt.push(new Date(t + 330 * 60_000).toISOString().slice(5, 16).replace('T', ' '));
    }
  }
  return sentAt;
}

afterEach(() => {
  DEFAULT_QUIET_HOURS.enabled = false;
  vi.useRealTimers();
});

describe('recipe activation', () => {
  it('creates recipes as Draft and sends nothing until switched on', async () => {
    const s = setup();
    const rule = (await create(s, birthday)) as Row;
    expect(rule).toMatchObject({ status: 'Draft', type: 'recipe_birthday' });
    expect(await run(s, ist('2027-03-10', '09:00'), ist('2027-03-10', '10:00'))).toEqual([]);
  });

  it('is blocked while an old rule for the same event is Active', async () => {
    const s = setup();
    await s.prisma.automation.create({
      data: { customerId: 'c1', name: 'Old wish', type: 'birthday', status: 'Active', conditions: {} },
    });
    const rule = (await create(s, birthday)) as Row;
    await expect(s.service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow(/Old wish/);
  });

  it('needs an approved template with every variable filled', async () => {
    const s = setup();
    const rule = (await create(s, { kind: 'birthday', templateId: T1 })) as Row;
    await expect(s.service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow(/variable/);
    s.prisma.whatsAppTemplate.rows[0]!.status = 'Pending';
    await expect(s.service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow(/approved/);
  });

  it('ignores an activation time sent by the client and refuses a plain-rule overwrite', async () => {
    const s = setup();
    const rule = (await create(s, { ...birthday, effectiveFrom: '2000-01-01T00:00:00Z' })) as Row;
    expect(rule.conditions.recipe.effectiveFrom).toBeUndefined();
    await expect(
      s.service.update(rule.id, { conditions: { eventType: 'birthday' } } as never, actor)
    ).rejects.toThrow(/recipe/);
  });
});

describe('birthday recipe', () => {
  it('sends once at 9:00 in the workspace time zone', async () => {
    const s = setup();
    await activate(s, birthday, ist('2027-03-09', '12:00'));
    expect(await run(s, ist('2027-03-10', '00:00'), ist('2027-03-10', '23:55'))).toEqual(['03-10 09:00']);
  });

  it('sends nothing that was due before activation', async () => {
    const s = setup();
    await activate(s, birthday, ist('2027-03-10', '11:00'));
    expect(await run(s, ist('2027-03-10', '11:00'), ist('2027-03-10', '23:55'))).toEqual([]);
  });

  it('gives up at 9 PM and never wishes the next day', async () => {
    const s = setup({ send: async () => ({ ok: false }) });
    await activate(s, birthday, ist('2027-03-09', '12:00'));
    expect(await run(s, ist('2027-03-10', '19:30'), ist('2027-03-11', '12:00'))).toEqual([
      '03-10 19:30',
      '03-10 20:30',
    ]);
  });

  it('stops on opt-out', async () => {
    const s = setup({ consent: 'Opted_Out' });
    await activate(s, birthday, ist('2027-03-09', '12:00'));
    expect(await run(s, ist('2027-03-10', '09:00'), ist('2027-03-10', '10:00'))).toEqual([]);
  });

  it('celebrates 29 February on 28 February in common years only', () => {
    const dob = new Date('2000-02-29T00:00:00Z');
    expect(isBirthdayOn(dob, { year: 2027, month: 2, day: 28 })).toBe(true);
    expect(isBirthdayOn(dob, { year: 2028, month: 2, day: 28 })).toBe(false);
    expect(isBirthdayOn(dob, { year: 2028, month: 2, day: 29 })).toBe(true);
    expect(isBirthdayOn(dob, { year: 2027, month: 3, day: 1 })).toBe(false);
  });
});

describe('appointment recipe', () => {
  it('confirms on booking, then reminds 24h and 2h before', async () => {
    const s = setup();
    await activate(s, appointmentRecipe, ist('2027-03-01', '12:00'));
    await book(s, '2027-03-10', '15:00', ist('2027-03-08', '10:00'));
    expect(await run(s, ist('2027-03-08', '10:00'), ist('2027-03-10', '16:00'))).toEqual([
      '03-08 10:00',
      '03-09 15:00',
      '03-10 13:00',
    ]);
  });

  it('stops when cancelled and resets when rescheduled', async () => {
    const s = setup();
    await activate(s, appointmentRecipe, ist('2027-03-01', '12:00'));
    const appt = await book(s, '2027-03-10', '15:00', ist('2027-03-08', '10:00'));
    await run(s, ist('2027-03-08', '10:00'), ist('2027-03-09', '16:00'));
    appt.scheduledDate = '2027-03-12';
    expect(await run(s, ist('2027-03-09', '16:05'), ist('2027-03-11', '16:00'))).toEqual(['03-11 15:00']);
    appt.status = 'Cancelled';
    expect(await run(s, ist('2027-03-11', '16:05'), ist('2027-03-12', '16:00'))).toEqual([]);
  });

  it('sends nothing that was due before activation, including the confirmation', async () => {
    const s = setup();
    await activate(s, appointmentRecipe, ist('2027-03-10', '12:00'));
    await book(s, '2027-03-10', '15:00', ist('2027-03-08', '10:00'));
    expect(await run(s, ist('2027-03-10', '12:00'), ist('2027-03-10', '16:00'))).toEqual(['03-10 13:00']);
  });

  it('retries the 2h reminder every 15 minutes and never within an hour of the appointment', async () => {
    const s = setup({ send: async () => ({ ok: false }) });
    await activate(s, { ...appointmentRecipe, confirmation: { enabled: false }, early: { enabled: false } }, ist('2027-03-01', '12:00'));
    await book(s, '2027-03-10', '15:00', ist('2027-03-08', '10:00'));
    expect(await run(s, ist('2027-03-10', '13:45'), ist('2027-03-10', '15:30'))).toEqual(['03-10 13:45', '03-10 14:00']);
  });

  it('moves a reminder that falls in quiet hours to before they start', async () => {
    DEFAULT_QUIET_HOURS.enabled = true;
    const s = setup();
    await activate(s, { ...appointmentRecipe, confirmation: { enabled: false }, early: { enabled: false } }, ist('2027-03-01', '12:00'));
    await book(s, '2027-03-10', '09:30', ist('2027-03-08', '10:00'));
    expect(await run(s, ist('2027-03-09', '18:00'), ist('2027-03-10', '10:00'))).toEqual(['03-09 20:50']);
  });

  it('steps aside if an old rule is switched on later', async () => {
    const s = setup();
    await activate(s, appointmentRecipe, ist('2027-03-01', '12:00'));
    await s.prisma.automation.create({
      data: { customerId: 'c1', name: 'Old', type: 'appointment_confirmation', status: 'Active', conditions: {} },
    });
    await book(s, '2027-03-10', '15:00', ist('2027-03-08', '10:00'));
    expect(await run(s, ist('2027-03-08', '10:00'), ist('2027-03-08', '11:00'))).toEqual([]);
  });
});

describe('existing appointment reminder retries', () => {
  it.each([
    ['appointment.day_reminder', '13:00', ['03-10 13:00', '03-10 13:15', '03-10 13:30']],
    ['appointment.day_reminder', '13:50', ['03-10 13:50']],
    ['appointment.reminder', '02:30', ['03-10 02:30']],
  ])('keeps %s retries in time (first at %s)', async (eventType, first, expected) => {
    const s = setup({
      send: async () => {
        throw new Error('boom');
      },
    });
    const appt = await book(s, '2027-03-10', '15:00', ist('2027-03-08', '10:00'));
    const job = {
      id: 'j1',
      customerId: 'c1',
      automationId: 'old',
      appointmentId: appt.id,
      eventType,
      recipientName: 'Asha',
      recipientPhone: '+919876500001',
      status: 'Pending',
      scheduledFor: ist('2027-03-10', first),
      payload: {},
    };
    await s.prisma.automation.create({
      data: { id: 'old', customerId: 'c1', name: 'Old', type: 'appointment_reminder', status: 'Active', template: null },
    });
    const due = (where: Row) => where.scheduledFor?.lte as Date | undefined;
    Object.assign(s.prisma, {
      scheduledAutomationJob: {
        findMany: async ({ where }: { where: Row }) =>
          !where.eventType && job.status === 'Pending' && job.scheduledFor <= due(where)! ? [job] : [],
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          if (!matches(job, where)) return { count: 0 };
          Object.assign(job, data);
          return { count: 1 };
        },
        update: async ({ data }: { data: Row }) => Object.assign(job, data),
      },
    });

    expect(await run(s, ist('2027-03-10', first), ist('2027-03-10', '15:30'))).toEqual(expected);
    expect(job.status).toBe('Failed');
  });
});
