/**
 * Send checks for fee and renewal reminders. These messages are about money, so anything missing
 * or contradictory is a reason to skip.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

export type RecordCheck =
  | {
      send: true;
      contactId: string;
      name: string;
      phone: string;
      variables: Record<string, string>;
    }
  | { send: false; reason: string; name: string; phone: string };

/** The calendar day of a stored date, as a UTC midnight timestamp. */
export function dayOf(value: Date): number {
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}

/** A date with a time part may belong to a different day in another time zone. */
function isPlainDate(value: Date | null | undefined): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime()) && value.getTime() === dayOf(value);
}

const isoDay = (value: Date) => value.toISOString().slice(0, 10);
const digits = (phone: string) => phone.replace(/\D/g, '');

export interface FeeInvoice {
  status: string;
  dueDate: Date | null;
  totalAmount: unknown;
  paidAmount: unknown;
  outstandingAmount: unknown;
  currency: string | null;
  invoiceNumber: string;
  paymentLink?: string | null;
}

export interface ReminderContact {
  id: string;
  name: string;
  phone: string;
  consentStatus: string;
}

/** Problem with the invoice itself, or the template values when it can be sent. */
export function checkInvoice(
  invoice: FeeInvoice,
  offsetDays: number,
  expectedDay: number
): { reason: string } | { variables: Record<string, string> } {
  if (invoice.status === 'Paid') return { reason: 'invoice is paid' };
  if (!['Pending', 'Overdue', 'Partially_Paid'].includes(invoice.status)) {
    return { reason: `invoice status is ${invoice.status}` };
  }
  if (!isPlainDate(invoice.dueDate)) return { reason: 'due date is missing or unclear' };
  if (invoice.dueDate.getTime() !== expectedDay) return { reason: 'due date changed' };
  if (invoice.status === 'Overdue' && offsetDays < 0) {
    return { reason: 'marked overdue before the due date' };
  }

  const amounts = [invoice.totalAmount, invoice.paidAmount, invoice.outstandingAmount];
  if (amounts.some((a) => a === null || a === undefined || !Number.isFinite(Number(a)))) {
    return { reason: 'amount is missing' };
  }
  const [total, paid, balance] = amounts.map(Number) as [number, number, number];
  if (total <= 0 || paid < 0 || balance < 0.01 || Math.abs(total - paid - balance) > 0.01) {
    return { reason: 'amounts do not add up' };
  }
  // External sync can mark an invoice part-paid without saying how much was paid.
  if (invoice.status === 'Partially_Paid' && paid <= 0) {
    return { reason: 'part payment amount is unknown' };
  }
  if (!invoice.currency?.trim()) return { reason: 'currency is missing' };

  return {
    variables: {
      amount: `${invoice.currency} ${balance.toFixed(2)}`,
      dueDate: isoDay(invoice.dueDate),
      invoiceNumber: invoice.invoiceNumber,
      paymentLink: invoice.paymentLink ?? '',
    },
  };
}

export interface Plan {
  id: string;
  status: string;
  planName: string;
  expiryDate: Date | null;
}

export function checkPlan(
  plan: Plan,
  otherPlans: Plan[],
  expectedDay: number
): { reason: string } | { variables: Record<string, string> } {
  if (plan.status !== 'ACTIVE') return { reason: `plan is ${plan.status.toLowerCase()}` };
  if (!isPlainDate(plan.expiryDate)) return { reason: 'expiry date is missing or unclear' };
  if (plan.expiryDate.getTime() !== expectedDay) return { reason: 'expiry date changed' };
  const planName = plan.planName?.trim();
  if (!planName) return { reason: 'plan name is missing' };

  // A renewal is often a new record beside the old one rather than a new date on it.
  const renewed = otherPlans.some(
    (other) =>
      other.id !== plan.id &&
      other.status !== 'CANCELLED' &&
      other.planName.trim().toLowerCase() === planName.toLowerCase() &&
      (!other.expiryDate || other.expiryDate.getTime() > expectedDay)
  );
  if (renewed) return { reason: 'plan appears to be renewed' };

  return { variables: { planName, expiryDate: isoDay(plan.expiryDate) } };
}

/**
 * Adds the contact rules: known, the same number the record holds and, for WhatsApp, opted in.
 * Telegram has its own opt-in, checked when sending.
 */
export function withContact(
  checked: { reason: string } | { variables: Record<string, string> },
  contact: ReminderContact | null,
  recordPhone: string | null,
  fallbackName: string,
  needsWhatsAppOptIn = true
): RecordCheck {
  const name = contact?.name || fallbackName;
  const phone = recordPhone || contact?.phone || '';
  const skip = (reason: string): RecordCheck => ({ send: false, reason, name, phone });

  if ('reason' in checked) return skip(checked.reason);
  if (!contact) return skip('no active contact for this record');
  if (!digits(phone) || digits(phone) !== digits(contact.phone)) {
    return skip('phone number differs from the contact');
  }
  if (needsWhatsAppOptIn && contact.consentStatus !== 'Opted_In') return skip('contact has not opted in');
  return {
    send: true,
    contactId: contact.id,
    name,
    phone,
    variables: { name, ...checked.variables },
  };
}
