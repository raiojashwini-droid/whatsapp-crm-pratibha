/**
 * WL-4: the monthly subscription price, coupons, and payments the Super Admin records by hand.
 * Nothing here takes money or charges automatically.
 */
import type { Coupon, Prisma, PrismaClient } from '@prisma/client';
import { BadRequestError, ConflictError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { extendSubscription, type SubscriptionActor } from './subscription.service';

const SETTING_KEY = 'billing.subscription';
/** The agreed price. Other currencies have none until the Super Admin sets one. */
export const DEFAULT_MONTHLY_PRICES: Record<string, number> = { INR: 1999 };

const round2 = (value: number) => Math.round(value * 100) / 100;

export interface CouponInput {
  code: string;
  type: 'PERCENT' | 'FIXED';
  value: number;
  currency?: string;
  /** YYYY-MM-DD; usable through the end of that day in India. */
  expiresOn?: string;
  usageLimit?: number;
}

export interface SubscriptionPaymentInput {
  months: number;
  couponCode?: string;
  method: string;
  reference: string;
}

type Db = PrismaClient | Prisma.TransactionClient;

export class SubscriptionBillingService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async prices(db: Db = this.getPrisma()): Promise<Record<string, number>> {
    const row = await db.platformSetting.findUnique({ where: { key: SETTING_KEY } });
    const saved = (row?.value as { monthlyPrice?: Record<string, number> } | null)?.monthlyPrice;
    return { ...DEFAULT_MONTHLY_PRICES, ...(saved ?? {}) };
  }

  async setPrices(monthlyPrice: Record<string, number>) {
    const value = { monthlyPrice: { ...(await this.prices()), ...monthlyPrice } };
    await this.getPrisma().platformSetting.upsert({
      where: { key: SETTING_KEY },
      update: { value },
      create: { key: SETTING_KEY, value },
    });
    return value.monthlyPrice;
  }

  async listCoupons() {
    const coupons = await this.getPrisma().coupon.findMany({ orderBy: { createdAt: 'desc' } });
    return coupons.map((c) => ({ ...c, value: Number(c.value) }));
  }

  async createCoupon(input: CouponInput) {
    const code = input.code.trim().toUpperCase();
    if (input.type === 'PERCENT' && input.value > 100) {
      throw new BadRequestError('A percent coupon cannot be more than 100.');
    }
    if (input.type === 'FIXED' && !input.currency) {
      throw new BadRequestError('A fixed-amount coupon needs a currency.');
    }
    if (await this.getPrisma().coupon.findUnique({ where: { code } })) {
      throw new ConflictError('This coupon code already exists.');
    }
    const coupon = await this.getPrisma().coupon.create({
      data: {
        code,
        type: input.type,
        value: input.value,
        currency: input.type === 'FIXED' ? input.currency : null,
        expiresAt: input.expiresOn ? new Date(`${input.expiresOn}T23:59:59.999+05:30`) : null,
        usageLimit: input.usageLimit ?? null,
      },
    });
    return { ...coupon, value: Number(coupon.value) };
  }

  async setCouponActive(id: string, active: boolean) {
    const done = await this.getPrisma().coupon.updateMany({ where: { id }, data: { active } });
    if (done.count !== 1) throw new NotFoundError('Coupon not found');
    return { id, active };
  }

  /** What a payment would come to. Changes nothing. */
  async quote(customerId: string, months: number, couponCode?: string, now = new Date()) {
    const { coupon: _coupon, ...quote } = await this.price(this.getPrisma(), customerId, months, couponCode, now);
    return quote;
  }

  async overview(customerId: string) {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { currency: true, subscriptionExpiresAt: true },
    });
    if (!customer) throw new NotFoundError('Customer workspace not found');
    return {
      currency: customer.currency,
      monthlyPrice: (await this.prices())[customer.currency] ?? null,
      expiresAt: customer.subscriptionExpiresAt,
      payments: await this.payments(customerId),
    };
  }

  async payments(customerId?: string) {
    const rows = await this.getPrisma().subscriptionPayment.findMany({
      where: customerId ? { customerId } : {},
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { customer: { select: { companyName: true } } },
    });
    return rows.map((p) => ({
      ...p,
      unitPrice: Number(p.unitPrice),
      grossAmount: Number(p.grossAmount),
      discountAmount: Number(p.discountAmount),
      netAmount: Number(p.netAmount),
    }));
  }

  /** Records money already received, counts the coupon once and extends the subscription. */
  async recordPayment(
    customerId: string,
    input: SubscriptionPaymentInput,
    actor: SubscriptionActor,
    now = new Date()
  ) {
    return this.getPrisma().$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId}::uuid FOR UPDATE`;
      const reference = input.reference.trim();
      if (
        await tx.subscriptionPayment.findUnique({
          where: { customerId_reference: { customerId, reference } },
        })
      ) {
        throw new ConflictError('A payment with this reference is already recorded for this client.');
      }
      const { coupon, ...quote } = await this.price(tx, customerId, input.months, input.couponCode, now);
      if (coupon) {
        // Counted in one statement, so two payments cannot both take the last use.
        const claimed = await tx.$executeRaw`
          UPDATE "Coupon" SET "usedCount" = "usedCount" + 1
          WHERE "id" = ${coupon.id}::uuid AND "active"
            AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")`;
        if (claimed !== 1) throw new BadRequestError('This coupon has no uses left.');
      }
      const payment = await tx.subscriptionPayment.create({
        data: {
          customerId,
          months: input.months,
          currency: quote.currency,
          unitPrice: quote.unitPrice,
          grossAmount: quote.grossAmount,
          discountAmount: quote.discountAmount,
          netAmount: quote.netAmount,
          couponId: coupon?.id ?? null,
          couponCode: coupon?.code ?? null,
          method: input.method,
          reference,
          recordedByUserId: actor.userId,
        },
      });
      const customer = await extendSubscription(tx, customerId, { extendMonths: input.months }, actor, now);
      return { id: payment.id, ...quote, subscriptionExpiresAt: customer.subscriptionExpiresAt };
    });
  }

  private async price(db: Db, customerId: string, months: number, couponCode: string | undefined, now: Date) {
    const customer = await db.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { currency: true },
    });
    if (!customer) throw new NotFoundError('Customer workspace not found');
    const { currency } = customer;
    const unitPrice = (await this.prices(db))[currency];
    if (unitPrice === undefined) {
      throw new BadRequestError(`No monthly price is set for ${currency} yet.`);
    }
    const grossAmount = round2(unitPrice * months);

    let coupon: Coupon | null = null;
    let discountAmount = 0;
    if (couponCode?.trim()) {
      coupon = await db.coupon.findUnique({ where: { code: couponCode.trim().toUpperCase() } });
      if (!coupon || !coupon.active) throw new BadRequestError('This coupon code is not valid.');
      if (coupon.expiresAt && coupon.expiresAt < now) throw new BadRequestError('This coupon has expired.');
      if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) {
        throw new BadRequestError('This coupon has no uses left.');
      }
      if (coupon.type === 'FIXED' && coupon.currency !== currency) {
        throw new BadRequestError(`This coupon is for ${coupon.currency} payments.`);
      }
      const value = Number(coupon.value);
      discountAmount = round2(Math.min(grossAmount, coupon.type === 'PERCENT' ? (grossAmount * value) / 100 : value));
    }
    return {
      coupon,
      currency,
      months,
      unitPrice,
      grossAmount,
      discountAmount,
      netAmount: round2(grossAmount - discountAmount),
    };
  }
}
