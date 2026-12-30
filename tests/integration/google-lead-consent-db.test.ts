/**
 * AD-2 Google lead forms against a real PostgreSQL: consent, test leads and leads without a phone.
 * Skipped unless TEST_DATABASE_URL points at a migrated database on 127.0.0.1.
 */
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('argon2', () => ({ default: {} }));

import { encryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { IngestService } from '../../src/modules/ingest/ingest.service';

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

describe.skipIf(!url)('Google lead forms (real PostgreSQL)', () => {
  let db: PrismaClient;
  let service: IngestService;

  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: url as string } } });
    service = new IngestService(() => db, env);
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  async function workspace() {
    const tag = crypto.randomUUID();
    const { id } = await db.customer.create({
      data: {
        workspaceCode: tag, companyName: 'Ads', contactPerson: 'T', email: `${tag}@example.test`,
        phone: '+10000000000',
      },
    });
    await db.leadSource.create({
      data: {
        customerId: id, sourceKey: 'google_ads', name: 'Google Ads', enabled: true,
        credentialsEncrypted: { encrypted: encryptSecret(JSON.stringify({ webhookKey: 'k' }), env) },
      },
    });
    return id;
  }

  const lead = (columns: Record<string, string>, extra: Record<string, unknown> = {}) => ({
    lead_id: crypto.randomUUID(),
    google_key: 'k',
    user_column_data: Object.entries(columns).map(([column_id, string_value]) => ({ column_id, string_value })),
    ...extra,
  });
  const consentOf = async (customerId: string) => [
    (await db.contact.findFirstOrThrow({ where: { customerId } })).consentStatus,
    (await db.lead.findFirstOrThrow({ where: { customerId } })).consentStatus,
  ];

  it('is Consent_Pending without a consent answer and Opted_In with one', async () => {
    const without = await workspace();
    await service.ingestGoogleAdsWebhook(without, lead({ PHONE_NUMBER: '+919777000001' }));
    expect(await consentOf(without)).toEqual(['Consent_Pending', 'Consent_Pending']);

    const agreed = await workspace();
    await service.ingestGoogleAdsWebhook(
      agreed,
      lead({ PHONE_NUMBER: '+919777000002', whatsapp_opt_in: 'Yes' })
    );
    expect(await consentOf(agreed)).toEqual(['Opted_In', 'Opted_In']);
  });

  it('saves nothing for a test lead', async () => {
    const id = await workspace();
    const result = await service.ingestGoogleAdsWebhook(
      id,
      lead({ PHONE_NUMBER: '+919777000003' }, { is_test: true })
    );
    expect(result).toMatchObject({ test: true, receivedFields: ['PHONE_NUMBER'] });
    expect(await db.lead.count({ where: { customerId: id } })).toBe(0);
    expect(await db.contact.count({ where: { customerId: id } })).toBe(0);
    expect(await db.inboundEventReceipt.count({ where: { customerId: id } })).toBe(0);
  });

  it('keeps leads without a usable phone, once each, and never merges them', async () => {
    const id = await workspace();
    const first = lead({ FULL_NAME: 'A', EMAIL: 'a@example.test' });
    await Promise.all([
      service.ingestGoogleAdsWebhook(id, first),
      service.ingestGoogleAdsWebhook(id, first),
    ]);
    await service.ingestGoogleAdsWebhook(id, lead({ FULL_NAME: 'B', PHONE_NUMBER: 'call me' }));
    const leads = await db.lead.findMany({ where: { customerId: id }, orderBy: { name: 'asc' } });
    expect(leads.map((l) => [l.name, l.phone, l.consentStatus])).toEqual([
      ['A', '', 'Consent_Pending'],
      ['B', '', 'Consent_Pending'],
    ]);
    expect(await db.contact.count({ where: { customerId: id } })).toBe(0);
  });
});
