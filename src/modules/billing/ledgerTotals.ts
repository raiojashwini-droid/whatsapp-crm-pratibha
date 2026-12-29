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

export type CustomerTotals = LedgerTotals & { categories: Map<string, { quantity: number; totalCost: number }> };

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

/**
 * Totals over the whole ledger, summed by the database: one workspace, or every workspace when no
 * id is given. The wallet page, the dashboard and the Super Admin screen all use these rules.
 */
export async function totalsByCustomer(prisma: PrismaClient, customerId?: string): Promise<Map<string, CustomerTotals>> {
  const result = new Map<string, CustomerTotals>();
  if (typeof prisma.walletTransaction?.groupBy !== 'function') return result;
  const groups = await prisma.walletTransaction.groupBy({
    by: ['customerId', 'type', 'category', 'status', 'paymentMethod'],
    where: { ...HISTORY_FILTER, ...(customerId ? { customerId } : { customer: { deletedAt: null } }) },
    _sum: { amount: true, quantity: true },
    _count: { _all: true },
  });
  for (const g of groups) {
    const totals = result.get(g.customerId) ?? { ...emptyTotals(), categories: new Map() };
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
      if (!g.category) continue;
      const entry = totals.categories.get(g.category) ?? { quantity: 0, totalCost: 0 };
      totals.categories.set(g.category, {
        quantity: entry.quantity + (g._sum.quantity ?? 0),
        totalCost: round4(entry.totalCost + amount),
      });
      if (g.type === 'Deduction' && WHATSAPP_CATEGORIES.has(g.category)) totals.billedMessages += g._sum.quantity ?? 0;
    }
  }
  return result;
}
