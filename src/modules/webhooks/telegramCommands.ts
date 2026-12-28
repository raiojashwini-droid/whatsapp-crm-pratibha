/**
 * The /help, /appointments and /dues commands. Personal details go only to the contact linked
 * to the chat, in a private chat, and that link is read again for every request.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  getLocalPartsInTimeZone,
  normalizeTimeZone,
  parseAppointmentDateTime,
} from '../automations/automations.service';
import { checkInvoice, dayOf } from '../automations/moneyRecipes';
import type { TelegramDispatchService } from '../campaigns/telegramDispatch.service';

export type TelegramCommand = 'help' | 'appointments' | 'dues';

export interface TelegramCommandRequest {
  customerId: string;
  chatId: string;
  isPrivate: boolean;
  command: TelegramCommand;
  /** Set when a menu button was pressed. */
  button?: { channelAccountId: string; callbackId: string };
}

const MENU = {
  inline_keyboard: [
    [
      { text: 'Appointments', callback_data: 'menu:appointments' },
      { text: 'Dues', callback_data: 'menu:dues' },
      { text: 'Help', callback_data: 'menu:help' },
    ],
  ],
};

/** The command behind a menu button; other button data is not ours. */
export function parseMenuButton(data: string | undefined): TelegramCommand | null {
  const match = /^menu:(help|appointments|dues)$/.exec(data ?? '');
  return match ? (match[1] as TelegramCommand) : null;
}

const MAX_LINES = 10;
const HELP =
  'Commands:\n/appointments - your upcoming appointments\n/dues - your unpaid balance\n/help - this list';
const PRIVATE_ONLY = 'Please send this to me in a private chat.';
const NOT_LINKED =
  'This chat is not linked to your record. Please ask the team for your personal Telegram link.';
export const DUES_UNCLEAR = 'I cannot show your dues reliably right now. Please contact the team.';

/** Anything else, including other commands, is an ordinary message. */
export function parseTelegramCommand(text: string): TelegramCommand | null {
  const match = /^\/(help|appointments|dues)(@[A-Za-z0-9_]+)?(\s|$)/i.exec(text.trim());
  return match ? (match[1]!.toLowerCase() as TelegramCommand) : null;
}

export interface LinkedContact {
  id: string;
  phone: string;
  channel: string;
  telegramChatId: string | null;
  consentStatus: string;
}

const digits = (phone: string) => phone.replace(/\D/g, '');

export async function findContact(
  prisma: PrismaClient,
  customerId: string,
  chatId: string
): Promise<LinkedContact | null> {
  const found: LinkedContact[] = await prisma.contact.findMany({
    where: {
      customerId,
      deletedAt: null,
      OR: [{ telegramChatId: chatId }, { channel: 'Telegram', phone: { in: [`tg:${chatId}`, chatId] } }],
    },
    select: { id: true, phone: true, channel: true, telegramChatId: true, consentStatus: true },
  });
  const linked = found.filter((c) => c.telegramChatId === chatId);
  // Otherwise the contact the bot itself made for this chat, unless it now points elsewhere.
  const own = found.filter((c) => !c.telegramChatId && c.consentStatus !== 'Opted_Out');
  const matches = linked.length > 0 ? linked : own;
  return matches.length === 1 ? matches[0]! : null;
}

/** Records of this contact; ones saved with only a number count if nobody else has that number. */
export async function ownRecords(prisma: PrismaClient, customerId: string, contact: LinkedContact) {
  const number = digits(contact.phone);
  if (contact.phone.startsWith('tg:') || !number) return { contactId: contact.id };
  const variants = [contact.phone, number, `+${number}`];
  const sharing = await prisma.contact.findMany({
    where: { customerId, deletedAt: null, phone: { in: variants } },
    select: { id: true },
  });
  if (sharing.some((other) => other.id !== contact.id)) return { contactId: contact.id };
  return { OR: [{ contactId: contact.id }, { contactId: null, phone: { in: variants } }] };
}

