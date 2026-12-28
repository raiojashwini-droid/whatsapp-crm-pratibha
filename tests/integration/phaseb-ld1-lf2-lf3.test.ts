import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ROLES, DASHBOARD_TIERS } from '../../src/common/constants/roles';
import { encryptSecret, decryptSecret } from '../../src/common/utils/crypto';
import { parseEnv } from '../../src/config/env';
import { ContactsService } from '../../src/modules/contacts/contacts.service';
import { GoogleService } from '../../src/modules/google/google.service';
import { IntegrationsService } from '../../src/modules/integrations/integrations.service';
import { parseOptInTimestamp, SHEETS_WRITE_SCOPE } from '../../src/modules/integrations/sheetSync';
import { LeadsService } from '../../src/modules/leads/leads.service';

const env = parseEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
  GOOGLE_CLIENT_ID: 'google-client-id-12345',
  GOOGLE_CLIENT_SECRET: 'google-client-secret-12345',
  GOOGLE_PLACES_API_KEY: 'test-places-key-123456',
});
const CUST = '11111111-1111-4111-8111-111111111111';
const actor = { userId: 'u1', role: ACTIVE_ROLES.CUSTOMER_ADMIN, tenantCustomerId: CUST };

describe('LD-1 opt-in timestamp', () => {
  it('reads ISO and DD/MM/YYYY, using IST when there is no time zone', () => {
    expect(parseOptInTimestamp('2026-03-05T10:00:00Z')?.toISOString()).toBe('2026-03-05T10:00:00.000Z');
    expect(parseOptInTimestamp('2026-03-05 10:00')?.toISOString()).toBe('2026-03-05T04:30:00.000Z');
    expect(parseOptInTimestamp('05/03/2026 10:00:00')?.toISOString()).toBe('2026-03-05T04:30:00.000Z');
    expect(parseOptInTimestamp('5/3/2026, 2:15 PM')?.toISOString()).toBe('2026-03-05T08:45:00.000Z');
  });

  it('rejects impossible, unreadable and future values', () => {
    for (const bad of ['', 'yes', '31/02/2026', '2026-13-01', '05/03/2026 25:00', '01/01/2999', 'March 5 2026']) {
      expect(parseOptInTimestamp(bad)).toBeNull();
    }
  });
});

function sheetHarness(options: { scope?: string; writeStatus?: number; metadata?: Record<string, unknown> } = {}) {
  const source: Record<string, any> = {
    id: 'ls-1',
    customerId: CUST,
    sourceKey: 'google_sheets',
    enabled: true,
    connected: true,
    receivedCount: 0,
    fieldMapping: { _spreadsheetId: 'sheet-1', _sheetName: 'Leads' },
    metadata: { syncIntervalMinutes: 15, ...options.metadata },
    credentialsEncrypted: {
      encrypted: encryptSecret(JSON.stringify({ accessToken: 'token-abc', scope: options.scope ?? '' }), env),
    },
  };
  const leads: Array<Record<string, any>> = [];
  const prisma = {
    leadSource: {
      findUnique: async () => source,
      findMany: async () => [source],
      update: async ({ data }: { data: Record<string, any> }) => {
        const { receivedCount, ...rest } = data;
        Object.assign(source, rest);
        if (receivedCount) source.receivedCount += receivedCount.increment;
        return source;
      },
      upsert: async ({ update }: { update: Record<string, any> }) => Object.assign(source, update),
    },
    lead: {
      findFirst: async ({ where }: { where: Record<string, any> }) =>
        leads.find((l) => l.phone === (where.phoneNormalized ?? where.phone)) ?? null,
      create: async ({ data }: { data: Record<string, any> }) => {
        const lead = { id: `lead-${leads.length + 1}`, deletedAt: null, ...data };
        leads.push(lead);
        return lead;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) =>
        Object.assign(leads.find((l) => l.id === where.id)!, data),
    },
  };
  const sheet: string[][] = [['Name', 'Phone', 'Opt-In Text', 'Opt-In Time', 'CRM Status']];
  const writes: Array<{ range: string; values: string[][] }> = [];
  const messaged: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/values:batchUpdate')) {
      writes.push(...JSON.parse(String(init?.body)).data);
      return new Response('{}', { status: options.writeStatus ?? 200 });
    }
    return new Response(JSON.stringify({ values: sheet }), { status: 200 });
  }) as typeof fetch;
  const automations = {
    fireEventTrigger: async (input: { recipientPhone: string }) => {
      messaged.push(input.recipientPhone);
    },
  };
  const service = new IntegrationsService(() => prisma as unknown as PrismaClient, env, fetchImpl);
  (service as unknown as { automationsService: unknown }).automationsService = automations;
  return { service, source, leads, sheet, writes, messaged, sync: () => service.syncGoogleSheets(actor) };
}

