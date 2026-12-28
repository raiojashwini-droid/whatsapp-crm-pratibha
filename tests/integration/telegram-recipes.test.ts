import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import type { TelegramDispatchService } from '../../src/modules/campaigns/telegramDispatch.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

type Row = Record<string, any>;
const actor = { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: 'c1' };
const PHONE = '+919876500001';

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return (value as Row[]).some((w) => matches(row, w));
    if (value && typeof value === 'object') {
      if ('in' in value) return (value.in as unknown[]).includes(row[key]);
      if ('startsWith' in value) return String(row[key]).startsWith(value.startsWith);
      if ('gte' in value) return row[key] >= value.gte && row[key] < value.lt;
      if ('not' in value) return value.not === null ? row[key] != null : row[key] !== value.not;
      return true;
    }
    return value === null ? row[key] == null : row[key] === value;
  });

const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
const day = (date: string) => new Date(`${date}T00:00:00Z`);

function setup() {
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
    whatsAppTemplate: table([]),
    contact: table([
      { id: 'k1', customerId: 'c1', name: 'Asha', phone: PHONE, channel: 'WhatsApp', telegramChatId: '555', consentStatus: 'Consent_Pending', dateOfBirth: day('1990-03-10'), deletedAt: null },
    ]),
    conversation: table([
      { id: 'v1', customerId: 'c1', channel: 'Telegram', externalContactId: '555', optedOut: false },
    ]),
  };
  const send = vi.fn(async (_m: Row) => ({ ok: true as const }));
  const whatsapp = vi.fn(async (_m: Row) => ({ ok: true }));
  const service = new AutomationsService(
    () => prisma as unknown as PrismaClient,
    { sendDirectMessage: whatsapp } as unknown as WhatsAppDispatchService,
    { telegram: { sendAutomationMessage: send } as unknown as TelegramDispatchService }
  );
  return { prisma, service, send, whatsapp };
}
type Setup = ReturnType<typeof setup>;

async function activate(s: Setup, recipe: Row) {
  const rule = (await s.service.create(
    { name: 'R', type: 'x', triggerType: 'EVENT_RELATIVE', status: 'Draft', conditions: { recipe } } as never,
    actor
  )) as Row;
  vi.useFakeTimers({ now: ist('2027-03-01', '08:00'), toFake: ['Date'] });
  await s.service.update(rule.id, { status: 'Active' } as never, actor);
  vi.useRealTimers();
}
const tick = async (s: Setup, date: string, ...times: string[]) => {
  for (const time of times) await s.service.processDueScheduledJobs(ist(date, time));
};
const birthday = { kind: 'birthday', channel: 'Telegram', telegramText: 'Happy birthday {{name}}' };
const fee = {
  kind: 'fee',
  channel: 'Telegram',
  reminders: [{ offsetDays: 0, telegramText: '{{name}}, {{amount}} is due' }],
};
const invoice = (s: Setup) =>
  s.prisma.paymentInvoice.create({
    data: { customerId: 'c1', contactId: 'k1', invoiceNumber: 'INV-1', clientName: 'Asha', phone: PHONE, totalAmount: 1000, paidAmount: 400, outstandingAmount: 600, currency: 'INR', dueDate: day('2027-03-10'), status: 'Partially_Paid' },
  });

afterEach(() => vi.useRealTimers());

describe('recipes on Telegram', () => {
  it('sends a birthday wish once without WhatsApp opt-in', async () => {
    const s = setup();
    await activate(s, birthday);
    await tick(s, '2027-03-10', '09:00', '09:01', '12:00');
    expect(s.send.mock.calls.map((c) => c[0])).toEqual([
      { customerId: 'c1', chatId: '555', text: 'Happy birthday Asha' },
    ]);
    expect(s.whatsapp).not.toHaveBeenCalled();
  });

  it('sends a fee reminder with the unpaid balance', async () => {
    const s = setup();
    await activate(s, fee);
    await invoice(s);
    await tick(s, '2027-03-10', '10:00', '10:05');
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send.mock.calls[0]![0].text).toBe('Asha, INR 600.00 is due');
  });

  it('respects /stop', async () => {
    const s = setup();
    await activate(s, fee);
    await invoice(s);
    s.prisma.conversation.rows[0]!.optedOut = true;
    await tick(s, '2027-03-10', '10:00');
    expect(s.send).not.toHaveBeenCalled();
  });

  it('needs a message with known placeholders to be switched on', async () => {
    await expect(activate(setup(), { ...birthday, telegramText: '' })).rejects.toThrow(/Telegram message/);
    await expect(activate(setup(), { ...birthday, telegramText: '{{amount}}' })).rejects.toThrow(/only use/);
  });

  it('sends an old Telegram birthday rule to a linked contact once, and a WhatsApp one not at all', async () => {
    const s = setup();
    const data = { customerId: 'c1', type: 'birthday', status: 'Active' };
    await s.prisma.automation.create({
      data: { ...data, name: 'TG', conditions: { channel: 'Telegram', telegramText: 'Hi {{name}}' } },
    });
    await s.prisma.automation.create({ data: { ...data, name: 'WA', conditions: {} } });
    await tick(s, '2027-03-10', '10:00', '10:01');
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.whatsapp).not.toHaveBeenCalled();
  });
});
