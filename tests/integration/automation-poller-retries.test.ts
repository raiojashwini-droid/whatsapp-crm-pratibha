import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUIET_HOURS } from '../../src/common/utils/quietDefaults';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';

type Row = Record<string, any>;

const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) =>
    value && typeof value === 'object' ? true : row[key] === value
  );

function setup(send: () => Promise<Row>, options: { consent?: string; optedOut?: boolean; jobs?: Row[] } = {}, dateOfBirth = new Date('1990-03-10T00:00:00Z')) {
  const executions: Row[] = [];
  const jobs: Row[] = options.jobs ?? [];
  const rule = { id: 'r1', customerId: 'c1', name: 'Wish', type: 'birthday', status: 'Active', template: null };
  const contact = {
    id: 'k1',
    customerId: 'c1',
    name: 'Asha',
    phone: '+919876500001',
    dateOfBirth,
    consentStatus: options.consent ?? 'Opted_In',
  };
  const prisma = {
    automation: { findMany: async () => [rule], findFirst: async () => rule },
    automationExecution: {
      findFirst: async ({ where }: { where: Row }) => executions.find((e) => matches(e, where)) ?? null,
      findMany: async ({ where }: { where: Row }) => executions.filter((e) => matches(e, where)),
      create: async ({ data }: { data: Row }) => {
        const row = { id: `x${executions.length + 1}`, executedAt: new Date(), ...data };
        executions.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) =>
        Object.assign(executions.find((e) => e.id === where.id)!, data),
    },
    scheduledAutomationJob: {
      findMany: async ({ where }: { where: Row }) =>
        jobs.filter((j) => j.status === 'Pending' && !where.eventType && j.scheduledFor <= where.scheduledFor.lte),
      findFirst: async ({ where }: { where: Row }) => jobs.find((j) => matches(j, where)) ?? null,
      create: async ({ data }: { data: Row }) => {
        jobs.push({ id: `j${jobs.length + 1}`, ...data });
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const found = jobs.filter((j) => matches(j, where));
        found.forEach((j) => Object.assign(j, data));
        return { count: found.length };
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) =>
        Object.assign(jobs.find((j) => j.id === where.id)!, data),
    },
    contact: { findMany: async () => [contact], findFirst: async () => contact },
    conversation: { findFirst: async () => (options.optedOut ? { optedOut: true } : null) },
  } as unknown as PrismaClient;
  const sendDirectMessage = vi.fn(send);
  const service = new AutomationsService(() => prisma, { sendDirectMessage } as unknown as WhatsAppDispatchService);
  return { service, executions, jobs, sendDirectMessage };
}

/** Runs the poller once a minute, as the server does. Times are IST on the contact's birthday. */
async function poll(service: AutomationsService, from: string, minutes: number) {
  const start = new Date(`2027-03-10T${from}:00+05:30`).getTime();
  for (let i = 0; i < minutes; i += 1) await service.processDueScheduledJobs(new Date(start + i * 60_000));
}

const ok = async () => ({ ok: true });
const fail = async () => ({ ok: false, errorReason: 'Meta error' });
const count = (rows: Row[], status: string) => rows.filter((r) => r.status === status).length;

describe('automation poller retries', () => {
  afterEach(() => {
    DEFAULT_QUIET_HOURS.enabled = false;
  });

  it('tries a failing birthday send 3 times, at least an hour apart', async () => {
    const { service, executions, sendDirectMessage } = setup(fail);
    await poll(service, '10:00', 60);
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    await poll(service, '11:00', 300);
    expect(sendDirectMessage).toHaveBeenCalledTimes(3);
    expect(count(executions, 'Failed')).toBe(3);
    expect(executions).toHaveLength(3);
  });

  it('does not send a permanently refused message again', async () => {
    const { service, executions, sendDirectMessage } = setup(async () => ({
      ok: false,
      retryable: false,
      errorReason: 'Recipient is not on WhatsApp',
    }));
    await poll(service, '10:00', 300);
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(executions[0]!.reason).toBe('Recipient is not on WhatsApp (not retried)');
  });

  it('wishes a 29 February birthday on 28 February in a common year only', async () => {
    const { service, sendDirectMessage } = setup(ok, {}, new Date('1992-02-29T00:00:00Z'));
    const at = (day: string) => service.processDueScheduledJobs(new Date(`${day}T10:00:00+05:30`));
    await at('2028-02-28');
    expect(sendDirectMessage).not.toHaveBeenCalled();
    await at('2027-02-28');
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('counts a thrown send as a failed attempt', async () => {
    const { service, sendDirectMessage } = setup(async () => {
      throw new Error('boom');
    });
    await poll(service, '10:00', 300);
    expect(sendDirectMessage).toHaveBeenCalledTimes(3);
  });

  it('stops after the first success, including one after a failure', async () => {
    let calls = 0;
    const { service, executions, sendDirectMessage } = setup(async () => (++calls === 1 ? fail() : ok()));
    await poll(service, '10:00', 300);
    expect(sendDirectMessage).toHaveBeenCalledTimes(2);
    expect(count(executions, 'Success')).toBe(1);
  });

  it('does not retry an attempt whose result was never recorded', async () => {
    const { service, executions, sendDirectMessage } = setup(ok);
    await poll(service, '10:00', 1);
    Object.assign(executions[0]!, { status: 'Failed', reason: 'Send started, result not recorded' });
    await poll(service, '12:00', 120);
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('logs one quiet-hours row a day and sends once when quiet hours end', async () => {
    DEFAULT_QUIET_HOURS.enabled = true;
    const { service, executions, jobs, sendDirectMessage } = setup(ok);
    await poll(service, '00:00', 9 * 60 + 5);
    expect(count(executions, 'Skipped')).toBe(1);
    expect(jobs).toHaveLength(1);
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('logs one consent skip a day', async () => {
    const { service, executions, sendDirectMessage } = setup(ok, { optedOut: true });
    await poll(service, '10:00', 120);
    expect(executions).toHaveLength(1);
    expect(sendDirectMessage).not.toHaveBeenCalled();
  });

  it('gives up on a scheduled job that keeps throwing after 3 attempts an hour apart', async () => {
    const job = {
      id: 'j1',
      customerId: 'c1',
      automationId: 'r1',
      eventType: 'lead.followup',
      recipientName: 'Asha',
      recipientPhone: '+919876500001',
      status: 'Pending',
      scheduledFor: new Date('2027-03-10T10:00:00+05:30'),
      payload: {},
    };
    const { service, sendDirectMessage } = setup(
      async () => {
        throw new Error('boom');
      },
      { jobs: [job], consent: 'Opted_In' }
    );
    // No birthday that day for this poll window.
    const start = new Date('2027-03-11T10:00:00+05:30').getTime();
    for (let i = 0; i < 300; i += 1) await service.processDueScheduledJobs(new Date(start + i * 60_000));
    expect(sendDirectMessage).toHaveBeenCalledTimes(3);
    expect(job.status).toBe('Failed');
  });
});
