import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { DEFAULT_QUIET_HOURS } from '../../src/common/utils/quietDefaults';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { saveDateFieldSchema } from '../../src/modules/contacts/contactDateFields';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

type Row = Record<string, any>;
const actor = { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: 'c1' };
const T1 = '11111111-1111-4111-8111-111111111111';
const PHONE = '+919876500001';

const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object') {
      if ('in' in value) return (value.in as unknown[]).includes(row[key]);
      if ('startsWith' in value) return String(row[key]).startsWith(value.startsWith);
      if ('equals' in value) return String(row[key]).toLowerCase() === value.equals.toLowerCase();
      if ('not' in value) return row[key] != null;
      return true;
    }
    return value === null ? row[key] == null : row[key] === value;
  });

const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
const day = (date: string) => new Date(`${date}T00:00:00Z`);

function setup(send: () => Promise<Row> = async () => ({ ok: true })) {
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
  });
  const prisma = {
    automation: table([]),
    automationExecution: table([]),
    paymentInvoice: table([]),
    contactMembership: table([]),
    appointment: table([]),
    contactDateField: table([]),
    conversation: table([]),
    contact: table([
      { id: 'k1', customerId: 'c1', name: 'Asha', phone: PHONE, label: null, consentStatus: 'Opted_In', deletedAt: null },
    ]),
    whatsAppTemplate: table([
      { id: T1, customerId: 'c1', name: 'tpl', body: 'Hi {{1}}, {{2}}', status: 'Approved', category: 'Utility', deletedAt: null },
    ]),
  };
  const sendDirectMessage = vi.fn(async (_message: Row) => send());
  const service = new AutomationsService(
    () => prisma as unknown as PrismaClient,
    { sendDirectMessage } as unknown as WhatsAppDispatchService
  );
  return { prisma, service, sendDirectMessage };
}
type Setup = ReturnType<typeof setup>;

const custom = (key: string, extra: Row = {}, source = 'own', days = [0]) => ({
  kind: 'custom',
  dateField: { source, key },
  reminders: days.map((offsetDays) => ({
    offsetDays,
    templateId: T1,
    variableMappings: { '1': { source: 'name' }, '2': { source: 'date' } },
  })),
  ...extra,
});

const create = (s: Setup, value: Row) =>
  s.service.create(
    { name: 'R', type: 'x', triggerType: 'EVENT_RELATIVE', status: 'Active', conditions: { recipe: value } } as never,
    actor
  ) as Promise<Row>;

async function activate(s: Setup, value: Row, at = ist('2027-03-01', '08:00')) {
  const rule = await create(s, value);
  vi.useFakeTimers({ now: at, toFake: ['Date'] });
  await s.service.update(rule.id, { status: 'Active' } as never, actor);
  vi.useRealTimers();
  return rule;
}

const field = (s: Setup, date: string, label = 'Insurance date') =>
  s.prisma.contactDateField.create({
    data: { customerId: 'c1', contactId: 'k1', label, value: day(date) },
  });

/** Ticks the poller through a date range and returns the dates on which something was sent. */
async function run(s: Setup, from: string, to: string, times = ['09:00', '10:00', '10:05', '15:00', '22:00']) {
  const sentOn: string[] = [];
  for (let d = day(from).getTime(); d <= day(to).getTime(); d += 86_400_000) {
    const date = new Date(d).toISOString().slice(0, 10);
    for (const time of times) {
      const before = s.sendDirectMessage.mock.calls.length;
      await s.service.processDueScheduledJobs(ist(date, time));
      for (let i = before; i < s.sendDirectMessage.mock.calls.length; i += 1) sentOn.push(date);
    }
  }
  return sentOn;
}

afterEach(() => {
  DEFAULT_QUIET_HOURS.enabled = false;
  vi.useRealTimers();
});

