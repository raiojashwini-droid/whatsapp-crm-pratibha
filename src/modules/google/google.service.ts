import crypto from 'node:crypto';
import { applyNewLeadSettings } from '../leads/leadAutomation';
import type { AutomationsService } from '../automations/automations.service';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { isGoogleDataSource, SCRAPER_PLACE_ID_SOURCE } from '../../common/constants/googleData';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../common/errors/AppError';
import { encryptSecret } from '../../common/utils/crypto';
import { buildCsv, parseCsv } from '../../common/utils/csv';
import {
  normalizeLeadPhoneE164,
  upsertSharedLeadSafe,
  type SharedLeadDuplicateStrategy,
} from '../leads/sharedLead.utils';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { enqueueGoogleSearchJob, type GooglePlacesSearchJobData } from '../../queues';
import { WalletService } from '../wallet/wallet.service';
import { currencyOf, resolveRate } from '../rates/rateCard';
import { GoScraperClient } from './goScraper.client';

/** GooglePlacesSearch.status values for a charged "open lead" lookup. */
const DETAIL_OK = 'DetailView';
const DETAIL_FAILED = 'DetailFailed';
/** A lookup holding its place in the daily quota while the wallet is charged. */
const DETAIL_PENDING = 'DetailPending';
const OWN_LEAD_SOURCE = 'Lead Finder';

export const upsertGoogleBusinessDtoSchema = z
  .object({
    status: z.enum(['connected', 'disconnected']).optional(),
    googleEmail: z.string().trim().email().max(191).nullable().optional(),
    placeId: z.string().trim().max(128).nullable().optional(),
    locationName: z.string().trim().max(191).nullable().optional(),
    oauthAccessToken: z.string().trim().min(8).max(2048).optional(),
  })
  .strict();

export const googlePlacesSearchDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    keyword: z.string().trim().min(2).max(191),
    category: z.string().trim().max(128).optional(),
    location: z.string().trim().max(191).optional(),
    radiusMeters: z.coerce.number().int().min(100).max(50000).optional(),
    provider: z.enum(['auto', 'official', 'scraper']).optional().default('auto'),
    depth: z.coerce.number().int().min(1).max(20).optional().default(5),
    extractEmails: z.boolean().optional().default(true),
  })
  .strict();

export const listExtractedBusinessesQuerySchema = z.object({
  customerId: z.string().uuid().optional(),
  searchId: z.string().uuid().optional(),
  q: z.string().trim().max(191).optional(),
  category: z.string().trim().max(128).optional(),
  status: z.enum(['Extracted', 'Imported']).optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const deleteExtractedBusinessesDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    ids: z.array(z.string().uuid()).min(1).max(200),
  })
  .strict();

export const importBusinessesDtoSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    businessIds: z.array(z.string().uuid()).min(1).max(200),
    duplicateStrategy: z.enum(['skip', 'update', 'merge']).optional().default('skip'),
    optInRecorded: z.boolean().optional(),
    optInText: z.string().trim().max(255).optional(),
    /** LF-2: name and phone the team collected itself, for Places results (we keep no Google copy). */
    ownContacts: z
      .array(
        z
          .object({
            businessId: z.string().uuid(),
            name: z.string().trim().min(1).max(191),
            phone: z.string().trim().min(7).max(32),
          })
          .strict()
      )
      .max(200)
      .optional(),
  })
  .strict();

