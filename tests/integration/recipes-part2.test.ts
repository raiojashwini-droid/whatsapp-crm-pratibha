import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { DEFAULT_QUIET_HOURS } from '../../src/common/utils/quietDefaults';
import { AutomationsService } from '../../src/modules/automations/automations.service';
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
      if ('gte' in value) return row[key] >= value.gte && row[key] < value.lt;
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
    conversation: table([]),
    contact: table([
      { id: 'k1', customerId: 'c1', name: 'Asha', phone: PHONE, consentStatus: 'Opted_In', deletedAt: null },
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

const recipe = (kind: 'fee' | 'renewal', days: number[]) => ({
  kind,
  reminders: days.map((offsetDays) => ({
    offsetDays,
    templateId: T1,
    variableMappings: {
      '1': { source: 'name' },
      '2': { source: kind === 'fee' ? 'amount' : 'expiryDate' },
    },
  })),
});
const FEE = recipe('fee', [-7, -1, 0, 3, 7]);
const RENEWAL = recipe('renewal', [-30, -15, -7, -1]);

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
}

const invoice = (s: Setup, data: Row = {}) =>
  s.prisma.paymentInvoice.create({
    data: {
      customerId: 'c1',
      contactId: 'k1',
      invoiceNumber: 'INV-1',
      clientName: 'Asha',
      phone: PHONE,
      totalAmount: 1000,
      paidAmount: 0,
      outstandingAmount: 1000,
      currency: 'INR',
      dueDate: day('2027-03-20'),
      status: 'Pending',
      ...data,
    },
  });
const plan = (s: Setup, data: Row = {}) =>
  s.prisma.contactMembership.create({
    data: { customerId: 'c1', contactId: 'k1', planName: 'Gold', status: 'ACTIVE', expiryDate: day('2027-04-20'), ...data },
  });

/** Ticks the poller through a date range and returns the dates on which something was sent. */
async function run(s: Setup, from: string, to: string, times = ['09:00', '10:00', '10:05', '15:00', '22:00']) {
  const sentOn: string[] = [];
  for (let d = day(from).getTime(); d <= day(to).getTime(); d += 86_400_000) {
    const date = new Date(d).toISOString().slice(0, 10);
    for (const time of times) {
      const before = s.sendDirectMessage.mock.calls.length;
      await s.service.processDueScheduledJobs(ist(date, time));
      for (let i = before; i < s.sendDirectMessage.mock.calls.length; i += 1) sentOn.push(date.slice(5));
    }
  }
  return sentOn;
}
const reasons = (s: Setup) =>
  s.prisma.automationExecution.rows.filter((r) => r.status === 'Skipped').map((r) => r.reason as string);

afterEach(() => {
  DEFAULT_QUIET_HOURS.enabled = false;
  vi.useRealTimers();
});

describe('fee due recipe', () => {
  it('sends on -7, -1, 0, +3 and +7 days, once each', async () => {
    const s = setup();
    await activate(s, FEE);
    await invoice(s);
    expect(await run(s, '2027-03-05', '2027-04-05')).toEqual(['03-13', '03-19', '03-20', '03-23', '03-27']);
  });

  it('starts as Draft and needs an approved template with listed values', async () => {
    const s = setup();
    const rule = await create(s, { kind: 'fee' });
    expect(rule.status).toBe('Draft');
    expect(rule.conditions.recipe.reminders.map((r: Row) => r.offsetDays)).toEqual([-7, -1, 0, 3, 7]);
    await expect(s.service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow(/approved template/);
    const wrong = await create(s, {
      kind: 'fee',
      reminders: [{ offsetDays: 0, templateId: T1, variableMappings: { '1': { source: 'name' }, '2': { source: 'phone' } } }],
    });
    await expect(s.service.update(wrong.id, { status: 'Active' } as never, actor)).rejects.toThrow(/from the list/);
  });

  it('does not send twice when the timer runs twice at the same moment', async () => {
    const s = setup();
    await activate(s, FEE);
    await invoice(s);
    const at = ist('2027-03-20', '10:00');
    await s.service.processDueScheduledJobs(at);
    await s.service.processDueScheduledJobs(at);
    await Promise.all([s.service.processDueScheduledJobs(at), s.service.processDueScheduledJobs(at)]);
    expect(s.sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('sends nothing, follow-ups included, for a due date before activation', async () => {
    const s = setup();
    await activate(s, FEE, ist('2027-03-21', '08:00'));
    await invoice(s);
    expect(await run(s, '2027-03-21', '2027-04-05')).toEqual([]);
    expect(reasons(s)).toEqual([]);
  });

  it('shows only the current balance of a part-paid invoice', async () => {
    const s = setup();
    await activate(s, FEE);
    await invoice(s, { status: 'Partially_Paid', paidAmount: 400, outstandingAmount: 600 });
    await run(s, '2027-03-20', '2027-03-20');
    const sent = s.sendDirectMessage.mock.calls[0]![0];
    expect(sent.body).toBe('Hi Asha, INR 600.00');
    expect(sent.body).not.toContain('1000');
  });

  it.each([
    ['paid', { status: 'Paid', paidAmount: 1000, outstandingAmount: 0 }, /paid/],
    ['part-paid with no amount', { status: 'Partially_Paid' }, /unknown/],
    ['amounts that disagree', { outstandingAmount: 400 }, /add up/],
    ['no amount', { outstandingAmount: null }, /missing/],
    ['a date with a time', { dueDate: new Date('2027-03-20T11:42:07Z') }, /unclear/],
    ['no currency', { currency: '' }, /currency/],
    ['another phone number', { phone: '+919999999999' }, /differs/],
    ['no contact', { contactId: 'gone' }, /no active contact/],
  ])('skips and logs an invoice with %s', async (_label, data, reason) => {
    const s = setup();
    await activate(s, FEE);
    await invoice(s, data);
    expect(await run(s, '2027-03-20', '2027-03-20')).toEqual([]);
    expect(reasons(s)).toHaveLength(1);
    expect(reasons(s)[0]).toMatch(reason);
  });

  it('skips a deleted or opted-out contact', async () => {
    for (const change of [{ deletedAt: new Date() }, { consentStatus: 'Opted_Out' }]) {
      const s = setup();
      await activate(s, FEE);
      await invoice(s);
      Object.assign(s.prisma.contact.rows[0]!, change);
      expect(await run(s, '2027-03-20', '2027-03-20')).toEqual([]);
    }
  });

  it('reads the invoice again before a retry, and stops once it is paid', async () => {
    const s = setup(async () => ({ ok: false }));
    await activate(s, FEE);
    const row = await invoice(s);
    await run(s, '2027-03-20', '2027-03-20', ['10:00']);
    Object.assign(row, { status: 'Paid', paidAmount: 1000, outstandingAmount: 0 });
    await run(s, '2027-03-20', '2027-03-20', ['11:05', '12:10']);
    expect(s.sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('catches a payment that lands between the scan and the send', async () => {
    const s = setup();
    await activate(s, FEE);
    await invoice(s);
    const read = s.prisma.paymentInvoice.findFirst;
    let reads = 0;
    s.prisma.paymentInvoice.findFirst = async (args: { where: Row }) => {
      const row = await read(args);
      reads += 1;
      return reads === 1 ? row : { ...row!, status: 'Paid' };
    };
    await run(s, '2027-03-20', '2027-03-20', ['10:00']);
    expect(s.sendDirectMessage).not.toHaveBeenCalled();
    expect(reasons(s)[0]).toMatch(/paid/);
  });

  it('tries at most 3 times, an hour apart, and not after 9 PM', async () => {
    const s = setup(async () => ({ ok: false }));
    await activate(s, FEE);
    await invoice(s);
    await run(s, '2027-03-20', '2027-03-20', ['10:00', '10:30', '11:05', '12:10', '13:15', '21:30']);
    expect(s.sendDirectMessage).toHaveBeenCalledTimes(3);
  });

  it('sends one message a day per contact with several invoices', async () => {
    const s = setup();
    await activate(s, FEE);
    await invoice(s);
    await invoice(s, { invoiceNumber: 'INV-2' });
    await invoice(s, { invoiceNumber: 'INV-3', dueDate: day('2027-03-27') });
    expect(await run(s, '2027-03-20', '2027-03-20')).toEqual(['03-20']);
    expect(reasons(s).filter((r) => /one message a day/.test(r))).toHaveLength(2);
  });

  it('waits for quiet hours to end', async () => {
    DEFAULT_QUIET_HOURS.enabled = true;
    const s = setup();
    await activate(s, { ...FEE, sendTime: '07:00' });
    await invoice(s);
    await run(s, '2027-03-20', '2027-03-20', ['07:00', '08:00']);
    expect(s.sendDirectMessage).not.toHaveBeenCalled();
    await run(s, '2027-03-20', '2027-03-20', ['09:00']);
    expect(s.sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('is blocked by an old payment rule, and steps aside for one switched on later', async () => {
    const s = setup();
    const old = { customerId: 'c1', name: 'Old dues', type: 'payment_reminder', status: 'Active', conditions: {} };
    await s.prisma.automation.create({ data: { ...old } });
    const rule = await create(s, FEE);
    await expect(s.service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow(/Old dues/);

    s.prisma.automation.rows.length = 0;
    await activate(s, FEE);
    await s.prisma.automation.create({ data: { ...old } });
    await invoice(s);
    expect(await run(s, '2027-03-20', '2027-03-20')).toEqual([]);
  });
});

describe('renewal recipe', () => {
  it('sends 30, 15, 7 and 1 days before expiry, once each', async () => {
    const s = setup();
    await activate(s, RENEWAL);
    await plan(s);
    expect(await run(s, '2027-03-15', '2027-04-25')).toEqual(['03-21', '04-05', '04-13', '04-19']);
  });

  it('stops when the expiry date moves or a newer plan exists', async () => {
    const s = setup();
    await activate(s, RENEWAL);
    const row = await plan(s);
    await run(s, '2027-03-21', '2027-03-21');
    row.expiryDate = day('2028-04-20');
    expect(await run(s, '2027-03-22', '2027-04-25')).toEqual([]);

    const again = setup();
    await activate(again, RENEWAL);
    await plan(again);
    await plan(again, { expiryDate: day('2028-04-20') });
    expect(await run(again, '2027-04-13', '2027-04-13')).toEqual([]);
    expect(reasons(again)[0]).toMatch(/renewed/);
  });

  it.each([
    ['cancelled', { status: 'CANCELLED' }],
    ['pending', { status: 'PENDING' }],
    ['expired', { status: 'EXPIRED' }],
    ['unnamed', { planName: ' ' }],
  ])('skips a %s plan', async (_label, data) => {
    const s = setup();
    await activate(s, RENEWAL);
    await plan(s, data);
    expect(await run(s, '2027-04-13', '2027-04-13')).toEqual([]);
  });

  it('sends nothing for a plan that expired before activation', async () => {
    const s = setup();
    await activate(s, RENEWAL, ist('2027-04-21', '08:00'));
    await plan(s);
    expect(await run(s, '2027-04-21', '2027-04-30')).toEqual([]);
  });

  it('is blocked while an old renewal rule is Active', async () => {
    const s = setup();
    await s.prisma.automation.create({
      data: { customerId: 'c1', name: 'Policy', type: 'renewal', status: 'Active', conditions: {} },
    });
    const rule = await create(s, RENEWAL);
    await expect(s.service.update(rule.id, { status: 'Active' } as never, actor)).rejects.toThrow(/Policy/);
  });
});
