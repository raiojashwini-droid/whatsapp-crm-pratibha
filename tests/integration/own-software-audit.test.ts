import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { getEnv } from '../../src/config/env';
import { GoogleService } from '../../src/modules/google/google.service';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { inboundEventDtoSchema, IngestService } from '../../src/modules/ingest/ingest.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma } from '../helpers/memoryPrisma';

function setup(seed: Record<string, Record<string, unknown>[]> = {}) {
  const { prisma, tables } = memoryPrisma(seed, () => new Date());
  const getPrisma = () => prisma as unknown as PrismaClient;
  const automations = new AutomationsService(getPrisma, {
    sendDirectMessage: vi.fn(async () => ({ ok: true })),
  } as unknown as WhatsAppDispatchService);
  const fired = vi.spyOn(automations, 'fireEventTrigger');
  const ingest = new IngestService(getPrisma, undefined, automations);
  let n = 0;
  const push = (eventType: string, data: Record<string, unknown>) =>
    ingest.processInboundEvent({
      customerId: 'c1',
      dto: inboundEventDtoSchema.parse({
        externalEventId: `evt_${(n += 1)}`,
        eventType,
        data: { name: 'Asha', phone: '+919876500001', ...data },
      }),
    });
  return { tables, push, ingest, fired };
}
const invoices = (s: ReturnType<typeof setup>) => s.tables.paymentInvoice!;
const events = (s: ReturnType<typeof setup>) => s.fired.mock.calls.map(([input]) => input.eventType);

describe('ingest payment events', () => {
  it("keeps the client's own id, never the generated one", async () => {
    const s = setup();
    await s.push('payment.due', { amount: 100, dueDate: '2030-01-15' });
    await s.push('payment.due', { amount: 100, dueDate: '2030-01-15', invoiceId: 'B-7' });
    expect(invoices(s).map((i) => i.externalId)).toEqual([null, 'B-7']);

    invoices(s)[1]!.externalId = null;
    await s.push('payment.received', { amount: 40, invoiceId: 'B-7' });
    expect(invoices(s)[1]).toMatchObject({ externalId: 'B-7', status: 'Partially_Paid' });
  });

  it('stores the written calendar date and never assumes today', async () => {
    const s = setup();
    await s.push('payment.due', { amount: 100, invoiceNumber: 'A', dueDate: '2030-01-15T23:30:00-07:00' });
    expect(invoices(s)[0]!.dueDate).toEqual(new Date('2030-01-15T00:00:00Z'));
    await expect(s.push('payment.due', { amount: 100, invoiceNumber: 'B' })).rejects.toThrow(/dueDate/);
    await expect(
      s.push('payment.due', { amount: 100, invoiceNumber: 'C', dueDate: '2030-02-30' })
    ).rejects.toThrow(/dueDate/);
    expect(invoices(s)).toHaveLength(1);
  });

  it('applies only the supplied changes to an existing invoice and keeps what was paid', async () => {
    const s = setup();
    await s.push('payment.due', { amount: 100, invoiceNumber: 'A', dueDate: '2030-01-15' });
    await s.push('payment.received', { amount: 30, invoiceNumber: 'A' });
    const id = invoices(s)[0]!.id;
    const jobs = (s.tables.scheduledAutomationJob ??= []);
    jobs.push({ id: 'j1', customerId: 'c1', invoiceId: id, status: 'Pending', eventType: 'payment.due', payload: { amount: 'INR 70.00' } });

    await s.push('payment.due', { invoiceNumber: 'A', totalAmount: 200 });
    expect(invoices(s)[0]).toMatchObject({ dueDate: new Date('2030-01-15T00:00:00Z'), status: 'Partially_Paid' });
    expect(Number(invoices(s)[0]!.outstandingAmount)).toBe(170);
    expect(jobs[0]).toMatchObject({ status: 'Pending', payload: { amount: 'INR 170.00' } });

    await s.push('payment.due', { invoiceNumber: 'A', dueDate: '2030-02-01' });
    expect(invoices(s)[0]).toMatchObject({ dueDate: new Date('2030-02-01T00:00:00Z') });
    expect(Number(invoices(s)[0]!.totalAmount)).toBe(200);
    expect(jobs[0]).toMatchObject({ status: 'Cancelled' });

    s.fired.mockClear();
    await s.push('payment.due', { invoiceNumber: 'A', totalAmount: 20 });
    expect(invoices(s)[0]).toMatchObject({ status: 'Paid' });
    expect(Number(invoices(s)[0]!.paidAmount)).toBe(30);
    expect(events(s)).toEqual([]);
  });
});

