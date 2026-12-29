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
}
