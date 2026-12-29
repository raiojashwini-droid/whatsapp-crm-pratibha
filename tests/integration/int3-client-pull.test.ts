/** INT-3 end to end against a fake client API. No network, no database, no message leaves. */
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signAccessToken } from '../../src/common/utils/jwt';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createExternalIntegrationsRouter } from '../../src/modules/integrations/integrations.routes';
import { createLogger } from '../../src/config/logger';
import { encryptSecret } from '../../src/common/utils/crypto';
import { DEFAULT_QUIET_HOURS } from '../../src/common/utils/quietDefaults';
import type { PageTransport, TransportRequest } from '../../src/common/utils/safePublicFetch';
import { parseEnv } from '../../src/config/env';
import { AutomationsService } from '../../src/modules/automations/automations.service';
import { ClientPullService } from '../../src/modules/integrations/clientPull.service';
import type { WhatsAppDispatchService } from '../../src/modules/whatsapp/whatsappDispatch.service';
import { memoryPrisma, type Row } from '../helpers/memoryPrisma';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
});

const C1 = '11111111-1111-4111-8111-111111111111';
const I1 = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'client-secret-token-123';
const admin = { role: 'CUSTOMER_ADMIN', tenantCustomerId: C1 };
/** IST wall time. The backfill runs at 14:00 on 10 March 2027. */
const ist = (day: string, time: string) => new Date(`2027-03-${day}T${time}:00+05:30`);

const asha = (): Row => ({
  externalId: 'P1',
  name: 'Asha',
  phone: '+919876500001',
  consentStatus: 'Opted_In',
  // Birthday today: the 09:00 wish was due before the backfill.
  dateOfBirth: '1990-03-10',
  appointments: [
    // Tomorrow 10:00: the 24 hour reminder was due today at 10:00, before the backfill.
    { externalId: 'A1', serviceName: 'Cleaning', appointmentDate: '2027-03-11', appointmentTime: '10:00' },
    // In three days: everything about it is still to come.
    { externalId: 'A2', serviceName: 'Checkup', appointmentDate: '2027-03-13', appointmentTime: '16:00' },
  ],
  memberships: [
    { externalId: 'M1', planName: 'Gold', expiryDate: '2027-03-11' },
    { externalId: 'M2', planName: 'Silver', expiryDate: '2027-03-13' },
  ],
  payments: [
    // Past due, and due today with the 10:00 send time already gone.
    { externalId: 'INV-OLD', amount: 500, dueDate: '2027-03-03' },
    { externalId: 'INV-TODAY', amount: 700, dueDate: '2027-03-10' },
    { externalId: 'INV-LATER', amount: 1000, dueDate: '2027-03-13' },
  ],
});

const TEMPLATE = '33333333-3333-4333-8333-333333333333';
const message = { templateId: TEMPLATE };
const due = (...offsets: number[]) => offsets.map((offsetDays) => ({ offsetDays, ...message }));

const recipeRule = (id: string, recipe: Row): Row => ({
  id,
  customerId: C1,
  name: id,
  type: `recipe_${recipe.kind}`,
  status: 'Active',
  template: null,
  conditions: { recipe: { ...recipe, effectiveFrom: '2027-01-01T00:00:00Z' } },
});

