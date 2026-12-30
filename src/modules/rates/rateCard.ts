/**
 * WL-4 + Platform-Fee Pricing: versioned rate card.
 * - Legacy versions (`platformFeeOnly = false`): `metaCost + margin` (preserved untouched).
 * - Platform-fee-only versions (`platformFeeOnly = true`): deducts ONLY `margin` (Platform Fee);
 *   `metaCost` is informational only because businesses pay Meta directly on their own WABA.
 * - Resolution priority:
 *   1. Customer + Country
 *   2. Customer + Global (countryCode = null)
 *   3. Standard (customerId = null) + Country
 *   4. Standard (customerId = null) + Global (countryCode = null)
 */
import type { PricingCategory, Prisma, PrismaClient, RateCardVersion } from '@prisma/client';
import { normalizeCountryCode, resolveCountryCodeFromPhone } from '../../common/utils/phoneCountry';

/** Agreed margins, offered as the starting value on a new version. Other categories are 0. */
export const DEFAULT_MARGINS_INR: Partial<Record<PricingCategory, number>> = {
  Utility: 0.25,
  Marketing: 1,
};

export const NO_RATE_MESSAGE = 'No message rate is set for this wallet currency yet';

type Db = PrismaClient | Prisma.TransactionClient;

export interface Rate {
  price: number;
  /** `legacy` is the MessagePricing row, used for INR until a version exists. */
  source: 'custom' | 'standard' | 'legacy' | 'free';
  metaCost: number | null;
  margin: number | null;
  platformFeeOnly: boolean;
  countryCode: string | null;
  versionId: string | null;
}

export interface RateQuery {
  category: PricingCategory;
  customerId?: string | null;
  currency?: string;
  countryCode?: string | null;
  recipientPhone?: string | null;
  at?: Date;
}

const round = (value: number) => Number(value.toFixed(4));

/** The workspace's wallet currency. */
export async function currencyOf(db: Db, customerId: string | null): Promise<string> {
  if (!customerId || typeof db.customer?.findUnique !== 'function') return 'INR';
  const customer = await db.customer.findUnique({
    where: { id: customerId },
    select: { currency: true },
  });
  return customer?.currency ?? 'INR';
}

function pickFirstMatching(
  versions: RateCardVersion[],
  customerId: string | null,
  countryCode: string | null
): RateCardVersion | undefined {
  return versions.find(
    (v) => v.customerId === customerId && (v.countryCode ?? null) === countryCode
  );
}

function computeVersionPrice(
  version: RateCardVersion,
  fallbackMetaCost: Prisma.Decimal | number | null | undefined,
  source: 'custom' | 'standard'
): Rate | null {
  const margin = Number(version.margin ?? 0);
  if (version.platformFeeOnly) {
    const infoMeta = version.metaCost !== null ? Number(version.metaCost) : null;
    return {
      price: round(margin),
      source,
      metaCost: infoMeta,
      margin,
      platformFeeOnly: true,
      countryCode: version.countryCode ?? null,
      versionId: version.id,
    };
  }
  const cost = version.metaCost ?? fallbackMetaCost;
  if (cost == null) return null;
  return {
    price: round(Number(cost) + margin),
    source,
    metaCost: Number(cost),
    margin,
    platformFeeOnly: false,
    countryCode: version.countryCode ?? null,
    versionId: version.id,
  };
}

/** The price that applies, or null when this currency has no rate for the category. */
export async function resolveRate(db: Db, query: RateQuery): Promise<Rate | null> {
  const { category, customerId = null, at = new Date() } = query;
  // AI usage is free: a reply is only charged as the WhatsApp message it is.
  if (category === 'AI_Chat') {
    return {
      price: 0,
      source: 'free',
      metaCost: 0,
      margin: 0,
      platformFeeOnly: true,
      countryCode: null,
      versionId: null,
    };
  }

  const currency = query.currency ?? (await currencyOf(db, customerId));
  const targetCountry =
    normalizeCountryCode(query.countryCode) ?? resolveCountryCodeFromPhone(query.recipientPhone);

  const versions: RateCardVersion[] =
    typeof db.rateCardVersion?.findMany === 'function'
      ? await db.rateCardVersion.findMany({
          where: {
            category,
            currency,
            cancelledAt: null,
            isActive: true,
            effectiveFrom: { lte: at },
            AND: [
              { OR: [{ customerId: null }, ...(customerId ? [{ customerId }] : [])] },
              ...(targetCountry
                ? [{ OR: [{ countryCode: targetCountry }, { countryCode: null }] }]
                : [{ countryCode: null }]),
            ],
          },
          orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
        })
      : [];

  const standardCountry = targetCountry ? pickFirstMatching(versions, null, targetCountry) : undefined;
  const standardGlobal = pickFirstMatching(versions, null, null);
  const customCountry =
    customerId && targetCountry ? pickFirstMatching(versions, customerId, targetCountry) : undefined;
  const customGlobal = customerId ? pickFirstMatching(versions, customerId, null) : undefined;

  // Check custom country rate first
  if (customCountry && !customCountry.useStandard) {
    const resolved = computeVersionPrice(
      customCountry,
      standardCountry?.metaCost ?? standardGlobal?.metaCost,
      'custom'
    );
    if (resolved) return resolved;
  }

  // Fallback to custom global rate unless standard country-specific is explicitly desired?
  // Wait: customer-level global override applies unless ended with useStandard=true.
  if (customGlobal && !customGlobal.useStandard) {
    const resolved = computeVersionPrice(
      customGlobal,
      standardCountry?.metaCost ?? standardGlobal?.metaCost,
      'custom'
    );
    if (resolved) return resolved;
  }

  if (standardCountry) {
    const resolved = computeVersionPrice(standardCountry, null, 'standard');
    if (resolved) return resolved;
  }

  if (standardGlobal) {
    const resolved = computeVersionPrice(standardGlobal, null, 'standard');
    if (resolved) return resolved;
  }

  if (currency !== 'INR') return null;

  const legacy =
    (await db.messagePricing?.findUnique({ where: { category } })) ??
    (await db.messagePricing?.findUnique({ where: { category: 'Service' } }));
  return {
    price: Number(legacy?.unitPrice ?? 0),
    source: 'legacy',
    metaCost: null,
    margin: null,
    platformFeeOnly: false,
    countryCode: null,
    versionId: null,
  };
}
