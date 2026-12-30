import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_ROLES } from '../../src/common/constants/roles';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { inboundEventDtoSchema, IngestService } from '../../src/modules/ingest/ingest.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma } from '../helpers/memoryPrisma';

const T1 = '11111111-1111-4111-8111-111111111111';
const PHONE = '+919876500001';
const actor = { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: 'c1' };
const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);

function setup(mappings?: Record<string, string>) {
  const { prisma, tables } = memoryPrisma(
    {
      externalIntegration: mappings
        ? [{ id: 'i1', customerId: 'c1', enabled: true, deletedAt: null, mappings }]
        : [],
      whatsAppTemplate: [
        { id: T1, customerId: 'c1', name: 'tpl', body: 'Hi {{1}}', status: 'Approved', category: 'Utility', deletedAt: null },
      ],
    },
    () => new Date()
  );
  const send = vi.fn(async () => ({ ok: true }));
  const getPrisma = () => prisma as unknown as PrismaClient;
  const automations = new AutomationsService(getPrisma, {
    sendDirectMessage: send,
  } as unknown as WhatsAppDispatchService);
  const ingest = new IngestService(getPrisma, undefined, automations);
  let n = 0;
  const push = (data: Record<string, unknown>, externalEventId = `evt_${(n += 1)}`) =>
    ingest.processInboundEvent({
      customerId: 'c1',
      dto: inboundEventDtoSchema.parse({ externalEventId, eventType: 'subscription.upsert', data }),
    });
  return { tables, push, automations, send };
}

const SUB = {
  name: 'Asha',
  phone: PHONE,
  consentStatus: 'Opted_In',
  externalId: 'SUB-1',
  planName: 'Gold',
  expiryDate: '2027-04-20',
};

afterEach(() => vi.useRealTimers());

describe('subscription.upsert on /ingest/events', () => {
  it('keeps one plan across resends and updates, with no lead or message', async () => {
    const s = setup();
    await s.push(SUB, 'evt_a');
    expect((await s.push(SUB, 'evt_a')).duplicate).toBe(true);
    await s.push(SUB);
    await s.push({ ...SUB, planName: 'Platinum', expiryDate: undefined });

    expect(s.tables.contactMembership).toHaveLength(1);
    expect(s.tables.contactMembership![0]).toMatchObject({
      externalId: 'SUB-1',
      planName: 'Platinum',
      status: 'ACTIVE',
      expiryDate: new Date('2027-04-20T00:00:00Z'),
    });
    expect(s.tables.contact).toHaveLength(1);
    expect(s.tables.lead ?? []).toHaveLength(0);
    expect(s.send).not.toHaveBeenCalled();
  });

  it('sends the renewal reminder once even when the event is repeated', async () => {
    const s = setup();
    const rule = (await s.automations.create(
      {
        name: 'R',
        type: 'x',
        triggerType: 'EVENT_RELATIVE',
        status: 'Active',
        conditions: {
          recipe: {
            kind: 'renewal',
            reminders: [{ offsetDays: -7, templateId: T1, variableMappings: { '1': { source: 'name' } } }],
          },
        },
      } as never,
      actor
    )) as { id: string };
    vi.useFakeTimers({ now: ist('2027-03-01', '08:00'), toFake: ['Date'] });
    await s.automations.update(rule.id, { status: 'Active' } as never, actor);

    await s.push(SUB);
    await s.automations.processDueScheduledJobs(ist('2027-04-13', '10:00'));
    await s.push(SUB);
    await s.automations.processDueScheduledJobs(ist('2027-04-13', '10:05'));
    await s.automations.processDueScheduledJobs(ist('2027-04-13', '15:00'));

    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it('rejects what memberships[] rejects, and never lifts an opt-out', async () => {
    const s = setup();
    await expect(s.push({ ...SUB, planName: undefined })).rejects.toThrow(/planName/);
    await expect(s.push({ ...SUB, expiryDate: '2027-02-30' })).rejects.toThrow(/expiryDate/);
    await expect(s.push({ ...SUB, status: 'PAUSED' })).rejects.toThrow(/status/);
    await expect(s.push({ ...SUB, price: 10 })).rejects.toThrow(/price/);
    await expect(s.push({ ...SUB, phone: 'abcdefg' })).rejects.toThrow(/phone/i);
    expect(s.tables.contactMembership ?? []).toHaveLength(0);

    await s.push({ ...SUB, consentStatus: 'Opted_Out' });
    await s.push(SUB);
    expect(s.tables.contact![0]!.consentStatus).toBe('Opted_Out');
  });

  it('applies the integration field mappings', async () => {
    const s = setup({ mobile_no: 'phone', sub_id: 'externalId' });
    const { phone, externalId, ...rest } = SUB;
    await s.push({ ...rest, mobile_no: phone, sub_id: externalId });
    expect(s.tables.contactMembership![0]).toMatchObject({ externalId: 'SUB-1' });
  });
});
