/**
 * WL-4: the versioned rate card. A price is Meta's cost plus our margin, per category and currency,
 * from an effective date. Versions are only added, never edited, and every charge records the unit
 * price it used, so old charges never change.
 */
import type { PricingCategory, Prisma, PrismaClient, RateCardVersion } from '@prisma/client';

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
}

export interface RateQuery {
  category: PricingCategory;
  customerId?: string | null;
  currency?: string;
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

/** The price that applies, or null when this currency has no rate for the category. */
export async function resolveRate(db: Db, query: RateQuery): Promise<Rate | null> {
  const { category, customerId = null, at = new Date() } = query;
  // AI usage is free: a reply is only charged as the WhatsApp message it is.
  if (category === 'AI_Chat') return { price: 0, source: 'free', metaCost: 0, margin: 0 };

  const currency = query.currency ?? (await currencyOf(db, customerId));
  const versions: RateCardVersion[] =
    typeof db.rateCardVersion?.findMany === 'function'
      ? await db.rateCardVersion.findMany({
          where: {
            category,
            currency,
            cancelledAt: null,
            effectiveFrom: { lte: at },
            OR: [{ customerId: null }, ...(customerId ? [{ customerId }] : [])],
          },
          orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
        })
      : [];
  const standard = versions.find((v) => v.customerId === null);
  const custom = customerId ? versions.find((v) => v.customerId === customerId) : undefined;

  if (custom && !custom.useStandard) {
    // A custom rate with no Meta cost of its own follows the standard one.
    const cost = custom.metaCost ?? standard?.metaCost;
    if (cost != null) {
      const margin = Number(custom.margin ?? 0);
      return { price: round(Number(cost) + margin), source: 'custom', metaCost: Number(cost), margin };
    }
  }
  if (standard) {
    const metaCost = Number(standard.metaCost ?? 0);
    const margin = Number(standard.margin ?? 0);
    return { price: round(metaCost + margin), source: 'standard', metaCost, margin };
  }
  if (currency !== 'INR') return null;

  const legacy =
    (await db.messagePricing?.findUnique({ where: { category } })) ??
    (await db.messagePricing?.findUnique({ where: { category: 'Service' } }));
  return { price: Number(legacy?.unitPrice ?? 0), source: 'legacy', metaCost: null, margin: null };
}
