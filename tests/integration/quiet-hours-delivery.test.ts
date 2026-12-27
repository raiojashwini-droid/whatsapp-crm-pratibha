/**
 * Messages held by quiet hours must go out after the window ends: none lost, stuck or sent twice.
 * In-memory Prisma stand-in; no database, queue or real message is used.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { DEFAULT_QUIET_HOURS } from '../../src/common/utils/quietDefaults';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { CampaignsService } from '../../src/modules/campaigns/campaigns.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

type Row = Record<string, any>;

const NIGHT = new Date('2026-12-27T23:00:00+05:30');
const EARLY = new Date('2026-12-28T08:59:00+05:30');
const MORNING = new Date('2026-12-28T09:05:00+05:30');
const WINDOW_END = new Date('2026-12-28T09:00:00+05:30');
const CUSTOMER = 'cust-1';
const PHONE = '+919876500001';

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key] ?? null;
    if (expected === undefined) return true;
    if (expected === null || typeof expected !== 'object') return actual === expected;
    if (expected instanceof Date) return actual?.getTime() === expected.getTime();
    if ('in' in expected) return expected.in.includes(actual);
    if ('not' in expected) return actual !== expected.not;
    if ('gt' in expected && !(actual !== null && actual > expected.gt)) return false;
    if ('lte' in expected) return actual !== null && actual <= expected.lte;
    if ('lt' in expected) return actual !== null && actual < expected.lt;
    return true; // other operators are not relevant to these tests
  });
}

function table(rows: Row[] = []) {
  let seq = 0;
  return {
    rows,
    findFirst: async (args: Row = {}) => {
      const row = rows.find((r) => matches(r, args.where));
      return row ? { ...row } : null;
    },
    findUnique: async (args: Row) => {
      const row = rows.find((r) => matches(r, args.where));
      return row ? { ...row } : null;
    },
    findMany: async (args: Row = {}) => rows.filter((r) => matches(r, args.where)).map((r) => ({ ...r })),
    count: async (args: Row = {}) => rows.filter((r) => matches(r, args.where)).length,
    create: async ({ data }: Row) => {
      const row = { id: `row-${(seq += 1)}-${rows.length}`, updatedAt: new Date(), deletedAt: null, ...data };
      rows.push(row);
      return { ...row };
    },
    update: async ({ where, data }: Row) => {
      const row = rows.find((r) => r.id === where.id)!;
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    },
    updateMany: async ({ where, data }: Row) => {
      const hits = rows.filter((r) => matches(r, where));
      hits.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
      return { count: hits.length };
    },
  };
}

function buildDb() {
  const rule = (id: string) => ({
    id,
    customerId: CUSTOMER,
    name: id,
    type: 'lead.created',
    status: 'Active',
    conditions: { eventType: 'lead.created' },
    quietHours: null,
    templateId: null,
    deletedAt: null,
  });
  const db = {
    customer: table([{ id: CUSTOMER, brandingConfig: null, deletedAt: null }]),
    contact: table([
      { id: 'c1', customerId: CUSTOMER, phone: PHONE, name: 'Asha', consentStatus: 'Opted_In', deletedAt: null },
    ]),
    lead: table(),
    conversation: table(),
    automation: table([rule('rule-a'), rule('rule-b')]),
    automationExecution: table(),
    scheduledAutomationJob: table(),
    whatsAppTemplate: table(),
    campaign: table(),
    campaignRecipient: table(),
    audienceContact: table(),
    appointment: table(),
  };
  return db;
}

describe('Quiet hours delivery', () => {
  let db: ReturnType<typeof buildDb>;
  let send: ReturnType<typeof vi.fn>;
  let automations: AutomationsService;
  let campaigns: CampaignsService;

  const prisma = () => db as unknown as PrismaClient;

  beforeAll(() => {
    DEFAULT_QUIET_HOURS.enabled = true;
  });
  afterAll(() => {
    DEFAULT_QUIET_HOURS.enabled = false;
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NIGHT);
    db = buildDb();
    send = vi.fn().mockResolvedValue({ ok: true, externalMessageId: 'wamid.test' });
    const dispatch = { sendDirectMessage: send } as unknown as WhatsAppDispatchService;
    automations = new AutomationsService(prisma, dispatch);
    campaigns = new CampaignsService(prisma, dispatch);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const leadEvent = () =>
    automations.fireEventTrigger({
      customerId: CUSTOMER,
      eventType: 'lead.created',
      recipientName: 'Asha',
      recipientPhone: PHONE,
      duplicateKey: 'lead.created:lead-1',
      variables: { name: 'Asha' },
    });

  const addCampaign = (status: string, scheduledFor: Date | null) => {
    db.campaign.rows.push({
      id: 'camp-1',
      customerId: CUSTOMER,
      name: 'Offer',
      channel: 'WhatsApp',
      status,
      scheduledFor,
      timezone: null,
      template: null,
      totalRecipients: 1,
      stats: {},
      deletedAt: null,
    });
    db.campaignRecipient.rows.push({
      id: 'r1',
      campaignId: 'camp-1',
      customerId: CUSTOMER,
      name: 'Asha',
      phone: PHONE,
      status: 'Pending',
      errorReason: null,
    });
  };

  const tick = async () => {
    await campaigns.runDueScheduledCampaigns();
    await campaigns.processCampaignDispatch('camp-1');
  };

  it('sends each deferred automation exactly once, one per rule, after 9 AM', async () => {
    await leadEvent();
    await leadEvent(); // same event repeated overnight
    expect(send).not.toHaveBeenCalled();
    expect(db.scheduledAutomationJob.rows).toHaveLength(2);
    expect(db.scheduledAutomationJob.rows.map((j) => j.scheduledFor)).toEqual([WINDOW_END, WINDOW_END]);

    vi.setSystemTime(EARLY);
    await automations.processDueScheduledJobs(new Date());
    expect(send).not.toHaveBeenCalled();

    vi.setSystemTime(MORNING);
    await automations.processDueScheduledJobs(new Date());
    await automations.processDueScheduledJobs(new Date());
    await leadEvent(); // same event again after delivery

    expect(send).toHaveBeenCalledTimes(2);
    expect(db.scheduledAutomationJob.rows.map((j) => j.status)).toEqual(['Executed', 'Executed']);
  });

  it('holds an already scheduled job that falls inside quiet hours, then sends it', async () => {
    db.scheduledAutomationJob.rows.push({
      id: 'job-old',
      customerId: CUSTOMER,
      automationId: null,
      eventType: 'lead.created',
      recipientName: 'Asha',
      recipientPhone: PHONE,
      scheduledFor: new Date('2026-12-27T22:00:00+05:30'),
      status: 'Pending',
      payload: {},
      updatedAt: new Date(),
    });

    await automations.processDueScheduledJobs(new Date());
    expect(send).not.toHaveBeenCalled();

    vi.setSystemTime(MORNING);
    await automations.processDueScheduledJobs(new Date());
    await automations.processDueScheduledJobs(new Date());

    expect(send).toHaveBeenCalledTimes(2);
    expect(db.scheduledAutomationJob.rows.every((j) => j.status !== 'Pending' && j.status !== 'Processing')).toBe(true);
  });

  it('recovers a job left in Processing by a crashed worker', async () => {
    await leadEvent();
    db.scheduledAutomationJob.rows.forEach((j) => (j.status = 'Processing'));

    vi.setSystemTime(MORNING);
    await automations.processDueScheduledJobs(new Date());

    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['new send', 'Running', null],
    ['already scheduled campaign', 'Scheduled', new Date('2026-12-27T22:30:00+05:30')],
  ])('delivers a held campaign once after 9 AM (%s)', async (_label, status, scheduledFor) => {
    addCampaign(status, scheduledFor);

    await tick();
    expect(send).not.toHaveBeenCalled();
    expect(db.campaign.rows[0]).toMatchObject({ status: 'Scheduled', scheduledFor: WINDOW_END });

    vi.setSystemTime(EARLY);
    await tick();
    expect(send).not.toHaveBeenCalled();

    vi.setSystemTime(MORNING);
    // Poller and delayed queue job firing together must not double send.
    await Promise.all([tick(), campaigns.processCampaignDispatch('camp-1')]);
    await tick();

    expect(send).toHaveBeenCalledTimes(1);
    expect(db.campaign.rows[0]!.status).toBe('Completed');
    expect(db.campaignRecipient.rows[0]!.status).toBe('Sent');
  });

  describe('appointment reminders', () => {
    const at = (value: string) => new Date(`${value}+05:30`);
    let sentAt: Date[];

    beforeEach(() => {
      vi.setSystemTime(at('2026-12-27T18:00:00'));
      sentAt = [];
      send.mockImplementation(async () => {
        sentAt.push(new Date());
        return { ok: true, externalMessageId: 'wamid.test' };
      });
      db.automation.rows.forEach((r) => {
        r.type = 'appointment.day_reminder';
        r.conditions = { eventType: 'appointment.day_reminder' };
      });
      db.automation.rows.splice(1);
    });

    const book = async (date: string, time: string) => {
      const appointment = {
        id: 'apt-1',
        customerId: CUSTOMER,
        contactId: 'c1',
        customerName: 'Asha',
        phone: PHONE,
        appointmentType: 'Consultation',
        scheduledDate: date,
        scheduledTime: time,
        timezone: 'Asia/Kolkata',
        status: 'Scheduled',
      };
      db.appointment.rows.push(appointment);
      await automations.scheduleAppointmentReminders(appointment as never);
    };

    /** Polls every 10 minutes, the way the server scheduler would. */
    const runUntil = async (end: Date) => {
      while (new Date() <= end) {
        await automations.processDueScheduledJobs(new Date());
        vi.setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
      }
    };

    const reasons = () => db.automationExecution.rows.map((e) => e.reason);

    it('sends before quiet hours when the window would end after the appointment', async () => {
      await book('2026-12-28', '08:00'); // 2h reminder falls at 06:00
      await runUntil(at('2026-12-28T12:00:00'));

      expect(sentAt).toEqual([at('2026-12-27T20:50:00')]);
    });

    it('holds until 9 AM when the window ends before the appointment', async () => {
      await book('2026-12-28', '10:00'); // 2h reminder falls at 08:00
      await runUntil(at('2026-12-28T12:00:00'));

      expect(sentAt).toEqual([at('2026-12-28T09:00:00')]);
    });

    it('skips and logs the reason when quiet hours have already started', async () => {
      vi.setSystemTime(at('2026-12-27T23:00:00'));
      await book('2026-12-28', '08:00');
      await runUntil(at('2026-12-28T12:00:00'));

      expect(sentAt).toEqual([]);
      expect(reasons()).toContain('Skipped: quiet hours would delay this reminder past the appointment');
      expect(db.scheduledAutomationJob.rows.every((j) => j.status === 'Skipped')).toBe(true);
    });

    it('never sends once the appointment time has passed, even after an outage', async () => {
      await book('2026-12-28', '11:00');
      vi.setSystemTime(at('2026-12-28T11:30:00'));
      await automations.processDueScheduledJobs(new Date());

      expect(sentAt).toEqual([]);
      expect(reasons()).toContain('Skipped: appointment time has already passed');
    });

    it('gives each rule its own time when their quiet hours differ, without duplicates', async () => {
      db.automation.rows.push({
        ...db.automation.rows[0]!,
        id: 'rule-open',
        quietHours: { enabled: false },
      });
      await book('2026-12-28', '08:00');
      await runUntil(at('2026-12-28T12:00:00'));

      expect(sentAt).toEqual([at('2026-12-27T20:50:00'), at('2026-12-28T06:00:00')]);
    });
  });

  it('respects workspace quiet hours switched off', async () => {
    db.customer.rows[0]!.brandingConfig = { quietHours: { enabled: false, startHour: 21, endHour: 9 } };
    addCampaign('Running', null);

    await tick();

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never revives a cancelled campaign through retry', async () => {
    addCampaign('Cancelled', null);
    db.campaignRecipient.rows[0]!.status = 'Failed';

    await expect(
      campaigns.retryFailedRecipients('camp-1', undefined, {
        userId: 'u1',
        role: 'CUSTOMER_ADMIN',
        tenantCustomerId: CUSTOMER,
      })
    ).rejects.toThrow(/cancelled/i);

    expect(db.campaign.rows[0]!.status).toBe('Cancelled');
    expect(db.campaignRecipient.rows[0]!.status).toBe('Failed');
  });
});