const optedRow = (name: string, phone: string) => [name, phone, 'I agree to WhatsApp messages', '05/03/2026 10:00'];

describe('LD-1 Google Sheets sync', () => {
  it('marks Opted_In only with text and timestamp, and messages nobody on first connect', async () => {
    const h = sheetHarness();
    h.sheet.push(
      optedRow('Proof', '+919800000001'),
      ['Text only', '+919800000002', 'I agree'],
      ['Said no', '+919800000003', 'No', '05/03/2026']
    );

    await h.sync();

    expect(h.leads.map((l) => l.consentStatus)).toEqual(['Opted_In', 'Consent_Pending', 'Consent_Pending']);
    expect(h.leads[0]!.consentDate.toISOString()).toBe('2026-03-05T04:30:00.000Z');
    expect(h.messaged).toEqual([]);
  });

  it('processes only new or changed rows and welcomes new opted-in rows once', async () => {
    const h = sheetHarness();
    h.sheet.push(['Old', '+919800000001']);
    await h.sync();

    h.sheet.push(optedRow('New opted', '+919800000002'), ['New, no proof', '+919800000003']);
    await h.sync();
    expect(h.messaged).toEqual(['+919800000002']);
    const touches = () => h.leads[1]!.attributionMeta.touchpoints.length;
    const before = touches();

    await h.sync();
    expect(touches()).toBe(before);

    // Consent arrives later: the new row is welcomed, the row that predates connecting is not.
    h.sheet[1] = optedRow('Old', '+919800000001');
    h.sheet[3] = optedRow('New, no proof', '+919800000003');
    await h.sync();
    await h.sync();
    expect(h.messaged).toEqual(['+919800000002', '+919800000003']);
    expect(h.leads.map((l) => l.consentStatus)).toEqual(['Opted_In', 'Opted_In', 'Opted_In']);
  });

  it('never re-opts-in a lead that opted out', async () => {
    const h = sheetHarness();
    await h.sync();
    h.sheet.push(['Person', '+919800000001']);
    await h.sync();
    h.leads[0]!.consentStatus = 'Opted_Out';
    h.sheet[1] = optedRow('Person', '+919800000001');
    await h.sync();
    expect(h.leads[0]!.consentStatus).toBe('Opted_Out');
    expect(h.messaged).toEqual([]);
  });

  it('keeps the write-back off by default', async () => {
    const h = sheetHarness({ scope: SHEETS_WRITE_SCOPE });
    h.sheet.push(optedRow('A', '+919800000001'));
    await h.sync();
    expect(h.writes).toEqual([]);
  });

  it('writes only empty or own status cells when turned on, and stays stable', async () => {
    const h = sheetHarness({ scope: SHEETS_WRITE_SCOPE, metadata: { writeBackEnabled: true } });
    h.sheet.push(
      optedRow('A', '+919800000001'),
      ['B', '+919800000002', '', '', 'Called by Ravi'],
      ['C', 'abc']
    );
    await h.sync();
    expect(h.writes).toEqual([
      { range: "'Leads'!E2", values: [['Imported - opted in']] },
      { range: "'Leads'!E4", values: [['Not imported - invalid phone']] },
    ]);

    h.sheet[1]![4] = 'Imported - opted in';
    h.sheet[3]![4] = 'Not imported - invalid phone';
    h.writes.length = 0;
    const second = await h.sync();
    expect(h.writes).toEqual([]);
    expect(second.importedLeads).toBe(0);
  });

  it('does not stop the sync when write-back fails or permission is missing', async () => {
    const failing = sheetHarness({ scope: SHEETS_WRITE_SCOPE, writeStatus: 403, metadata: { writeBackEnabled: true } });
    failing.sheet.push(optedRow('A', '+919800000001'));
    await expect(failing.sync()).resolves.toMatchObject({ importedLeads: 1 });
    expect(failing.source.metadata.writeBackError).toContain('403');
    expect(failing.source.lastTestStatus).toBe('Success');

    const readOnly = sheetHarness({
      scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      metadata: { writeBackEnabled: true },
    });
    readOnly.sheet.push(optedRow('A', '+919800000001'));
    await expect(readOnly.sync()).resolves.toMatchObject({ importedLeads: 1 });
    expect(readOnly.writes).toEqual([]);
    expect(readOnly.source.metadata.writeBackError).toContain('permission');
  });

  it('syncs on every scheduler tick despite an older 15 minute setting', async () => {
    const h = sheetHarness();
    h.source.lastSyncAt = new Date(Date.now() - 60_000);
    await expect(h.service.runScheduledGoogleSheetsSync()).resolves.toMatchObject({ tenantsProcessed: 1 });
  });

  it('asks for edit access only for write-back', () => {
    const { service } = sheetHarness();
    const scopes = (writeBack?: boolean) =>
      new URL(service.getGoogleSheetsOAuthUrl(actor, writeBack).url).searchParams.get('scope')!.split(' ');
    expect(scopes()).toContain('https://www.googleapis.com/auth/spreadsheets.readonly');
    expect(scopes()).not.toContain(SHEETS_WRITE_SCOPE);
    expect(scopes(true)).toContain(SHEETS_WRITE_SCOPE);
  });

  it('keeps sync state out of responses and safe from a browser save', async () => {
    const h = sheetHarness();
    await h.sync();
    const state = h.source.metadata._sheetSync;
    const saved = await h.service.upsertLeadSource('google_sheets', { metadata: { writeBackEnabled: true } }, actor);
    expect(h.source.metadata._sheetSync).toEqual(state);
    expect(saved.metadata).toEqual({ writeBackEnabled: true });
    const [listed] = await h.service.listLeadSources(actor);
    expect(listed!.metadata).toEqual({ writeBackEnabled: true });
    expect(decryptSecret(h.source.credentialsEncrypted.encrypted, env)).toContain('token-abc');
  });
});

