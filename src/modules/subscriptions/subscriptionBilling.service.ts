/**
 * WL-4 + Subscriptions: monthly subscription pricing (global + per-business custom),
 * coupons, Business Admin online Razorpay checkout (webhook-activated),
 * Business Admin offline proof submission, and Super Admin approve/reject.
 */
import crypto from 'node:crypto';
import type { Coupon, PlanTier, Prisma, PrismaClient } from '@prisma/client';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { extendSubscription, type SubscriptionActor } from './subscription.service';
import { addMonthsUtc, startOfTodayUtc } from './subscription.utils';

const SETTING_KEY = 'billing.subscription';
/** The agreed price. Other currencies have none until the Super Admin sets one. */
export const DEFAULT_MONTHLY_PRICES: Record<string, number> = { INR: 1999 };
export const SUBSCRIPTION_PLANS: Array<{ tier: PlanTier; name: string; defaultQuota: number; activeSeats: number }> = [
  { tier: 'Starter', name: 'Starter', defaultQuota: 1000, activeSeats: 2 },
  { tier: 'Growth', name: 'Growth', defaultQuota: 5000, activeSeats: 5 },
  { tier: 'Pro', name: 'Pro', defaultQuota: 20000, activeSeats: 15 },
  { tier: 'Enterprise', name: 'Enterprise', defaultQuota: 100000, activeSeats: 50 },
];

const round2 = (value: number) => Math.round(value * 100) / 100;
const toPaise = (amount: number) => Math.round(amount * 100);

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
  planTier?: PlanTier;
}

export interface OfflineSubmissionInput {
  months: number;
  couponCode?: string;
  planTier?: PlanTier;
  method: string;
  reference: string;
  proofUrl?: string;
  proofNote?: string;
}

export interface OnlineCheckoutInput {
  months: number;
  couponCode?: string;
  planTier?: PlanTier;
}

export interface VerifySubscriptionPaymentInput {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}

export interface SubscriptionWebhookInput {
  orderId?: string | null;
  gatewayReference: string;
  status: 'Success' | 'Failed';
  amount: number;
  currency?: string;
}

type Db = PrismaClient | Prisma.TransactionClient;