describe('repeated appointment.booked', () => {
  it('updates the booking, moves reminders and sends no second confirmation', async () => {
    const s = setup();
    const booking = { appointmentId: 'AP-1', scheduledDate: '2030-03-10', scheduledTime: '14:00', service: 'Cleaning' };
    await s.push('appointment.booked', booking);
    const jobs = () => s.tables.scheduledAutomationJob!.filter((j) => j.status === 'Pending');
    const first = jobs().map((j) => (j.scheduledFor as Date).getTime());
    expect(first.length).toBeGreaterThan(0);

    await s.push('appointment.booked', booking);
    expect(jobs()).toHaveLength(first.length);
    await s.push('appointment.booked', { ...booking, scheduledDate: '2030-03-12' });

    expect(s.tables.appointment).toHaveLength(1);
    expect(s.tables.appointment![0]).toMatchObject({ scheduledDate: '2030-03-12' });
    expect(jobs()).toHaveLength(first.length);
    expect(jobs().every((j) => (j.scheduledFor as Date).getTime() > Math.max(...first))).toBe(true);
    expect(events(s).filter((e) => e === 'appointment.booked')).toHaveLength(1);
  });
});

describe('ingest API key access', () => {
  const check = (customer: Record<string, unknown>) =>
    setup({ customer: [{ id: 'c1', deletedAt: null, status: 'Active', ...customer }] })
      .ingest.assertKeyMayPushEvents({ customerId: 'c1' });

  it('refuses a suspended workspace and an expired subscription', async () => {
    await expect(check({ status: 'Suspended' })).rejects.toThrow(/suspended/i);
    await expect(check({ subscriptionExpiresAt: new Date('2020-01-01') })).rejects.toMatchObject({
      message: expect.stringMatching(/subscription/i),
    });
    await expect(check({ subscriptionExpiresAt: new Date('2099-01-01') })).resolves.toBeUndefined();
  });
});

describe('Lead Finder quota', () => {
  it('does not let parallel searches pass the daily limit, and reports INR', async () => {
    const { prisma, tables } = memoryPrisma(
      { messagePricing: [{ id: 'p', category: 'LeadFinder_Search', unitPrice: 2 }] },
      () => new Date()
    );
    // Stands in for the advisory lock: one transaction at a time.
    let queue: Promise<unknown> = Promise.resolve();
    const db = Object.assign(Object.create(prisma as object), {
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => {
        const run = queue.then(() => fn(prisma));
        queue = run.catch(() => {});
        return run;
      },
    }) as unknown as PrismaClient;
    const deductForMessage = vi.fn(async () => ({ ok: true, deducted: 2 }));
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ places: [] }) }));
    const service = new GoogleService(() => db, { ...getEnv(), GOOGLE_PLACES_API_KEY: 'test-key-000000' }, {
      walletService: { deductForMessage } as never,
      fetchImpl: fetchImpl as never,
      dailySearchLimit: 2,
    });

    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => service.searchPlaces('c1', { keyword: 'dentist', provider: 'official' } as never))
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(deductForMessage).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(tables.googlePlacesSearch).toHaveLength(2);
    expect((await service.getQuotaSummary('c1')).currency).toBe('INR');
  });
});
