import type { PrismaClient } from '@prisma/client';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { emptyTotals, totalsByCustomer, type LedgerTotals } from './ledgerTotals';
import { HISTORY_FILTER } from '../wallet/ledgerEntry';
import type { AdjustBillingDto, ResolveFollowUpDto } from './billing.dto';
import { rearmLowBalanceAlert } from '../wallet/walletAlerts';
import { resolveRate } from '../rates/rateCard';

export interface BillingActorContext {
  userId: string;
  ipAddress?: string;
  userAgent?: string;
}

export class BillingService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async getOverview() {
    const prisma = this.getPrisma();
    const [customers, pricing, recentTransactions] = await Promise.all([
      prisma.customer.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          companyName: true,
          currency: true,
          planTier: true,
          status: true,
          walletBalance: true,
          reservedBalance: true,
          monthlySpend: true,
          monthlySpendCap: true,
          lowBalanceThreshold: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.messagePricing.findMany({
        orderBy: { category: 'asc' },
      }),
      prisma.walletTransaction.findMany({
        where: HISTORY_FILTER,
        take: 50,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, companyName: true } },
          taxDocument: { select: { id: true, number: true } },
        },
      }),
    ]);

    const ledger = await totalsByCustomer(prisma);
    const totalsOf = (id: string): LedgerTotals => {
      const { categories: _categories, ...totals } = ledger.get(id) ?? { ...emptyTotals(), categories: new Map() };
      return totals;
    };
    // One pool per currency: amounts in different currencies are never added together.
    const byCurrency: Record<string, LedgerTotals & { walletBalance: number }> = {};
    for (const c of customers) {
      const pool = (byCurrency[c.currency ?? 'INR'] ??= { ...emptyTotals(), walletBalance: 0 });
      const own = totalsOf(c.id);
      pool.walletBalance = Number((pool.walletBalance + Number(c.walletBalance)).toFixed(4));
      for (const key of Object.keys(own) as Array<keyof LedgerTotals>) {
        pool[key] = Number((pool[key] + own[key]).toFixed(4));
      }
    }

    const totals = customers.reduce(
      (acc, c) => {
        const balance = Number(c.walletBalance);
        const reserved = Number(c.reservedBalance);
        const spend = Number(c.monthlySpend);
        const currency = c.currency ?? 'INR';
        if (currency === 'INR') {
          acc.totalWalletPool += balance;
          acc.totalReserved += reserved;
          acc.totalMonthlySpend += spend;
        } else {
          acc.otherPools[currency] = Number(((acc.otherPools[currency] ?? 0) + balance).toFixed(4));
        }
        if (balance < 25) acc.lowBalanceCount += 1;
        return acc;
      },
      {
        totalWalletPool: 0,
        totalReserved: 0,
        totalMonthlySpend: 0,
        lowBalanceCount: 0,
        otherPools: {} as Record<string, number>,
      }
    );

    return {
      summary: {
        totalCustomers: customers.length,
        totalWalletPool: Number(totals.totalWalletPool.toFixed(4)),
        totalReserved: Number(totals.totalReserved.toFixed(4)),
        totalMonthlySpend: Number(totals.totalMonthlySpend.toFixed(4)),
        lowBalanceCount: totals.lowBalanceCount,
        otherPools: totals.otherPools,
        byCurrency,
      },
      customers: customers.map((c) => ({
        ...c,
        walletBalance: Number(c.walletBalance),
        reservedBalance: Number(c.reservedBalance),
        monthlySpend: Number(c.monthlySpend),
        monthlySpendCap: Number(c.monthlySpendCap),
        lowBalanceThreshold: c.lowBalanceThreshold == null ? null : Number(c.lowBalanceThreshold),
        totals: totalsOf(c.id),
      })),
      // Today's standard prices; changes are made through the rate card.
      pricing: await Promise.all(
        pricing.map(async (p) => ({
          category: p.category,
          unitPrice: (await resolveRate(prisma, { category: p.category }))?.price ?? 0,
          description: p.description,
        }))
      ),
      recentTransactions: recentTransactions.map(({ taxDocument, ...tx }) => ({
        ...tx,
        ...(taxDocument ? { invoiceNumber: taxDocument.number, taxDocumentId: taxDocument.id } : {}),
        unitPrice: tx.unitPrice !== null ? Number(tx.unitPrice) : null,
        amount: Number(tx.amount),
        balanceAfter: Number(tx.balanceAfter),
      })),
    };
  }

  async adjustBalance(dto: AdjustBillingDto, actor: BillingActorContext) {
    const prisma = this.getPrisma();

    return prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; walletBalance: string; reservedBalance: string }>
      >`
        SELECT "id", "walletBalance", "reservedBalance"
        FROM "Customer"
        WHERE "id" = ${dto.customerId}::uuid AND "deletedAt" IS NULL
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      if (!locked) {
        throw new NotFoundError('Customer workspace not found');
      }

      const currentBalance = Number(locked.walletBalance);
      const reservedBalance = Number(locked.reservedBalance);
      const availableBalance = currentBalance - reservedBalance;

      if (dto.type === 'Debit' && availableBalance < dto.amount) {
        throw new BadRequestError('Insufficient available wallet balance for debit');
      }

      const delta = dto.type === 'Credit' ? dto.amount : -dto.amount;
      const nextBalance = Number((currentBalance + delta).toFixed(4));

      await tx.customer.update({
        where: { id: dto.customerId },
        data: { walletBalance: nextBalance.toFixed(4) },
      });
      if (dto.type === 'Credit') await rearmLowBalanceAlert(tx, dto.customerId);

      const createdTx = await tx.walletTransaction.create({
        data: {
          customerId: dto.customerId,
          actorUserId: actor.userId,
          type: dto.type,
          entryType: 'Adjustment',
          amount: dto.amount.toFixed(4),
          balanceAfter: nextBalance.toFixed(4),
          status: 'Success',
          paymentMethod: 'Admin Adjustment',
          note: dto.note,
        },
      });

      await tx.auditLog.create({
        data: {
          customerId: dto.customerId,
          actorUserId: actor.userId,
          action: 'BILLING_ADJUST',
          resourceType: 'WalletTransaction',
          resourceId: createdTx.id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: { walletBalance: currentBalance },
          afterState: { walletBalance: nextBalance, type: dto.type, amount: dto.amount },
        },
      });

      return {
        ...createdTx,
        amount: Number(createdTx.amount),
        balanceAfter: Number(createdTx.balanceAfter),
      };
    });
  }

  async listFollowUps(status: 'Open' | 'Resolved') {
    const items = await this.getPrisma().paymentFollowUp.findMany({
      where: { status },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { customer: { select: { id: true, companyName: true } } },
    });
    return items.map((item) => ({ ...item, amount: Number(item.amount) }));
  }

  /** Closes an item. It moves no money: crediting is done with a manual adjustment. */
  async resolveFollowUp(id: string, dto: ResolveFollowUpDto, actor: BillingActorContext) {
    return this.getPrisma().$transaction(async (tx) => {
      const item = await tx.paymentFollowUp.findUnique({ where: { id } });
      if (!item) throw new NotFoundError('Follow-up item not found');

      if (dto.settleOrder) {
        if (!item.customerId || !item.orderReference) {
          throw new BadRequestError('This item has no recharge order to settle');
        }
        // Same lock as the webhook, so the order cannot be credited while it is being closed.
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${item.customerId}::uuid FOR UPDATE`;
        const orderReference = item.orderReference;
        let order = await tx.rechargeOrder.findUnique({ where: { orderReference } });
        const credited = await tx.walletTransaction.findFirst({
          where: {
            customerId: item.customerId,
            status: 'Success',
            note: { contains: `[order:${orderReference}]` },
          },
        });
        if (order?.status === 'Paid' || credited) {
          throw new BadRequestError('This order was already credited; it cannot be settled by hand');
        }
        if (!order) {
          // An order from before RechargeOrder existed.
          const legacy = await tx.walletTransaction.findUnique({
            where: { gatewayReference: orderReference },
          });
          if (!legacy || legacy.type !== 'Recharge') {
            throw new BadRequestError('This item has no recharge order to settle');
          }
          order = await tx.rechargeOrder.create({
            data: {
              customerId: item.customerId,
              orderReference,
              amount: legacy.amount,
              currency: 'INR',
              paymentMethod: legacy.paymentMethod ?? 'Razorpay',
            },
          });
        }
        await tx.rechargeOrder.update({
          where: { orderReference },
          data: { settledManuallyAt: order.settledManuallyAt ?? new Date() },
        });
      }

      const closed = await tx.paymentFollowUp.updateMany({
        where: { id, status: 'Open' },
        data: {
          status: 'Resolved',
          resolutionNote: dto.note,
          resolvedByUserId: actor.userId,
          resolvedAt: new Date(),
        },
      });
      if (closed.count !== 1) throw new BadRequestError('This item is already resolved');

      await tx.auditLog.create({
        data: {
          customerId: item.customerId,
          actorUserId: actor.userId,
          action: 'PAYMENT_FOLLOWUP_RESOLVE',
          resourceType: 'PaymentFollowUp',
          resourceId: id,
          ipAddress: actor.ipAddress?.slice(0, 64),
          userAgent: actor.userAgent?.slice(0, 255),
          beforeState: { status: item.status, reason: item.reason },
          afterState: { status: 'Resolved', note: dto.note, settleOrder: dto.settleOrder },
        },
      });
      return { id, status: 'Resolved' as const };
    });
  }

  /**
   * Super Admin financial breakdown separating:
   * - Subscription revenue (Approved SubscriptionPayment)
   * - Wallet recharges (client liability/funds received, not platform revenue)
   * - Platform fee revenue (deducted per message)
   * - Refunds & released holds
   * - Category-wise, country-wise, and business-wise breakdowns
   */
  async getReports(query: { startDate?: string; endDate?: string; customerId?: string } = {}) {
    const prisma = this.getPrisma();
    const createdAtFilter: { gte?: Date; lte?: Date } = {};
    if (query.startDate) createdAtFilter.gte = new Date(`${query.startDate}T00:00:00.000Z`);
    if (query.endDate) createdAtFilter.lte = new Date(`${query.endDate}T23:59:59.999Z`);
    const hasDate = Object.keys(createdAtFilter).length > 0;

    const txWhere = {
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(hasDate ? { createdAt: createdAtFilter } : {}),
    };
    const subWhere = {
      status: 'Approved' as const,
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(hasDate ? { createdAt: createdAtFilter } : {}),
    };

    const [customers, transactions, subscriptionPayments, releasedHolds, failedRecharges] =
      await Promise.all([
        prisma.customer.findMany({
          where: { deletedAt: null, ...(query.customerId ? { id: query.customerId } : {}) },
          select: { id: true, companyName: true, currency: true, walletBalance: true, reservedBalance: true },
        }),
        prisma.walletTransaction.findMany({
          where: txWhere,
          orderBy: { createdAt: 'desc' },
          take: 2000,
          select: {
            id: true,
            customerId: true,
            type: true,
            entryType: true,
            category: true,
            quantity: true,
            amount: true,
            status: true,
            messageId: true,
            rateSnapshot: true,
            createdAt: true,
          },
        }),
        prisma.subscriptionPayment.findMany({
          where: subWhere,
          select: { id: true, customerId: true, netAmount: true, currency: true, months: true, paymentMode: true },
        }),
        prisma.messageHold.findMany({
          where: {
            status: 'Released',
            ...(query.customerId ? { customerId: query.customerId } : {}),
            ...(hasDate ? { updatedAt: createdAtFilter } : {}),
          },
          select: { customerId: true, amount: true, countryCode: true, releaseReason: true },
        }),
        prisma.rechargeOrder.findMany({
          where: {
            ...(query.customerId ? { customerId: query.customerId } : {}),
            ...(hasDate ? { createdAt: createdAtFilter } : {}),
          },
          select: { customerId: true, orderReference: true, amount: true, currency: true, status: true, failedAttempts: true },
        }),
      ]);

    const customerNameMap = new Map(customers.map((c) => [c.id, c.companyName]));
    const round4 = (n: number) => Number(n.toFixed(4));

    let subscriptionRevenue = 0;
    let walletRecharges = 0;
    let platformFeeRevenue = 0;
    let informationalMetaCost = 0;
    let refundsTotal = 0;
    let releasedHoldsTotal = 0;

    const categoryEarnings = new Map<string, { quantity: number; platformFee: number }>();
    const countryEarnings = new Map<string, { quantity: number; platformFee: number }>();
    const businessMap = new Map<
      string,
      {
        customerId: string;
        companyName: string;
        walletBalance: number;
        subscriptionRevenue: number;
        walletRecharges: number;
        platformFeeRevenue: number;
        refunds: number;
        releasedHolds: number;
        billedMessages: number;
      }
    >();

    for (const c of customers) {
      businessMap.set(c.id, {
        customerId: c.id,
        companyName: c.companyName,
        walletBalance: Number(c.walletBalance),
        subscriptionRevenue: 0,
        walletRecharges: 0,
        platformFeeRevenue: 0,
        refunds: 0,
        releasedHolds: 0,
        billedMessages: 0,
      });
    }

    for (const sub of subscriptionPayments) {
      const amt = Number(sub.netAmount);
      subscriptionRevenue = round4(subscriptionRevenue + amt);
      const b = businessMap.get(sub.customerId);
      if (b) b.subscriptionRevenue = round4(b.subscriptionRevenue + amt);
    }

    for (const hold of releasedHolds) {
      const amt = Number(hold.amount);
      releasedHoldsTotal = round4(releasedHoldsTotal + amt);
      const b = businessMap.get(hold.customerId);
      if (b) b.releasedHolds = round4(b.releasedHolds + amt);
    }

    for (const tx of transactions) {
      if (tx.status !== 'Success') continue;
      const amt = Number(tx.amount);
      const qty = tx.quantity ?? 1;
      const snap = (tx.rateSnapshot as { platformFee?: number; metaCostInfo?: number; countryCode?: string } | null) ?? null;
      const b = businessMap.get(tx.customerId);

      if (tx.type === 'Recharge') {
        walletRecharges = round4(walletRecharges + amt);
        if (b) b.walletRecharges = round4(b.walletRecharges + amt);
      } else if (tx.type === 'Credit' || tx.entryType === 'Refund') {
        refundsTotal = round4(refundsTotal + amt);
        if (b) b.refunds = round4(b.refunds + amt);
      } else if (tx.type === 'Deduction' || tx.type === 'Debit') {
        const fee = typeof snap?.platformFee === 'number' ? round4(snap.platformFee * qty) : amt;
        const metaInfo = typeof snap?.metaCostInfo === 'number' ? round4(snap.metaCostInfo * qty) : 0;
        platformFeeRevenue = round4(platformFeeRevenue + fee);
        informationalMetaCost = round4(informationalMetaCost + metaInfo);
        if (b) {
          b.platformFeeRevenue = round4(b.platformFeeRevenue + fee);
          b.billedMessages += qty;
        }
        const cat = tx.category ?? 'Other';
        const catEntry = categoryEarnings.get(cat) ?? { quantity: 0, platformFee: 0 };
        categoryEarnings.set(cat, {
          quantity: catEntry.quantity + qty,
          platformFee: round4(catEntry.platformFee + fee),
        });
        const cc = snap?.countryCode ?? 'GLOBAL';
        const ccEntry = countryEarnings.get(cc) ?? { quantity: 0, platformFee: 0 };
        countryEarnings.set(cc, {
          quantity: ccEntry.quantity + qty,
          platformFee: round4(ccEntry.platformFee + fee),
        });
      }
    }

    const failedPaymentReports = failedRecharges
      .filter((r) => Array.isArray(r.failedAttempts) && r.failedAttempts.length > 0)
      .map((r) => ({
        customerId: r.customerId,
        companyName: customerNameMap.get(r.customerId) ?? 'Unknown',
        orderReference: r.orderReference,
        amount: Number(r.amount),
        currency: r.currency,
        status: r.status,
        failedAttempts: r.failedAttempts,
      }));

    return {
      summary: {
        subscriptionRevenue,
        walletRechargesLiability: walletRecharges,
        platformFeeRevenue,
        refundsTotal,
        releasedHoldsTotal,
        informationalMetaCost,
      },
      byCategory: Array.from(categoryEarnings.entries()).map(([category, v]) => ({ category, ...v })),
      byCountry: Array.from(countryEarnings.entries()).map(([countryCode, v]) => ({ countryCode, ...v })),
      byBusiness: Array.from(businessMap.values()),
      failedPaymentReports,
    };
  }
}
