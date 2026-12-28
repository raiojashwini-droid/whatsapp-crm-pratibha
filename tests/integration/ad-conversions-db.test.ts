/**
 * AD-4 click capture, queuing and sending against a real PostgreSQL, with a fake Meta.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { AppointmentsService } from '../../src/modules/appointments/appointments.service';
import { queueConversion, resolveClickCampaigns } from '../../src/modules/integrations/conversions';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { LeadsService } from '../../src/modules/leads/leads.service';
import { WebhooksService } from '../../src/modules/webhooks/webhooks.service';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

const base = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PREFIX: '/api/v1',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-characters',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
};
// The lead and booking services read the process environment
Object.assign(process.env, base);
const env = parseEnv(base);
const DAY = 86_400_000;

type Reply = 'ok' | 'rejected' | 'server-error' | 'timeout' | 'rate-limited' | 'refused';

describe.skipIf(!url)('ad conversions (real PostgreSQL)', () => {
  let db: PrismaClient;
  let ads: IntegrationsService;
  let leads: LeadsService;
  let appointments: AppointmentsService;
  let webhooks: WebhooksService;
  let replies: Reply[] = [];
  let sent: Array<{ url: string; body: any }> = [];

  const fakeMeta: typeof fetch = async (input, init) => {
    const target = String(input);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    if (target.includes('/dataset')) return json({ id: 'ds-1' });
    if (target.includes('?fields=campaign')) return json({ campaign: { id: 'camp-7' } });
    if (!target.includes('/events')) return json({}, 404);

    sent.push({ url: target, body: JSON.parse(String(init?.body)) });
    const reply = replies.shift() ?? 'ok';
    if (reply === 'rejected') return json({ error: { message: 'Invalid parameter', code: 100 } }, 400);
    if (reply === 'server-error') return json({ error: { message: 'Meta broke', code: 2 } }, 500);
    if (reply === 'rate-limited') return json({ error: { message: 'Slow down', code: 4 } }, 429);
    if (reply === 'timeout') throw new DOMException('timed out', 'TimeoutError');
    if (reply === 'refused') throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    return json({ events_received: 1, fbtrace_id: 'trace-1' });
  };

  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: url! } } });
    ads = new IntegrationsService(() => db, env, fakeMeta);
    leads = new LeadsService(() => db);
    appointments = new AppointmentsService(() => db);
    webhooks = new WebhooksService(() => db, env);
  });
  afterAll(async () => db.$disconnect());
  beforeEach(async () => {
    replies = [];
    sent = [];
    // Rows left waiting by an earlier test must not be sent during this one
    await db.conversionEvent.deleteMany({});
  });

  const workspace = async ({ sharing = true } = {}) => {
    const tag = `cv${crypto.randomUUID().replace(/-/g, '')}`;
    const customer = await db.customer.create({
      data: {
        workspaceCode: tag,
        companyName: 'Test Co',
        contactPerson: 'Tester',
        email: `${tag}@example.test`,
        phone: '+10000000000',
      },
    });
    // Another test file may be seeding the same role
    await db.role.createMany({
      data: [{ code: 'CUSTOMER_ADMIN', dashboardTier: 'CUSTOMER_ADMIN', name: 'Admin' }],
      skipDuplicates: true,
    });
    const role = await db.role.findUniqueOrThrow({ where: { code: 'CUSTOMER_ADMIN' } });
    const user = await db.user.create({
      data: { customerId: customer.id, roleId: role.id, name: 'Admin', email: `u-${tag}@example.test`, passwordHash: 'x' },
    });
    const phoneNumberId = tag.slice(0, 32);
    const channel = await db.channelAccount.create({
      data: {
        customerId: customer.id,
        channelType: 'WhatsApp',
        status: 'connected',
        businessName: 'Test',
        phoneOrUsername: '+10000000000',
        phoneNumberId,
        wabaId: `waba-${tag.slice(0, 12)}`,
        accessTokenEncrypted: encryptSecret('wa-token', env),
      },
    });
    const actor = {
      userId: user.id,
      role: ACTIVE_ROLES.CUSTOMER_ADMIN,
      dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN,
      tenantCustomerId: customer.id,
    };
    if (sharing) await ads.upsertMetaAds({ conversionFeedback: true, acceptDataSharing: true }, actor);

    const phone = `9198${String(crypto.randomInt(10_000_000, 99_999_999))}`;
    const adMessage = (clickId: string, at: Date, adId = 'ad-1') =>
      webhooks.processMetaWebhook({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: phoneNumberId },
                  contacts: [{ wa_id: phone, profile: { name: 'Asha Verma' } }],
                  messages: [
                    {
                      id: `wamid.${tag}.${clickId}`,
                      from: phone,
                      timestamp: String(Math.floor(at.getTime() / 1000)),
                      type: 'text',
                      text: { body: 'Hello' },
                      referral: { source_id: adId, source_type: 'ad', ctwa_clid: clickId },
                    },
                  ],
                },
              },
            ],
          },
        ],
      } as never);
    const lead = () => db.lead.findFirstOrThrow({ where: { customerId: customer.id, deletedAt: null } });
    const qualify = async () =>
      leads.update((await lead()).id, { stage: 'Qualified' }, actor as never);
    const events = () =>
      db.conversionEvent.findMany({
        where: { customerId: customer.id },
        include: { adClick: true },
        orderBy: { createdAt: 'asc' },
      });

    return { customerId: customer.id, channel, actor, phone, adMessage, lead, qualify, events };
  };
  const ago = (ms: number) => new Date(Date.now() - ms);

  it('keeps every click, credits the latest one before the event, and sends only the click ID once', async () => {
    const w = await workspace();
    await w.adMessage('click-old', ago(3 * DAY));
    await w.adMessage('click-latest', ago(DAY));
    await w.adMessage('click-latest', ago(DAY));
    await w.adMessage('click-after', new Date(Date.now() + DAY));
    expect(await db.adClick.count({ where: { customerId: w.customerId } })).toBe(3);

    await w.qualify();
    await leads.update((await w.lead()).id, { stage: 'New' }, w.actor as never);
    await w.qualify();
    const queued = await w.events();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ eventName: 'QualifiedLead', adClick: { ctwaClid: 'click-latest' } });

    // Two senders running at once
    await Promise.all([ads.processDueConversionEvents(), ads.processDueConversionEvents()]);
    await ads.processDueConversionEvents();

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toContain('/ds-1/events');
    expect(sent[0]!.body).toEqual({
      data: [
        {
          event_name: 'QualifiedLead',
          event_time: Math.floor(queued[0]!.eventTime.getTime() / 1000),
          event_id: queued[0]!.id,
          action_source: 'business_messaging',
          messaging_channel: 'whatsapp',
          user_data: { whatsapp_business_account_id: w.channel.wabaId, ctwa_clid: 'click-latest' },
        },
      ],
    });
    expect(JSON.stringify(sent[0]!.body)).not.toContain(w.phone);
    expect((await w.events())[0]).toMatchObject({ status: 'Sent', fbtraceId: 'trace-1' });
    expect((await db.channelAccount.findUniqueOrThrow({ where: { id: w.channel.id } })).capiDatasetId).toBe('ds-1');
  });

  it('sends LeadSubmitted once for a booking', async () => {
    const w = await workspace();
    await w.adMessage('click-book', ago(DAY));
    const book = () =>
      appointments.create(
        {
          customerName: 'Asha',
          phone: `+${w.phone}`,
          appointmentType: 'Consultation',
          scheduledDate: '2027-01-10',
          scheduledTime: '10:00',
          source: 'Manual',
        },
        w.actor as never
      );
    await book();
    await book();
    await ads.processDueConversionEvents();

    expect(sent.map((s) => s.body.data[0].event_name)).toEqual(['LeadSubmitted']);
  });

  it('counts an old click within the limit, and limits how old an event may be', async () => {
    const w = await workspace();
    await w.adMessage('click-30d', ago(30 * DAY));
    const leadId = (await w.lead()).id;

    await queueConversion(db, { customerId: w.customerId, leadIds: [leadId], eventName: 'QualifiedLead', eventTime: new Date() }, 14);
    expect(await w.events()).toHaveLength(0);

    await w.qualify();
    await ads.processDueConversionEvents();
    expect((await w.events())[0]!.status).toBe('Sent');

    await queueConversion(db, { customerId: w.customerId, leadIds: [leadId], eventName: 'LeadSubmitted', eventTime: ago(8 * DAY) });
    await ads.processDueConversionEvents();
    expect((await w.events())[1]).toMatchObject({ status: 'Failed', lastError: expect.stringContaining('7 days') });
    expect(sent).toHaveLength(1);
  });

  it('checks the switch and opt-out when queuing and again when sending', async () => {
    const off = await workspace({ sharing: false });
    await off.adMessage('click-off', ago(DAY));
    // Saved as on before this release, with no accepted notice
    await db.metaAdsWorkspace.upsert({
      where: { customerId: off.customerId },
      update: { conversionFeedback: true },
      create: { customerId: off.customerId, conversionFeedback: true },
    });
    expect((await ads.getMetaAds(off.actor)).conversionFeedback).toBe(false);
    await off.qualify();
    expect(await off.events()).toHaveLength(0);

    const stopped = await workspace();
    await stopped.adMessage('click-stop', ago(DAY));
    await stopped.qualify();
    await db.conversation.updateMany({ where: { customerId: stopped.customerId }, data: { optedOut: true } });
    const switched = await workspace();
    await switched.adMessage('click-switch', ago(DAY));
    await switched.qualify();
    await ads.upsertMetaAds({ conversionFeedback: false }, switched.actor);

    await ads.processDueConversionEvents();
    expect((await stopped.events())[0]!.status).toBe('Skipped');
    expect((await switched.events())[0]!.status).toBe('Skipped');
    expect(sent).toHaveLength(0);

    const already = await workspace();
    await already.adMessage('click-already', ago(DAY));
    await db.lead.updateMany({ where: { customerId: already.customerId }, data: { consentStatus: 'Opted_Out' } });
    await already.qualify();
    expect(await already.events()).toHaveLength(0);
  });

  it.each([
    ['rejected', 'Failed'],
    ['server-error', 'Unknown'],
    ['timeout', 'Unknown'],
    ['rate-limited', 'Pending'],
    ['refused', 'Pending'],
  ] as const)('a %s reply leaves the event %s', async (reply, status) => {
    const w = await workspace();
    await w.adMessage(`click-${reply}`, ago(DAY));
    await w.qualify();
    replies = [reply];

    await ads.processDueConversionEvents();
    expect((await w.events())[0]!.status).toBe(status);

    await db.conversionEvent.updateMany({ where: { customerId: w.customerId }, data: { nextAttemptAt: ago(1000) } });
    await ads.processDueConversionEvents();
    expect(sent).toHaveLength(status === 'Pending' ? 2 : 1);
    expect((await w.events())[0]!.status).toBe(status === 'Pending' ? 'Sent' : status);
  });

  it('gives up after five rejections for rate limit, never resends an interrupted send, and shows both', async () => {
    const w = await workspace();
    await w.adMessage('click-limit', ago(DAY));
    await w.qualify();
    replies = Array<Reply>(5).fill('rate-limited');
    for (let i = 0; i < 6; i += 1) {
      await db.conversionEvent.updateMany({ where: { customerId: w.customerId }, data: { nextAttemptAt: ago(1000) } });
      await ads.processDueConversionEvents();
    }
    expect(sent).toHaveLength(5);

    const click = await db.adClick.findFirstOrThrow({ where: { customerId: w.customerId } });
    await db.conversionEvent.create({
      data: {
        customerId: w.customerId,
        leadId: click.leadId,
        adClickId: click.id,
        eventName: 'LeadSubmitted',
        eventTime: new Date(),
        status: 'Sending',
        claimedAt: ago(DAY),
      },
    });
    await ads.processDueConversionEvents();
    expect(sent).toHaveLength(5);

    const seen = await ads.listConversionEvents(w.actor);
    expect(seen.counts).toEqual({ Failed: 1, Unknown: 1 });
    expect(seen.problems.map((p) => p.status).sort()).toEqual(['Failed', 'Unknown']);
    expect(seen.problems[0]!.leadName).toBe('Asha Verma');

    const other = await workspace();
    expect(await ads.listConversionEvents(other.actor)).toEqual({ counts: {}, problems: [] });
  });

  it('includes ad leads in campaign reporting and keeps clicks through a lead merge', async () => {
    const w = await workspace();
    await w.adMessage('click-report', ago(DAY), 'ad-77');
    await resolveClickCampaigns(db, new MetaGraphClient(env, fakeMeta), w.customerId, 'ads-token');

    const report = (await ads.getMetaAds(w.actor)).attribution;
    expect(report.totalLeads).toBe(1);
    expect(report.byCampaign['camp-7']).toMatchObject({ leadsCount: 1 });

    const source = await w.lead();
    const target = await db.lead.create({
      data: { customerId: w.customerId, name: 'Asha V', phone: '+910000000001', source: 'Manual' },
    });
    await leads.merge(target.id, { sourceLeadId: source.id }, w.actor as never);
    expect(await db.adClick.count({ where: { leadId: target.id } })).toBe(1);
  });
});