function setup(seed: Record<string, Row[]> = {}) {
  let now = ist('10', '14:00');
  const db = memoryPrisma(
    {
      customer: [{ id: C1, status: 'Active', brandingConfig: null }],
      externalIntegration: [
        {
          id: I1,
          customerId: C1,
          softwareName: 'Clinic Soft',
          category: 'Clinic',
          apiEndpoint: 'https://api.client.example/crm/export',
          authType: 'Bearer',
          apiKeyEncrypted: encryptSecret(TOKEN, env),
          enabled: true,
          connected: false,
        },
      ],
      automation: [
        recipeRule('wish', { kind: 'birthday', ...message }),
        recipeRule('visits', { kind: 'appointment', confirmation: message, early: message, late: message }),
        recipeRule('fees', { kind: 'fee', reminders: due(-1, 0, 7) }),
        recipeRule('renewals', { kind: 'renewal', reminders: due(-1) }),
      ],
      whatsAppTemplate: [
        { id: TEMPLATE, customerId: C1, name: 'notice', language: 'en', body: 'Hello', category: 'Utility', status: 'Approved' },
      ],
      ...seed,
    },
    () => now
  );

  /** What the fake client API serves; each entry of `pages` is one page. */
  const api = {
    pages: [[asha()]] as Row[][],
    status: 200,
    failures: 0,
    raw: null as string | null,
    requests: [] as TransportRequest[],
  };
  const transport: PageTransport = async (request) => {
    api.requests.push(request);
    const answer = (status: number, text: string) => ({ status, headers: {}, body: Buffer.from(text), truncated: false });
    if (api.failures > 0) {
      api.failures -= 1;
      return answer(503, '');
    }
    if (request.headers.Authorization !== `Bearer ${TOKEN}`) return answer(401, 'no');
    if (api.status !== 200) return answer(api.status, '');
    if (api.raw !== null) return answer(200, api.raw);
    const page = Number(request.url.searchParams.get('cursor') ?? 0);
    return answer(200, JSON.stringify({ contacts: api.pages[page], nextCursor: page + 1 < api.pages.length ? String(page + 1) : null }));
  };

  const send = vi.fn(async () => ({ ok: true }));
  const automations = new AutomationsService(() => db.prisma, { sendDirectMessage: send } as unknown as WhatsAppDispatchService);
  const sleep = vi.fn(async () => {});
  const pull = new ClientPullService(() => db.prisma, env, {
    automations,
    transport,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    sleep,
    now: () => now,
  });

  return {
    db,
    api,
    pull,
    send,
    sleep,
    at: (value: Date) => {
      now = value;
    },
    /** The minute poller, run every few minutes between two moments. */
    poll: async (from: Date, to: Date) => {
      for (let t = from.getTime(); t <= to.getTime(); t += 5 * 60_000) {
        now = new Date(t);
        await automations.processDueScheduledJobs(now);
      }
    },
    sent: () => send.mock.calls.map((call) => (call as unknown as [{ note: string }])[0].note),
    appointment: (externalId: string) => db.tables.appointment!.find((a) => a.externalAppointmentId === externalId)!,
    invoice: (externalId: string) => db.tables.paymentInvoice!.find((p) => p.externalId === externalId)!,
    pendingJobs: (appointmentId: string) =>
      (db.tables.scheduledAutomationJob ?? []).filter((j) => j.appointmentId === appointmentId && j.status === 'Pending'),
    run: (mode: 'dry_run' | 'backfill' | 'sync') => pull.run(I1, mode, admin),
  };
}

beforeEach(() => {
  DEFAULT_QUIET_HOURS.enabled = false;
});

describe('INT-3 connect', () => {
  it('tests the connection with the saved token and writes nothing', async () => {
    const s = setup();
    expect(await s.pull.test(I1, admin)).toMatchObject({ ok: true });
    expect(s.api.requests[0]!.url.searchParams.get('limit')).toBe('1');
    expect(s.db.tables.contact).toBeUndefined();
  });

  it('sends the token as X-API-Key when that type is chosen', async () => {
    const s = setup();
    s.db.tables.externalIntegration![0]!.authType = 'X-API-Key';
    await s.pull.test(I1, admin);
    expect(s.api.requests[0]!.headers['X-API-Key']).toBe(TOKEN);
    expect(s.api.requests[0]!.headers.Authorization).toBeUndefined();
  });

  it.each([
    ['a wrong token', (s: ReturnType<typeof setup>) => (s.db.tables.externalIntegration![0]!.apiKeyEncrypted = encryptSecret('nope-token', env)), /Wrong token/],
    ['a missing page', (s: ReturnType<typeof setup>) => (s.api.status = 404), /Bad URL/],
    ['a redirect', (s: ReturnType<typeof setup>) => (s.api.status = 302), /redirects/],
    ['an internal address', (s: ReturnType<typeof setup>) => (s.db.tables.externalIntegration![0]!.apiEndpoint = 'https://127.0.0.1/x'), /Bad URL/],
    ['plain http', (s: ReturnType<typeof setup>) => (s.db.tables.externalIntegration![0]!.apiEndpoint = 'http://api.client.example/x'), /https/],
    ['an HTML answer', (s: ReturnType<typeof setup>) => (s.api.raw = '<html></html>'), /Wrong format: the answer is not JSON/],
    ['another JSON shape', (s: ReturnType<typeof setup>) => (s.api.raw = '{"data":[]}'), /no "contacts" list/],
    ['a bad first record', (s: ReturnType<typeof setup>) => (s.api.pages = [[{ name: 'x' }]]), /phone/],
  ])('explains %s without showing the token', async (_name, arrange, message) => {
    const s = setup();
    arrange(s);
    const result = await s.pull.test(I1, admin);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(message);
    expect(result.message).not.toContain(TOKEN);
  });

  it('says so when nothing is set up', async () => {
    const s = setup();
    s.db.tables.externalIntegration![0]!.apiKeyEncrypted = null;
    await expect(s.run('sync')).rejects.toThrow('Not set up: no API token is saved');
    expect(s.api.requests).toHaveLength(0);
  });

  it('keeps another workspace out', async () => {
    const s = setup();
    await expect(s.pull.run(I1, 'backfill', { role: 'CUSTOMER_ADMIN', tenantCustomerId: 'other' })).rejects.toThrow('not found');
  });
});