export class SubscriptionBillingService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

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

  async setCustomerPrice(
    customerId: string,
    currency: string,
    monthlyPrice: number | null,
    actor: SubscriptionActor
  ) {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, currency: true, customSubscriptionPrices: true },
    });
    if (!customer) throw new NotFoundError('Customer workspace not found');

    const normalizedCurrency = currency.toUpperCase();
    const current =
      (customer.customSubscriptionPrices as Record<string, number> | null) ?? {};
    const next: Record<string, number> = { ...current };
    if (monthlyPrice === null) {
      delete next[normalizedCurrency];
    } else {
      next[normalizedCurrency] = round2(monthlyPrice);
    }

    await prisma.$transaction(async (tx) => {
      await tx.customer.update({
        where: { id: customerId },
        data: {
          customSubscriptionPrices: next as Prisma.InputJsonValue,
        },
      });
      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'CUSTOMER_CUSTOM_SUBSCRIPTION_PRICE_SET',
          resourceType: 'Customer',
          resourceId: customerId,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: current as Prisma.InputJsonValue,
          afterState: next as Prisma.InputJsonValue,
        },
      });
    });

    return { customerId, customSubscriptionPrices: next };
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
      select: {
        currency: true,
        planTier: true,
        subscriptionExpiresAt: true,
        subscriptionStatus: true,
        customSubscriptionPrices: true,
      },
    });
    if (!customer) throw new NotFoundError('Customer workspace not found');
    const globalPrices = await this.prices();
    const customPrices =
      (customer.customSubscriptionPrices as Record<string, number> | null) ?? {};
    const customPrice = customPrices[customer.currency];
    const monthlyPrice =
      typeof customPrice === 'number' && Number.isFinite(customPrice)
        ? customPrice
        : globalPrices[customer.currency] ?? null;

    return {
      currency: customer.currency,
      planTier: customer.planTier,
      subscriptionStatus: customer.subscriptionStatus,
      monthlyPrice,
      isCustomPrice: typeof customPrice === 'number' && Number.isFinite(customPrice),
      expiresAt: customer.subscriptionExpiresAt,
      plans: SUBSCRIPTION_PLANS,
      razorpayConfigured: Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET),
      payments: await this.payments(customerId),
    };
  }

  async payments(customerId?: string, status?: 'Pending' | 'Approved' | 'Rejected') {
    const rows = await this.getPrisma().subscriptionPayment.findMany({
      where: {
        ...(customerId ? { customerId } : {}),
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { customer: { select: { companyName: true, planTier: true } } },
    });
    return rows.map((p) => ({
      ...p,
      unitPrice: Number(p.unitPrice),
      grossAmount: Number(p.grossAmount),
      discountAmount: Number(p.discountAmount),
      netAmount: Number(p.netAmount),
    }));
  }

  /** Business Admin creates an online Razorpay order for subscription renewal/upgrade. */
  async createOnlineCheckout(
    customerId: string,
    input: OnlineCheckoutInput,
    actor: SubscriptionActor,
    now = new Date()
  ) {
    const prisma = this.getPrisma();
    const { coupon, ...quote } = await this.price(prisma, customerId, input.months, input.couponCode, now);
    if (quote.netAmount <= 0) {
      throw new BadRequestError('Online checkout requires a positive payable amount.');
    }

    const hasRazorpay = Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET);
    if (hasRazorpay && !this.env.RAZORPAY_WEBHOOK_SECRET && this.env.NODE_ENV !== 'test') {
      throw new BadRequestError('RAZORPAY_WEBHOOK_SECRET is not configured');
    }
    if (!hasRazorpay && this.env.NODE_ENV !== 'test') {
      throw new BadRequestError(
        'Razorpay payment gateway keys (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET) are not configured in .env'
      );
    }

    const paise = toPaise(quote.netAmount);
    let orderReference = `sub_${crypto.randomUUID()}`;
    let gateway: 'razorpay' | 'simulated' = 'simulated';

    if (hasRazorpay && this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET) {
      const auth = Buffer.from(
        `${this.env.RAZORPAY_KEY_ID}:${this.env.RAZORPAY_KEY_SECRET}`
      ).toString('base64');
      const res = await this.fetchImpl('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: paise,
          currency: quote.currency,
          receipt: `sub_${customerId.slice(0, 8)}_${Date.now()}`,
          notes: {
            type: 'subscription',
            customerId,
            months: String(input.months),
            ...(input.planTier ? { planTier: input.planTier } : {}),
          },
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        id?: string;
        error?: { description?: string };
      };
      if (!res.ok || !payload.id) {
        throw new BadRequestError(payload?.error?.description || 'Failed to create Razorpay subscription order');
      }
      orderReference = payload.id;
      gateway = 'razorpay';
    }

    const payment = await prisma.subscriptionPayment.create({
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
        method: 'Razorpay',
        reference: orderReference,
        orderReference,
        status: 'Pending',
        paymentMode: 'Online',
        planTier: input.planTier ?? null,
        recordedByUserId: actor.userId,
      },
    });

    return {
      gateway,
      keyId: this.env.RAZORPAY_KEY_ID ?? null,
      orderId: orderReference,
      paymentId: payment.id,
      amount: quote.netAmount,
      amountSubunits: paise,
      status: 'Pending' as const,
      ...quote,
    };
  }

  /**
   * Verifies Razorpay Checkout signature for a subscription order.
   * Report-only: subscription activation happens ONLY via signed webhook.
   */
  async verifyOnlinePayment(customerId: string, dto: VerifySubscriptionPaymentInput) {
    const secret = this.env.RAZORPAY_KEY_SECRET;
    if (!secret && this.env.NODE_ENV !== 'test') {
      throw new ForbiddenError('RAZORPAY_KEY_SECRET is not configured');
    }
    if (secret) {
      const expectedSig = crypto
        .createHmac('sha256', secret)
        .update(`${dto.razorpayOrderId}|${dto.razorpayPaymentId}`)
        .digest('hex');
      const expectedBuf = Buffer.from(expectedSig, 'utf8');
      const providedBuf = Buffer.from(dto.razorpaySignature.trim(), 'utf8');
      if (
        expectedBuf.length !== providedBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, providedBuf)
      ) {
        throw new UnauthorizedError('Invalid Razorpay payment signature');
      }
    }

    const payment = await this.getPrisma().subscriptionPayment.findUnique({
      where: { orderReference: dto.razorpayOrderId },
    });
    if (!payment) throw new NotFoundError('Subscription order not found');
    if (payment.customerId !== customerId) {
      throw new ForbiddenError('Subscription order does not belong to this workspace');
    }

    return {
      id: payment.id,
      orderId: payment.orderReference,
      status: payment.status,
      activated: payment.status === 'Approved',
    };
  }

  /**
   * Webhook handler for Razorpay subscription orders. Idempotent and locked per workspace.
   */
  async processWebhook(input: SubscriptionWebhookInput, now = new Date()) {
    const orderReference = input.orderId ?? input.gatewayReference;
    const prisma = this.getPrisma();
    const existing = await prisma.subscriptionPayment.findUnique({
      where: { orderReference },
    });
    if (!existing) return null;

    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${existing.customerId}::uuid FOR UPDATE`;
      const locked = await tx.subscriptionPayment.findUnique({ where: { id: existing.id } });
      if (!locked) return null;

      if (locked.status === 'Approved' || locked.gatewayPaymentId === input.gatewayReference) {
        return { idempotent: true, status: 'Approved', paymentId: locked.id };
      }

      if (input.status !== 'Success') {
        const attempts = (locked.failedAttempts as Array<Record<string, unknown>>) ?? [];
        const seen = attempts.some((a) => a.reference === input.gatewayReference);
        if (!seen) {
          await tx.subscriptionPayment.update({
            where: { id: locked.id },
            data: {
              failedAttempts: [
                ...attempts,
                {
                  reference: input.gatewayReference,
                  amount: input.amount,
                  currency: input.currency ?? locked.currency,
                  at: now.toISOString(),
                },
              ] as Prisma.InputJsonValue,
            },
          });
        }
        return { idempotent: false, status: locked.status, recordedFailure: true };
      }

      if (
        toPaise(Number(locked.netAmount)) !== toPaise(input.amount) ||
        (input.currency && input.currency.toUpperCase() !== locked.currency.toUpperCase())
      ) {
        await tx.paymentFollowUp.upsert({
          where: {
            eventReference_reason: {
              eventReference: input.gatewayReference,
              reason:
                input.currency && input.currency.toUpperCase() !== locked.currency.toUpperCase()
                  ? 'CurrencyMismatch'
                  : 'AmountMismatch',
            },
          },
          update: {},
          create: {
            customerId: locked.customerId,
            orderReference,
            paymentReference: input.gatewayReference,
            eventReference: input.gatewayReference,
            amount: input.amount.toFixed(4),
            currency: (input.currency ?? locked.currency).toUpperCase(),
            reason:
              input.currency && input.currency.toUpperCase() !== locked.currency.toUpperCase()
                ? 'CurrencyMismatch'
                : 'AmountMismatch',
          },
        });
        return { idempotent: false, status: locked.status, followUp: true };
      }

      if (locked.couponId) {
        const claimed = await tx.$executeRaw`
          UPDATE "Coupon" SET "usedCount" = "usedCount" + 1
          WHERE "id" = ${locked.couponId}::uuid AND "active"
            AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")`;
        if (claimed !== 1) throw new BadRequestError('This coupon has no uses left.');
      }

      await tx.subscriptionPayment.update({
        where: { id: locked.id },
        data: {
          status: 'Approved',
          gatewayPaymentId: input.gatewayReference,
          reference: input.gatewayReference,
          reviewedAt: now,
        },
      });

      const customer = await extendSubscription(
        tx,
        locked.customerId,
        { extendMonths: locked.months },
        { userId: locked.recordedByUserId ?? locked.customerId },
        now
      );
      if (locked.planTier) {
        await tx.customer.update({
          where: { id: locked.customerId },
          data: { planTier: locked.planTier },
        });
      }
      return {
        idempotent: false,
        status: 'Approved',
        paymentId: locked.id,
        subscriptionExpiresAt: customer.subscriptionExpiresAt,
      };
    });
  }

  /** Business Admin submits offline payment proof -> status Pending until Super Admin approves. */
  async submitOfflinePayment(
    customerId: string,
    input: OfflineSubmissionInput,
    actor: SubscriptionActor,
    now = new Date()
  ) {
    return this.getPrisma().$transaction(async (tx) => {
      const reference = input.reference.trim();
      if (
        await tx.subscriptionPayment.findUnique({
          where: { customerId_reference: { customerId, reference } },
        })
      ) {
        throw new ConflictError('A payment with this reference is already recorded for this client.');
      }
      const { coupon, ...quote } = await this.price(tx, customerId, input.months, input.couponCode, now);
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
          status: 'Pending',
          paymentMode: 'Offline',
          planTier: input.planTier ?? null,
          proofUrl: input.proofUrl?.trim() || null,
          proofNote: input.proofNote?.trim() || null,
          recordedByUserId: actor.userId,
        },
      });
      return { ...payment, ...quote };
    });
  }

  /** Super Admin approves a Pending offline subscription payment, extending subscription. */
  async approvePayment(paymentId: string, actor: SubscriptionActor, now = new Date()) {
    return this.getPrisma().$transaction(async (tx) => {
      const existing = await tx.subscriptionPayment.findUnique({ where: { id: paymentId } });
      if (!existing) throw new NotFoundError('Subscription payment not found');
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${existing.customerId}::uuid FOR UPDATE`;

      const payment = await tx.subscriptionPayment.findUnique({ where: { id: paymentId } });
      if (!payment) throw new NotFoundError('Subscription payment not found');
      if (payment.status !== 'Pending') {
        throw new BadRequestError(`Payment is already ${payment.status}`);
      }

      if (payment.couponId) {
        const claimed = await tx.$executeRaw`
          UPDATE "Coupon" SET "usedCount" = "usedCount" + 1
          WHERE "id" = ${payment.couponId}::uuid AND "active"
            AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")`;
        if (claimed !== 1) throw new BadRequestError('This coupon has no uses left.');
      }

      const updated = await tx.subscriptionPayment.update({
        where: { id: payment.id },
        data: {
          status: 'Approved',
          reviewedByUserId: actor.userId,
          reviewedAt: now,
        },
      });
      const customer = await extendSubscription(
        tx,
        payment.customerId,
        { extendMonths: payment.months },
        actor,
        now
      );
      if (payment.planTier) {
        await tx.customer.update({
          where: { id: payment.customerId },
          data: { planTier: payment.planTier },
        });
      }
      return {
        ...updated,
        unitPrice: Number(updated.unitPrice),
        grossAmount: Number(updated.grossAmount),
        discountAmount: Number(updated.discountAmount),
        netAmount: Number(updated.netAmount),
        subscriptionExpiresAt: customer.subscriptionExpiresAt,
      };
    });
  }

  /** Super Admin rejects a Pending offline subscription payment without changing subscription. */
  async rejectPayment(
    paymentId: string,
    rejectionReason: string,
    actor: SubscriptionActor,
    now = new Date()
  ) {
    return this.getPrisma().$transaction(async (tx) => {
      const existing = await tx.subscriptionPayment.findUnique({ where: { id: paymentId } });
      if (!existing) throw new NotFoundError('Subscription payment not found');
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${existing.customerId}::uuid FOR UPDATE`;

      const payment = await tx.subscriptionPayment.findUnique({ where: { id: paymentId } });
      if (!payment) throw new NotFoundError('Subscription payment not found');
      if (payment.status !== 'Pending') {
        throw new BadRequestError(`Payment is already ${payment.status}`);
      }
      const cleanReason = rejectionReason.trim().slice(0, 500);
      const updated = await tx.subscriptionPayment.update({
        where: { id: paymentId },
        data: {
          status: 'Rejected',
          reviewedByUserId: actor.userId,
          reviewedAt: now,
          rejectionReason: cleanReason,
        },
      });
      await tx.auditLog.create({
        data: {
          customerId: payment.customerId,
          actorUserId: actor.userId,
          action: 'SUBSCRIPTION_PAYMENT_REJECTED',
          resourceType: 'SubscriptionPayment',
          resourceId: paymentId,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: { status: payment.status },
          afterState: { status: 'Rejected', rejectionReason: cleanReason },
        },
      });
      return {
        ...updated,
        unitPrice: Number(updated.unitPrice),
        grossAmount: Number(updated.grossAmount),
        discountAmount: Number(updated.discountAmount),
        netAmount: Number(updated.netAmount),
      };
    });
  }

  /** Records money already received (Super Admin direct entry), counts coupon once and extends subscription. */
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
          status: 'Approved',
          paymentMode: 'Offline',
          planTier: input.planTier ?? null,
          reviewedByUserId: actor.userId,
          reviewedAt: now,
          recordedByUserId: actor.userId,
        },
      });
      const customer = await extendSubscription(tx, customerId, { extendMonths: input.months }, actor, now);
      if (input.planTier) {
        await tx.customer.update({
          where: { id: customerId },
          data: { planTier: input.planTier },
        });
      }
      return { id: payment.id, ...quote, subscriptionExpiresAt: customer.subscriptionExpiresAt };
    });
  }

  private async price(db: Db, customerId: string, months: number, couponCode: string | undefined, now: Date) {
    const customer = await db.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { currency: true, customSubscriptionPrices: true, subscriptionExpiresAt: true },
    });
    if (!customer) throw new NotFoundError('Customer workspace not found');
    const { currency } = customer;
    const customPrices =
      (customer.customSubscriptionPrices as Record<string, number> | null) ?? {};
    const customPrice = customPrices[currency];
    const isCustomPrice = typeof customPrice === 'number' && Number.isFinite(customPrice);
    const unitPrice = isCustomPrice ? customPrice : (await this.prices(db))[currency];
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
    const currentExpiresAt = customer.subscriptionExpiresAt ?? null;
    const newExpiresAt = addMonthsUtc(startOfTodayUtc(now), months);
    return {
      coupon,
      currency,
      months,
      unitPrice,
      isCustomPrice,
      grossAmount,
      discountAmount,
      netAmount: round2(grossAmount - discountAmount),
      currentExpiresAt,
      newExpiresAt,
    };
  }
}
