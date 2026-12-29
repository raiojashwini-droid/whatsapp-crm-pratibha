import type { LedgerEntryType, Prisma, WalletTransactionType } from '@prisma/client';

/** Ledger rows that move money back to the customer's card, or return it when that failed. */
export const REFUND_PAYOUT_METHOD = 'Razorpay Refund';

/**
 * The WL-2 entry type of a ledger row. Rows written before `entryType` existed have NULL and are
 * read from their old columns. Status is never consulted: an old pending recharge (status 'Held')
 * is a Recharge, not a message hold.
 */
export function ledgerEntryType(row: {
  entryType?: LedgerEntryType | null;
  type: WalletTransactionType;
  paymentMethod?: string | null;
}): LedgerEntryType {
  if (row.entryType) return row.entryType;
  if (row.paymentMethod === 'Admin Adjustment') return 'Adjustment';
  if (row.type === 'Credit') return 'Refund';
  if (row.type === 'Deduction' || row.type === 'Debit') return 'Debit';
  return row.type;
}

/**
 * Keeps unfinished checkouts (old pending recharge rows) and message holds out of wallet history:
 * customers see the debits, and the held total on the wallet.
 */
export const HISTORY_FILTER: Prisma.WalletTransactionWhereInput = {
  NOT: {
    OR: [{ AND: [{ type: 'Recharge' }, { status: 'Held' }] }, { type: { in: ['Hold', 'Release'] } }],
  },
};
