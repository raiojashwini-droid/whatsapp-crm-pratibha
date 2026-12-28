import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { ExternalContactsService } from '../../src/modules/external-contacts/externalContacts.service';
import { IngestService, publicLeadDtoSchema } from '../../src/modules/ingest/ingest.service';
import { applyNewLeadSettings, cancelFollowUpSteps } from '../../src/modules/leads/leadAutomation';

type Row = Record<string, any>;

function pushSetup() {
  const updateMany = vi.fn(async (_args: Row) => ({ count: 1 }));
  const contact: Row = { id: 'c1', phone: '+15550100001', consentStatus: 'Opted_In' };
  const prisma = {
    contact: {
      findFirst: async () => contact,
      findMany: async () => [contact],
      update: async () => contact,
      create: async () => contact,
    },
    conversation: { findFirst: async () => null },
    appointment: { upsert: async () => ({ id: 'appt-1' }) },
    paymentInvoice: {
      findMany: async () => [{ id: 'inv-1', externalId: 'PAY-1', invoiceNumber: 'PAY-1' }],
      update: async () => ({}),
      create: async () => ({}),
    },
    scheduledAutomationJob: { updateMany },
    externalSyncLog: { create: async () => ({ id: 'log' }) },
  } as unknown as PrismaClient;
  const service = new ExternalContactsService(() => prisma);
  const push = (extra: Row) =>
    service.pushContacts([{ name: 'Asha', phone: '+15550100001', ...extra }], {
      customerId: 'cust-1',
      integrationId: null,
    } as never);
  return { push, updateMany };
}

const appointment = (status: string) => ({
  appointments: [
    { externalId: 'A-1', serviceName: 'Visit', appointmentDate: '2027-01-10', appointmentTime: '10:00', status },
  ],
});
const payment = (status: string) => ({
  payments: [{ externalId: 'PAY-1', amount: 100, currency: 'INR', dueDate: '2027-01-10', status }],
});

describe('INT-1 external upsert settles reminders', () => {
  it('cancels only that appointment\'s reminders when it is cancelled', async () => {
    const { push, updateMany } = pushSetup();
    const res = await push(appointment('CANCELLED'));
    expect(res).toMatchObject({ failed: 0, updated: 1 });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0]![0].where).toEqual({
      customerId: 'cust-1',
      status: 'Pending',
      eventType: { in: ['appointment.reminder', 'appointment.day_reminder'] },
      appointmentId: { in: ['appt-1'] },
    });
  });

  it('cancels only that invoice\'s due reminder when it is paid', async () => {
    const { push, updateMany } = pushSetup();
    await push(payment('PAID'));
    expect(updateMany.mock.calls[0]![0].where).toEqual({
      customerId: 'cust-1',
      status: 'Pending',
      eventType: { in: ['payment.due'] },
      invoiceId: { in: ['inv-1'] },
    });
  });

  it('cancels nothing for other statuses, and a cancel failure does not fail the push', async () => {
    const { push, updateMany } = pushSetup();
    await push(appointment('CONFIRMED'));
    await push(payment('PARTIALLY_PAID'));
    expect(updateMany).not.toHaveBeenCalled();
    updateMany.mockRejectedValueOnce(new Error('db'));
    await expect(push(payment('PAID'))).resolves.toMatchObject({ failed: 0, updated: 1 });
  });
});