describe('INT-3 routes', () => {
  it('serves the screen: test, start a run, follow it; agents are refused', async () => {
    const s = setup();
    const app = express();
    app.use(express.json());
    app.use('/ext', createExternalIntegrationsRouter({ env, clientPullService: s.pull }));
    app.use(createErrorHandler(createLogger(env), 'test'));
    const token = (role: string, tier: string) =>
      `Bearer ${signAccessToken({ sub: C1, customerId: C1, role: role as never, dashboardTier: tier as never, email: 'a@b.co' }, env)}`;
    const admin = token('CUSTOMER_ADMIN', 'CUSTOMER_ADMIN');

    await request(app).post(`/ext/${I1}/backfill`).set('Authorization', token('AGENT', 'AGENT')).expect(403);
    const tested = await request(app).post(`/ext/${I1}/test`).set('Authorization', admin).expect(200);
    expect(tested.body.data.ok).toBe(true);
    await request(app).post(`/ext/${I1}/dry-run`).set('Authorization', admin).expect(202);
    await vi.waitFor(async () => {
      const res = await request(app).get(`/ext/${I1}/pull-status`).set('Authorization', admin).expect(200);
      expect(res.body.data).toMatchObject({ configured: true, running: false, lastRun: { mode: 'dry_run', status: 'Synced' } });
    });
  });
});

describe('INT-3 dry run', () => {
  it('counts new, existing and bad rows with reasons, and saves no record', async () => {
    const s = setup();
    s.api.pages = [[asha()], [{ name: 'No phone' }, { name: 'Bad', phone: 'abc123456' }]];
    const run = await s.run('dry_run');
    expect(run.status).toBe('Partial Failed');
    expect(run.counts).toEqual({
      contacts: { new: 1, existing: 0 },
      appointments: { new: 2, existing: 0 },
      memberships: { new: 2, existing: 0 },
      payments: { new: 3, existing: 0 },
      badRows: 2,
    });
    expect(run.errors).toEqual([
      expect.objectContaining({ row: 2, name: 'No phone', error: expect.stringContaining('phone') }),
      expect.objectContaining({ row: 3, error: expect.stringContaining('Invalid phone') }),
    ]);
    for (const table of ['contact', 'appointment', 'paymentInvoice', 'externalImportMark', 'scheduledAutomationJob']) {
      expect(s.db.tables[table] ?? []).toHaveLength(0);
    }
    expect(s.db.tables.externalPullState![0]!.backfilledAt ?? null).toBeNull();
    expect(s.send).not.toHaveBeenCalled();
  });
});

