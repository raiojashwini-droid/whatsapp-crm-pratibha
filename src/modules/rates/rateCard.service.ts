import type { PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import type { BillingActorContext } from '../billing/billing.service';
import { normalizeCountryCode } from '../../common/utils/phoneCountry';
import { DEFAULT_MARGINS_INR, resolveRate } from './rateCard';

export const RATE_CATEGORIES: PricingCategory[] = [
  'Marketing',
  'Utility',
  'Authentication',
  'Service',
  'AI_Chat',
  'LeadFinder_Search',
];

export interface PublishRateInput {
  category: PricingCategory;
  currency: string;
  countryCode?: string | null;
  customerId?: string | null;
  metaCost?: number | null;
  margin?: number | null;
  platformFeeOnly?: boolean;
  isActive?: boolean;
  /** Ends a custom rate: the client goes back to the standard one. */
  useStandard?: boolean;
  /** YYYY-MM-DD, starting at midnight India time. Empty means now, for a first rate only. */
  effectiveFrom?: string;
}

const DAY_MS = 86_400_000;
const dateStartIst = (date: string) => new Date(`${date}T00:00:00+05:30`);
const dateIst = (at: Date) => new Date(at.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);

export class RateCardService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv()
  ) {}

  /** The earliest date a change to an existing price can start. */
  private earliestDate(now: Date): string {
    const earliest = new Date(now.getTime() + this.env.RATE_CARD_NOTICE_DAYS * DAY_MS);
    const date = dateIst(earliest);
    return dateStartIst(date) >= earliest ? date : dateIst(new Date(earliest.getTime() + DAY_MS));
  }

  async overview(
    currency: string,
    customerId: string | null,
    now = new Date(),
    countryCode: string | null = null
  ) {
    const prisma = this.getPrisma();
    const normalizedCountry = normalizeCountryCode(countryCode);
    const current = await Promise.all(
      RATE_CATEGORIES.map(async (category) => {
        const rate = await resolveRate(prisma, {
          category,
          currency,
          customerId,
          countryCode: normalizedCountry,
          at: now,
        });
        return {
          category,
          price: rate?.price ?? null,
          source: rate?.source ?? null,
          metaCost: rate?.metaCost ?? null,
          margin: rate?.margin ?? null,
          platformFeeOnly: rate?.platformFeeOnly ?? false,
          countryCode: rate?.countryCode ?? normalizedCountry,
          defaultMargin: currency === 'INR' ? DEFAULT_MARGINS_INR[category] ?? 0 : 0,
        };
      })
    );
    const versions = await prisma.rateCardVersion.findMany({
      where: {
        currency,
        customerId,
        ...(normalizedCountry ? { countryCode: normalizedCountry } : {}),
      },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
      take: 200,
    });
    return {
      currency,
      customerId,
      countryCode: normalizedCountry,
      noticeDays: this.env.RATE_CARD_NOTICE_DAYS,
      earliestEffectiveDate: this.earliestDate(now),
      current,
      versions: versions.map((v) => ({
        id: v.id,
        category: v.category,
        countryCode: v.countryCode ?? null,
        metaCost: v.metaCost === null ? null : Number(v.metaCost),
        margin: v.margin === null ? null : Number(v.margin),
        platformFeeOnly: v.platformFeeOnly,
        isActive: v.isActive,
        useStandard: v.useStandard,
        effectiveFrom: v.effectiveFrom,
        createdAt: v.createdAt,
        cancelledAt: v.cancelledAt,
        upcoming: !v.cancelledAt && v.effectiveFrom > now,
      })),
    };
  }

  async publish(input: PublishRateInput, actor: BillingActorContext, now = new Date()) {
    const prisma = this.getPrisma();
    const { category, currency } = input;
    const customerId = input.customerId ?? null;
    const countryCode = normalizeCountryCode(input.countryCode);
    const platformFeeOnly = input.platformFeeOnly ?? false;
    const isActive = input.isActive ?? true;
    const useStandard = Boolean(input.useStandard);

    if (category === 'AI_Chat') throw new BadRequestError('AI usage is free and has no rate.');
    if (useStandard && !customerId) {
      throw new BadRequestError('Only a custom client rate can go back to the standard rate.');
    }
    if (!useStandard && input.margin == null) {
      throw new BadRequestError('Enter the platform fee.');
    }
    if (!useStandard && !platformFeeOnly && !customerId && input.metaCost == null) {
      throw new BadRequestError('Enter the Meta cost.');
    }
    if (customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null },
        select: { id: true, currency: true },
      });
      if (!customer) throw new NotFoundError('Customer workspace not found');
      if (customer.currency !== currency) {
        throw new BadRequestError(`This client's wallet is in ${customer.currency}.`);
      }
      if (!useStandard && !platformFeeOnly && input.metaCost == null) {
        const standard = await prisma.rateCardVersion.findFirst({
          where: { category, currency, countryCode, customerId: null, cancelledAt: null },
        });
        if (!standard) {
          throw new BadRequestError('There is no standard rate to take the Meta cost from. Enter it.');
        }
      }
    }

    // A price that already applies to someone changes only with notice.
    const existing = await resolveRate(prisma, {
      category,
      currency,
      customerId,
      countryCode,
      at: now,
    });
    let effectiveFrom = now;
    if (input.effectiveFrom) effectiveFrom = dateStartIst(input.effectiveFrom);
    if (Number.isNaN(effectiveFrom.getTime())) throw new BadRequestError('Invalid effective date');
    const requiresNotice =
      Boolean(existing) &&
      !(platformFeeOnly && existing?.source === 'legacy') &&
      (!countryCode || existing?.countryCode === countryCode);
    if (requiresNotice) {
      const earliest = this.earliestDate(now);
      if (!input.effectiveFrom || input.effectiveFrom < earliest) {
        throw new BadRequestError(
          `A price change needs ${this.env.RATE_CARD_NOTICE_DAYS} days' notice. The earliest date is ${earliest}.`
        );
      }
    }

    return prisma.$transaction(async (tx) => {
      const targets = await this.affected(tx, currency, customerId);
      const before = await this.prices(tx, targets, category, currency, effectiveFrom, countryCode);
      const version = await tx.rateCardVersion.create({
        data: {
          category,
          currency,
          countryCode,
          customerId,
          metaCost: useStandard ? null : input.metaCost ?? null,
          margin: useStandard ? null : input.margin ?? null,
          platformFeeOnly,
          isActive,
          useStandard,
          effectiveFrom,
          createdByUserId: actor.userId,
        },
      });
      const after = await this.prices(tx, targets, category, currency, effectiveFrom, countryCode);
      await this.notify(tx, category, currency, before, after, (from, to) =>
        `Your ${category} platform fee${countryCode ? ` (${countryCode})` : ''} changes from ${from} to ${to} ${currency} per message on ${dateIst(effectiveFrom)}.`
      );
      await this.audit(tx, actor, 'RATE_CARD_PUBLISH', customerId, version.id, {
        category,
        currency,
        countryCode,
        metaCost: input.metaCost ?? null,
        margin: input.margin ?? null,
        platformFeeOnly,
        isActive,
        useStandard,
        effectiveFrom: effectiveFrom.toISOString(),
      });
      return { id: version.id, effectiveFrom };
    });
  }

  /** Withdraws a version that has not started. One that has started stays in the history. */
  async cancel(id: string, actor: BillingActorContext, now = new Date()) {
    const prisma = this.getPrisma();
    const version = await prisma.rateCardVersion.findUnique({ where: { id } });
    if (!version) throw new NotFoundError('Rate version not found');
    const { category, currency, customerId, countryCode, effectiveFrom } = version;

    return prisma.$transaction(async (tx) => {
      const targets = await this.affected(tx, currency, customerId);
      const before = await this.prices(tx, targets, category, currency, effectiveFrom, countryCode ?? null);
      const done = await tx.rateCardVersion.updateMany({
        where: { id, cancelledAt: null, effectiveFrom: { gt: now } },
        data: { cancelledAt: now },
      });
      if (done.count !== 1) {
        throw new BadRequestError('Only a rate that has not started can be cancelled.');
      }
      const after = await this.prices(tx, targets, category, currency, effectiveFrom, countryCode ?? null);
      await this.notify(tx, category, currency, before, after, (_from, to) =>
        `The ${category} rate change planned for ${dateIst(effectiveFrom)} is cancelled. The rate on that date will be ${to} ${currency} per message.`
      );
      await this.audit(tx, actor, 'RATE_CARD_CANCEL', customerId, id, { category, currency });
      return { id };
    });
  }

  private async affected(
    tx: Prisma.TransactionClient,
    currency: string,
    customerId: string | null
  ): Promise<string[]> {
    if (customerId) return [customerId];
    const rows = await tx.customer.findMany({
      where: { deletedAt: null, currency },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  private async prices(
    tx: Prisma.TransactionClient,
    customerIds: string[],
    category: PricingCategory,
    currency: string,
    at: Date,
    countryCode: string | null = null
  ) {
    const prices = new Map<string, number | null>();
    for (const customerId of customerIds) {
      const rate = await resolveRate(tx, { category, currency, customerId, countryCode, at });
      prices.set(customerId, rate?.price ?? null);
    }
    return prices;
  }

  /** Tells only the clients whose own price changes. */
  private async notify(
    tx: Prisma.TransactionClient,
    category: PricingCategory,
    currency: string,
    before: Map<string, number | null>,
    after: Map<string, number | null>,
    message: (from: string, to: string) => string
  ) {
    const shown = (price: number | null) => (price === null ? 'not set' : price.toFixed(4));
    const data = [...after]
      .filter(([customerId, price]) => price !== before.get(customerId))
      .map(([customerId, price]) => ({
        customerId,
        userId: null,
        targetRole: 'CUSTOMER_ADMIN',
        type: 'RATE_CARD_CHANGE',
        title: `${category} rate change (${currency})`,
        message: message(shown(before.get(customerId) ?? null), shown(price)),
        route: '/wallet',
      }));
    if (data.length > 0) await tx.notification.createMany({ data });
  }

  private async audit(
    tx: Prisma.TransactionClient,
    actor: BillingActorContext,
    action: string,
    customerId: string | null,
    resourceId: string,
    afterState: Prisma.InputJsonValue
  ) {
    await tx.auditLog.create({
      data: {
        customerId,
        actorUserId: actor.userId,
        action,
        resourceType: 'RateCardVersion',
        resourceId,
        ipAddress: actor.ipAddress?.slice(0, 64),
        userAgent: actor.userAgent?.slice(0, 255),
        afterState,
      },
    });
  }
}