function placesHarness(detailStatus = 200) {
  const searches: Array<Record<string, any>> = [];
  const charges: number[] = [];
  const refunds: number[] = [];
  const calls: string[] = [];
  const biz = { id: 'biz-1', customerId: CUST, placeId: 'ChIJ_1', name: 'ChIJ_1', phone: null, rating: null, source: 'Google Places API' };
  const prisma = {
    googleExtractedBusiness: {
      findFirst: async () => biz,
      findMany: async () => [biz],
      count: async () => 1,
      update: async () => biz,
    },
    googlePlacesSearch: {
      findMany: async () => searches,
      create: async ({ data }: { data: Record<string, any> }) => {
        const row = { id: `s-${searches.length + 1}`, createdAt: new Date(), ...data };
        searches.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, any> }) =>
        Object.assign(searches.find((s) => s.id === where.id)!, data),
    },
    messagePricing: { findUnique: async () => ({ unitPrice: '0.25' }) },
  };
  const walletService = {
    deductForMessage: async () => {
      charges.push(0.25);
      return { ok: true, deducted: 0.25 };
    },
    refundSearchDeduction: async () => {
      refunds.push(0.25);
      return { ok: true };
    },
  };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ id: 'ChIJ_1', displayName: { text: 'Apex' } }), { status: detailStatus });
  }) as typeof fetch;
  const service = new GoogleService(() => prisma as unknown as PrismaClient, env, {
    walletService: walletService as never,
    fetchImpl,
    dailySearchLimit: 2,
  });
  return { service, searches, charges, refunds, calls };
}

describe('LF-2 Place ID only', () => {
  it('makes no Google call when listing', async () => {
    const h = placesHarness();
    await h.service.listBusinesses(CUST, { page: 1, limit: 20 });
    expect(h.calls).toEqual([]);
    expect(h.charges).toEqual([]);
  });

  it('charges one opened lead once, with attribution, and counts it in the quota', async () => {
    const h = placesHarness();
    const [first] = await Promise.all([
      h.service.getBusinessLiveDetails(CUST, 'biz-1'),
      h.service.getBusinessLiveDetails(CUST, 'biz-1'),
    ]);
    await h.service.getBusinessLiveDetails(CUST, 'biz-1');
    expect(first.liveDetails?.attribution).toBe('Powered by Google');
    expect(h.charges).toHaveLength(1);
    expect(h.searches.filter((s) => s.status === 'DetailView')).toHaveLength(1);
  });

  it('refuses when the daily quota is used up, without calling Google', async () => {
    const h = placesHarness();
    h.searches.push({ createdAt: new Date(), status: 'Completed' }, { createdAt: new Date(), status: 'Completed' });
    await expect(h.service.getBusinessLiveDetails(CUST, 'biz-1')).rejects.toThrow('quota');
    expect(h.calls).toEqual([]);
    expect(h.charges).toEqual([]);
  });

  it('refunds a failed lookup', async () => {
    const h = placesHarness(500);
    await expect(h.service.getBusinessLiveDetails(CUST, 'biz-1')).rejects.toThrow('500');
    expect(h.refunds).toHaveLength(1);
    expect(h.searches[0]!.status).toBe('DetailFailed');
  });

  it('imports nothing from Google when the team has not entered its own contact', async () => {
    const h = placesHarness();
    const result = await h.service.importBusinessesToLeads(
      CUST,
      { businessIds: ['biz-1'], duplicateStrategy: 'skip', optInRecorded: true, optInText: 'Signed form' },
      'u1'
    );
    expect(result).toMatchObject({ imported: 0, skippedNoPhone: 1 });
    expect(h.calls).toEqual([]);
  });
});

