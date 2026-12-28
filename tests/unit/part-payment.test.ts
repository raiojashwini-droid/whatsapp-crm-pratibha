import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { AutomationsService } from '../../src/modules/automations/automations.service';

function setup() {
  const jobs = [
    { id: 'j1', eventType: 'payment.due', status: 'Pending', payload: { amount: 'INR 1000.00', invoiceNumber: 'A1' } },
  ];
  const prisma = {
    scheduledAutomationJob: {
      findMany: async () => jobs,
      update: async ({ where, data }: { where: { id: string }; data: object }) =>
        Object.assign(jobs.find((j) => j.id === where.id)!, data),
      updateMany: async ({ data }: { data: object }) => {
        jobs.forEach((j) => Object.assign(j, data));
        return { count: jobs.length };
      },
    },
  } as unknown as PrismaClient;
  const service = new AutomationsService(() => prisma);
  vi.spyOn(service, 'fireEventTrigger').mockResolvedValue({} as never);
  return { service, jobs };
}

const paid = (outstanding: number) => ({
  customerId: 'c1',
  invoiceId: 'i1',
  invoiceNumber: 'A1',
  clientName: 'Asha',
  phone: '+919999999999',
  eventType: 'payment.received' as const,
  amount: 400,
  currency: 'INR',
  dueDate: new Date('2026-12-01'),
  outstanding,
});

describe('payments and queued reminders', () => {
  it('keeps them after a part payment, quoting the balance', async () => {
    const { service, jobs } = setup();
    await service.handlePaymentEvent(paid(600));
    expect(jobs[0]).toMatchObject({ status: 'Pending', payload: { amount: 'INR 600.00', invoiceNumber: 'A1' } });
  });

  it('cancels them once nothing is owed', async () => {
    const { service, jobs } = setup();
    await service.handlePaymentEvent(paid(0));
    expect(jobs[0]).toMatchObject({ status: 'Cancelled', cancelReason: 'Payment received' });
  });
});
