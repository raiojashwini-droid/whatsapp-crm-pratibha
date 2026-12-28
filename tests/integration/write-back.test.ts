import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { verifyRequestSignature } from '../../src/common/utils/requestSignature';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import {
  checkWriteBackUrl,
  deliverWriteBack,
  getWriteBackSettings,
  replyAction,
  saveWriteBackUrl,
  WriteBack,
} from '../../src/modules/integrations/writeBack';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { enqueueWriteBackJob, registerQueueHandlers, type WriteBackJobData } from '../../src/queues';

type Row = Record<string, any>;
const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});
const URL_WITH_TOKEN = 'https://client.example.com/hooks/crm?token=private';
const SECRET = 'whsec_test';

const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object') return true;
    return value === null ? row[key] == null : row[key] === value;
  });
function table(rows: Row[]) {
  const find = (where: Row = {}) => rows.filter((r) => matches(r, where));
  return {
    rows,
    findMany: async (q: Row = {}) => find(q.where),
    findFirst: async (q: Row = {}) => find(q.where)[0] ?? null,
    create: async ({ data }: { data: Row }) => {
      const row = { id: `row-${rows.length + 1}`, deletedAt: null, ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(find({ id: where.id })[0]!, data),
  };
}

function world(url: string | null = URL_WITH_TOKEN) {
  const prisma = {
    externalIntegration: table(
      url ? [{ id: 'w1', customerId: 'c1', category: 'write-back', deletedAt: null, syncPreferences: { writeBackUrl: url } }] : []
    ),
    workspaceApiKey: table([
      { customerId: 'c1', name: 'Workspace Key', keyPrefix: 'wk_1', revokedAt: null, signingSecretEncrypted: encryptSecret(SECRET, env) },
    ]),
    message: table([
      { id: 'm1', customerId: 'c1', externalMessageId: 'wamid.out', senderType: 'Agent', body: 'Secret body', metadata: { template: { name: 't' }, record: { appointmentId: 'a1' } } },
    ]),
    appointment: table([{ id: 'a1', customerId: 'c1', externalAppointmentId: 'EXT-9', bookingId: null, phone: '+919876500001' }]),
    paymentInvoice: table([]),
  };
  const client = prisma as unknown as PrismaClient;
  const jobs: WriteBackJobData[] = [];
  const writeBack = new WriteBack({ getPrisma: () => client, enqueue: async (job) => void jobs.push(job) });
  return { prisma, client, jobs, writeBack };
}

const job: WriteBackJobData = {
  customerId: 'c1', eventId: 'wb_m1_read', type: 'message.read', messageId: 'm1',
  appointmentId: 'EXT-9', invoiceId: null, occurredAt: '2030-03-04T00:00:00.000Z',
};
function deliver(w: ReturnType<typeof world>, status = 200, address = '93.184.216.34') {
  const transport = vi.fn(async () => ({ status, headers: {}, body: Buffer.alloc(0), truncated: false }));
  const info = vi.fn();
  const done = deliverWriteBack(job, {
    prisma: w.client, env, logger: { info }, transport, lookup: async () => [{ address, family: 4 }],
  });
  return { done, transport, info };
}

describe('saved URL', () => {
  it.each(['http://client.example.com', 'https://localhost/x', 'https://10.0.0.5/x', 'https://server.internal/x', 'nonsense'])(
    'rejects %s',
    (url) => expect(() => checkWriteBackUrl(url)).toThrow(/public https/)
  );

  it('is saved, shown with the signing key, cleared, and never listed as software', async () => {
    const w = world(null);
    expect(await saveWriteBackUrl(w.client, 'c1', URL_WITH_TOKEN)).toEqual({
      url: URL_WITH_TOKEN,
      signingKey: { name: 'Workspace Key', keyPrefix: 'wk_1' },
    });
    const service = new IntegrationsService(() => w.client, env);
    expect(await service.listExternalIntegrations({ userId: 'u', role: 'ADMIN', tenantCustomerId: 'c1' })).toEqual([]);
    await saveWriteBackUrl(w.client, 'c1', '');
    expect((await getWriteBackSettings(w.client, 'c1')).url).toBeNull();
  });
});

describe('what is reported', () => {
  it('names the client record and carries no phone, name or text', async () => {
    const w = world();
    await w.writeBack.status('c1', 'wamid.out', 'delivered');
    expect(w.jobs[0]).toMatchObject({ eventId: 'wb_m1_delivered', type: 'message.delivered', appointmentId: 'EXT-9' });
    expect(JSON.stringify(w.jobs)).not.toMatch(/98765|Secret body/);
  });

  it('does nothing without a URL, a linked record or a client ID', async () => {
    const off = world(null);
    await off.writeBack.status('c1', 'wamid.out', 'read');
    await off.writeBack.link('c1', 'm1', { invoiceId: 'i1' });
    expect(off.prisma.message.rows[0]!.metadata.record).toEqual({ appointmentId: 'a1' });
    const w = world();
    await w.writeBack.status('c1', 'wamid.other', 'read');
    await w.writeBack.status('c1', 'wamid.out', 'sent');
    w.prisma.appointment.rows[0]!.externalAppointmentId = null;
    await w.writeBack.status('c1', 'wamid.out', 'read');
    expect([...off.jobs, ...w.jobs]).toEqual([]);
  });

  it('links a sent message to its record and keeps the template data', async () => {
    const w = world();
    await w.writeBack.link('c1', 'm1', { invoiceId: 'i1' });
    expect(w.prisma.message.rows[0]!.metadata).toEqual({ template: { name: 't' }, record: { invoiceId: 'i1' } });
  });

  it('never throws when the database fails', async () => {
    const broken = new WriteBack({ getPrisma: () => { throw new Error('down'); }, enqueue: async () => {} });
    await expect(broken.status('c1', 'x', 'read')).resolves.toBeUndefined();
    await expect(broken.link('c1', 'm1', { invoiceId: 'i' })).resolves.toBeUndefined();
  });

  it('reads only a whole Confirm or Reschedule', () => {
    expect(replyAction('Confirm')).toBe('confirm');
    expect(replyAction(undefined, 'Reschedule appointment')).toBe('reschedule');
    for (const text of ['I cannot confirm', 'confirm?', 'reschedule to Friday', 'yes', ''])
      expect(replyAction(text)).toBeNull();
  });
});

describe('delivery', () => {
  it('posts a signed event and logs the host only', async () => {
    const { done, transport, info } = deliver(world());
    await done;
    const sent = (transport.mock.calls[0] as unknown as [Row])[0];
    expect(JSON.parse(sent.body)).not.toHaveProperty('customerId');
    expect(
      verifyRequestSignature({
        secret: SECRET, rawBody: sent.body,
        timestampHeader: sent.headers['X-WCRM-Timestamp'], signatureHeader: sent.headers['X-WCRM-Signature'],
      }).ok
    ).toBe(true);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/private|hooks|EXT-9/);
  });

  it.each([500, 429, 408])('asks for another try after %i', async (status) => {
    await expect(deliver(world(), status).done).rejects.toThrow('Write-back attempt failed');
  });

  it.each([302, 400, 404])('does not retry or follow %i', async (status) => {
    const { done, transport } = deliver(world(), status);
    await done;
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('never connects to an internal address', async () => {
    const { done, transport } = deliver(world(), 200, '169.254.169.254');
    await expect(done).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });

  it('sends nothing without a signing secret', async () => {
    const w = world();
    w.prisma.workspaceApiKey.rows.length = 0;
    const { done, transport } = deliver(w);
    await done;
    expect(transport).not.toHaveBeenCalled();
  });

  it('stops after five attempts without Redis', async () => {
    const attempt = vi.fn(async () => { throw new Error('no'); });
    registerQueueHandlers({ onWriteBackJob: attempt });
    vi.useFakeTimers();
    await enqueueWriteBackJob(job);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vi.useRealTimers();
    expect(attempt).toHaveBeenCalledTimes(5);
  });
});

const hook = (value: Row) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba', changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'pn' }, ...value } }] }],
});
const tap = hook({
  contacts: [{ wa_id: '919876500001', profile: { name: 'Asha' } }],
  messages: [{ id: 'wamid.in', from: '919876500001', timestamp: '1766600000', type: 'button', button: { text: 'Confirm', payload: 'Confirm' }, context: { id: 'wamid.out' } }],
});

function webhook(writeBack?: Row) {
  const messages: Row[] = [];
  let count = 1;
  const prisma = {
    channelAccount: { findFirst: async () => ({ id: 'ch', customerId: 'c1', status: 'connected' }) },
    conversation: {
      findFirst: async () => null,
      upsert: async ({ create }: { create: Row }) => ({ id: 'v1', ...create }),
    },
    message: {
      findUnique: async () => null,
      findFirst: async () => null,
      create: async ({ data }: { data: Row }) => {
        messages.push(data);
        return { id: 'in-1', ...data };
      },
      updateMany: async () => ({ count: count-- > 0 ? 1 : 0 }),
    },
    contact: { findFirst: async () => null, create: async () => ({}), updateMany: async () => ({ count: 0 }) },
    auditLog: { create: async () => ({}) },
  } as unknown as PrismaClient;
  const service = new WebhooksService(() => prisma, env);
  const onMessage = vi.fn(async () => {});
  const onReply = vi.fn(async () => {});
  service.setInboundMessageHandler(onMessage);
  service.setInboundReplyHandler(onReply);
  if (writeBack) service.setWriteBack(writeBack as unknown as WriteBack);
  const receive = (payload: unknown) =>
    (service as unknown as { processMetaWebhook: (p: unknown) => Promise<unknown> }).processMetaWebhook(payload);
  return { receive, messages, onMessage, onReply };
}

describe('Meta webhook', () => {
  it('handles a template button tap for the inbox, AI and follow-ups exactly as without write-back', async () => {
    const writeBack = { status: vi.fn(async () => {}), reply: vi.fn(async () => {}) };
    const plain = webhook();
    const on = webhook(writeBack);
    await plain.receive(tap);
    await on.receive(tap);
    const stored = (w: ReturnType<typeof webhook>) => w.messages.map(({ providerTimestamp: _at, ...m }) => m);
    expect(stored(on)).toEqual(stored(plain));
    expect(on.onMessage.mock.calls).toEqual(plain.onMessage.mock.calls);
    expect(on.onReply.mock.calls).toEqual(plain.onReply.mock.calls);
    expect(writeBack.reply).toHaveBeenCalledWith('c1', 'wamid.out', 'confirm', 'in-1');
  });

  it('reports a status once, only when it changed, without waiting', async () => {
    const writeBack = { status: vi.fn(() => new Promise<void>(() => {})), reply: vi.fn() };
    const w = webhook(writeBack);
    const delivered = hook({ statuses: [{ id: 'wamid.out', status: 'delivered' }] });
    await w.receive(delivered);
    await w.receive(delivered);
    expect(writeBack.status).toHaveBeenCalledTimes(1);
    expect(writeBack.status).toHaveBeenCalledWith('c1', 'wamid.out', 'delivered');
  });
});

describe('automation send', () => {
  it('links the message it sent to the appointment', async () => {
    const link = vi.fn(async () => {});
    const prisma = {
      automation: {
        findFirst: async () => ({ id: 'r1', customerId: 'c1', name: 'Booked', status: 'Active', type: 'Appointment', conditions: {}, variableMappings: null, template: null }),
      },
      automationExecution: { findFirst: async () => null, create: async () => ({}) },
      customer: { findFirst: async () => null, findUnique: async () => null },
      contact: { findFirst: async () => ({ consentStatus: 'Opted_In' }), findMany: async () => [{ consentStatus: 'Opted_In' }] },
    } as unknown as PrismaClient;
    const dispatch = { sendDirectMessage: async () => ({ ok: true, messageId: 'm1' }) } as unknown as WhatsAppDispatchService;
    const service = new AutomationsService(() => prisma, dispatch, { writeBack: { link } });
    const result = await service.executeAutomationForRecipient({
      automationId: 'r1', customerId: 'c1', recipientName: 'Asha', recipientPhone: '+919876500001',
      eventType: 'appointment.booked', appointmentId: 'a1', now: new Date('2030-03-04T06:30:00Z'),
    });
    expect(result).toMatchObject({ status: 'Success' });
    expect(link).toHaveBeenCalledWith('c1', 'm1', { appointmentId: 'a1', invoiceId: undefined });
  });
});
