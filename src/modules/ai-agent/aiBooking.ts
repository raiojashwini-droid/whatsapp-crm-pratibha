/**
 * AI-3 booking and rescheduling. The model can only propose a time: the proposal is shown to the
 * customer in fixed words, and it is saved only when their next message is a clear yes. Nothing
 * here cancels an appointment.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES } from '../../common/constants/roles';
import type { AppointmentsService } from '../appointments/appointments.service';
import {
  getLocalPartsInTimeZone,
  normalizeTimeZone,
  parseAppointmentDateTime,
} from '../automations/automations.service';
import { ownRecords, type LinkedContact } from '../webhooks/telegramCommands';
import {
  identifyChat,
  openSlots,
  workspaceTimeZone,
  type AiToolsSettings,
  type ToolOutcome,
} from './aiTools';
import type { AiToolCall, AiToolDefinition } from './providers/aiProvider.interface';

const PROPOSAL = 'BookingProposal';
export const PROPOSAL_ACTIVITY = PROPOSAL;
const PROPOSAL_LIFE_MS = 30 * 60_000;
/** A second yes this soon after the first is the same answer sent twice. */
const REPEAT_YES_MS = 2 * 60_000;
const ACTIVE = ['Scheduled', 'Confirmed', 'Rescheduled'] as const;

const when = {
  date: { type: 'string', description: 'Date as YYYY-MM-DD' },
  time: { type: 'string', description: 'Start time as HH:MM (24 hour)' },
};