describe('INT-3 backfill', () => {
  it('imports every page and sends nothing that was due before it', async () => {
    const s = setup();
    s.api.pages = [[asha()], [{ externalId: 'P2', name: 'Ravi', phone: '+919876500002' }]];
    const run = await s.run('backfill');
    expect(run).toMatchObject({ status: 'Synced', counts: { contacts: { new: 2, existing: 0 }, badRows: 0 } });
    expect(s.db.tables.contact).toHaveLength(2);
    expect(s.db.tables.paymentInvoice).toHaveLength(3);
    expect(s.db.tables.externalIntegration![0]).toMatchObject({ lastSyncStatus: 'Synced', connected: true });

    await s.poll(ist('10', '14:00'), ist('10', '23:55'));
    expect(s.send).not.toHaveBeenCalled();
  });

  it('would have sent those messages without the cutoff', async () => {
    const s = setup();
    await s.run('backfill');
    s.db.tables.externalImportMark!.length = 0;
    await s.poll(ist('10', '14:00'), ist('10', '14:30'));
    // Confirmations, the birthday wish and the fee due today.
    expect(s.send.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('sends later reminders and next birthdays to people who opted in', async () => {
    const s = setup();
    s.api.pages = [[asha(), { externalId: 'P3', name: 'Kiran', phone: '+919876500003', dateOfBirth: '1991-03-12', payments: [{ externalId: 'INV-NOOPT', amount: 90, dueDate: '2027-03-13' }] }]];
    await s.run('backfill');
    await s.poll(ist('11', '00:00'), ist('13', '23:55'));
    const notes = s.sent().join('\n');
    expect(notes).toContain('visits');
    expect(notes).toContain('fees');
    expect(notes).toContain('renewals');
    // Kiran never opted in: no wish and no fee reminder.
    const phones = s.send.mock.calls.map((call) => (call as unknown as [{ phone: string }])[0].phone);
    expect(phones).not.toContain('+919876500003');
    const keys = (s.db.tables.automationExecution ?? []).map((e) => String(e.duplicateKey));
    expect(keys.filter((key) => key.includes('recipe.confirmation'))).toHaveLength(0);
  }, 60_000);

  it('wishes a birthday that comes after the import', async () => {
    const s = setup();
    s.api.pages = [[{ ...asha(), dateOfBirth: '1991-03-11', appointments: [], memberships: [], payments: [] }]];
    await s.run('backfill');
    await s.poll(ist('11', '09:00'), ist('11', '09:10'));
    expect(s.sent()).toEqual([expect.stringContaining('wish')]);
  });

  it('moves the cutoff forward when the backfill is run again', async () => {
    const s = setup();
    await s.run('backfill');
    s.at(ist('11', '15:00'));
    await s.run('backfill');
    expect(new Set(s.db.tables.externalImportMark!.map((m) => m.cutoff.getTime()))).toEqual(
      new Set([ist('11', '15:00').getTime()])
    );
  });

  it('keeps an old birthday rule quiet on the day of the import only', async () => {
    const s = setup({
      automation: [{ id: 'old', customerId: C1, name: 'Old wish', type: 'birthday', status: 'Active', template: null }],
    });
    await s.run('backfill');
    await s.poll(ist('10', '14:00'), ist('10', '23:55'));
    expect(s.send).not.toHaveBeenCalled();
  });
});

describe('INT-3 nightly update', () => {
  async function backfilled() {
    const s = setup();
    await s.run('backfill');
    s.api.requests.length = 0;
    return s;
  }

  it('runs once a night, asks only for changes, and needs a backfill first', async () => {
    const fresh = setup();
    fresh.at(ist('11', '02:30'));
    expect(await fresh.pull.runNightly()).toBe(0);

    const s = await backfilled();
    s.at(ist('10', '23:00'));
    expect(await s.pull.runNightly()).toBe(0);
    s.at(ist('11', '02:30'));
    expect(await s.pull.runNightly()).toBe(1);
    expect(await s.pull.runNightly()).toBe(0);
    expect(s.api.requests[0]!.url.searchParams.get('updatedSince')).toBe(ist('10', '13:55').toISOString());
    expect(s.db.tables.externalPullState![0]!.lastSyncAt).toEqual(ist('11', '02:30'));
  });

  it('moves reminders for a reschedule and drops them for a cancellation, sending no notice', async () => {
    const s = await backfilled();
    const moved = s.appointment('A2');
    const cancelled = s.appointment('A1');
    expect(s.pendingJobs(moved.id).length).toBeGreaterThan(0);

    const next = asha();
    next.appointments[0].status = 'CANCELLED';
    next.appointments[1].appointmentDate = '2027-03-16';
    s.api.pages = [[next]];
    s.at(ist('11', '02:30'));
    await s.pull.runNightly();

    expect(cancelled.status).toBe('Cancelled');
    expect(s.pendingJobs(cancelled.id)).toHaveLength(0);
    expect(s.pendingJobs(moved.id).map((j) => j.scheduledFor)).toEqual([ist('15', '16:00'), ist('16', '09:00')]);
    expect(s.send).not.toHaveBeenCalled();
  });

  it('queues reminders for a new appointment but sends no confirmation', async () => {
    const s = await backfilled();
    s.api.pages = [[{ ...asha(), appointments: [{ externalId: 'A9', serviceName: 'Xray', appointmentDate: '2027-03-20', appointmentTime: '11:00' }], payments: [], memberships: [] }]];
    s.at(ist('11', '02:30'));
    await s.pull.runNightly();
    expect(s.pendingJobs(s.appointment('A9').id)).toHaveLength(2);

    await s.poll(ist('11', '02:30'), ist('11', '08:30'));
    const keys = (s.db.tables.automationExecution ?? []).map((e) => String(e.duplicateKey));
    expect(keys.filter((key) => key.includes('recipe.confirmation'))).toHaveLength(0);
    // Only the 2 hour reminder of this morning's visit, which fell due after the backfill.
    expect(s.sent().filter((note) => note.includes('visits'))).toHaveLength(1);
  });

  it('stays off at night when the connection has nightly updates switched off', async () => {
    const s = await backfilled();
    s.db.tables.externalIntegration![0]!.syncPreferences = { nightlyReconciliation: false };
    s.at(ist('11', '02:30'));
    expect(await s.pull.runNightly()).toBe(0);
    expect(await s.pull.status(I1, admin)).toMatchObject({ nightly: false });
  });

  it('records payments, never erases them and never deletes what is missing', async () => {
    const s = await backfilled();
    const later = s.invoice('INV-LATER');
    s.db.rows('scheduledAutomationJob').push({ id: 'due-job', customerId: C1, invoiceId: later.id, status: 'Pending', eventType: 'payment.due', scheduledFor: ist('13', '10:00'), payload: { amount: 'INR 1000.00' } });

    const pay = (payments: Row[]) => [[{ externalId: 'P1', name: 'Asha', phone: '+919876500001', payments }]];
    s.api.pages = pay([{ externalId: 'INV-LATER', amount: 1000, paidAmount: 400, dueDate: '2027-03-13' }]);
    await s.run('sync');
    expect(later).toMatchObject({ status: 'Partially_Paid', paidAmount: 400, outstandingAmount: 600 });
    expect(s.db.rows('scheduledAutomationJob').find((j) => j.id === 'due-job')).toMatchObject({ status: 'Pending', payload: { amount: 'INR 600.00' } });

    // The client now says nothing about the payment: what was recorded stays.
    s.api.pages = pay([{ externalId: 'INV-LATER', amount: 1000, dueDate: '2027-03-13' }]);
    await s.run('sync');
    expect(later).toMatchObject({ status: 'Partially_Paid', paidAmount: 400, outstandingAmount: 600 });
    expect(s.db.tables.paymentInvoice).toHaveLength(3);
    expect(s.db.tables.appointment).toHaveLength(2);

    s.api.pages = pay([{ externalId: 'INV-LATER', amount: 1000, dueDate: '2027-03-13', status: 'PAID' }]);
    await s.run('sync');
    expect(later).toMatchObject({ status: 'Paid', outstandingAmount: 0 });
    expect(s.db.rows('scheduledAutomationJob').find((j) => j.id === 'due-job')!.status).toBe('Cancelled');
    expect(s.send).not.toHaveBeenCalled();
  });

  it('retries temporary failures, then gives up with a reason and keeps its place', async () => {
    const s = await backfilled();
    s.api.failures = 2;
    expect((await s.run('sync')).status).toBe('Synced');
    expect(s.sleep).toHaveBeenCalledTimes(2);

    s.api.failures = 99;
    const before = s.db.tables.externalPullState![0]!.lastSyncAt;
    s.at(ist('11', '02:30'));
    await s.pull.runNightly();
    const state = s.db.tables.externalPullState![0]!;
    expect(state).toMatchObject({ runningSince: null, lastSyncAt: before });
    expect(state.lastRun).toMatchObject({ status: 'Failed', message: 'The server failed (HTTP 503)' });

    // Tried again an hour later, three times in all.
    for (const time of ['03:00', '03:35', '04:40', '05:45']) {
      s.at(ist('11', time));
      await s.pull.runNightly();
    }
    expect(state.nightlyAttempts).toBe(3);
    expect(JSON.stringify(s.db.tables)).not.toContain(TOKEN);
  });

  it('refuses a second run while one is in progress', async () => {
    const s = await backfilled();
    s.db.tables.externalPullState![0]!.runningSince = ist('10', '13:59');
    await expect(s.run('sync')).rejects.toThrow('already in progress');
  });

  it('asks for a new backfill after the address changes', async () => {
    const s = await backfilled();
    s.db.tables.externalIntegration![0]!.apiEndpoint = 'https://new.client.example/export';
    expect(await s.pull.status(I1, admin)).toMatchObject({ nightly: false, backfilledAt: null });
    expect((await s.run('sync')).mode).toBe('backfill');
  });
});
