/**
 * AD-3: leads, replies and bookings cover the same days as the synced spend.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { parseEnv } from '../../src/config/env';
import { adWindow } from '../../src/modules/integrations/adWindow';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';

const url = process.env.TEST_DATABASE_URL;
if (url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') {
    throw new Error(`Refusing to run: TEST_DATABASE_URL host must be 127.0.0.1, got ${host}`);
  }
  process.env.DATABASE_URL = url;
}

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-chars',
  JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-chars',
  CREDENTIALS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

describe('ad windows', () => {
  const now = new Date('2026-03-10T20:00:00Z'); // already 11 March in Kolkata

  it('counts whole days in the account time zone, without today', () => {
    expect(adWindow(undefined, 'Asia/Kolkata', now)).toMatchObject({ since: '2026-02-09', until: '2026-03-10' });
    expect(adWindow({ datePreset: 'last_month' }, 'UTC', now)).toMatchObject({ since: '2026-02-01', until: '2026-02-28' });
    expect(adWindow({ datePreset: 'maximum' }, 'UTC', now)).toBeNull();
  });
});

describe.skipIf(!url)('ad totals (real PostgreSQL)', () => {
  let db: PrismaClient;

  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('leaves out older leads, replies and bookings and works out Google cost per lead', async () => {
    const tag = crypto.randomUUID();
    const { id: customerId } = await db.customer.create({
      data: { workspaceCode: tag, companyName: 'Ads', contactPerson: 'T', email: `${tag}@example.test`, phone: '+10000000000' },
    });
    const channel = await db.channelAccount.create({
      data: { customerId, channelType: 'WhatsApp', status: 'connected', businessName: 'T', phoneOrUsername: '+10000000000', phoneNumberId: tag.slice(0, 32) },
    });
    const window = { since: '2026-02-01', until: '2026-02-28', timeZone: 'UTC' };
    await db.metaAdsWorkspace.create({
      data: {
        customerId,
        campaignsSnapshot: [
          { id: 'g-1', platform: 'google', name: 'Search', spend: 300, leadsCount: 0, cpl: 0, window },
        ],
      },
    });

    const inside = new Date('2026-02-10T10:00:00Z');
    const before = new Date('2026-01-10T10:00:00Z');
    const addLead = async (phone: string, createdAt: Date, activityAt: Date) => {
      const lead = await db.lead.create({
        data: { customerId, name: phone, phone, source: 'Google Ads', externalCampaignId: 'g-1', createdAt },
      });
      const conversation = await db.conversation.create({
        data: { customerId, channelAccountId: channel.id, channel: 'WhatsApp', externalContactId: phone.slice(1), leadId: lead.id, lastInboundAt: activityAt },
      });
      await db.message.create({
        data: { customerId, conversationId: conversation.id, senderType: 'Customer', messageType: 'text', body: 'hi', status: 'delivered', createdAt: activityAt },
      });
      await db.appointment.create({
        data: { customerId, customerName: phone, phone, appointmentType: 'Visit', scheduledDate: '2026-02-12', scheduledTime: '10:00', source: 'Manual', createdAt: activityAt },
      });
    };
    await addLead('+919700000001', inside, inside);
    await addLead('+919700000002', before, before); // old lead
    await addLead('+919700000003', inside, new Date('2026-03-05T10:00:00Z')); // answered and booked later

    const service = new IntegrationsService(() => db, env);
    const view = await service.getMetaAds({ userId: crypto.randomUUID(), role: 'CUSTOMER_ADMIN', tenantCustomerId: customerId } as never);

    expect(view.attribution).toMatchObject({ totalLeads: 2, repliedLeads: 1, bookedAppointments: 1 });
    expect(view.campaigns[0]).toMatchObject({ leadsCount: 2, cpl: 150 });
  });
});