export const BOOKING_TOOLS: AiToolDefinition[] = [
  {
    name: 'propose_booking',
    description: 'Ask the customer to confirm a new appointment. It books nothing by itself.',
    parameters: {
      type: 'object',
      properties: { ...when, service: { type: 'string', description: 'What the visit is for' } },
      required: ['date', 'time'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_reschedule',
    description:
      "Ask the customer to confirm moving their own appointment. It changes nothing by itself.",
    parameters: {
      type: 'object',
      properties: {
        ...when,
        current_date: { type: 'string', description: 'Present date, if they have more than one' },
        current_time: { type: 'string', description: 'Present time, if they have more than one' },
      },
      required: ['date', 'time'],
      additionalProperties: false,
    },
  },
];

export function isClearYes(message: string): boolean {
  return /^(yes|yes,? please|yes,? (please )?(confirm|book( it)?)|confirm|confirmed|haan|haan ji|han ji|हाँ|हां|हाँ जी)\s*[.!]*$/i.test(
    message.trim()
  );
}

interface Proposal {
  action: 'book' | 'reschedule';
  contactId: string;
  date: string;
  time: string;
  zone: string;
  type: string;
  appointmentId?: string;
  from?: { date: string; time: string };
  /** Exactly what the customer was sent. */
  text: string;
  claimedAt?: number;
}

const dayName = (date: string) =>
  new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`)
  );
const slot = (date: string, time: string) => `${dayName(date)} ${date} at ${time}`;

async function upcomingOwn(
  db: PrismaClient,
  customerId: string,
  contact: LinkedContact,
  zone: string,
  now: Date
) {
  const rows = await db.appointment.findMany({
    where: {
      customerId,
      status: { in: [...ACTIVE] },
      ...((await ownRecords(db, customerId, contact)) as Prisma.AppointmentWhereInput),
    },
  });
  return rows.filter((row) => {
    const at = parseAppointmentDateTime(
      row.scheduledDate,
      row.scheduledTime,
      normalizeTimeZone(row.timezone) ?? zone
    );
    return at !== null && at > now;
  });
}

/** "9:30 AM" and "09:30" are the same time. */
function asClock(date: string, time: string, zone: string): string {
  const at = parseAppointmentDateTime(date, time, zone);
  if (!at) return time;
  const { hour, minute } = getLocalPartsInTimeZone(at, zone);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export async function runBookingTool(params: {
  prisma: PrismaClient;
  customerId: string;
  conversationId: string;
  settings: AiToolsSettings;
  call: AiToolCall;
  now: Date;
}): Promise<ToolOutcome> {
  const { prisma, customerId, conversationId, settings, call, now } = params;
  const tell = (content: string): ToolOutcome => ({ kind: 'result', content });
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(call.arguments || '{}') ?? {};
  } catch {
    return tell('The arguments were not valid.');
  }
  const date = String(args.date ?? '');
  const time = String(args.time ?? '');

  const chat = await identifyChat(prisma, customerId, conversationId);
  if (!chat?.contact) return { kind: 'handover' };
  const zone = await workspaceTimeZone(prisma, customerId);

  let existing: Awaited<ReturnType<typeof upcomingOwn>>[number] | undefined;
  if (call.name === 'propose_reschedule') {
    const own = await upcomingOwn(prisma, customerId, chat.contact, zone, now);
    if (own.length === 0) return tell('They have no upcoming appointment to move.');
    const named = own.filter(
      (row) =>
        (!args.current_date || row.scheduledDate === args.current_date) &&
        (!args.current_time ||
          asClock(row.scheduledDate, row.scheduledTime, zone) === args.current_time)
    );
    if (named.length !== 1) {
      const list = own.map((row) => `${row.scheduledDate} ${row.scheduledTime}`).join(', ');
      return tell(`Ask which appointment they mean. Theirs: ${list}.`);
    }
    existing = named[0]!;
    // The new time would be read in the appointment's own zone, so the two must agree.
    if (existing.timezone && normalizeTimeZone(existing.timezone) !== zone) {
      return { kind: 'handover' };
    }
  }

  const open = await openSlots(prisma, customerId, date, settings, zone, now, existing?.id);
  if (open.kind === 'unknown') return { kind: 'handover' };
  if (open.kind === 'invalid') return tell('That is not a valid date. Ask which date they mean.');
  const same =
    existing?.scheduledDate === date && asClock(date, existing.scheduledTime, zone) === time;
  if (!open.times.includes(time) || same) {
    return tell(
      open.times.length
        ? `That time cannot be booked. Free start times on ${date}: ${open.times.join(', ')}.`
        : `There are no free times on ${date}.`
    );
  }

  const type =
    existing?.appointmentType ??
    (String(args.service ?? '').replace(/[\[\]<>\r\n]+/g, ' ').trim().slice(0, 100) || '');
  const appointmentType = type.length >= 2 ? type : 'Appointment';
  const change = existing
    ? `move your ${appointmentType} from ${slot(existing.scheduledDate, existing.scheduledTime)} to ${slot(date, time)}`
    : `book ${appointmentType} on ${slot(date, time)}`;
  const proposal: Proposal = {
    action: existing ? 'reschedule' : 'book',
    contactId: chat.contact.id,
    date,
    time,
    zone,
    type: appointmentType,
    ...(existing
      ? {
          appointmentId: existing.id,
          from: { date: existing.scheduledDate, time: existing.scheduledTime },
        }
      : {}),
    text: `Please confirm: ${change} (${zone}). Reply YES to confirm.`,
  };
  await prisma.aiActivityLog.create({
    data: {
      customerId,
      conversationId,
      provider: 'system',
      activityType: PROPOSAL,
      details: JSON.stringify(proposal),
      status: 'Pending',
    },
  });
  return { kind: 'reply', text: proposal.text };
}

export type Confirmation =
  | { kind: 'reply'; text: string }
  | { kind: 'handover' }
  /** Already being handled: send nothing. */
  | { kind: 'silent' };

class SlotGone extends Error {}

/** Null when this message does not answer a proposal; it is then an ordinary message. */
export async function confirmProposal(params: {
  prisma: PrismaClient;
  appointments: AppointmentsService;
  customerId: string;
  conversationId: string;
  userMessage: string;
  settings: AiToolsSettings;
  now: Date;
}): Promise<Confirmation | null> {
  const { prisma, appointments, customerId, conversationId, settings, now } = params;
  if (!isClearYes(params.userMessage)) return null;

  const row = await prisma.aiActivityLog.findFirst({
    where: { customerId, conversationId, activityType: PROPOSAL },
    orderBy: { createdAt: 'desc' },
  });
  if (!row || now.getTime() - row.createdAt.getTime() > PROPOSAL_LIFE_MS) return null;
  const proposal = JSON.parse(row.details) as Proposal;

  // The proposal must be the last thing we sent, and only a yes may have followed it.
  const recent = await prisma.message.findMany({
    where: { customerId, conversationId, isInternalNote: false },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });
  const sent = recent.findIndex((message) => message.senderType !== 'Customer');
  if (sent < 1) return null;
  // The AI disclosure may be written above the first proposal of a conversation.
  const body = recent[sent]!.body;
  const isProposal = body === proposal.text || body.endsWith(`\n\n${proposal.text}`);
  if (!isProposal || recent[sent]!.status === 'failed') return null;
  if (!recent.slice(0, sent).every((message) => isClearYes(message.body))) return null;

  const repeated = (claimedAt = 0): Confirmation =>
    now.getTime() - claimedAt < REPEAT_YES_MS ? { kind: 'silent' } : { kind: 'handover' };
  if (row.status !== 'Pending') return repeated(proposal.claimedAt);
  const claim = await prisma.aiActivityLog.updateMany({
    where: { id: row.id, status: 'Pending' },
    data: { status: 'Used', details: JSON.stringify({ ...proposal, claimedAt: now.getTime() }) },
  });
  if (claim.count !== 1) return { kind: 'silent' };

  const chat = await identifyChat(prisma, customerId, conversationId);
  const contact = chat?.contact;
  if (!contact || contact.id !== proposal.contactId) return { kind: 'handover' };

  const { date, time, zone, from, appointmentId } = proposal;
  /** Runs inside the saving transaction; the lock makes simultaneous bookings wait their turn. */
  const guard = async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`appointments:${customerId}`}))`;
    const db = tx as unknown as PrismaClient;
    if (appointmentId) {
      const own = await upcomingOwn(db, customerId, contact, zone, now);
      const same = own.find((a) => a.id === appointmentId);
      if (!same || same.scheduledDate !== from?.date || same.scheduledTime !== from?.time) {
        throw new SlotGone();
      }
    }
    const open = await openSlots(db, customerId, date, settings, zone, new Date(), appointmentId);
    if (open.kind !== 'ok' || !open.times.includes(time)) throw new SlotGone();
  };
  const actor = { userId: 'ai-agent', role: ACTIVE_ROLES.ADMIN, tenantCustomerId: customerId };

  try {
    if (appointmentId) {
      await appointments.update(
        appointmentId,
        { scheduledDate: date, scheduledTime: time },
        actor,
        guard
      );
    } else {
      const person = await prisma.contact.findFirst({
        where: { id: contact.id, customerId },
        select: { name: true },
      });
      await appointments.create(
        {
          contactId: contact.id,
          customerName: person?.name || contact.phone,
          phone: contact.phone,
          appointmentType: proposal.type,
          scheduledDate: date,
          scheduledTime: time,
          timezone: zone,
          source: 'AI Agent',
        },
        actor,
        guard
      );
    }
  } catch (err) {
    if (!(err instanceof SlotGone)) return { kind: 'handover' };
    return {
      kind: 'reply',
      text: 'Sorry, that is no longer available, so nothing was changed. Please tell me another date or time.',
    };
  }
  const done = appointmentId ? 'has been moved to' : 'is booked for';
  return { kind: 'reply', text: `Done. Your ${proposal.type} ${done} ${slot(date, time)} (${zone}).` };
}