describe('custom reminder', () => {
  it('starts as Draft and follows an own date field with offsets, once', async () => {
    const s = setup();
    expect((await create(s, custom('insurance DATE'))).status).toBe('Draft');
    s.prisma.automation.rows.length = 0;
    await activate(s, custom('insurance DATE', {}, 'own', [-2, 0, 1]));
    await field(s, '2027-03-10');
    expect(await run(s, '2027-03-01', '2027-04-30')).toEqual(['2027-03-08', '2027-03-10', '2027-03-11']);
    expect(s.sendDirectMessage.mock.calls[0]![0].body).toBe('Hi Asha, 2027-03-10');
  });

  it('sends nothing for dates before activation', async () => {
    const s = setup();
    await activate(s, custom('Insurance date', {}, 'own', [0, 5]));
    await field(s, '2027-02-27');
    expect(await run(s, '2027-03-01', '2027-03-10')).toEqual([]);
  });

  it('repeats monthly, on the last day of a short month', async () => {
    const s = setup();
    await activate(s, custom('Insurance date', { repeat: 'monthly' }));
    await field(s, '2027-01-31');
    expect(await run(s, '2027-03-01', '2027-05-31', ['10:00'])).toEqual(['2027-03-31', '2027-04-30', '2027-05-31']);
  });

  it('repeats a birth date yearly, 29 February falling on the 28th', async () => {
    const s = setup();
    s.prisma.contact.rows[0]!.dateOfBirth = day('1996-02-29');
    await activate(s, custom('birth_date', { repeat: 'yearly' }, 'builtin'));
    expect(await run(s, '2028-02-27', '2028-03-01', ['10:00'])).toEqual(['2028-02-29']);
    expect(await run(s, '2027-02-28', '2027-02-28', ['10:00'])).toEqual([]);
    expect(await run(s, '2029-02-27', '2029-03-01', ['10:00'])).toEqual(['2029-02-28']);
  });

  it('stops after the end date', async () => {
    const s = setup();
    await activate(s, custom('Insurance date', { repeat: 'monthly', stop: { endDate: '2027-04-30' } }));
    await field(s, '2027-03-05');
    expect(await run(s, '2027-03-01', '2027-07-01', ['10:00'])).toEqual(['2027-03-05', '2027-04-05']);
  });

  it('stops at the send count', async () => {
    const s = setup();
    await activate(s, custom('Insurance date', { repeat: 'monthly', stop: { maxSends: 2 } }));
    await field(s, '2027-03-05');
    expect(await run(s, '2027-03-01', '2027-07-01')).toEqual(['2027-03-05', '2027-04-05']);
  });

  it('stops while the contact carries the stop label', async () => {
    const s = setup();
    await activate(s, custom('Insurance date', { repeat: 'monthly', stop: { label: 'Renewed' } }));
    await field(s, '2027-03-05');
    expect(await run(s, '2027-03-05', '2027-03-05')).toHaveLength(1);
    s.prisma.contact.rows[0]!.label = 'renewed';
    expect(await run(s, '2027-04-05', '2027-04-05')).toEqual([]);
  });

  it('sends only to opted-in contacts', async () => {
    const s = setup();
    await activate(s, custom('Insurance date'));
    await field(s, '2027-03-10');
    s.prisma.contact.rows[0]!.consentStatus = 'Consent_Pending';
    expect(await run(s, '2027-03-10', '2027-03-10')).toEqual([]);
  });

  it('tries at most 3 times, and waits for quiet hours', async () => {
    const s = setup(async () => ({ ok: false }));
    await activate(s, custom('Insurance date', { stop: { maxSends: 1 } }));
    await field(s, '2027-03-10');
    await run(s, '2027-03-10', '2027-03-10', ['10:00', '10:30', '11:05', '12:10', '13:15', '21:30']);
    expect(s.sendDirectMessage).toHaveBeenCalledTimes(3);

    DEFAULT_QUIET_HOURS.enabled = true;
    const q = setup();
    await activate(q, custom('Insurance date', { sendTime: '07:00' }));
    await field(q, '2027-03-10');
    await run(q, '2027-03-10', '2027-03-10', ['07:00', '08:00']);
    expect(q.sendDirectMessage).not.toHaveBeenCalled();
    await run(q, '2027-03-10', '2027-03-10', ['09:00']);
    expect(q.sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('skips unclear, cancelled or paid records', async () => {
    const appt = setup();
    await activate(appt, custom('appointment_date', {}, 'builtin'));
    const booking = { customerId: 'c1', contactId: 'k1', phone: PHONE };
    await appt.prisma.appointment.create({ data: { ...booking, scheduledDate: '10/03/2027', status: 'Confirmed' } });
    await appt.prisma.appointment.create({ data: { ...booking, scheduledDate: '2027-03-10', status: 'Cancelled' } });
    expect(await run(appt, '2027-03-10', '2027-03-10')).toEqual([]);

    const bill = setup();
    await activate(bill, custom('invoice_due', {}, 'builtin'));
    await bill.prisma.paymentInvoice.create({
      data: { ...booking, dueDate: day('2027-03-10'), status: 'Paid', outstandingAmount: 0 },
    });
    expect(await run(bill, '2027-03-10', '2027-03-10')).toEqual([]);

    const own = setup();
    await activate(own, custom('Insurance date'));
    await own.prisma.contactDateField.create({
      data: { customerId: 'c1', contactId: 'k1', label: 'Insurance date', value: new Date('2027-03-10T11:20:00Z') },
    });
    expect(await run(own, '2027-03-10', '2027-03-10')).toEqual([]);
  });

  it('never sends a same-day appointment reminder late', async () => {
    const s = setup();
    await activate(s, custom('appointment_date', {}, 'builtin'));
    const booking = { customerId: 'c1', contactId: 'k1', phone: PHONE, status: 'Confirmed' };
    await s.prisma.appointment.create({ data: { ...booking, scheduledDate: '2027-03-10', scheduledTime: '10:30' } });
    await s.prisma.appointment.create({ data: { ...booking, scheduledDate: '2027-03-11', scheduledTime: '16:00' } });
    expect(await run(s, '2027-03-10', '2027-03-11', ['10:00'])).toEqual(['2027-03-11']);
  });

  it('refuses a repeat on one-off dates and unknown built-in fields', async () => {
    const s = setup();
    await expect(create(s, custom('invoice_due', { repeat: 'monthly' }, 'builtin'))).rejects.toThrow(/one-off/);
    await expect(create(s, custom('shoe_size', {}, 'builtin'))).rejects.toThrow(/Unknown/);
  });

  it('cannot share a date with another Active recipe or old rule', async () => {
    const s = setup();
    await activate(s, custom('birth_date', { repeat: 'yearly' }, 'builtin'));
    const birthday = await create(s, {
      kind: 'birthday',
      templateId: T1,
      variableMappings: { '1': { source: 'name' }, '2': { source: 'name' } },
    });
    await expect(s.service.update(birthday.id, { status: 'Active' } as never, actor)).rejects.toThrow(/R/);

    const old = setup();
    await old.prisma.automation.create({
      data: { customerId: 'c1', name: 'Old dues', type: 'payment_reminder', status: 'Active', conditions: {} },
    });
    const rule = await create(old, custom('invoice_due', {}, 'builtin'));
    await expect(old.service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow(/Old dues/);
  });

  it('accepts only real calendar dates for own fields', () => {
    expect(saveDateFieldSchema.safeParse({ label: 'Visa', date: '2027-02-28' }).success).toBe(true);
    expect(saveDateFieldSchema.safeParse({ label: 'Visa', date: '2027-02-30' }).success).toBe(false);
    expect(saveDateFieldSchema.safeParse({ label: ' ', date: '2027-02-28' }).success).toBe(false);
  });
});