describe('LF-2 scraper results, owner and notes', () => {
  const PLACE_ID = 'ChIJtestplace000000000000001';
  const csv = [
    'title,phone,cid,place_id',
    `Apex,+919800000001,1651958,${PLACE_ID}`,
    'No place id,+919800000002,16519582940102929223,',
    'Data id only,+919800000003,1,0x14e732fd76f0d90d:0xe5415928d6702b47',
  ].join('\r\n');

  it('saves only the Place ID, skips rows without one and leaves existing data alone', async () => {
    const upserts: any[] = [];
    const prisma = {
      googleExtractedBusiness: { upsert: async (args: any) => upserts.push(args) },
      googlePlacesSearch: { updateMany: async () => ({ count: 1 }) },
    };
    const goClient = { getJob: async () => ({ status: 'ok' }), downloadCsv: async () => csv, deleteJob: async () => {} };
    const service = new GoogleService(() => prisma as unknown as PrismaClient, env, {
      goScraperClient: goClient as never,
      walletService: {} as never,
    });
    await service.processSearchJob({ customerId: CUST, searchId: 's1', externalJobId: 'j1', extractEmails: true, chargedAmount: 0 });

    expect(upserts).toHaveLength(1);
    expect(upserts[0].create).toEqual({
      customerId: CUST,
      searchId: 's1',
      name: PLACE_ID,
      placeId: PLACE_ID,
      source: 'Google Scraper (Place ID)',
      status: 'Extracted',
    });
    expect(upserts[0].update).toEqual({ searchId: 's1' });
  });

  it('explains why details cannot open without a Places key, and charges nothing', async () => {
    const biz = { id: 'biz-1', customerId: CUST, placeId: PLACE_ID, rating: null, source: 'Google Scraper (Place ID)' };
    let calls = 0;
    const prisma = { googleExtractedBusiness: { findFirst: async () => biz } };
    const service = new GoogleService(
      () => prisma as unknown as PrismaClient,
      { ...env, GOOGLE_PLACES_API_KEY: undefined },
      { walletService: {} as never, fetchImpl: (async () => (calls++, new Response('{}'))) as typeof fetch }
    );
    const result = await service.getBusinessLiveDetails(CUST, 'biz-1');
    expect(result.liveDetails).toBeNull();
    expect(result.detailsMessage).toContain('not charged');
    expect(calls).toBe(0);
  });

  it('saves owner and notes only for a user of the same workspace', async () => {
    const updates: any[] = [];
    const prisma = {
      googleExtractedBusiness: {
        findFirst: async () => ({ id: 'biz-1' }),
        update: async (args: any) => (updates.push(args.data), args.data),
      },
      user: { findFirst: async ({ where }: any) => (where.id === 'own-user' && where.customerId === CUST ? { id: where.id } : null) },
    };
    const service = new GoogleService(() => prisma as unknown as PrismaClient, env, { walletService: {} as never });
    await service.updateBusinessStatus(CUST, 'biz-1', { ownerUserId: 'own-user', notes: 'Call Monday' });
    await expect(service.updateBusinessStatus(CUST, 'biz-1', { ownerUserId: 'other' })).rejects.toThrow('workspace');
    await service.updateBusinessStatus(CUST, 'biz-1', { status: 'Qualified' });
    expect(updates).toEqual([
      { status: undefined, ownerUserId: 'own-user', notes: 'Call Monday' },
      { status: 'Qualified', ownerUserId: undefined, notes: undefined },
    ]);
  });
});

describe('LF-3 exports', () => {
  const google = ['Google Places API', 'Google Maps Scraper', 'Google Places', 'Google Scraper (Place ID)'];
  const admin = { ...actor, dashboardTier: DASHBOARD_TIERS.CUSTOMER_ADMIN };

  it('excludes only Google sources from the leads export and keeps the caller filters', async () => {
    let where: any;
    const prisma = { lead: { findMany: async (args: any) => ((where = args.where), []) } };
    await new LeadsService(() => prisma as unknown as PrismaClient).exportCsv({ source: 'Website' } as never, admin as never);
    expect(where.NOT).toEqual({ source: { in: google } });
    expect(where.source).toBeDefined();
    expect(where.customerId).toBe(CUST);
  });

  it('keeps contacts without a source unless their lead is from Google', async () => {
    let where: any;
    const prisma = { contact: { findMany: async (args: any) => ((where = args.where), []) } };
    await new ContactsService(() => prisma as unknown as PrismaClient).exportCsv({}, admin as never);
    expect(where.AND[1]).toEqual({ OR: [{ source: null }, { source: { notIn: google } }] });
    expect(where.AND[2]).toEqual({
      NOT: { AND: [{ source: null }, { lead: { is: { source: { in: google } } } }] },
    });
  });
});
