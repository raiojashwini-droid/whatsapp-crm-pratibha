import crypto from 'node:crypto';
import type { MessageHold, PaymentFollowUpReason, PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../common/errors/AppError';
import { totalsByCustomer } from '../billing/ledgerTotals';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { getMonthlyWhatsAppMessagesUsedMap } from '../customers/customers.service';
import { QuotaService } from '../quota/quota.service';
import type {
  ListWalletTxQuery,
  RazorpayVerifyDto,
  RechargeIntentDto,
  UpdateWalletAutomationDto,
  WalletStatementQuery,
  WalletWebhookDto,
} from './wallet.dto';
import { createLogger } from '../../config/logger';
import { HISTORY_FILTER, REFUND_PAYOUT_METHOD, ledgerEntryType } from './ledgerEntry';
import { rearmLowBalanceAlert } from './walletAlerts';
import { currencyOf, resolveRate } from '../rates/rateCard';
import { currencySymbol, formatMoney } from '../../common/constants/currency';
import { queueWhatsAppAlert } from '../notifications/whatsappAlerts';
import { quoteRecharge, readGstSettings } from '../invoices/gst';
import { TaxDocumentService } from '../invoices/taxDocument.service';
import { SubscriptionBillingService } from '../subscriptions/subscriptionBilling.service';

/** A gateway payment result. Razorpay webhooks name no workspace: the order does. */
export type GatewayPayment = Omit<WalletWebhookDto, 'customerId'> & { customerId?: string };

/** A payment or gateway event that needs a person rather than a wallet change. */
export interface FollowUpInput {
  customerId: string | null;
  orderReference: string | null;
  paymentReference: string;
  /** Refund or dispute id; the payment id otherwise. One item per reference and reason. */
  eventReference: string;
  amount: number;
  currency: string;
  reason: PaymentFollowUpReason;
}

const toPaise = (amount: number) => Math.round(amount * 100);

/** A Meta delivery status, matched to its send by the echoed key or the provider message id. */
export interface DeliveryStatusInput {
  customerId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  externalMessageId: string;
  chargeKey?: string;
  billable?: boolean;
}

export interface WalletActorContext {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface DeductForMessageInput {
  customerId: string;
  category: PricingCategory;
  quantity?: number;
  campaignId?: string | null;
  note?: string;
  idempotencyKey?: string;
  /** The message being paid for. With holds enabled, the price is held until delivery. */
  messageId?: string;
  /** What a non-message debit is for, e.g. `google_search:<id>`. */
  usageReference?: string;
  recipientPhone?: string | null;
  countryCode?: string | null;
}

export type DeductForMessageResult =
  | {
      ok: true;
      deducted: number;
      unitPrice: number;
      balanceAfter: number;
      alreadyCharged?: boolean;
      /** Amount held, not yet debited, for this send. `deducted` is then 0. */
      held?: number;
      /** Ledger key of this charge. Refunds must use it, not the key that was asked for. */
      chargeKey?: string;
    }
  | {
      ok: false;
      reason: 'INSUFFICIENT_BALANCE' | 'SPEND_CAP_EXCEEDED' | 'WORKSPACE_NOT_FOUND' | 'NO_RATE';
      required: number;
      availableBalance: number;
    };

export interface RefundMessageDeductionInput {
  customerId: string;
  idempotencyKey: string;
  amount: number;
  category?: PricingCategory;
  campaignId?: string | null;
  messageId?: string | null;
  note?: string;
}

export interface RefundMessageDeductionResult {
  ok: boolean;
  refunded: number;
  alreadyRefunded?: boolean;
  balanceAfter?: number;
}

export interface RefundLatestMessageChargeInput {
  customerId: string;
  messageId: string;
  /** Refund only while the message still looks like this (checked under the customer row lock). */
  expect: { status: 'queued' | 'failed'; externalMessageId?: string };
  note: string;
}

/** Charge key of a WhatsApp message. Manual retries increment chargeAttempt; BullMQ retries reuse the same key. */
export function messageChargeKey(messageId: string, chargeAttempt = 1): string {
  return chargeAttempt > 1 ? `wa_msg_${messageId}:attempt_${chargeAttempt}` : `wa_msg_${messageId}`;
}

const MAX_CHARGES_PER_KEY = 1000;

/**
 * The newest charge made under a key. When that charge was refunded, `charge` is null and `key`
 * is the next unused one. Call under the customer row lock.
 */
async function findLatestCharge(tx: Prisma.TransactionClient, baseKey: string) {
  for (let n = 0; n < MAX_CHARGES_PER_KEY; n += 1) {
    const key = n === 0 ? baseKey : `${baseKey}:r${n}`;
    // A key whose hold was ever released is finished, even if a late delivery debited it.
    const hold = await tx.messageHold?.findUnique({ where: { chargeKey: key } });
    if (hold?.releaseReason) continue;
    const charge = await tx.walletTransaction.findUnique({ where: { gatewayReference: key } });
    if (!charge || charge.status !== 'Success') return { key, charge: null };
    const refund = await tx.walletTransaction.findUnique({
      where: { gatewayReference: `${key}:refund` },
    });
    if (!refund) return { key, charge };
  }
  throw new Error(`Too many charges recorded for ${baseKey}`);
}

export class WalletService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async getWalletSummary(customerId: string) {
    const prisma = this.getPrisma();
    const [customer, pricingRows] = await Promise.all([
      prisma.customer.findFirst({
        where: { id: customerId, deletedAt: null },
        select: {
          id: true,
          companyName: true,
          currency: true,
          walletBalance: true,
          reservedBalance: true,
          monthlySpend: true,
          monthlyQuota: true,
          monthlySpendCap: true,
          autoPauseOnZero: true,
          lowBalanceThreshold: true,
        },
      }),
      prisma.messagePricing.findMany({
        orderBy: { category: 'asc' },
      }),
    ]);

    if (!customer) {
      throw new NotFoundError('Customer workspace not found');
    }

    // The customer's own prices today, and the ones already announced.
    const pricing = await Promise.all(
      pricingRows.map(async (p) => ({
        ...p,
        unitPrice: (await resolveRate(prisma, { category: p.category, customerId }))?.price ?? null, // null: no rate set
      }))
    );
    const upcomingRates = await this.upcomingRates(customerId);

    const walletBalance = Number(customer.walletBalance);
    const reservedBalance = Number(customer.reservedBalance);
    const availableBalance = Number((walletBalance - reservedBalance).toFixed(4));
    const usageMap = await getMonthlyWhatsAppMessagesUsedMap(prisma, [customer.id]);
    const messagesSent = usageMap.get(customer.id) ?? 0;
    const quota = await new QuotaService(this.getPrisma).getUsage(customer.id).catch(() => null);

    const totals = (await totalsByCustomer(prisma, customer.id)).get(customer.id);
    const {
      totalRecharged = 0,
      totalRefunds = 0,
      totalDeductions = 0,
      totalRefundedOut = 0,
      billedMessages = 0,
      completedTopupsCount = 0,
    } = totals ?? {};

    return {
      customerId: customer.id,
      companyName: customer.companyName,
      currency: customer.currency ?? 'INR',
      currencySymbol: currencySymbol(customer.currency ?? 'INR'),
      walletBalance,
      reservedBalance,
      availableBalance,
      totalRecharged: Number(totalRecharged.toFixed(4)),
      totalRefunds: Number(totalRefunds.toFixed(4)),
      totalDeductions: Number(totalDeductions.toFixed(4)),
      totalRefundedOut: Number(totalRefundedOut.toFixed(4)),
      billedMessages,
      completedTopupsCount,
      monthlySpend: Number(customer.monthlySpend),
      monthlyQuota: Number((customer as { monthlyQuota?: number }).monthlyQuota ?? 1000),
      messagesSent,
      quota,
      monthlySpendCap: Number(customer.monthlySpendCap),
      autoPauseOnZero: customer.autoPauseOnZero,
      lowBalanceThreshold:
        customer.lowBalanceThreshold == null ? null : Number(customer.lowBalanceThreshold),
      lowBalanceMinimum: this.lowBalanceMinimum(customer.currency ?? 'INR'),
      razorpayConfigured: Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET),
      upcomingRates,
      pricing: pricing.map((p) => {
        const catStat = totals?.categories.get(p.category) ?? { quantity: 0, totalCost: 0 };
        return {
          category: p.category,
          unitPrice: p.unitPrice === null ? null : Number(p.unitPrice),
          description: p.description,
          quantity: catStat.quantity,
          totalCost: Number(catStat.totalCost.toFixed(4)),
        };
      }),
    };
  }

  /** Price changes announced for this workspace that have not started. */
  private async upcomingRates(customerId: string, now = new Date()) {
    const prisma = this.getPrisma();
    if (typeof prisma.rateCardVersion?.findMany !== 'function') return [];
    const versions = await prisma.rateCardVersion.findMany({
      where: {
        cancelledAt: null,
        effectiveFrom: { gt: now },
        currency: await currencyOf(prisma, customerId),
        OR: [{ customerId: null }, { customerId }],
      },
      orderBy: { effectiveFrom: 'asc' },
    });
    const changes: Array<{ category: PricingCategory; effectiveFrom: Date; unitPrice: number }> = [];
    for (const { category, effectiveFrom } of versions) {
      const next = await resolveRate(prisma, { category, customerId, at: effectiveFrom });
      const before = await resolveRate(prisma, {
        category,
        customerId,
        at: new Date(effectiveFrom.getTime() - 1),
      });
      if (next && next.price !== before?.price) {
        changes.push({ category, effectiveFrom, unitPrice: next.price });
      }
    }
    return changes;
  }

  private parseStatementDateBounds(dateFrom?: string, dateTo?: string) {
    if (dateFrom && dateTo && dateFrom > dateTo) {
      throw new BadRequestError('dateFrom must not be after dateTo');
    }
    const startDate = dateFrom ? new Date(`${dateFrom}T00:00:00.000Z`) : undefined;
    const endDate = dateTo ? new Date(`${dateTo}T23:59:59.999Z`) : undefined;
    return { startDate, endDate };
  }

  private escapeCsvCell(value: unknown): string {
    const raw = value === null || value === undefined ? '' : String(value);
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    if (/[",\n\r]/.test(safe)) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
  }

  async listTransactions(customerId: string, query: ListWalletTxQuery) {
    const prisma = this.getPrisma();
    const { startDate, endDate } = this.parseStatementDateBounds(query.dateFrom, query.dateTo);
    const where: Prisma.WalletTransactionWhereInput = {
      ...HISTORY_FILTER,
      customerId,
      ...(query.type ? { type: query.type } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(startDate || endDate
        ? {
            createdAt: {
              ...(startDate ? { gte: startDate } : {}),
              ...(endDate ? { lte: endDate } : {}),
            },
          }
        : {}),
      ...(query.search
        ? {
            OR: [
              { gatewayReference: { contains: query.search, mode: 'insensitive' } },
              { invoiceNumber: { contains: query.search, mode: 'insensitive' } },
              { note: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.walletTransaction.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { taxDocument: { select: { id: true, number: true } } },
      }),
      prisma.walletTransaction.count({ where }),
    ]);

    return {
      items: items.map(({ taxDocument, ...tx }) => ({
        ...tx,
        ...(taxDocument ? { invoiceNumber: taxDocument.number, taxDocumentId: taxDocument.id } : {}),
        unitPrice: tx.unitPrice !== null ? Number(tx.unitPrice) : null,
        amount: Number(tx.amount),
        balanceAfter: Number(tx.balanceAfter),
        entryType: ledgerEntryType(tx),
      })),
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async getStatement(customerId: string, query: WalletStatementQuery) {
    const prisma = this.getPrisma();
    const { startDate, endDate } = this.parseStatementDateBounds(query.dateFrom, query.dateTo);

    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: {
        id: true,
        companyName: true,
        workspaceCode: true,
        currency: true,
        email: true,
        adminEmail: true,
        walletBalance: true,
      },
    });
    if (!customer) {
      throw new NotFoundError('Customer workspace not found');
    }

    const allRows = await prisma.walletTransaction.findMany({
      where: { ...HISTORY_FILTER, customerId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    let openingBalance = 0;
    let lastSuccessBeforeOrInRange: number | null = null;
    const inRangeRows: typeof allRows = [];

    for (const row of allRows) {
      const createdAt = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
      if (startDate && createdAt < startDate) {
        if (row.status === 'Success') {
          openingBalance = Number(row.balanceAfter);
          lastSuccessBeforeOrInRange = openingBalance;
        }
        continue;
      }
      if (endDate && createdAt > endDate) {
        continue;
      }
      inRangeRows.push(row);
      if (row.status === 'Success') {
        lastSuccessBeforeOrInRange = Number(row.balanceAfter);
      }
    }

    let totalRecharged = 0;
    let totalDeductions = 0;
    let totalRefunds = 0;
    let totalRefundedOut = 0;

    const entries = inRangeRows.map((row) => {
      const amount = Number(row.amount);
      const balanceAfter = Number(row.balanceAfter);
      if (row.status === 'Success') {
        if (row.paymentMethod === REFUND_PAYOUT_METHOD) {
          totalRefundedOut += row.type === 'Credit' ? -amount : amount;
        } else if (row.type === 'Recharge') totalRecharged += amount;
        else if (row.type === 'Credit') totalRefunds += amount;
        else if (row.type === 'Deduction' || row.type === 'Debit') totalDeductions += amount;
      }
      return {
        id: row.id,
        createdAt: (row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt)).toISOString(),
        type: row.type,
        entryType: ledgerEntryType(row),
        category: row.category ?? null,
        quantity: row.quantity,
        unitPrice: row.unitPrice !== null ? Number(row.unitPrice) : null,
        amount,
        balanceAfter,
        status: row.status,
        paymentMethod: row.paymentMethod ?? null,
        gatewayReference: row.gatewayReference ?? null,
        note: row.note ?? null,
      };
    });

    const closingBalance = endDate
      ? lastSuccessBeforeOrInRange ?? openingBalance
      : Number(customer.walletBalance);

    const summary = {
      openingBalance: Number(openingBalance.toFixed(4)),
      totalRecharged: Number(totalRecharged.toFixed(4)),
      totalDeductions: Number(totalDeductions.toFixed(4)),
      totalRefunds: Number(totalRefunds.toFixed(4)),
      totalRefundedOut: Number(totalRefundedOut.toFixed(4)),
      closingBalance: Number(closingBalance.toFixed(4)),
      transactionCount: entries.length,
    };

    const currency = customer.currency ?? 'INR';
    let csv: string | undefined;
    if (query.format === 'csv') {
      const lines = [
        ['Wallet Transaction Statement'],
        ['Company', customer.companyName],
        ['Workspace Code', customer.workspaceCode],
        ['Currency', currency],
        ['Date From', query.dateFrom || 'Beginning'],
        ['Date To', query.dateTo || 'Present'],
        [`Opening Balance (${currency})`, summary.openingBalance.toFixed(2)],
        [`Total Recharged (${currency})`, summary.totalRecharged.toFixed(2)],
        [`Total Deductions (${currency})`, summary.totalDeductions.toFixed(2)],
        [`Total Refunds/Credits (${currency})`, summary.totalRefunds.toFixed(2)],
        [`Refunded to Payment Method (${currency})`, summary.totalRefundedOut.toFixed(2)],
        [`Closing Balance (${currency})`, summary.closingBalance.toFixed(2)],
        [],
        [
          'Date (UTC)',
          'Transaction ID',
          'Type',
          'Category',
          'Description',
          'Payment Method',
          'Reference',
          `Amount (${currency})`,
          `Balance After (${currency})`,
          'Status',
        ],
        ...entries.map((e) => [
          e.createdAt,
          e.id,
          e.type,
          e.category ?? '',
          e.note ?? '',
          e.paymentMethod ?? '',
          e.gatewayReference ?? '',
          e.amount.toFixed(4),
          e.balanceAfter.toFixed(4),
          e.status,
        ]),
      ];
      csv = lines.map((cols) => cols.map((c) => this.escapeCsvCell(c)).join(',')).join('\r\n');
    }

    return {
      customer: {
        id: customer.id,
        companyName: customer.companyName,
        workspaceCode: customer.workspaceCode,
        email: customer.adminEmail || customer.email,
      },
      currency,
      currencySymbol: currencySymbol(currency),
      dateRange: {
        dateFrom: query.dateFrom ?? null,
        dateTo: query.dateTo ?? null,
      },
      summary,
      entries,
      ...(csv !== undefined ? { csv } : {}),
    };
  }

  private lowBalanceMinimum(currency: string): number {
    return this.env[`LOW_BALANCE_MIN_${currency}` as 'LOW_BALANCE_MIN_INR'] ?? 0;
  }

  async updateAutomationSettings(
    customerId: string,
    dto: UpdateWalletAutomationDto,
    actor: WalletActorContext
  ) {
    const prisma = this.getPrisma();
    const existing = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, currency: true },
    });
    if (!existing) {
      throw new NotFoundError('Customer workspace not found');
    }
    const minimum = this.lowBalanceMinimum(existing.currency ?? 'INR');
    if (dto.lowBalanceThreshold != null && dto.lowBalanceThreshold < minimum) {
      throw new BadRequestError(
        `The alert level must be at least ${formatMoney(minimum, existing.currency ?? 'INR')}`
      );
    }

    await prisma.$transaction(async (tx) => {
      await tx.customer.update({
        where: { id: customerId },
        data: {
          ...(dto.monthlySpendCap !== undefined
            ? { monthlySpendCap: dto.monthlySpendCap.toFixed(4) }
            : {}),
          ...(dto.autoPauseOnZero !== undefined ? { autoPauseOnZero: dto.autoPauseOnZero } : {}),
          ...(dto.lowBalanceThreshold !== undefined
            ? { lowBalanceThreshold: dto.lowBalanceThreshold?.toFixed(4) ?? null }
            : {}),
        },
      });
      if (dto.lowBalanceThreshold !== undefined) await rearmLowBalanceAlert(tx, customerId);

      await tx.auditLog.create({
        data: {
          customerId,
          actorUserId: actor.userId,
          action: 'WALLET_AUTOMATION_UPDATE',
          resourceType: 'Customer',
          resourceId: customerId,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          afterState: dto as Prisma.InputJsonValue,
        },
      });
    });

    return this.getWalletSummary(customerId);
  }

  async createRechargeIntent(customerId: string, dto: RechargeIntentDto) {
    const prisma = this.getPrisma();
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, status: true, companyName: true, walletBalance: true, currency: true },
    });
    if (!customer) {
      throw new NotFoundError('Customer workspace not found');
    }
    if (customer.status !== 'Active') {
      throw new ForbiddenError('Workspace is not active for wallet recharge');
    }

    const walletCurrency = (customer.currency ?? 'INR').toUpperCase();
    const currency = (dto.currency ?? walletCurrency).toUpperCase();
    if (currency !== 'INR' || walletCurrency !== 'INR') {
      throw new BadRequestError('New wallet recharges are supported in INR only');
    }
    // Gateways charge whole paise, so a recharge amount cannot carry a fraction of one.
    const paise = toPaise(dto.amount);
    if (paise < 1 || Math.abs(dto.amount * 100 - paise) > 1e-6) {
      throw new BadRequestError('Amount can have at most two decimal places');
    }

    const hasRazorpay = Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET);
    // Only the webhook credits: without its secret a payment would be taken and never credited.
    if (hasRazorpay && !this.razorpayWebhookSecret() && this.env.NODE_ENV !== 'test') {
      throw new BadRequestError('RAZORPAY_WEBHOOK_SECRET is not configured');
    }
    if (
      (dto.paymentMethod.toLowerCase() === 'razorpay' || this.env.NODE_ENV !== 'test') &&
      !hasRazorpay
    ) {
      throw new BadRequestError(
        'Razorpay payment gateway keys (RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET) are not configured in .env'
      );
    }

    // Fixed now: a later change of the GST settings does not alter what this order costs or credits.
    const quote = quoteRecharge(await readGstSettings(prisma), currency, Number(dto.amount.toFixed(4)));
    const taxFields = quote.snapshot
      ? {
          walletCredit: quote.walletCredit.toFixed(4),
          taxSnapshot: quote.snapshot as unknown as Prisma.InputJsonValue,
        }
      : {};
    const taxView = quote.snapshot
      ? { walletCredit: quote.walletCredit, taxAmount: quote.snapshot.taxAmount }
      : {};

    if (hasRazorpay && this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET) {
      const auth = Buffer.from(
        `${this.env.RAZORPAY_KEY_ID}:${this.env.RAZORPAY_KEY_SECRET}`
      ).toString('base64');
      const amountSubunits = toPaise(quote.payable);
      const receipt = `rcg_${customerId.slice(0, 8)}_${Date.now()}`;

      const res = await this.fetchImpl('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: amountSubunits,
          currency,
          receipt,
          notes: { customerId, companyName: customer.companyName },
        }),
      });

      const orderPayload = (await res.json().catch(() => ({}))) as {
        id?: string;
        amount?: number;
        currency?: string;
        error?: { description?: string };
      };

      if (!res.ok || !orderPayload.id) {
        throw new BadRequestError(
          orderPayload?.error?.description || 'Failed to create Razorpay order'
        );
      }

      const normalizedCurrency = (orderPayload.currency || currency).toUpperCase();
      const normalizedAmount = quote.payable;

      await prisma.rechargeOrder.create({
        data: {
          customerId,
          orderReference: orderPayload.id,
          amount: normalizedAmount.toFixed(4),
          currency: normalizedCurrency,
          paymentMethod: 'Razorpay',
          ...taxFields,
        },
      });

      return {
        gateway: 'razorpay',
        keyId: this.env.RAZORPAY_KEY_ID,
        orderId: orderPayload.id,
        gatewayReference: orderPayload.id,
        customerId,
        amount: normalizedAmount,
        ...taxView,
        amountSubunits: orderPayload.amount ?? amountSubunits,
        currency: normalizedCurrency,
        paymentMethod: 'Razorpay',
        status: 'Pending',
        razorpayConfigured: true,
      };
    }

    const simRef = `rcg_${crypto.randomUUID()}`;
    const simAmount = quote.payable;
    const simCurrency = currency;
    await prisma.rechargeOrder.create({
      data: {
        customerId,
        orderReference: simRef,
        amount: simAmount.toFixed(4),
        currency: simCurrency,
        paymentMethod: dto.paymentMethod,
        ...taxFields,
      },
    });

    return {
      gateway: 'simulated',
      ...taxView,
      gatewayReference: simRef,
      customerId,
      amount: simAmount,
      currency: simCurrency,
      paymentMethod: dto.paymentMethod,
      status: 'Pending',
      razorpayConfigured: Boolean(this.env.RAZORPAY_KEY_ID && this.env.RAZORPAY_KEY_SECRET),
    };
  }

  private extractCurrencyFromNote(note: string | null | undefined): string | null {
    if (!note) return null;
    const match = /\(currency:\s*([A-Za-z]{3,16})\)/.exec(note);
    return match?.[1] ? match[1].toUpperCase() : null;
  }

  async verifyRazorpayPayment(customerId: string, dto: RazorpayVerifyDto) {
    const secret = this.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
      throw new ForbiddenError('RAZORPAY_KEY_SECRET is not configured');
    }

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

    const order = await this.findRechargeOrder(this.getPrisma(), dto.razorpayOrderId);
    if (order) {
      if (order.customerId !== customerId) {
        throw new ForbiddenError('Recharge order does not belong to this workspace');
      }
      if (toPaise(order.amount) !== toPaise(dto.amount)) {
        throw new BadRequestError('Payment amount does not match recharge order');
      }
      if (order.currency.toUpperCase() !== dto.currency.toUpperCase()) {
        throw new BadRequestError('Payment currency does not match recharge order');
      }
    }

    // Report only. The wallet is credited by the signed webhook and by nothing else.
    return this.getRechargeStatus(customerId, dto.razorpayOrderId, dto.razorpayPaymentId);
  }

  /** Where one of this workspace's recharges stands. Reads only. */
  async getRechargeStatus(customerId: string, orderReference: string, paymentReference?: string) {
    const prisma = this.getPrisma();
    const owner = await this.findPaymentOwner(prisma, orderReference, paymentReference);
    if (!owner) throw new NotFoundError('Recharge order not found');
    if (owner !== customerId) {
      throw new ForbiddenError('Recharge order does not belong to this workspace');
    }

    const needsReview = { status: 'needs_review' as const, transaction: null };
    const open = { customerId, status: 'Open' as const };
    if (
      paymentReference &&
      (await prisma.paymentFollowUp.findFirst({ where: { ...open, paymentReference } }))
    ) {
      return needsReview;
    }

    const credited = await prisma.walletTransaction.findFirst({
      where: {
        customerId,
        status: 'Success',
        type: 'Recharge',
        note: { contains: `[order:${orderReference}]` },
      },
    });
    if (credited) {
      return {
        status: 'credited' as const,
        transaction: {
          ...credited,
          amount: Number(credited.amount),
          balanceAfter: Number(credited.balanceAfter),
        },
      };
    }

    const record = await prisma.rechargeOrder.findUnique({ where: { orderReference } });
    if (
      record?.settledManuallyAt ||
      (await prisma.paymentFollowUp.findFirst({ where: { ...open, orderReference } }))
    ) {
      return needsReview;
    }
    return { status: 'pending' as const, transaction: null };
  }

  private razorpayWebhookSecret(): string | undefined {
    return this.env.RAZORPAY_WEBHOOK_SECRET;
  }

  verifyWebhookSignature(rawPayload: string, signatureHeader: string | undefined): void {
    const secret = this.razorpayWebhookSecret();

    if (!secret) {
      if (this.env.NODE_ENV !== 'test') {
        throw new ForbiddenError('RAZORPAY_WEBHOOK_SECRET is not configured');
      }
      return;
    }

    if (!signatureHeader) {
      throw new UnauthorizedError('Missing webhook signature');
    }

    const expectedHex = crypto
      .createHmac('sha256', secret)
      .update(rawPayload)
      .digest('hex');

    const providedHex = signatureHeader.replace(/^sha256=/i, '').trim();
    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    const providedBuf = Buffer.from(providedHex, 'utf8');

    if (
      expectedBuf.length !== providedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new UnauthorizedError('Invalid webhook signature');
    }
  }

  /**
   * The order a payment must match: a RechargeOrder, or a recharge row from before that table
   * existed (read only, never changed).
   */
  private async findRechargeOrder(
    db: Pick<Prisma.TransactionClient, 'rechargeOrder' | 'walletTransaction'>,
    orderReference: string
  ) {
    const order = await db.rechargeOrder.findUnique({ where: { orderReference } });
    if (order) {
      return {
        record: order,
        customerId: order.customerId,
        amount: Number(order.amount),
        currency: order.currency,
        paymentMethod: order.paymentMethod,
      };
    }
    const legacy = await db.walletTransaction.findUnique({
      where: { gatewayReference: orderReference },
    });
    if (!legacy || legacy.type !== 'Recharge' || legacy.status !== 'Held') return null;
    return {
      record: null,
      customerId: legacy.customerId,
      amount: Number(legacy.amount),
      currency: this.extractCurrencyFromNote(legacy.note) || 'INR',
      paymentMethod: legacy.paymentMethod ?? 'Razorpay',
    };
  }

  /** The workspace a payment belongs to, from our own records and never from gateway notes. */
  private async findPaymentOwner(
    db: Pick<Prisma.TransactionClient, 'rechargeOrder' | 'walletTransaction'>,
    orderReference: string,
    paymentReference?: string
  ): Promise<string | null> {
    const order = await db.rechargeOrder.findUnique({ where: { orderReference } });
    if (order) return order.customerId;
    for (const gatewayReference of [orderReference, paymentReference]) {
      if (!gatewayReference) continue;
      const row = await db.walletTransaction.findUnique({ where: { gatewayReference } });
      if (row?.type === 'Recharge') return row.customerId;
    }
    const credited = await db.walletTransaction.findFirst({
      where: { type: 'Recharge', note: { contains: `[order:${orderReference}]` } },
    });
    return credited?.customerId ?? null;
  }

  private async recordFollowUp(
    db: Pick<Prisma.TransactionClient, 'paymentFollowUp'>,
    input: FollowUpInput
  ) {
    createLogger(this.env).warn(
      { orderReference: input.orderReference, paymentReference: input.paymentReference },
      `Payment needs follow-up: ${input.reason}`
    );
    await db.paymentFollowUp.upsert({
      where: {
        eventReference_reason: { eventReference: input.eventReference, reason: input.reason },
      },
      update: {},
      create: { ...input, amount: input.amount.toFixed(4) },
    });
    return { idempotent: false, recorded: true, followUp: input.reason, transaction: null };
  }

  /** A refund or dispute raised at the gateway. It is listed for a person; no money moves here. */
  async recordPaymentEvent(event: Omit<FollowUpInput, 'customerId'>) {
    const prisma = this.getPrisma();
    const customerId = await this.findPaymentOwner(
      prisma,
      event.orderReference ?? event.paymentReference,
      event.paymentReference
    );
    return this.recordFollowUp(prisma, { ...event, customerId });
  }

  /**
   * Applies a signed gateway result. A success appends one Recharge row, and only if the paid
   * amount and currency match the order. A payment that cannot be credited is recorded for
   * follow-up instead of being refused, so the gateway does not keep retrying it.
   */
  async processWebhook(dto: GatewayPayment) {
    const prisma = this.getPrisma();
    const orderReference = dto.orderId ?? dto.gatewayReference;
    const success = dto.status === 'Success';
    const ignored = { idempotent: false, recorded: false, transaction: null };
    const owner = await this.findPaymentOwner(prisma, orderReference, dto.gatewayReference);
    if (owner && dto.customerId && owner !== dto.customerId) {
      throw new ForbiddenError('Recharge order belongs to another workspace');
    }

    const followUp = (
      db: Pick<Prisma.TransactionClient, 'paymentFollowUp'>,
      reason: PaymentFollowUpReason
    ) =>
      this.recordFollowUp(db, {
        customerId: owner,
        orderReference: dto.orderId ?? null,
        paymentReference: dto.gatewayReference,
        eventReference: dto.gatewayReference,
        amount: dto.amount,
        currency: (dto.currency ?? '').toUpperCase(),
        reason,
      });

    if (!owner) {
      if (typeof prisma.subscriptionPayment?.findUnique === 'function') {
        const subResult = await new SubscriptionBillingService(this.getPrisma, this.env).processWebhook({
          orderId: dto.orderId,
          gatewayReference: dto.gatewayReference,
          status: success ? 'Success' : 'Failed',
          amount: dto.amount,
          currency: dto.currency,
        });
        if (subResult) {
          return { ...subResult, transaction: null };
        }
      }
      return success ? followUp(prisma, 'UnknownOrder') : ignored;
    }

    const asResult = <T extends { amount: unknown; balanceAfter: unknown }>(row: T) => ({
      idempotent: true,
      transaction: {
        ...row,
        amount: Number(row.amount),
        balanceAfter: Number(row.balanceAfter),
      },
    });

    let invoiceDue = false;
    const result = await prisma.$transaction(async (tx) => {
      // Every recharge decision for a workspace happens under this lock.
      let balance: number | null = null;
      if (typeof tx.$queryRaw === 'function') {
        const rows = await tx.$queryRaw<Array<{ id: string; walletBalance: string }>>`
          SELECT "id", "walletBalance"
          FROM "Customer"
          WHERE "id" = ${owner}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
        if (rows[0]) balance = Number(rows[0].walletBalance);
      } else {
        const found = await tx.customer.findFirst({
          where: { id: owner, deletedAt: null },
          select: { id: true, walletBalance: true },
        });
        if (found) balance = Number(found.walletBalance);
      }

      // The order is already credited: the same payment reported again, or a second one.
      const alreadyCredited = async (row: {
        gatewayReference: string | null;
        amount: unknown;
        balanceAfter: unknown;
      }) => {
        const samePaymentId =
          row.gatewayReference === dto.gatewayReference ||
          row.gatewayReference === `${dto.gatewayReference}:paid`;
        if (success && !samePaymentId) await followUp(tx, 'SecondPayment');
        return asResult(row);
      };

      const samePayment = await tx.walletTransaction.findUnique({
        where: { gatewayReference: dto.gatewayReference },
      });
      if (samePayment) {
        if (samePayment.customerId !== owner) {
          throw new ForbiddenError('Payment reference belongs to another workspace');
        }
        if (samePayment.status === 'Success') return asResult(samePayment);
      }

      // Credits note their order, so this also covers rows written by earlier releases.
      const orderMarker = `[order:${orderReference}]`;
      const credited = await tx.walletTransaction.findFirst({
        where: { customerId: owner, status: 'Success', note: { contains: orderMarker } },
      });
      if (credited) return alreadyCredited(credited);

      const order = await this.findRechargeOrder(tx, orderReference);
      if (order?.record?.status === 'Paid' && order.record.transactionId) {
        const paid = await tx.walletTransaction.findUnique({
          where: { id: order.record.transactionId },
        });
        if (paid) return alreadyCredited(paid);
      }

      if (order?.record?.settledManuallyAt) {
        const known = await tx.paymentFollowUp.findFirst({
          where: { paymentReference: dto.gatewayReference },
        });
        if (success && !known) await followUp(tx, 'SecondPayment');
        return { ...ignored, idempotent: true };
      }

      if (!success) {
        if (!order) return ignored;
        const attempts = (order.record?.failedAttempts ?? []) as Array<Record<string, string>>;
        const seen = attempts.some((a) => a.reference === dto.gatewayReference);
        if (!seen) {
          const failedAttempts = [
            ...attempts,
            {
              reference: dto.gatewayReference,
              reason: dto.note ?? 'Payment gateway reported failure',
              at: new Date().toISOString(),
            },
          ].slice(-50);
          await tx.rechargeOrder.upsert({
            where: { orderReference },
            update: { failedAttempts },
            create: {
              customerId: owner,
              orderReference,
              amount: order.amount.toFixed(4),
              currency: order.currency,
              paymentMethod: order.paymentMethod,
              failedAttempts,
            },
          });
        }
        if (!seen) {
          const amount = formatMoney(order.amount, order.currency);
          await this.notifyPayment(tx, {
            customerId: owner,
            event: 'PAYMENT_FAILED',
            dedupeKey: `failed:${dto.gatewayReference}`,
            values: [amount],
            title: 'Payment failed',
            message: `A wallet recharge payment of ${amount} did not go through. Your balance has not changed.`,
          });
        }
        return { idempotent: seen, recorded: true, transaction: null };
      }

      if (balance === null) return followUp(tx, 'WorkspaceUnavailable');
      if (!order) return followUp(tx, 'UnknownOrder');
      if (toPaise(order.amount) !== toPaise(dto.amount)) return followUp(tx, 'AmountMismatch');
      if (dto.currency?.toUpperCase() !== order.currency.toUpperCase()) {
        return followUp(tx, 'CurrencyMismatch');
      }

      const walletCredit = Number(order.record?.walletCredit ?? order.amount);
      const nextBalance = Number((balance + walletCredit).toFixed(4));
      await tx.customer.update({
        where: { id: owner },
        data: { walletBalance: nextBalance.toFixed(4) },
      });
      await rearmLowBalanceAlert(tx, owner);

      // The marker must survive the column limit: it is what stops a second credit.
      const baseNote = dto.note ?? `Wallet recharge via ${dto.paymentMethod}`;
      const note = baseNote.includes(orderMarker)
        ? baseNote
        : `${baseNote.slice(0, 254 - orderMarker.length)} ${orderMarker}`;

      const created = await tx.walletTransaction.create({
        data: {
          customerId: owner,
          type: 'Recharge',
          entryType: 'Recharge',
          amount: walletCredit.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          paymentMethod: dto.paymentMethod,
          // An old row may already hold this reference, and old rows are never renamed.
          gatewayReference: samePayment ? `${dto.gatewayReference}:paid` : dto.gatewayReference,
          // GST invoice numbers live in TaxDocument; the ledger row is not edited later.
          invoiceNumber: dto.invoiceNumber ?? null,
          note,
        },
      });

      await tx.rechargeOrder.upsert({
        where: { orderReference },
        update: { status: 'Paid', transactionId: created.id },
        create: {
          customerId: owner,
          orderReference,
          amount: order.amount.toFixed(4),
          currency: order.currency,
          paymentMethod: order.paymentMethod,
          status: 'Paid',
          transactionId: created.id,
        },
      });

      invoiceDue = Boolean(order.record?.taxSnapshot);
      const paid = formatMoney(order.amount, order.currency);
      await this.notifyPayment(tx, {
        customerId: owner,
        event: 'PAYMENT_SUCCESS',
        dedupeKey: `paid:${created.id}`,
        values: [paid, dto.gatewayReference],
        title: 'Payment received',
        message: `We received ${paid} and added ${formatMoney(walletCredit, order.currency)} to your wallet. Reference ${dto.gatewayReference}.`,
      });
      return { ...asResult(created), idempotent: false };
    });

    if (invoiceDue) {
      // The money is credited either way; the sweep retries an invoice that fails here.
      await new TaxDocumentService(this.getPrisma)
        .issueForOrder(orderReference)
        .catch((err) => createLogger(this.env).error({ err, orderReference }, 'Invoice not issued'));
    }
    return result;
  }

  /** In-app notice and queued WhatsApp alert, saved with the payment they report. */
  private async notifyPayment(
    tx: Prisma.TransactionClient,
    input: {
      customerId: string;
      event: 'PAYMENT_SUCCESS' | 'PAYMENT_FAILED';
      dedupeKey: string;
      values: string[];
      title: string;
      message: string;
    }
  ) {
    const { customerId, event, dedupeKey, values, title, message } = input;
    await tx.notification?.create({
      data: {
        customerId,
        userId: null,
        targetRole: 'CUSTOMER_ADMIN',
        type: `WALLET_${event}`,
        title,
        message,
        route: '/wallet',
      },
    });
    await queueWhatsAppAlert(tx, this.env, { customerId, event, dedupeKey, values });
  }

  async deductForMessage(input: DeductForMessageInput): Promise<DeductForMessageResult> {
    const prisma = this.getPrisma();
    const quantity = Math.max(1, input.quantity ?? 1);

    const walletCurrency = (await currencyOf(prisma, input.customerId)).toUpperCase();
    if (walletCurrency !== 'INR') {
      return { ok: false, reason: 'NO_RATE', required: 0, availableBalance: 0 };
    }

    const rate = await resolveRate(prisma, {
      category: input.category,
      customerId: input.customerId,
      currency: 'INR',
      countryCode: input.countryCode,
      recipientPhone: input.recipientPhone,
    });

    // No rate in this currency: refuse, rather than send for free or at another currency's price.
    if (!rate) return { ok: false, reason: 'NO_RATE', required: 0, availableBalance: 0 };
    const unitPrice = rate.price;
    const totalCost = Number((unitPrice * quantity).toFixed(4));
    const rateSnapshot = {
      platformFee: rate.margin ?? unitPrice,
      metaCostInfo: rate.metaCost,
      platformFeeOnly: rate.platformFeeOnly,
      countryCode: rate.countryCode,
      rateSource: rate.source,
      rateVersionId: rate.versionId,
      currency: 'INR',
    } as unknown as Prisma.InputJsonValue;

    if (totalCost <= 0 && !input.idempotencyKey) {
      const cust = await prisma.customer.findFirst({
        where: { id: input.customerId, deletedAt: null },
        select: { walletBalance: true },
      });
      if (!cust) {
        return {
          ok: false,
          reason: 'WORKSPACE_NOT_FOUND',
          required: 0,
          availableBalance: 0,
        };
      }
      return {
        ok: true,
        deducted: 0,
        unitPrice: 0,
        balanceAfter: Number(cust.walletBalance),
      };
    }

    return prisma.$transaction(async (tx) => {
      let lockedCustomer:
        | {
            id: string;
            walletBalance: Prisma.Decimal | string | number;
            reservedBalance: Prisma.Decimal | string | number;
            monthlySpend?: Prisma.Decimal | string | number;
          }
        | undefined;

      if (typeof tx.$queryRaw === 'function') {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            walletBalance: string;
            reservedBalance: string;
            monthlySpend: string;
          }>
        >`
          SELECT "id", "walletBalance", "reservedBalance", "monthlySpend"
          FROM "Customer"
          WHERE "id" = ${input.customerId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
        lockedCustomer = rows[0];
      } else {
        const found = await tx.customer.findFirst({
          where: { id: input.customerId, deletedAt: null },
        });
        lockedCustomer = found ?? undefined;
      }

      if (!lockedCustomer) {
        return {
          ok: false,
          reason: 'WORKSPACE_NOT_FOUND',
          required: totalCost,
          availableBalance: 0,
        };
      }

      // Looked up under the lock, so parallel calls for one message charge it once. An unrefunded
      // charge is reused (BullMQ retries); a refunded one gets the next key.
      let chargeKey = input.idempotencyKey;
      if (chargeKey && typeof tx.walletTransaction.findUnique === 'function') {
        const latest = await findLatestCharge(tx, chargeKey);
        chargeKey = latest.key;
        if (latest.charge) {
          return {
            ok: true,
            deducted: Number(latest.charge.amount),
            unitPrice: Number(latest.charge.unitPrice ?? 0),
            balanceAfter: Number(latest.charge.balanceAfter),
            alreadyCharged: true,
            chargeKey,
          };
        }
      }

      if (chargeKey && input.messageId) {
        const open = await tx.messageHold?.findUnique({ where: { chargeKey } });
        if (open?.status === 'Held') {
          return {
            ok: true,
            deducted: 0,
            held: Number(open.amount),
            unitPrice,
            balanceAfter: Number(lockedCustomer.walletBalance),
            alreadyCharged: true,
            chargeKey,
          };
        }
      }

      const walletBalance = Number(lockedCustomer.walletBalance);
      if (totalCost <= 0) {
        return { ok: true, deducted: 0, unitPrice: 0, balanceAfter: walletBalance, chargeKey };
      }
      const reservedBalance = Number(lockedCustomer.reservedBalance ?? 0);
      const availableBalance = Number((walletBalance - reservedBalance).toFixed(4));
      const monthlySpend = Number(lockedCustomer.monthlySpend ?? 0);

      // The balance never goes negative, whatever the workspace's autoPauseOnZero setting says.
      if (availableBalance < totalCost) {
        await tx.walletTransaction.create({
          data: {
            customerId: input.customerId,
            campaignId: input.campaignId ?? null,
            type: 'Deduction',
            entryType: 'Debit',
            category: input.category,
            quantity,
            unitPrice: unitPrice.toFixed(4),
            amount: totalCost.toFixed(4),
            balanceAfter: walletBalance.toFixed(4),
            status: 'Failed',
            messageId: input.messageId ?? null,
            usageReference: input.usageReference ?? null,
            note: input.note
              ? `${input.note} (Insufficient balance)`
              : `Insufficient wallet balance for ${input.category}`,
          },
        });
        return {
          ok: false,
          reason: 'INSUFFICIENT_BALANCE',
          required: totalCost,
          availableBalance,
        };
      }

      // Obsolete Customer.monthlySpendCap is intentionally not enforced to avoid blocking
      // legitimate paid wallet deductions while preserving historical DB columns and monthlySpend tracking.

      if (this.env.WALLET_HOLDS_ENABLED && input.messageId && chargeKey) {
        await tx.customer.update({
          where: { id: input.customerId },
          data: { reservedBalance: (reservedBalance + totalCost).toFixed(4) },
        });
        await tx.walletTransaction.create({
          data: {
            customerId: input.customerId,
            campaignId: input.campaignId ?? null,
            messageId: input.messageId,
            type: 'Hold',
            entryType: 'Hold',
            category: input.category,
            quantity,
            unitPrice: unitPrice.toFixed(4),
            amount: totalCost.toFixed(4),
            balanceAfter: walletBalance.toFixed(4),
            status: 'Held',
            gatewayReference: `${chargeKey}:hold`,
            rateSnapshot,
            note: input.note ?? `Held for ${input.category} WhatsApp message`,
          },
        });
        await tx.messageHold.create({
          data: {
            customerId: input.customerId,
            messageId: input.messageId,
            chargeKey,
            amount: totalCost.toFixed(4),
            countryCode: rate.countryCode,
            rateSnapshot,
            expiresAt: new Date(Date.now() + this.env.WALLET_HOLD_EXPIRY_DAYS * 86_400_000),
          },
        });
        return {
          ok: true,
          deducted: 0,
          held: totalCost,
          unitPrice,
          balanceAfter: walletBalance,
          chargeKey,
        };
      }

      const nextBalance = Number((walletBalance - totalCost).toFixed(4));
      const nextMonthlySpend = Number((monthlySpend + totalCost).toFixed(4));

      await tx.customer.update({
        where: { id: input.customerId },
        data: {
          walletBalance: nextBalance.toFixed(4),
          monthlySpend: nextMonthlySpend.toFixed(4),
        },
      });

      await tx.walletTransaction.create({
        data: {
          customerId: input.customerId,
          campaignId: input.campaignId ?? null,
          type: 'Deduction',
          entryType: 'Debit',
          category: input.category,
          quantity,
          unitPrice: unitPrice.toFixed(4),
          amount: totalCost.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          ...(chargeKey ? { gatewayReference: chargeKey } : {}),
          messageId: input.messageId ?? null,
          usageReference: input.usageReference ?? null,
          rateSnapshot,
          note: input.note ?? `${input.category} WhatsApp message deduction`,
        },
      });

      return {
        ok: true,
        deducted: totalCost,
        unitPrice,
        balanceAfter: nextBalance,
        chargeKey,
      };
    });
  }

  /**
   * Idempotently refunds a previously deducted LeadFinder_Search charge when
   * an async scraper job fails or times out.
   */
  async refundSearchDeduction(input: {
    customerId: string;
    searchId: string;
    amount: number;
    note?: string;
  }): Promise<{ ok: boolean; idempotent: boolean; balanceAfter?: number }> {
    const prisma = this.getPrisma();
    const refundAmount = Number(Number(input.amount).toFixed(4));
    if (refundAmount <= 0) {
      return { ok: true, idempotent: false };
    }

    const gatewayReference = `refund:google_search:${input.searchId}`;
    const existing = await prisma.walletTransaction.findUnique({
      where: { gatewayReference },
      select: { id: true, balanceAfter: true },
    });
    if (existing) {
      return { ok: true, idempotent: true, balanceAfter: Number(existing.balanceAfter) };
    }

    return prisma.$transaction(async (tx) => {
      const existingInTx = await tx.walletTransaction.findUnique({
        where: { gatewayReference },
        select: { id: true, balanceAfter: true },
      });
      if (existingInTx) {
        return { ok: true, idempotent: true, balanceAfter: Number(existingInTx.balanceAfter) };
      }

      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`
          SELECT "id" FROM "Customer"
          WHERE "id" = ${input.customerId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
      }

      const customer = await tx.customer.findFirst({
        where: { id: input.customerId, deletedAt: null },
        select: { id: true, walletBalance: true, monthlySpend: true },
      });
      if (!customer) {
        return { ok: false, idempotent: false };
      }

      const nextBalance = Number((Number(customer.walletBalance) + refundAmount).toFixed(4));
      const nextMonthlySpend = Math.max(
        0,
        Number((Number(customer.monthlySpend ?? 0) - refundAmount).toFixed(4))
      );

      await tx.customer.update({
        where: { id: input.customerId },
        data: {
          walletBalance: nextBalance.toFixed(4),
          monthlySpend: nextMonthlySpend.toFixed(4),
        },
      });

      await tx.walletTransaction.create({
        data: {
          customerId: input.customerId,
          type: 'Credit',
          entryType: 'Refund',
          category: 'LeadFinder_Search',
          quantity: 1,
          unitPrice: refundAmount.toFixed(4),
          amount: refundAmount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          paymentMethod: 'System Refund',
          gatewayReference,
          note: input.note ?? `Refund for failed Google Scraper search ${input.searchId}`,
        },
      });

      return { ok: true, idempotent: false, balanceAfter: nextBalance };
    });
  }

  async refundMessageDeduction(
    input: RefundMessageDeductionInput
  ): Promise<RefundMessageDeductionResult> {
    const amount = Number(input.amount.toFixed(4));
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: true, refunded: 0 };
    }

    const prisma = this.getPrisma();
    const refundRef = `${input.idempotencyKey}:refund`;

    return prisma.$transaction(async (tx) => {
      let lockedCustomer:
        | {
            id: string;
            walletBalance: Prisma.Decimal | string | number;
            monthlySpend?: Prisma.Decimal | string | number;
          }
        | undefined;

      if (typeof tx.$queryRaw === 'function') {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            walletBalance: string;
            monthlySpend: string;
          }>
        >`
          SELECT "id", "walletBalance", "monthlySpend"
          FROM "Customer"
          WHERE "id" = ${input.customerId}::uuid AND "deletedAt" IS NULL
          FOR UPDATE
        `;
        lockedCustomer = rows[0];
      } else {
        const found = await tx.customer.findFirst({
          where: { id: input.customerId, deletedAt: null },
        });
        lockedCustomer = found ?? undefined;
      }

      if (!lockedCustomer) {
        return { ok: false, refunded: 0 };
      }

      // A debit that came from a hold was confirmed by a delivery status; it is not refunded.
      if (await tx.messageHold?.findUnique({ where: { chargeKey: input.idempotencyKey } })) {
        return { ok: true, refunded: 0 };
      }

      if (typeof tx.walletTransaction.findUnique === 'function') {
        const existingRefund = await tx.walletTransaction.findUnique({
          where: { gatewayReference: refundRef },
        });
        if (existingRefund) {
          return {
            ok: true,
            refunded: 0,
            alreadyRefunded: true,
            balanceAfter: Number(existingRefund.balanceAfter),
          };
        }
      }

      const currentBalance = Number(lockedCustomer.walletBalance);
      const currentMonthlySpend = Number(lockedCustomer.monthlySpend ?? 0);
      const nextBalance = Number((currentBalance + amount).toFixed(4));
      const nextMonthlySpend = Number(Math.max(0, currentMonthlySpend - amount).toFixed(4));

      await tx.customer.update({
        where: { id: input.customerId },
        data: {
          walletBalance: nextBalance.toFixed(4),
          monthlySpend: nextMonthlySpend.toFixed(4),
        },
      });

      await tx.walletTransaction.create({
        data: {
          customerId: input.customerId,
          campaignId: input.campaignId ?? null,
          messageId: input.messageId ?? null,
          type: 'Credit',
          entryType: 'Refund',
          category: input.category ?? null,
          quantity: 1,
          unitPrice: amount.toFixed(4),
          amount: amount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          gatewayReference: refundRef,
          note: input.note ?? 'Refund for failed WhatsApp message dispatch',
        },
      });

      return {
        ok: true,
        refunded: amount,
        balanceAfter: nextBalance,
      };
    });
  }

  /**
   * Appends a refund for the newest unrefunded charge of a message, if the message still matches
   * `expect`. The check and the refund share the customer row lock that retry also takes, so a
   * retry cannot slip in between them.
   */
  async refundLatestMessageCharge(
    input: RefundLatestMessageChargeInput
  ): Promise<{ refunded: number }> {
    return this.getPrisma().$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${input.customerId}::uuid FOR UPDATE`;
      }

      const message = await tx.message.findFirst({
        where: { id: input.messageId, customerId: input.customerId },
        select: { status: true, externalMessageId: true, chargeAttempt: true },
      });
      if (!message || message.status !== input.expect.status) return { refunded: 0 };
      if (
        input.expect.externalMessageId !== undefined &&
        message.externalMessageId !== input.expect.externalMessageId
      ) {
        return { refunded: 0 };
      }

      const attempt = (message as { chargeAttempt?: number }).chargeAttempt ?? 1;
      let latest = await findLatestCharge(tx, messageChargeKey(input.messageId, attempt));
      let hold = await tx.messageHold?.findUnique({ where: { chargeKey: latest.key } });
      if (!hold && !latest.charge && attempt > 1) {
        const legacy = await findLatestCharge(tx, messageChargeKey(input.messageId, 1));
        const legacyHold = await tx.messageHold?.findUnique({ where: { chargeKey: legacy.key } });
        if (legacyHold || legacy.charge) {
          latest = legacy;
          hold = legacyHold;
        }
      }
      const { key, charge } = latest;
      if (hold) {
        // Held: nothing was debited, so release it. Debited: Meta confirmed delivery.
        if (hold.status === 'Held') await this.releaseHeld(tx, hold, 'send_failed');
        return { refunded: 0 };
      }
      if (!charge) return { refunded: 0 };
      const amount = Number(charge.amount);
      if (!(amount > 0)) return { refunded: 0 };

      const customer = await tx.customer.findFirst({
        where: { id: input.customerId },
        select: { walletBalance: true, monthlySpend: true },
      });
      if (!customer) return { refunded: 0 };
      const nextBalance = Number((Number(customer.walletBalance) + amount).toFixed(4));

      await tx.customer.update({
        where: { id: input.customerId },
        data: {
          walletBalance: nextBalance.toFixed(4),
          monthlySpend: Math.max(0, Number(customer.monthlySpend) - amount).toFixed(4),
        },
      });
      await tx.walletTransaction.create({
        data: {
          customerId: input.customerId,
          campaignId: charge.campaignId,
          messageId: input.messageId,
          type: 'Credit',
          entryType: 'Refund',
          category: charge.category,
          quantity: 1,
          unitPrice: amount.toFixed(4),
          amount: amount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          gatewayReference: `${key}:refund`,
          note: input.note.slice(0, 255),
        },
      });
      return { refunded: amount };
    });
  }
  private async lockBalances(tx: Prisma.TransactionClient, customerId: string) {
    const rows = await tx.$queryRaw<
      Array<{ walletBalance: string; reservedBalance: string; monthlySpend: string }>
    >`
      SELECT "walletBalance", "reservedBalance", "monthlySpend"
      FROM "Customer" WHERE "id" = ${customerId}::uuid FOR UPDATE
    `;
    const row = rows[0];
    if (!row) throw new NotFoundError('Customer workspace not found');
    return {
      wallet: Number(row.walletBalance),
      reserved: Number(row.reservedBalance),
      spend: Number(row.monthlySpend),
    };
  }

  /** Releases an open hold. The caller holds the customer row lock. */
  private async releaseHeld(tx: Prisma.TransactionClient, hold: MessageHold, reason: string) {
    const balances = await this.lockBalances(tx, hold.customerId);
    const amount = Number(hold.amount);
    await tx.customer.update({
      where: { id: hold.customerId },
      data: { reservedBalance: Math.max(0, balances.reserved - amount).toFixed(4) },
    });
    const held = await tx.walletTransaction.findUnique({
      where: { gatewayReference: `${hold.chargeKey}:hold` },
    });
    await tx.walletTransaction.create({
      data: {
        customerId: hold.customerId,
        campaignId: held?.campaignId ?? null,
        messageId: hold.messageId,
        type: 'Release',
        entryType: 'Release',
        category: held?.category ?? null,
        amount: amount.toFixed(4),
        balanceAfter: balances.wallet.toFixed(4),
        status: 'Released',
        gatewayReference: `${hold.chargeKey}:release`,
        note: `Hold released: ${reason.replace(/_/g, ' ')}`,
      },
    });
    await tx.messageHold.update({
      where: { id: hold.id },
      data: { status: 'Released', releaseReason: reason },
    });
  }

  /**
   * Debits a delivered send. A held amount is always covered. After a release (a late delivery) the
   * debit happens only if the available balance covers it; otherwise it is listed for follow-up.
   */
  private async debitDelivered(tx: Prisma.TransactionClient, hold: MessageHold) {
    const balances = await this.lockBalances(tx, hold.customerId);
    const amount = Number(hold.amount);
    const stillHeld = hold.status === 'Held';
    if (!stillHeld && balances.wallet - balances.reserved + 1e-9 < amount) {
      await this.recordFollowUp(tx, {
        customerId: hold.customerId,
        orderReference: null,
        paymentReference: hold.messageId,
        eventReference: hold.chargeKey,
        amount,
        currency: 'INR',
        reason: 'UncollectedDelivery',
      });
      return;
    }
    const nextBalance = Number((balances.wallet - amount).toFixed(4));
    await tx.customer.update({
      where: { id: hold.customerId },
      data: {
        walletBalance: nextBalance.toFixed(4),
        monthlySpend: (balances.spend + amount).toFixed(4),
        ...(stillHeld
          ? { reservedBalance: Math.max(0, balances.reserved - amount).toFixed(4) }
          : {}),
      },
    });
    const held = await tx.walletTransaction.findUnique({
      where: { gatewayReference: `${hold.chargeKey}:hold` },
    });
    await tx.walletTransaction.create({
      data: {
        customerId: hold.customerId,
        campaignId: held?.campaignId ?? null,
        messageId: hold.messageId,
        type: 'Deduction',
        entryType: 'Debit',
        category: held?.category ?? null,
        quantity: held?.quantity ?? 1,
        unitPrice: held?.unitPrice ?? null,
        amount: amount.toFixed(4),
        balanceAfter: nextBalance.toFixed(4),
        status: 'Success',
        gatewayReference: hold.chargeKey,
        rateSnapshot: (hold.rateSnapshot ?? held?.rateSnapshot ?? undefined) as Prisma.InputJsonValue | undefined,
        note: `Delivered WhatsApp message (${hold.messageId})`,
      },
    });
    await tx.messageHold.update({ where: { id: hold.id }, data: { status: 'Debited' } });
  }

  /**
   * Settles the hold a Meta status refers to. Safe to call for every event, in any order and any
   * number of times: the decision is made from the hold's own state under the customer row lock.
   */
  async applyDeliveryStatus(input: DeliveryStatusInput): Promise<void> {
    const prisma = this.getPrisma();
    if (!prisma.messageHold) return;

    let found = input.chargeKey
      ? await prisma.messageHold.findFirst({
          where: { chargeKey: input.chargeKey, customerId: input.customerId },
        })
      : null;
    if (!found) {
      const message = await prisma.message.findFirst({
        where: { customerId: input.customerId, externalMessageId: input.externalMessageId },
        select: { id: true },
      });
      if (!message) return;
      found = await prisma.messageHold.findFirst({
        where: { messageId: message.id, customerId: input.customerId },
        orderBy: { createdAt: 'desc' },
      });
    }
    // No hold: the message was debited on send, or is not charged.
    if (!found) return;
    const holdId = found.id;

    await prisma.$transaction(async (tx) => {
      await this.lockBalances(tx, input.customerId);
      const hold = await tx.messageHold.findUnique({ where: { id: holdId } });
      if (!hold || hold.status === 'Debited') return;
      if (input.billable !== undefined && hold.metaBillable === null) {
        await tx.messageHold.update({
          where: { id: hold.id },
          data: { metaBillable: input.billable },
        });
      }
      const billable = input.billable ?? hold.metaBillable ?? true;

      if (input.status === 'failed' || !billable) {
        if (hold.status === 'Held') {
          await this.releaseHeld(tx, hold, billable ? 'delivery_failed' : 'not_billable');
        }
        return;
      }
      if (input.status === 'sent' || hold.releaseReason === 'not_billable') return;
      await this.debitDelivered(tx, hold);
    });
  }

  /**
   * Settles holds that got no final status in time. A message already marked delivered is debited;
   * the rest are released.
   */
  async expireHolds(now: Date = new Date()): Promise<number> {
    const prisma = this.getPrisma();
    if (!prisma.messageHold) return 0;
    const due = await prisma.messageHold.findMany({
      where: { status: 'Held', expiresAt: { lte: now } },
      orderBy: { expiresAt: 'asc' },
      take: 200,
    });
    let settled = 0;
    for (const item of due) {
      await prisma.$transaction(async (tx) => {
        await this.lockBalances(tx, item.customerId);
        const hold = await tx.messageHold.findUnique({ where: { id: item.id } });
        if (hold?.status !== 'Held') return;
        const message = await tx.message.findUnique({
          where: { id: hold.messageId },
          select: { status: true },
        });
        const delivered = message?.status === 'delivered' || message?.status === 'read';
        if (delivered && hold.metaBillable !== false) {
          await this.debitDelivered(tx, hold);
        } else {
          await this.releaseHeld(tx, hold, 'expired');
        }
        settled += 1;
      });
    }
    return settled;
  }
}
