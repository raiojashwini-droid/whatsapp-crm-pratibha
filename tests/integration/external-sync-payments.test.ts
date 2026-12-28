import { describe, expect, it } from 'vitest';
import { checkInvoice } from '../../src/modules/automations/moneyRecipes';
import { mergeSyncedPayment, type SyncedAmounts } from '../../src/modules/external-contacts/mergeSyncedPayment';

const stored = (status: string, paidAmount: number, totalAmount = 1000) => ({
  status,
  totalAmount,
  paidAmount,
  outstandingAmount: totalAmount - paidAmount,
  currency: 'INR',
});
/** What the sync builds for a resend: it never knows the paid amount of an unpaid status. */
const resent = (status: SyncedAmounts['status'] = 'Pending', amount = 1000, currency = 'INR'): SyncedAmounts => ({
  status,
  totalAmount: amount,
  paidAmount: status === 'Paid' ? amount : 0,
  outstandingAmount: status === 'Paid' ? 0 : amount,
  currency,
});
const reminder = (amounts: SyncedAmounts) =>
  checkInvoice(
    { ...amounts, dueDate: new Date('2027-03-20T00:00:00Z'), invoiceNumber: 'INV-1' },
    0,
    Date.UTC(2027, 2, 20)
  );

describe('external sync keeps recorded payments', () => {
  it.each(['Pending', 'Overdue', 'Partially_Paid'] as const)('keeps a part payment when resent as %s', (status) => {
    expect(mergeSyncedPayment(stored('Partially_Paid', 400), resent(status))).toMatchObject({
      status: 'Partially_Paid',
      paidAmount: 400,
      outstandingAmount: 600,
    });
  });

  it('keeps a paid invoice paid', () => {
    expect(mergeSyncedPayment(stored('Paid', 1000), resent())).toMatchObject({
      status: 'Paid',
      paidAmount: 1000,
      outstandingAmount: 0,
    });
  });

  it('recalculates the balance when the amount changes', () => {
    const up = mergeSyncedPayment(stored('Partially_Paid', 400), resent('Pending', 1500));
    expect(up).toMatchObject({ status: 'Partially_Paid', paidAmount: 400, outstandingAmount: 1100 });
    expect(reminder(up)).toMatchObject({ variables: { amount: 'INR 1100.00' } });
    expect(mergeSyncedPayment(stored('Partially_Paid', 400), resent('Pending', 300))).toMatchObject({
      status: 'Paid',
      paidAmount: 400,
      outstandingAmount: 0,
    });
  });

  it.each([
    ['a paid invoice whose amount went up', stored('Paid', 1000), resent('Pending', 1500)],
    ['a changed currency', stored('Partially_Paid', 400), resent('Pending', 1000, 'USD')],
    ['a part payment of unknown size', stored('Partially_Paid', 0), resent()],
    ['an invoice marked paid without amounts', stored('Paid', 0), resent('Pending', 1500)],
  ])('sends no reminder for %s', (_label, existing, incoming) => {
    const merged = mergeSyncedPayment(existing, incoming);
    expect(merged.paidAmount).toBe(existing.paidAmount);
    expect(reminder(merged)).toHaveProperty('reason');
  });

  it('changes nothing for an invoice with no payment, or one the sync marks paid', () => {
    expect(mergeSyncedPayment(stored('Pending', 0), resent('Overdue', 1200))).toEqual(resent('Overdue', 1200));
    expect(mergeSyncedPayment(stored('Partially_Paid', 400), resent('Paid'))).toEqual(resent('Paid'));
  });
});