describe('LD-4 public lead consent', () => {
  async function submit(extra: Row, existing: Row | null = null) {
    const writes: Row[] = [];
    const lead = {
      findFirst: async () => existing,
      findMany: async () => (existing ? [existing] : []),
      create: async ({ data }: Row) => {
        writes.push(data);
        return { id: 'lead-1', ...data };
      },
      update: async ({ data }: Row) => {
        writes.push(data);
        return { ...existing, ...data };
      },
    };
    const prisma: Row = { lead, leadNote: { create: async () => ({}) } };
    prisma.$transaction = async (fn: (tx: unknown) => unknown) => fn(prisma);
    const service = new IngestService(() => prisma as unknown as PrismaClient);
    const res = await service.ingestPublicLead(
      publicLeadDtoSchema.parse({ name: 'Asha', phone: '+919876543210', ...extra })
    );
    return { res, writes };
  }

  it('accepts the lead without consent but does not mark it opted in', async () => {
    const { res, writes } = await submit({});
    expect(res.accepted).toBe(true);
    expect(writes[0]!.consentStatus).toBe('Consent_Pending');
  });

  it('records opt-in with its evidence when the box is ticked', async () => {
    const { writes } = await submit({ whatsappOptIn: true, optInText: 'I agree' });
    expect(writes[0]!.consentStatus).toBe('Opted_In');
    expect(JSON.stringify(writes[0])).toContain('I agree');
  });
});

function followUpSetup(config: Row) {
  const jobs: Row[] = [];
  const updateMany = vi.fn(async (_args: Row) => ({ count: 0 }));
  const fireEventTrigger = vi.fn(async () => ({ executed: 0 }));
  const prisma = {
    customer: { findFirst: async () => ({ brandingConfig: config }) },
    lead: { findFirst: async () => null },
    user: { findMany: async () => [] },
    scheduledAutomationJob: {
      create: async ({ data }: Row) => jobs.push(data),
      updateMany,
    },
  } as unknown as PrismaClient;
  const apply = (options: Row = {}) =>
    applyNewLeadSettings(
      prisma,
      { id: 'lead-1', customerId: 'cust-1', name: 'Asha', phone: '+919876543210' },
      { assign: false, automations: { fireEventTrigger } as never, ...options }
    );
  return { prisma, jobs, apply, fireEventTrigger, updateMany };
}

const steps = [
  { automationId: 'rule-1', afterHours: 24 },
  { automationId: 'rule-2', afterHours: 72 },
];

describe('LD-4 multi-step follow-up', () => {
  it('does nothing while the toggle is off', async () => {
    const t = followUpSetup({ leadFollowUpSteps: steps });
    await t.apply();
    expect(t.jobs).toHaveLength(0);
    expect(t.fireEventTrigger).not.toHaveBeenCalled();
  });

  it('keeps today\'s behaviour when the toggle is on without steps', async () => {
    const t = followUpSetup({ leadAutomation: true });
    await t.apply();
    expect(t.fireEventTrigger).toHaveBeenCalledTimes(1);
    expect(t.jobs).toHaveLength(0);
  });

  it('queues one pending lead.followup job per step, which a reply cancels', async () => {
    const t = followUpSetup({ leadAutomation: true, leadFollowUpSteps: steps });
    await t.apply();
    expect(t.jobs.map((j) => [j.automationId, j.eventType, j.status])).toEqual([
      ['rule-1', 'lead.followup', 'Pending'],
      ['rule-2', 'lead.followup', 'Pending'],
    ]);
    expect(t.jobs[1]!.scheduledFor.getTime() - t.jobs[0]!.scheduledFor.getTime()).toBe(48 * 3_600_000);

    const { AutomationsService } = await import('../../src/modules/automations/automations.service');
    await new AutomationsService(() => t.prisma).cancelPendingFollowUpsForLead({
      customerId: 'cust-1',
      phone: '+919876543210',
    });
    expect(t.updateMany.mock.calls[0]![0].where.eventType.in).toContain('lead.followup');
  });

  it('skips the steps for sources without reliable opt-in, and switching off cancels only these jobs', async () => {
    const t = followUpSetup({ leadAutomation: true, leadFollowUpSteps: steps });
    await t.apply({ followUp: false, sequence: false });
    expect(t.jobs).toHaveLength(0);
    await cancelFollowUpSteps(t.prisma, 'cust-1');
    expect(t.updateMany.mock.calls[0]![0].where).toMatchObject({
      eventType: 'lead.followup',
      payload: { path: ['__leadSequence'], equals: true },
    });
  });
});
