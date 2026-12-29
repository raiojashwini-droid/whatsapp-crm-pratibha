import type { InvoiceStatus } from '@prisma/client';

export interface SyncedAmounts {
  status: InvoiceStatus;
  totalAmount: number;
  paidAmount: number;
  outstandingAmount: number;
  currency: string;
}

type Stored = { [K in keyof SyncedAmounts]?: unknown };

/**
 * The sync sends no paid amount, so it must not overwrite a payment already recorded here.
 * Returns the amounts and status to save for an existing invoice.
 */
export function mergeSyncedPayment(existing: Stored, incoming: SyncedAmounts): SyncedAmounts {
  const paid = Number(existing.paidAmount ?? 0);
  const status = existing.status as InvoiceStatus;
  if (!(paid > 0) && status !== 'Paid' && status !== 'Partially_Paid') return incoming;

  if (incoming.status === 'Paid') {
    return { ...incoming, paidAmount: Math.max(paid, incoming.totalAmount) };
  }

  const kept = { ...incoming, status, paidAmount: paid };
  // Money in one currency cannot be taken off a total in another. A balance that does not add up
  // makes the reminder skip the invoice.
  if (String(existing.currency).toUpperCase() !== incoming.currency.toUpperCase()) {
    return { ...kept, outstandingAmount: incoming.totalAmount };
  }

  // A client pull may say how much is paid; more than is recorded here is simply newer.
  if (incoming.paidAmount > paid && status !== 'Paid') return incoming;

  const oldTotal = Number(existing.totalAmount);
  const unchanged = Math.abs(incoming.totalAmount - oldTotal) <= 0.01;
  // Marked paid by hand, without the amounts, is left as it is.
  if (unchanged || (status === 'Paid' && paid < oldTotal - 0.01) || !(paid > 0)) {
    const outstandingAmount = unchanged
      ? Number(existing.outstandingAmount)
      : status === 'Paid'
        ? 0
        : incoming.totalAmount;
    return { ...kept, outstandingAmount };
  }

  const balance = Math.max(0, Number((incoming.totalAmount - paid).toFixed(4)));
  // A paid invoice stays paid even if its amount went up, so no reminder is sent for it.
  const nextStatus =
    status === 'Paid' || balance === 0 ? 'Paid' : status === 'Overdue' ? 'Overdue' : 'Partially_Paid';
  return { ...kept, status: nextStatus, outstandingAmount: balance };
}
