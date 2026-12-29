import type { PrismaClient } from '@prisma/client';
import { HISTORY_FILTER, REFUND_PAYOUT_METHOD } from '../wallet/ledgerEntry';

export interface LedgerTotals {
  totalRecharged: number;
  totalDeductions: number;
  totalRefunds: number;
  totalRefundedOut: number;
  completedTopupsCount: number;
  billedMessages: number;
  failedCount: number;
}

export const emptyTotals = (): LedgerTotals => ({
  totalRecharged: 0,
  totalDeductions: 0,
  totalRefunds: 0,
  totalRefundedOut: 0,
  completedTopupsCount: 0,
  billedMessages: 0,
  failedCount: 0,
});

const WHATSAPP_CATEGORIES = new Set(['Marketing', 'Utility', 'Authentication', 'Service']);
const round4 = (n: number) => Number(n.toFixed(4));

/** Every workspace's totals over its whole ledger, summed by the database. Same rules as the wallet page. */
export async function totalsByCustomer(prisma: PrismaClient): Promise<Map<string, LedgerTotals>> {
  const result = new Map<string, LedgerTotals>();
  if (typeof prisma.walletTransaction.groupBy !== 'function') return result;
  const groups = await prisma.walletTransaction.groupBy({
    by: ['customerId', 'type', 'category', 'status', 'paymentMethod'],
    where: { ...HISTORY_FILTER, customer: { deletedAt: null } },
    _sum: { amount: true, quantity: true },
    _count: { _all: true },
  });
  for (const g of groups) {
    const totals = result.get(g.customerId) ?? emptyTotals();
    result.set(g.customerId, totals);
    if (g.status === 'Failed') totals.failedCount += g._count._all;
    if (g.status !== 'Success') continue;
    const amount = Number(g._sum.amount ?? 0);
    if (g.paymentMethod === REFUND_PAYOUT_METHOD) {
      totals.totalRefundedOut = round4(totals.totalRefundedOut + (g.type === 'Credit' ? -amount : amount));
    } else if (g.type === 'Recharge') {
      totals.totalRecharged = round4(totals.totalRecharged + amount);
      totals.completedTopupsCount += g._count._all;
    } else if (g.type === 'Credit') {
      totals.totalRefunds = round4(totals.totalRefunds + amount);
    } else if (g.type === 'Deduction' || g.type === 'Debit') {
      totals.totalDeductions = round4(totals.totalDeductions + amount);
      if (g.type === 'Deduction' && g.category && WHATSAPP_CATEGORIES.has(g.category)) {
        totals.billedMessages += g._sum.quantity ?? 0;
      }
    }
  }
  return result;
}