export const updateBusinessStatusDtoSchema = z
  .object({
    status: z.enum(['Extracted', 'Contacted', 'Qualified', 'Imported', 'Archived']).optional(),
    ownerUserId: z.string().uuid().nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update');

export interface ParsedGoBusinessRow {
  name: string;
  category: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
  placeId: string | null;
  rating: number | null;
  reviewCount: number;
}

export interface GoogleServiceOptions {
  goScraperClient?: GoScraperClient | null;
  walletService?: WalletService;
  fetchImpl?: typeof fetch;
  dailySearchLimit?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The Places details API takes a Place ID, not the scraper's numeric cid or 0x..:0x.. data id. */
function validPlaceId(raw: string): string | null {
  return /^(?=.*[A-Za-z])[A-Za-z0-9_-]{10,128}$/.test(raw) && !/^0x/i.test(raw) ? raw : null;
}

function extractFirstEmail(raw: string | undefined): string | null {
  if (!raw) return null;
  const parts = raw
    .split(/[,;\s]+/)
    .map((p) => p.trim())
    .filter((p) => p.includes('@') && p.length <= 191);
  return parts[0] ?? null;
}

function parseCompleteAddressJson(raw: string | undefined): { city: string | null; country: string | null } {
  if (!raw) return { city: null, country: null };
  try {
    const parsed = JSON.parse(raw) as { city?: string; country?: string; state?: string };
    return {
      city: parsed.city ? String(parsed.city).trim().slice(0, 64) : null,
      country: parsed.country ? String(parsed.country).trim().slice(0, 64) : null,
    };
  } catch {
    return { city: null, country: null };
  }
}

export function parseGoScraperCsv(csvText: string): ParsedGoBusinessRow[] {
  const { headers, rows } = parseCsv(csvText);
  if (headers.length === 0 || rows.length === 0) return [];

  const headerIndex = new Map<string, number>();
  headers.forEach((h, i) => headerIndex.set(h.toLowerCase(), i));
  const col = (row: string[], name: string): string => {
    const idx = headerIndex.get(name.toLowerCase());
    return idx !== undefined ? (row[idx] ?? '').trim() : '';
  };

  const results: ParsedGoBusinessRow[] = [];
  for (const row of rows) {
    const title = col(row, 'title');
    if (!title) continue;

    const rawPhone = col(row, 'phone');
    const normalizedPhone = rawPhone ? normalizeLeadPhoneE164(rawPhone) || rawPhone.slice(0, 32) : null;
    const rawEmail = col(row, 'emails') || col(row, 'email');
    const rawRating = Number.parseFloat(col(row, 'review_rating'));
    const rawReviews = Number.parseInt(col(row, 'review_count'), 10);
    const { city, country } = parseCompleteAddressJson(col(row, 'complete_address'));
    const placeId = validPlaceId(col(row, 'place_id'));

    results.push({
      name: title.slice(0, 191),
      category: col(row, 'category') ? col(row, 'category').slice(0, 128) : null,
      phone: normalizedPhone ? normalizedPhone.slice(0, 32) : null,
      email: extractFirstEmail(rawEmail),
      website: col(row, 'website') ? col(row, 'website').slice(0, 255) : null,
      address: col(row, 'address') ? col(row, 'address').slice(0, 255) : null,
      city,
      country,
      placeId,
      rating: Number.isFinite(rawRating) && rawRating >= 0 && rawRating <= 5 ? Number(rawRating.toFixed(2)) : null,
      reviewCount: Number.isFinite(rawReviews) && rawReviews >= 0 ? rawReviews : 0,
    });
  }

  return results;
}

export class GoogleService {
  private readonly walletService: WalletService;
  private readonly customGoClient?: GoScraperClient | null;
  private readonly fetchImpl: typeof fetch;
  private readonly dailySearchLimit: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private automationsService?: Pick<AutomationsService, 'fireEventTrigger'>;

  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    options: GoogleServiceOptions = {}
  ) {
    this.walletService = options.walletService ?? new WalletService(getPrisma, env);
    this.customGoClient = options.goScraperClient;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.dailySearchLimit = options.dailySearchLimit ?? 25;
    this.pollIntervalMs = options.pollIntervalMs ?? 3_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 120;
  }

  setAutomationsService(automations: Pick<AutomationsService, 'fireEventTrigger'>): void {
    this.automationsService = automations;
  }

  private getGoScraperClient(): GoScraperClient | null {
    if (this.customGoClient !== undefined) {
      return this.customGoClient;
    }
    if (!this.env.GOOGLE_SCRAPER_URL) {
      return null;
    }
    return new GoScraperClient(this.env.GOOGLE_SCRAPER_URL);
  }

  async getBusinessProfile(customerId: string | null) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const profile = await prisma.googleBusinessProfile.findUnique({
      where: { customerId },
      select: {
        id: true,
        customerId: true,
        status: true,
        googleEmail: true,
        placeId: true,
        locationName: true,
        lastSyncAt: true,
        updatedAt: true,
      },
    });
    return (
      profile ?? {
        customerId,
        status: 'disconnected',
        googleEmail: null,
        placeId: null,
        locationName: null,
        lastSyncAt: null,
      }
    );
  }

  async upsertBusinessProfile(
    customerId: string | null,
    dto: z.infer<typeof upsertGoogleBusinessDtoSchema>
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const encryptedTokens = dto.oauthAccessToken
      ? ({ accessTokenEncrypted: encryptSecret(dto.oauthAccessToken, this.env) } as Prisma.InputJsonValue)
      : undefined;

    return prisma.googleBusinessProfile.upsert({
      where: { customerId },
      update: {
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.googleEmail !== undefined ? { googleEmail: dto.googleEmail } : {}),
        ...(dto.placeId !== undefined ? { placeId: dto.placeId } : {}),
        ...(dto.locationName !== undefined ? { locationName: dto.locationName } : {}),
        ...(encryptedTokens !== undefined ? { tokensEncrypted: encryptedTokens } : {}),
        lastSyncAt: new Date(),
      },
      create: {
        customerId,
        status: dto.status ?? 'connected',
        googleEmail: dto.googleEmail ?? null,
        placeId: dto.placeId ?? null,
        locationName: dto.locationName ?? null,
        ...(encryptedTokens !== undefined ? { tokensEncrypted: encryptedTokens } : {}),
        lastSyncAt: new Date(),
      },
      select: {
        id: true,
        customerId: true,
        status: true,
        googleEmail: true,
        placeId: true,
        locationName: true,
        lastSyncAt: true,
        updatedAt: true,
      },
    });
  }

  async listSearches(customerId: string | null) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    return prisma.googlePlacesSearch.findMany({
      // Detail lookups count towards the quota but are not searches.
      where: { customerId, status: { notIn: [DETAIL_OK, DETAIL_FAILED, DETAIL_PENDING] } },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
  }

  async getSearchStatus(customerId: string | null, searchId: string) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const search = await prisma.googlePlacesSearch.findFirst({
      where: { id: searchId, customerId },
    });
    if (!search) throw new NotFoundError('Google search record not found');

    const maxTimeSec = this.env.GOOGLE_SCRAPER_MAX_TIME_SEC ?? 180;
    const staleThresholdMs = (maxTimeSec + 120) * 1000;
    const createdAtMs =
      search.createdAt instanceof Date
        ? search.createdAt.getTime()
        : new Date(search.createdAt).getTime();

    if (
      (search.status === 'Queued' || search.status === 'Working') &&
      Number.isFinite(createdAtMs) &&
      Date.now() - createdAtMs > staleThresholdMs
    ) {
      const reason = 'Extraction timed out or scraper worker restarted. Please try again.';
      const completedAt = new Date();
      await prisma.googlePlacesSearch
        .updateMany({
          where: { id: search.id, customerId, status: { in: ['Queued', 'Working'] } },
          data: { status: 'Failed', errorReason: reason, completedAt },
        })
        .catch(() => {});
      return {
        ...search,
        status: 'Failed',
        errorReason: reason,
        completedAt,
      };
    }

    return search;
  }

  async deleteSearch(customerId: string | null, searchId: string) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const existing = await prisma.googlePlacesSearch.findFirst({
      where: { id: searchId, customerId },
    });
    if (!existing) throw new NotFoundError('Google search record not found');
    if (existing.status === 'Queued' || existing.status === 'Working') {
      throw new ConflictError('Cannot delete an active search job while extraction is in progress');
    }

    await prisma.googlePlacesSearch.delete({ where: { id: existing.id } });
    return { deleted: true, id: existing.id };
  }

  private startOfUtcDay(): Date {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }

  private async countDailySearches(prisma: PrismaClient, customerId: string): Promise<number> {
    const dayStart = this.startOfUtcDay();
    const rows = await prisma.googlePlacesSearch.findMany({
      where: { customerId },
      select: { id: true, createdAt: true, status: true },
    });
    return rows.filter((r) => r.status !== DETAIL_FAILED && new Date(r.createdAt) >= dayStart).length;
  }

  /**
   * Takes one place in the daily quota and then charges for it. Counting and saving happen under a
   * per-workspace lock that ends before any Google call, so parallel requests cannot pass the limit.
   */
  private async reserveAndCharge(
    customerId: string,
    data: Prisma.GooglePlacesSearchUncheckedCreateInput & { id: string },
    note: string
  ) {
    const prisma = this.getPrisma();
    const reserve = async (tx: PrismaClient) => {
      if (typeof tx.$executeRaw === 'function') {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`lead-finder-quota:${customerId}`}))`;
      }
      const used = await this.countDailySearches(tx, customerId);
      if (used >= this.dailySearchLimit) {
        throw new BadRequestError(
          `Daily Lead Finder search quota exceeded (${used}/${this.dailySearchLimit})`
        );
      }
      return tx.googlePlacesSearch.create({ data });
    };
    const record =
      typeof prisma.$transaction === 'function'
        ? await prisma.$transaction((tx) => reserve(tx as PrismaClient))
        : await reserve(prisma);
    const release = () => prisma.googlePlacesSearch.delete({ where: { id: data.id } }).catch(() => {});

    try {
      const deduction = await this.walletService.deductForMessage({
        customerId,
        usageReference: `google_search:${data.id}`,
        category: 'LeadFinder_Search',
        quantity: 1,
        note,
      });
      if (!deduction.ok) await release();
      return { record, deduction };
    } catch (err) {
      await release();
      throw err;
    }
  }

  async getQuotaSummary(customerId: string | null) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const [dailyUsed, pricing, customer] = await Promise.all([
      this.countDailySearches(prisma, customerId),
      resolveRate(prisma, { category: 'LeadFinder_Search', customerId }),
      prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null },
        select: { walletBalance: true },
      }),
    ]);

    return {
      dailyUsed,
      dailyLimit: this.dailySearchLimit,
      remainingToday: Math.max(0, this.dailySearchLimit - dailyUsed),
      unitCost: pricing?.price ?? 0,
      currency: await currencyOf(prisma, customerId),
      walletBalance: Number(customer?.walletBalance ?? 0),
      googlePlacesConfigured: Boolean(this.env.GOOGLE_PLACES_API_KEY),
    };
  }

  private async fetchOfficialPlaceDetails(placeId: string) {
    if (!this.env.GOOGLE_PLACES_API_KEY) return null;
    const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': this.env.GOOGLE_PLACES_API_KEY,
        'X-Goog-FieldMask':
          'id,displayName,formattedAddress,nationalPhoneNumber,internationalPhoneNumber,websiteUri,rating,userRatingCount,googleMapsUri,primaryTypeDisplayName',
      },
    });
    if (!res.ok) {
      throw new BadRequestError(`Google Places API detail lookup failed (${res.status})`);
    }
    const p = (await res.json()) as {
      id?: string;
      displayName?: { text?: string };
      formattedAddress?: string;
      nationalPhoneNumber?: string;
      internationalPhoneNumber?: string;
      websiteUri?: string;
      rating?: number;
      userRatingCount?: number;
      googleMapsUri?: string;
      primaryTypeDisplayName?: { text?: string };
    };
    return {
      placeId: p.id || placeId,
      name: p.displayName?.text || placeId,
      category: p.primaryTypeDisplayName?.text ?? null,
      address: p.formattedAddress ?? null,
      phone: p.internationalPhoneNumber || p.nationalPhoneNumber || null,
      website: p.websiteUri ?? null,
      rating: typeof p.rating === 'number' ? p.rating : null,
      reviewCount: typeof p.userRatingCount === 'number' ? p.userRatingCount : 0,
      googleMapsUri: p.googleMapsUri ?? null,
      attribution: 'Powered by Google',
    };
  }

  /**
   * Square of side 2 x radius around the named location (Text Search restricts by rectangle
   * only). Uses the same Places API as the search itself; null when the lookup fails.
   */
  private async lookupSearchArea(apiKey: string, location: string, radiusMeters: number) {
    try {
      const res = await this.fetchImpl('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'places.location',
        },
        body: JSON.stringify({ textQuery: location, maxResultCount: 1 }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        places?: Array<{ location?: { latitude?: number; longitude?: number } }>;
      };
      const { latitude: lat, longitude: lng } = json.places?.[0]?.location ?? {};
      if (typeof lat !== 'number' || typeof lng !== 'number') return null;
      const dLat = radiusMeters / 111_320;
      const dLng = dLat / Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
      // Longitudes wrap at 180; a box crossing it is valid (low > high).
      const wrap = (value: number) => ((((value + 180) % 360) + 360) % 360) - 180;
      return {
        low: { latitude: Math.max(lat - dLat, -90), longitude: wrap(lng - dLng) },
        high: { latitude: Math.min(lat + dLat, 90), longitude: wrap(lng + dLng) },
      };
    } catch {
      return null;
    }
  }

  async searchPlaces(
    customerId: string | null,
    dto: z.infer<typeof googlePlacesSearchDtoSchema>
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();

    // LF-4: Enforce daily search quota per workspace
    const dailyUsed = await this.countDailySearches(prisma, customerId);
    if (dailyUsed >= this.dailySearchLimit) {
      throw new BadRequestError(
        `Daily Lead Finder search quota exceeded (${dailyUsed}/${this.dailySearchLimit})`
      );
    }

    const useOfficialPlacesApi =
      dto.provider === 'official' ||
      (dto.provider === 'auto' && Boolean(this.env.GOOGLE_PLACES_API_KEY));

    if (useOfficialPlacesApi) {
      if (!this.env.GOOGLE_PLACES_API_KEY) {
        const searchRecord = await prisma.googlePlacesSearch.create({
          data: {
            customerId,
            keyword: dto.keyword,
            category: dto.category ?? null,
            location: dto.location ?? null,
            totalFound: 0,
            status: 'NotConfigured',
          },
        });
        return {
          search: searchRecord,
          configured: false,
          provider: 'official_places_api',
          attribution: 'Powered by Google',
          results: [],
        };
      }

      const rate = await resolveRate(prisma, { category: 'LeadFinder_Search', customerId });
      if (!rate || rate.price <= 0) {
        throw new BadRequestError(
          'LeadFinder_Search pricing rate card is not configured or is zero; publish a positive rate before using Google Places API'
        );
      }

      // The debit names the search record it pays for.
      const searchId = crypto.randomUUID();
      const { record: searchRecord, deduction } = await this.reserveAndCharge(
        customerId,
        {
          id: searchId,
          customerId,
          keyword: dto.keyword,
          category: dto.category ?? null,
          location: dto.location ?? null,
          totalFound: 0,
          status: 'Working',
        },
        `Google Places API search: ${dto.keyword}${dto.location ? ` (${dto.location})` : ''}`
      );
      if (!deduction.ok) {
        throw new BadRequestError(
          deduction.reason === 'SPEND_CAP_EXCEEDED'
            ? 'Monthly workspace spend cap exceeded for Lead Finder search'
            : 'Insufficient wallet balance for Lead Finder search'
        );
      }

      const queryParts = [dto.keyword];
      if (dto.category && dto.category !== 'All Categories') queryParts.push(dto.category);
      if (dto.location) queryParts.push(`in ${dto.location}`);
      const textQuery = queryParts.join(' ').trim();

      const apiKey = this.env.GOOGLE_PLACES_API_KEY;
      const searchPlacesApi = (body: Record<string, unknown>) =>
        this.fetchImpl('https://places.googleapis.com/v1/places:searchText', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask':
              'places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.googleMapsUri,places.primaryTypeDisplayName',
          },
          body: JSON.stringify({ ...body, maxResultCount: Math.min(dto.depth ?? 10, 20) }),
        });

      try {
        const area =
          dto.radiusMeters && dto.location
            ? await this.lookupSearchArea(apiKey, dto.location, dto.radiusMeters)
            : null;
        let apiRes = area
          ? await searchPlacesApi({
              textQuery: queryParts.slice(0, -1).join(' ').trim(),
              locationRestriction: { rectangle: area },
            }).catch(() => null)
          : null;
        // No radius, or the area search failed: the normal search by location name.
        if (!apiRes?.ok) apiRes = await searchPlacesApi({ textQuery });

        if (!apiRes.ok) {
          throw new Error(`Google Places API returned HTTP ${apiRes.status}`);
        }

        const json = (await apiRes.json()) as {
          places?: Array<{
            id?: string;
            displayName?: { text?: string };
            formattedAddress?: string;
            nationalPhoneNumber?: string;
            internationalPhoneNumber?: string;
            websiteUri?: string;
            rating?: number;
            userRatingCount?: number;
            googleMapsUri?: string;
            primaryTypeDisplayName?: { text?: string };
          }>;
        };

        const rawPlaces = Array.isArray(json.places) ? json.places : [];
        const liveResults = [];
        for (const p of rawPlaces) {
          if (!p.id) continue;
          // LF-2: Persist ONLY Place ID + internal status/source; do NOT permanently store restricted Google Places fields
          const saved = await prisma.googleExtractedBusiness.upsert({
            where: {
              customerId_placeId: {
                customerId,
                placeId: p.id,
              },
            },
            update: {
              searchId: searchRecord.id,
            },
            create: {
              customerId,
              searchId: searchRecord.id,
              name: p.id.slice(0, 191),
              placeId: p.id.slice(0, 128),
              category: null,
              phone: null,
              email: null,
              website: null,
              address: null,
              city: null,
              country: null,
              rating: null,
              reviewCount: 0,
              source: 'Google Places API',
              status: 'Extracted',
            },
          });

          liveResults.push({
            id: saved.id,
            placeId: p.id,
            name: p.displayName?.text || p.id,
            category: p.primaryTypeDisplayName?.text ?? null,
            address: p.formattedAddress ?? null,
            phone: p.internationalPhoneNumber || p.nationalPhoneNumber || null,
            website: p.websiteUri ?? null,
            rating: typeof p.rating === 'number' ? p.rating : null,
            reviewCount: typeof p.userRatingCount === 'number' ? p.userRatingCount : 0,
            googleMapsUri: p.googleMapsUri ?? null,
            source: 'Google Places API',
            status: saved.status,
            attribution: 'Powered by Google',
          });
        }

        const completedSearch = await prisma.googlePlacesSearch.update({
          where: { id: searchRecord.id },
          data: {
            status: 'Completed',
            totalFound: liveResults.length,
            completedAt: new Date(),
          },
        });

        return {
          search: completedSearch,
          configured: true,
          provider: 'official_places_api',
          attribution: 'Powered by Google',
          results: liveResults,
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'Google Places API search failed';
        await prisma.googlePlacesSearch.update({
          where: { id: searchRecord.id },
          data: { status: 'Failed', errorReason: reason, completedAt: new Date() },
        });
        if ((deduction.deducted ?? 0) > 0) {
          await this.walletService.refundSearchDeduction({
            customerId,
            searchId: searchRecord.id,
            amount: deduction.deducted ?? 0,
            note: `Refund: Google Places API error for search ${searchRecord.id}`,
          });
        }
        throw new BadRequestError(reason);
      }
    }

    const goClient = this.getGoScraperClient();

    if (!goClient) {
      const searchRecord = await prisma.googlePlacesSearch.create({
        data: {
          customerId,
          keyword: dto.keyword,
          category: dto.category ?? null,
          location: dto.location ?? null,
          totalFound: 0,
          status: 'NotConfigured',
        },
      });
      return {
        search: searchRecord,
        configured: false,
        results: [],
      };
    }

    // Enforce max 1 active extraction per tenant
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const activeSearch = await prisma.googlePlacesSearch.findFirst({
      where: {
        customerId,
        status: { in: ['Queued', 'Working'] },
        createdAt: { gte: tenMinutesAgo },
      },
      select: { id: true },
    });
    if (activeSearch) {
      throw new ConflictError('An extraction job is already running for this workspace');
    }

    // Deduct LeadFinder_Search quota from workspace wallet before launching Go job
    // The debit names the search record it pays for.
    const searchId = crypto.randomUUID();
    const { record: searchRecord, deduction } = await this.reserveAndCharge(
      customerId,
      {
        id: searchId,
        customerId,
        keyword: dto.keyword,
        category: dto.category ?? null,
        location: dto.location ?? null,
        totalFound: 0,
        status: 'Queued',
      },
      `Google Scraper search: ${dto.keyword}${dto.location ? ` (${dto.location})` : ''}`
    );
    if (!deduction.ok) {
      throw new BadRequestError(
        deduction.reason === 'SPEND_CAP_EXCEEDED'
          ? 'Monthly workspace spend cap exceeded for Lead Finder search'
          : 'Insufficient wallet balance for Lead Finder search'
      );
    }

    const queryParts = [dto.keyword];
    if (dto.category && dto.category !== 'All Categories') {
      queryParts.push(dto.category);
    }
    if (dto.location) {
      queryParts.push(`in ${dto.location}`);
    }
    const combinedQuery = queryParts.join(' ').trim();

    let externalJobId: string;
    try {
      const created = await goClient.createJob({
        name: `crm-${searchRecord.id.slice(0, 8)}`,
        keywords: [combinedQuery],
        lang: 'en',
        depth: dto.depth ?? 5,
        // LF-2: only the Place ID is kept, so crawling websites for emails is wasted time.
        email: false,
        maxTimeSec: this.env.GOOGLE_SCRAPER_MAX_TIME_SEC ?? 180,
      });
      externalJobId = created.id;
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Failed to start Go scraper job';
      await prisma.googlePlacesSearch.update({
        where: { id: searchRecord.id },
        data: { status: 'Failed', errorReason: reason, completedAt: new Date() },
      });
      if ((deduction.deducted ?? 0) > 0) {
        await this.walletService.refundSearchDeduction({
          customerId,
          searchId: searchRecord.id,
          amount: deduction.deducted ?? 0,
          note: `Refund: Go scraper unreachable for search ${searchRecord.id}`,
        });
      }
      throw new BadRequestError(reason);
    }

    const updatedRecord = await prisma.googlePlacesSearch.update({
      where: { id: searchRecord.id },
      data: { externalJobId },
    });

    await enqueueGoogleSearchJob({
      customerId,
      searchId: searchRecord.id,
      externalJobId,
      extractEmails: dto.extractEmails ?? true,
      chargedAmount: deduction.deducted ?? 0,
    });

    return {
      search: updatedRecord,
      configured: true,
      results: [],
    };
  }

  async processSearchJob(data: GooglePlacesSearchJobData): Promise<void> {
    const prisma = this.getPrisma();
    const goClient = this.getGoScraperClient();
    if (!goClient) {
      await prisma.googlePlacesSearch.updateMany({
        where: { id: data.searchId, customerId: data.customerId },
        data: {
          status: 'Failed',
          errorReason: 'GOOGLE_SCRAPER_URL is not configured',
          completedAt: new Date(),
        },
      });
      return;
    }

    try {
      let markedWorking = false;
      let finalStatus: 'ok' | 'failed' | 'timeout' = 'timeout';
      let consecutivePollErrors = 0;

      for (let attempt = 0; attempt < this.maxPollAttempts; attempt += 1) {
        let jobInfo: { status: string };
        try {
          jobInfo = await goClient.getJob(data.externalJobId);
          consecutivePollErrors = 0;
        } catch (pollErr) {
          consecutivePollErrors += 1;
          const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
          if (msg.includes('(404)') || consecutivePollErrors >= 5) {
            throw pollErr;
          }
          await sleep(this.pollIntervalMs);
          continue;
        }
        if (jobInfo.status === 'working' && !markedWorking) {
          markedWorking = true;
          await prisma.googlePlacesSearch.updateMany({
            where: { id: data.searchId, customerId: data.customerId },
            data: { status: 'Working' },
          });
        } else if (jobInfo.status === 'ok') {
          finalStatus = 'ok';
          break;
        } else if (jobInfo.status === 'failed') {
          finalStatus = 'failed';
          break;
        }
        await sleep(this.pollIntervalMs);
      }

      if (finalStatus !== 'ok') {
        const reason =
          finalStatus === 'failed'
            ? 'Go scraper reported job failure'
            : 'Google scraper job timed out before completion';
        await prisma.googlePlacesSearch.updateMany({
          where: { id: data.searchId, customerId: data.customerId },
          data: { status: 'Failed', errorReason: reason, completedAt: new Date() },
        });
        if ((data.chargedAmount ?? 0) > 0) {
          await this.walletService.refundSearchDeduction({
            customerId: data.customerId,
            searchId: data.searchId,
            amount: data.chargedAmount ?? 0,
            note: `Refund: ${reason}`,
          });
        }
        return;
      }

      const csvText = await goClient.downloadCsv(data.externalJobId);
      const parsedRows = parseGoScraperCsv(csvText);

      let savedCount = 0;
      for (const { placeId } of parsedRows) {
        // LF-2: keep only the Place ID; a row without a usable one is skipped.
        if (!placeId) continue;
        await prisma.googleExtractedBusiness.upsert({
          where: { customerId_placeId: { customerId: data.customerId, placeId } },
          // An existing row keeps its data; it is only linked to the latest search.
          update: { searchId: data.searchId },
          create: {
            customerId: data.customerId,
            searchId: data.searchId,
            name: placeId,
            placeId,
            source: SCRAPER_PLACE_ID_SOURCE,
            status: 'Extracted',
          },
        });
        savedCount += 1;
      }

      await prisma.googlePlacesSearch.updateMany({
        where: { id: data.searchId, customerId: data.customerId },
        data: {
          status: 'Completed',
          totalFound: savedCount,
          completedAt: new Date(),
          errorReason: null,
        },
      });

      // Best-effort cleanup of temporary CSV/job inside Go SQLite
      await goClient.deleteJob(data.externalJobId).catch(() => {});
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unexpected scraper worker failure';
      await prisma.googlePlacesSearch.updateMany({
        where: { id: data.searchId, customerId: data.customerId },
        data: { status: 'Failed', errorReason: reason, completedAt: new Date() },
      });
      if ((data.chargedAmount ?? 0) > 0) {
        await this.walletService.refundSearchDeduction({
          customerId: data.customerId,
          searchId: data.searchId,
          amount: data.chargedAmount ?? 0,
          note: `Refund: ${reason}`,
        });
      }
    }
  }

  private buildBusinessWhere(
    customerId: string,
    query: Partial<z.infer<typeof listExtractedBusinessesQuerySchema>>
  ): Prisma.GoogleExtractedBusinessWhereInput {
    return {
      customerId,
      ...(query.searchId ? { searchId: query.searchId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.category && query.category !== 'All' ? { category: query.category } : {}),
      ...(query.minRating !== undefined && query.minRating > 0
        ? { rating: { gte: query.minRating.toFixed(2) } }
        : {}),
      ...(query.q
        ? {
            OR: [
              { name: { contains: query.q, mode: 'insensitive' } },
              { phone: { contains: query.q, mode: 'insensitive' } },
              { email: { contains: query.q, mode: 'insensitive' } },
              { city: { contains: query.q, mode: 'insensitive' } },
              { category: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
  }

  async listBusinesses(
    customerId: string | null,
    query: z.infer<typeof listExtractedBusinessesQuerySchema>
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const where = this.buildBusinessWhere(customerId, query);
    const skip = (query.page - 1) * query.limit;

    const [items, total] = await Promise.all([
      prisma.googleExtractedBusiness.findMany({
        where,
        orderBy: { extractedAt: 'desc' },
        skip,
        take: query.limit,
      }),
      prisma.googleExtractedBusiness.count({ where }),
    ]);

    return {
      items: items.map((b) => ({
        ...b,
        rating: b.rating !== null ? Number(b.rating) : null,
      })),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  private readonly runningDetails = new Map<string, Promise<Awaited<ReturnType<GoogleService['fetchOfficialPlaceDetails']>>>>();

  /**
   * LF-2: opening a lead is a Google call, so it uses the daily quota and the wallet like a
   * search. A repeat within a minute (double click, re-render) is not charged again.
   */
  private fetchChargedPlaceDetails(customerId: string, businessId: string, placeId: string) {
    const key = `${customerId}:${businessId}`;
    let running = this.runningDetails.get(key);
    if (!running) {
      running = this.chargeAndFetchDetails(customerId, businessId, placeId).finally(() =>
        this.runningDetails.delete(key)
      );
      this.runningDetails.set(key, running);
    }
    return running;
  }

  private async chargeAndFetchDetails(customerId: string, businessId: string, placeId: string) {
    const prisma = this.getPrisma();
    const marker = `detail:${businessId}`;
    const rows = await prisma.googlePlacesSearch.findMany({ where: { customerId } });
    const justPaid = rows.some(
      (r) => r.keyword === marker && r.status === DETAIL_OK && Date.now() - new Date(r.createdAt).getTime() < 60_000
    );
    if (justPaid) return this.fetchOfficialPlaceDetails(placeId);

    const dailyUsed = await this.countDailySearches(prisma, customerId);
    if (dailyUsed >= this.dailySearchLimit) {
      throw new BadRequestError(`Daily Lead Finder search quota exceeded (${dailyUsed}/${this.dailySearchLimit})`);
    }
    const rate = await resolveRate(prisma, { category: 'LeadFinder_Search', customerId });
    if (!rate || rate.price <= 0) {
      throw new BadRequestError('LeadFinder_Search pricing rate card is not configured or is zero');
    }
    // The debit names the search record it pays for.
    const searchId = crypto.randomUUID();
    const { record, deduction } = await this.reserveAndCharge(
      customerId,
      { id: searchId, customerId, keyword: marker, totalFound: 1, status: DETAIL_PENDING },
      'Google Places lead details'
    );
    if (!deduction.ok) {
      throw new BadRequestError(
        deduction.reason === 'SPEND_CAP_EXCEEDED'
          ? 'Monthly workspace spend cap exceeded for Lead Finder'
          : 'Insufficient wallet balance to open this lead'
      );
    }
    await prisma.googlePlacesSearch.update({
      where: { id: record.id },
      data: { status: DETAIL_OK, completedAt: new Date() },
    });
    try {
      return await this.fetchOfficialPlaceDetails(placeId);
    } catch (err) {
      await prisma.googlePlacesSearch.update({ where: { id: record.id }, data: { status: DETAIL_FAILED } });
      if ((deduction.deducted ?? 0) > 0) {
        await this.walletService.refundSearchDeduction({
          customerId,
          searchId: record.id,
          amount: deduction.deducted ?? 0,
          note: 'Refund: Google Places detail lookup failed',
        });
      }
      throw err;
    }
  }

  async getBusinessLiveDetails(customerId: string | null, businessId: string) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const biz = await prisma.googleExtractedBusiness.findFirst({
      where: { id: businessId, customerId },
    });
    if (!biz) {
      throw new NotFoundError('Business record not found');
    }

    const liveDetails =
      biz.placeId && this.env.GOOGLE_PLACES_API_KEY
        ? await this.fetchChargedPlaceDetails(customerId, biz.id, biz.placeId)
        : null;

    return {
      business: {
        ...biz,
        rating: biz.rating !== null ? Number(biz.rating) : null,
      },
      liveDetails,
      // No key means no Google call and therefore no charge.
      ...(biz.placeId && !this.env.GOOGLE_PLACES_API_KEY && isGoogleDataSource(biz.source)
        ? { detailsMessage: 'Details cannot be opened because the Google Places API key is not set. You were not charged.' }
        : {}),
      attribution: 'Powered by Google',
    };
  }

  async updateBusinessStatus(
    customerId: string | null,
    businessId: string,
    dto: z.infer<typeof updateBusinessStatusDtoSchema>
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const existing = await prisma.googleExtractedBusiness.findFirst({
      where: { id: businessId, customerId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundError('Business record not found');
    }
    if (dto.ownerUserId) {
      const owner = await prisma.user.findFirst({
        where: { id: dto.ownerUserId, customerId, deletedAt: null },
        select: { id: true },
      });
      if (!owner) throw new BadRequestError('Owner must be a user of this workspace');
    }
    return prisma.googleExtractedBusiness.update({
      where: { id: existing.id },
      data: { status: dto.status, ownerUserId: dto.ownerUserId, notes: dto.notes },
    });
  }

  async deleteBusinesses(
    customerId: string | null,
    dto: z.infer<typeof deleteExtractedBusinessesDtoSchema>
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const res = await prisma.googleExtractedBusiness.deleteMany({
      where: {
        customerId,
        id: { in: dto.ids },
      },
    });
    return { deleted: res.count };
  }

  async importBusinessesToLeads(
    customerId: string | null,
    dto: z.infer<typeof importBusinessesDtoSchema>,
    actorUserId: string | null
  ) {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();

    const businesses = await prisma.googleExtractedBusiness.findMany({
      where: {
        customerId,
        id: { in: dto.businessIds },
      },
    });

    const hasOfficialPlacesRecords = businesses.some(
      (b) => b.source !== 'Google Maps Scraper' && isGoogleDataSource(b.source)
    );
    if (
      hasOfficialPlacesRecords &&
      (!dto.optInRecorded || !dto.optInText || dto.optInText.trim().length < 5)
    ) {
      throw new BadRequestError(
        'Recorded opt-in (optInRecorded: true) and consent evidence (optInText >= 5 chars) are required before importing Google Places results into CRM Leads'
      );
    }

    let imported = 0;
    let updated = 0;
    let skippedNoPhone = 0;
    let duplicates = 0;
    let failed = 0;

    const strategyMap: Record<'skip' | 'update' | 'merge', SharedLeadDuplicateStrategy> = {
      skip: 'skip',
      update: 'update',
      merge: 'merge_preserve',
    };
    const strategy: SharedLeadDuplicateStrategy = strategyMap[dto.duplicateStrategy ?? 'skip'];

    const ownContacts = new Map((dto.ownContacts ?? []).map((c) => [c.businessId, c]));

    for (const biz of businesses) {
      // LF-2: a Places result holds only its Place ID; the lead gets what the team entered,
      // never a copy of Google's name, phone, address or website. Scraper rows are unchanged.
      const placesOnly = biz.source !== 'Google Maps Scraper' && isGoogleDataSource(biz.source);
      const own = placesOnly ? ownContacts.get(biz.id) : undefined;
      const resolvedName = placesOnly ? (own?.name ?? '') : biz.name;
      const resolvedPhone = placesOnly ? (own?.phone ?? null) : biz.phone;

      const normalizedPhone = resolvedPhone ? normalizeLeadPhoneE164(resolvedPhone) : '';
      if (!normalizedPhone || normalizedPhone.length < 7) {
        skippedNoPhone += 1;
        continue;
      }

      try {
        const result = await upsertSharedLeadSafe(
          prisma,
          {
            customerId,
            createdByUserId: actorUserId,
            name: resolvedName,
            phone: normalizedPhone,
            email: placesOnly ? null : biz.email,
            companyName: resolvedName,
            country: placesOnly ? null : biz.country,
            // A lead built from our own data must stay exportable (LF-3).
            source: placesOnly ? OWN_LEAD_SOURCE : biz.source || 'Google Places',
            ...(dto.optInRecorded ? { consentStatus: 'Opted_In' as const } : {}),
            attribution: {
              externalLeadId: biz.placeId,
              platform: biz.source === 'Google Places API' ? 'google_places_api' : 'google_maps_scraper',
              rawMeta: {
                extractedBusinessId: biz.id,
                placeId: biz.placeId,
                ...(placesOnly
                  ? {}
                  : {
                      category: biz.category,
                      website: biz.website,
                      city: biz.city,
                      rating: biz.rating !== null ? Number(biz.rating) : null,
                    }),
                ...(dto.optInRecorded && dto.optInText
                  ? {
                      optInRecorded: true,
                      optInText: dto.optInText.trim(),
                      optInAt: new Date().toISOString(),
                      optInRecordedBy: actorUserId,
                      optInCustomerId: customerId,
                      optInSource: biz.source,
                    }
                  : {}),
              },
            },
          },
          strategy
        );
        if (result.leadCreated) {
          await applyNewLeadSettings(prisma, result.lead, {
            source: 'Google Places',
            automations: this.automationsService,
          });
        }

        if (result.action === 'created') {
          imported += 1;
          await prisma.googleExtractedBusiness.update({
            where: { id: biz.id },
            data: { status: 'Imported' },
          });
        } else if (result.action === 'updated' || result.action === 'merged') {
          updated += 1;
          await prisma.googleExtractedBusiness.update({
            where: { id: biz.id },
            data: { status: 'Imported' },
          });
        } else {
          duplicates += 1;
        }
      } catch (err) {
        if (err instanceof ConflictError) {
          duplicates += 1;
        } else {
          failed += 1;
        }
      }
    }

    return { imported, updated, skippedNoPhone, duplicates, failed };
  }

  async exportBusinessesCsv(
    customerId: string | null,
    query: Partial<z.infer<typeof listExtractedBusinessesQuerySchema>>
  ): Promise<string> {
    if (!customerId) throw new BadRequestError('customerId is required');
    const prisma = this.getPrisma();
    const baseWhere = this.buildBusinessWhere(customerId, query);
    const allMatching = await prisma.googleExtractedBusiness.findMany({
      where: baseWhere,
      orderBy: { extractedAt: 'desc' },
      take: 5000,
    });

    const exportableRows = allMatching.filter((r) => !isGoogleDataSource(r.source));
    if (allMatching.length > 0 && exportableRows.length === 0) {
      throw new ForbiddenError(
        'Google data cannot be bulk-exported; only team-collected or licensed records may be exported.'
      );
    }
    const rows = exportableRows;

    return buildCsv(
      ['Name', 'Category', 'Phone', 'Email', 'Website', 'Address', 'City', 'Country', 'Rating', 'Reviews', 'Place ID', 'Status'],
      rows.map((r) => [
        r.name,
        r.category ?? '',
        r.phone ?? '',
        r.email ?? '',
        r.website ?? '',
        r.address ?? '',
        r.city ?? '',
        r.country ?? '',
        r.rating !== null ? Number(r.rating) : '',
        r.reviewCount,
        r.placeId ?? '',
        r.status,
      ])
    );
  }
}
