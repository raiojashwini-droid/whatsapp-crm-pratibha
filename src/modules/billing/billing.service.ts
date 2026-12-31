import type { PrismaClient } from '@prisma/client';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { getPrismaClient } from '../../config/database';
import { emptyTotals, totalsByCustomer, type LedgerTotals } from './ledgerTotals';
import { HISTORY_FILTER, REFUND_PAYOUT_METHOD } from '../wallet/ledgerEntry';
import type { AdjustBillingDto, ResolveFollowUpDto } from './billing.dto';
import { rearmLowBalanceAlert } from '../wallet/walletAlerts';
import { resolveRate } from '../rates/rateCard';
import { readGstSettings } from '../invoices/gst';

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
   * - Net WhatsApp Platform Fee revenue = Gross WhatsApp Deductions - Failed Message Refunds
   * - LeadFinder Search queries & net search revenue (kept separate from WhatsApp messages)
   * - Super Admin Manual Credit/Debit Adjustments (kept separate from revenue & refunds)
   * - Category-wise, country-wise, and business-wise breakdowns using identical net rules
   */
  async getReports(query: { startDate?: string; endDate?: string; customerId?: string } = {}) {
    const prisma = this.getPrisma();
    const WHATSAPP_CATEGORIES = new Set(['Marketing', 'Utility', 'Authentication', 'Service']);
    const createdAtFilter: { gte?: Date; lte?: Date } = {};
    if (query.startDate) createdAtFilter.gte = new Date(`${query.startDate}T00:00:00.000Z`);
    if (query.endDate) createdAtFilter.lte = new Date(`${query.endDate}T23:59:59.999Z`);
    const hasDate = Object.keys(createdAtFilter).length > 0;

    const txWhere = {
      ...HISTORY_FILTER,
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(hasDate ? { createdAt: createdAtFilter } : {}),
    };
    const subWhere = {
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(hasDate ? { createdAt: createdAtFilter } : {}),
    };
    const taxDocWhere = {
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(hasDate ? { issuedAt: createdAtFilter } : {}),
    };

    const [customers, transactions, subscriptionPayments, releasedHolds, failedRecharges, taxDocuments, gstSettings] =
      await Promise.all([
        prisma.customer.findMany({
          where: { deletedAt: null, ...(query.customerId ? { id: query.customerId } : {}) },
          select: {
            id: true,
            companyName: true,
            currency: true,
            walletBalance: true,
            reservedBalance: true,
            subscriptionStatus: true,
            subscriptionExpiresAt: true,
          },
        }),
        prisma.walletTransaction.findMany({
          where: txWhere,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            customerId: true,
            type: true,
            entryType: true,
            category: true,
            quantity: true,
            amount: true,
            status: true,
            paymentMethod: true,
            messageId: true,
            rateSnapshot: true,
            createdAt: true,
          },
        }),
        prisma.subscriptionPayment.findMany({
          where: subWhere,
          select: {
            id: true,
            customerId: true,
            netAmount: true,
            discountAmount: true,
            currency: true,
            months: true,
            paymentMode: true,
            status: true,
          },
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
        typeof prisma.taxDocument?.findMany === 'function'
          ? prisma.taxDocument.findMany({
              where: taxDocWhere,
              select: {
                id: true,
                type: true,
                taxableValue: true,
                taxAmount: true,
                total: true,
                snapshot: true,
              },
            })
          : Promise.resolve([]),
        readGstSettings(prisma),
      ]);

    const customerNameMap = new Map(customers.map((c) => [c.id, c.companyName]));
    const round4 = (n: number) => Number(n.toFixed(4));

    let subscriptionRevenue = 0;
    let walletRecharges = 0;
    let walletRefundedOut = 0;

    let grossPlatformFeeRevenue = 0;
    let failedMessageRefunds = 0;
    let grossBilledMessages = 0;
    let refundedMessages = 0;
    let informationalMetaCost = 0;

    let grossSearchRevenue = 0;
    let searchRefunds = 0;
    let grossSearchQueries = 0;
    let refundedSearchQueries = 0;

    let manualCreditAdjustments = 0;
    let manualDebitAdjustments = 0;
    let releasedHoldsTotal = 0;

    const categoryEarnings = new Map<
      string,
      {
        grossQuantity: number;
        refundedQuantity: number;
        grossPlatformFee: number;
        refundedAmount: number;
      }
    >();
    const countryEarnings = new Map<
      string,
      {
        grossQuantity: number;
        refundedQuantity: number;
        grossPlatformFee: number;
        refundedAmount: number;
      }
    >();
    const businessMap = new Map<
      string,
      {
        customerId: string;
        companyName: string;
        walletBalance: number;
        reservedBalance: number;
        availableBalance: number;
        subscriptionRevenue: number;
        walletRecharges: number;
        walletRefundedOut: number;
        grossPlatformFeeRevenue: number;
        failedMessageRefunds: number;
        platformFeeRevenue: number;
        grossBilledMessages: number;
        refundedMessages: number;
        billedMessages: number;
        grossSearchQueries: number;
        refundedSearchQueries: number;
        searchQueries: number;
        grossSearchRevenue: number;
        searchRefunds: number;
        netSearchRevenue: number;
        manualCreditAdjustments: number;
        manualDebitAdjustments: number;
        refunds: number;
        releasedHolds: number;
      }
    >();

    let totalWalletBalance = 0;
    let totalReservedBalance = 0;
    let activeSubscriptions = 0;
    let expiredSubscriptions = 0;
    const nowTs = Date.now();

    for (const c of customers) {
      const wb = Number(c.walletBalance);
      const rb = Number(c.reservedBalance ?? 0);
      const ab = round4(Math.max(0, wb - rb));
      totalWalletBalance = round4(totalWalletBalance + wb);
      totalReservedBalance = round4(totalReservedBalance + rb);
      const isExpired =
        c.subscriptionStatus === 'Expired' ||
        (c.subscriptionExpiresAt ? new Date(c.subscriptionExpiresAt).getTime() <= nowTs : false);
      if (isExpired) expiredSubscriptions += 1;
      else if (c.subscriptionStatus === 'Active' || c.subscriptionExpiresAt) activeSubscriptions += 1;

      businessMap.set(c.id, {
        customerId: c.id,
        companyName: c.companyName,
        walletBalance: wb,
        reservedBalance: rb,
        availableBalance: ab,
        subscriptionRevenue: 0,
        walletRecharges: 0,
        walletRefundedOut: 0,
        grossPlatformFeeRevenue: 0,
        failedMessageRefunds: 0,
        platformFeeRevenue: 0,
        grossBilledMessages: 0,
        refundedMessages: 0,
        billedMessages: 0,
        grossSearchQueries: 0,
        refundedSearchQueries: 0,
        searchQueries: 0,
        grossSearchRevenue: 0,
        searchRefunds: 0,
        netSearchRevenue: 0,
        manualCreditAdjustments: 0,
        manualDebitAdjustments: 0,
        refunds: 0,
        releasedHolds: 0,
      });
    }

    let pendingSubscriptionPayments = 0;
    let approvedOnlineSubscriptionPayments = 0;
    let approvedOfflineSubscriptionPayments = 0;
    let rejectedSubscriptionPayments = 0;
    let couponDiscountTotal = 0;

    for (const sub of subscriptionPayments) {
      if (sub.status === 'Pending') {
        pendingSubscriptionPayments += 1;
        continue;
      }
      if (sub.status === 'Rejected') {
        rejectedSubscriptionPayments += 1;
        continue;
      }
      if (sub.status !== 'Approved') continue;
      if (sub.paymentMode === 'Online') approvedOnlineSubscriptionPayments += 1;
      else approvedOfflineSubscriptionPayments += 1;
      const amt = Number(sub.netAmount);
      couponDiscountTotal = round4(couponDiscountTotal + Number(sub.discountAmount ?? 0));
      subscriptionRevenue = round4(subscriptionRevenue + amt);
      const b = businessMap.get(sub.customerId);
      if (b) b.subscriptionRevenue = round4(b.subscriptionRevenue + amt);
    }

    let invoiceCount = 0;
    let creditNoteCount = 0;
    let invoicedTaxable = 0;
    let invoicedGst = 0;
    let creditedTaxable = 0;
    let creditedGst = 0;
    let cgstTotal = 0;
    let sgstTotal = 0;
    let igstTotal = 0;
    for (const doc of taxDocuments) {
      const taxable = Number(doc.taxableValue);
      const tax = Number(doc.taxAmount);
      const snap = (doc.snapshot as { cgst?: number; sgst?: number; igst?: number } | null) ?? null;
      const sign = doc.type === 'CREDIT_NOTE' ? -1 : 1;
      if (doc.type === 'CREDIT_NOTE') {
        creditNoteCount += 1;
        creditedTaxable = round4(creditedTaxable + taxable);
        creditedGst = round4(creditedGst + tax);
      } else {
        invoiceCount += 1;
        invoicedTaxable = round4(invoicedTaxable + taxable);
        invoicedGst = round4(invoicedGst + tax);
      }
      cgstTotal = round4(cgstTotal + sign * Number(snap?.cgst ?? 0));
      sgstTotal = round4(sgstTotal + sign * Number(snap?.sgst ?? 0));
      igstTotal = round4(igstTotal + sign * Number(snap?.igst ?? 0));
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

      // 1. Gateway payout refunds (money returned from wallet to customer bank/card)
      if (tx.paymentMethod === REFUND_PAYOUT_METHOD) {
        const delta = tx.type === 'Credit' ? -amt : amt;
        walletRefundedOut = round4(walletRefundedOut + delta);
        if (b) b.walletRefundedOut = round4(b.walletRefundedOut + delta);
        continue;
      }

      // 2. Super Admin manual Credit/Debit Adjustments (strictly separated from revenue & refunds)
      const isAdjustment = tx.entryType === 'Adjustment' || tx.paymentMethod === 'Admin Adjustment';
      if (isAdjustment) {
        if (tx.type === 'Credit') {
          manualCreditAdjustments = round4(manualCreditAdjustments + amt);
          if (b) b.manualCreditAdjustments = round4(b.manualCreditAdjustments + amt);
        } else if (tx.type === 'Debit' || tx.type === 'Deduction') {
          manualDebitAdjustments = round4(manualDebitAdjustments + amt);
          if (b) b.manualDebitAdjustments = round4(b.manualDebitAdjustments + amt);
        }
        continue;
      }

      // 3. Wallet Recharges (client funds / liability, not revenue)
      if (tx.type === 'Recharge') {
        walletRecharges = round4(walletRecharges + amt);
        if (b) b.walletRecharges = round4(b.walletRecharges + amt);
        continue;
      }

      // 4. Failed-message & usage refunds (Credit / entryType=Refund)
      if (tx.type === 'Credit' || tx.entryType === 'Refund') {
        if (tx.category && WHATSAPP_CATEGORIES.has(tx.category)) {
          failedMessageRefunds = round4(failedMessageRefunds + amt);
          refundedMessages += qty;
          if (b) {
            b.failedMessageRefunds = round4(b.failedMessageRefunds + amt);
            b.refundedMessages += qty;
            b.refunds = round4(b.refunds + amt);
          }
          const catEntry = categoryEarnings.get(tx.category) ?? {
            grossQuantity: 0,
            refundedQuantity: 0,
            grossPlatformFee: 0,
            refundedAmount: 0,
          };
          catEntry.refundedQuantity += qty;
          catEntry.refundedAmount = round4(catEntry.refundedAmount + amt);
          categoryEarnings.set(tx.category, catEntry);

          const cc = snap?.countryCode ?? 'GLOBAL';
          const ccEntry = countryEarnings.get(cc) ?? {
            grossQuantity: 0,
            refundedQuantity: 0,
            grossPlatformFee: 0,
            refundedAmount: 0,
          };
          ccEntry.refundedQuantity += qty;
          ccEntry.refundedAmount = round4(ccEntry.refundedAmount + amt);
          countryEarnings.set(cc, ccEntry);
        } else if (tx.category === 'LeadFinder_Search') {
          searchRefunds = round4(searchRefunds + amt);
          refundedSearchQueries += qty;
          if (b) {
            b.searchRefunds = round4(b.searchRefunds + amt);
            b.refundedSearchQueries += qty;
            b.refunds = round4(b.refunds + amt);
          }
        }
        continue;
      }

      // 5. Usage deductions (WhatsApp messages vs LeadFinder searches)
      if (tx.type === 'Deduction' || tx.type === 'Debit') {
        const fee = typeof snap?.platformFee === 'number' ? round4(snap.platformFee * qty) : amt;
        const metaInfo = typeof snap?.metaCostInfo === 'number' ? round4(snap.metaCostInfo * qty) : 0;

        if (tx.category === 'LeadFinder_Search') {
          grossSearchRevenue = round4(grossSearchRevenue + fee);
          grossSearchQueries += qty;
          if (b) {
            b.grossSearchRevenue = round4(b.grossSearchRevenue + fee);
            b.grossSearchQueries += qty;
          }
          continue;
        }

        if (tx.category && WHATSAPP_CATEGORIES.has(tx.category)) {
          grossPlatformFeeRevenue = round4(grossPlatformFeeRevenue + fee);
          grossBilledMessages += qty;
          informationalMetaCost = round4(informationalMetaCost + metaInfo);
          if (b) {
            b.grossPlatformFeeRevenue = round4(b.grossPlatformFeeRevenue + fee);
            b.grossBilledMessages += qty;
          }
          const catEntry = categoryEarnings.get(tx.category) ?? {
            grossQuantity: 0,
            refundedQuantity: 0,
            grossPlatformFee: 0,
            refundedAmount: 0,
          };
          catEntry.grossQuantity += qty;
          catEntry.grossPlatformFee = round4(catEntry.grossPlatformFee + fee);
          categoryEarnings.set(tx.category, catEntry);

          const cc = snap?.countryCode ?? 'GLOBAL';
          const ccEntry = countryEarnings.get(cc) ?? {
            grossQuantity: 0,
            refundedQuantity: 0,
            grossPlatformFee: 0,
            refundedAmount: 0,
          };
          ccEntry.grossQuantity += qty;
          ccEntry.grossPlatformFee = round4(ccEntry.grossPlatformFee + fee);
          countryEarnings.set(cc, ccEntry);
        }
      }
    }

    const netPlatformFeeRevenue = round4(grossPlatformFeeRevenue - failedMessageRefunds);
    const netBilledMessages = Math.max(0, grossBilledMessages - refundedMessages);
    const netSearchRevenue = round4(grossSearchRevenue - searchRefunds);
    const netSearchQueries = Math.max(0, grossSearchQueries - refundedSearchQueries);
    const refundsTotal = round4(failedMessageRefunds + searchRefunds);

    const byBusiness = Array.from(businessMap.values()).map((b) => ({
      ...b,
      platformFeeRevenue: round4(b.grossPlatformFeeRevenue - b.failedMessageRefunds),
      billedMessages: Math.max(0, b.grossBilledMessages - b.refundedMessages),
      searchQueries: Math.max(0, b.grossSearchQueries - b.refundedSearchQueries),
      netSearchRevenue: round4(b.grossSearchRevenue - b.searchRefunds),
    }));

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

    const totalAvailableBalance = round4(Math.max(0, totalWalletBalance - totalReservedBalance));
    const gstConfigured =
      gstSettings.gstRatePercent !== null && Boolean(gstSettings.sacCode && gstSettings.taxMode);

    return {
      summary: {
        subscriptionRevenue,
        totalWalletBalance,
        totalReservedBalance,
        totalAvailableBalance,
        walletRechargesLiability: walletRecharges,
        walletRefundedOut,
        grossPlatformFeeRevenue,
        failedMessageRefunds,
        platformFeeRevenue: netPlatformFeeRevenue,
        netPlatformFeeRevenue,
        grossBilledMessages,
        refundedMessages,
        billedMessages: netBilledMessages,
        grossSearchQueries,
        refundedSearchQueries,
        searchQueries: netSearchQueries,
        grossSearchRevenue,
        searchRefunds,
        netSearchRevenue,
        manualCreditAdjustments,
        manualDebitAdjustments,
        refundsTotal,
        releasedHoldsTotal,
        informationalMetaCost,
      },
      gstSummary: {
        configured: gstConfigured,
        gstRatePercent: gstSettings.gstRatePercent,
        taxMode: gstSettings.taxMode,
        sacCode: gstSettings.sacCode,
        invoiceCount,
        creditNoteCount,
        invoicedTaxable,
        invoicedGst,
        creditedTaxable,
        creditedGst,
        netTaxable: round4(invoicedTaxable - creditedTaxable),
        netGst: round4(invoicedGst - creditedGst),
        cgst: cgstTotal,
        sgst: sgstTotal,
        igst: igstTotal,
      },
      subscriptionSummary: {
        activeSubscriptions,
        expiredSubscriptions,
        pendingPayments: pendingSubscriptionPayments,
        approvedOnlinePayments: approvedOnlineSubscriptionPayments,
        approvedOfflinePayments: approvedOfflineSubscriptionPayments,
        rejectedPayments: rejectedSubscriptionPayments,
        couponDiscountTotal,
      },
      byCategory: Array.from(categoryEarnings.entries()).map(([category, v]) => ({
        category,
        grossQuantity: v.grossQuantity,
        refundedQuantity: v.refundedQuantity,
        quantity: Math.max(0, v.grossQuantity - v.refundedQuantity),
        grossPlatformFee: v.grossPlatformFee,
        refundedAmount: v.refundedAmount,
        platformFee: round4(v.grossPlatformFee - v.refundedAmount),
      })),
      byCountry: Array.from(countryEarnings.entries()).map(([countryCode, v]) => ({
        countryCode,
        grossQuantity: v.grossQuantity,
        refundedQuantity: v.refundedQuantity,
        quantity: Math.max(0, v.grossQuantity - v.refundedQuantity),
        grossPlatformFee: v.grossPlatformFee,
        refundedAmount: v.refundedAmount,
        platformFee: round4(v.grossPlatformFee - v.refundedAmount),
      })),
      byBusiness,
      failedPaymentReports,
    };
  }
}