async function appointmentsText(
  prisma: PrismaClient,
  customerId: string,
  contact: LinkedContact,
  now: Date
): Promise<string> {
  const customer = await prisma.customer.findFirst({
    where: { id: customerId },
    select: { brandingConfig: true },
  });
  const zone =
    normalizeTimeZone((customer?.brandingConfig as { timezone?: string } | null)?.timezone) ?? 'UTC';
  const rows = await prisma.appointment.findMany({
    where: {
      customerId,
      status: { in: ['Scheduled', 'Confirmed', 'Rescheduled'] },
      ...((await ownRecords(prisma, customerId, contact)) as Prisma.AppointmentWhereInput),
    },
  });
  const upcoming = rows
    .filter((row) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.scheduledDate)) return false;
      const own = normalizeTimeZone(row.timezone) ?? zone;
      const at = parseAppointmentDateTime(row.scheduledDate, row.scheduledTime, own);
      if (at) return at > now;
      const today = getLocalPartsInTimeZone(now, own);
      return Date.parse(row.scheduledDate) >= Date.UTC(today.year, today.month - 1, today.day);
    })
    .sort((a, b) =>
      `${a.scheduledDate} ${a.scheduledTime}`.localeCompare(`${b.scheduledDate} ${b.scheduledTime}`)
    );
  if (upcoming.length === 0) return 'You have no upcoming appointments on record.';
  const lines = upcoming
    .slice(0, MAX_LINES)
    .map((row) => `${row.scheduledDate} ${row.scheduledTime} - ${row.appointmentType}`);
  if (upcoming.length > MAX_LINES) lines.push(`and ${upcoming.length - MAX_LINES} more`);
  return `Your upcoming appointments:\n${lines.join('\n')}`;
}

export async function duesText(
  prisma: PrismaClient,
  customerId: string,
  contact: LinkedContact
): Promise<string> {
  const invoices = await prisma.paymentInvoice.findMany({
    where: {
      customerId,
      ...((await ownRecords(prisma, customerId, contact)) as Prisma.PaymentInvoiceWhereInput),
    },
    orderBy: { dueDate: 'asc' },
  });
  const lines: string[] = [];
  for (const invoice of invoices) {
    const balance = Number(invoice.outstandingAmount);
    if (invoice.status === 'Paid' && balance < 0.01) continue;
    const day = invoice.dueDate instanceof Date ? dayOf(invoice.dueDate) : 0;
    const checked = checkInvoice(invoice, 0, day);
    // One doubtful invoice makes the whole answer doubtful.
    if ('reason' in checked || digits(invoice.phone) !== digits(contact.phone)) return DUES_UNCLEAR;
    const { invoiceNumber, amount, dueDate } = checked.variables;
    lines.push(`Invoice ${invoiceNumber}: ${amount} (due ${dueDate})`);
  }
  if (lines.length === 0) return 'You have no unpaid balance on record.';
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) shown.push(`and ${lines.length - MAX_LINES} more`);
  return `Your unpaid balance:\n${shown.join('\n')}`;
}

export function createTelegramCommandHandler(
  getPrisma: () => PrismaClient,
  telegram: Pick<TelegramDispatchService, 'sendAutomationMessage' | 'answerCallback'>,
  clock: () => Date = () => new Date()
) {
  return async ({ customerId, chatId, isPrivate, command, button }: TelegramCommandRequest) => {
    if (button) {
      await telegram.answerCallback(customerId, button.channelAccountId, button.callbackId);
    }
    const prisma = getPrisma();
    let text = HELP;
    if (command !== 'help') {
      const contact = isPrivate ? await findContact(prisma, customerId, chatId) : null;
      if (!isPrivate) text = PRIVATE_ONLY;
      else if (!contact) text = NOT_LINKED;
      else if (command === 'dues') text = await duesText(prisma, customerId, contact);
      else text = await appointmentsText(prisma, customerId, contact, clock());
    }
    // The sender refuses chats that sent /stop.
    await telegram.sendAutomationMessage({
      customerId,
      chatId,
      text,
      senderType: 'AI',
      ...(isPrivate ? { replyMarkup: MENU } : {}),
    });
  };
}
