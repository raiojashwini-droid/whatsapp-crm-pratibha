/**
 * AI-3 tools: free appointment slots, the customer's own dues and lead capture. Nothing books or
 * changes an appointment. Who the customer is comes only from the conversation record, never from
 * the model or the message text; when that is not certain the chat goes to a person.
 */
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { DEFAULT_QUIET_TIMEZONE } from '../../common/utils/quietDefaults';
import { isWhatsAppUserId } from '../../common/utils/whatsappRecipient';
import {
  getLocalPartsInTimeZone,
  normalizeTimeZone,
  parseAppointmentDateTime,
  type AutomationsService,
} from '../automations/automations.service';
import { applyNewLeadSettings } from '../leads/leadAutomation';
import { upsertSharedLeadSafe } from '../leads/sharedLead.utils';
import { DUES_UNCLEAR, duesText, findContact, type LinkedContact } from '../webhooks/telegramCommands';
import type { AiToolCall, AiToolDefinition } from './providers/aiProvider.interface';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const aiToolsSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    workingHours: z
      .object({
        /** 0 is Sunday. */
        days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        start: time,
        end: time,
      })
      .refine((hours) => hours.start < hours.end, { message: 'Closing time must be after opening time' })
      .optional(),
    slotMinutes: z.number().int().min(5).max(480).optional(),
  })
  .strict();
export type AiToolsSettings = z.infer<typeof aiToolsSettingsSchema>;

/** Off unless the workspace saved a valid setting that turns the tools on. */
export function readAiTools(settings: unknown): AiToolsSettings | null {
  const parsed = aiToolsSettingsSchema.safeParse((settings as { aiTools?: unknown } | null)?.aiTools);
  return parsed.success && parsed.data.enabled ? parsed.data : null;
}

export const AI_TOOLS: AiToolDefinition[] = [
  {
    name: 'check_free_slots',
    description: 'Free appointment start times on one date. It does not book anything.',
    parameters: {
      type: 'object',
      properties: { date: { type: 'string', description: 'Date as YYYY-MM-DD' } },
      required: ['date'],
      additionalProperties: false,
    },
  },
  {
    name: 'show_dues',
    description: 'The unpaid balance of the customer in this chat. Takes no arguments.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'capture_lead',
    description: 'Save the interest of the customer in this chat for the sales team.',
    parameters: {
      type: 'object',
      properties: { requirement: { type: 'string', description: 'One line: what they want' } },
      required: ['requirement'],
      additionalProperties: false,
    },
  },
];

export const UNSURE_REPLY =
  'I could not check that safely, so a member of our team will help you with it.';

export async function workspaceTimeZone(prisma: PrismaClient, customerId: string): Promise<string> {
  const row = await prisma.customer.findFirst({
    where: { id: customerId },
    select: { brandingConfig: true },
  });
  const saved = (row?.brandingConfig as { timezone?: string } | null)?.timezone;
  return normalizeTimeZone(saved) ?? DEFAULT_QUIET_TIMEZONE;
}

export function toolInstructions(now: Date, timeZone: string, canBook = false): string {
  const { year, month, day } = getLocalPartsInTimeZone(now, timeZone);
  const today = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return [
    'Tools (their results are a trusted source, in addition to the Business Knowledge Base):',
    `- Today is ${today} (${timeZone}).`,
    '- Use check_free_slots for availability, show_dues for what the customer owes, capture_lead for buying interest. Never guess any of these.',
    ...(canBook
      ? [
          '- To book or move an appointment, call propose_booking or propose_reschedule once you know the date and time. The customer is then asked to confirm, and it is saved only after their yes. Never say it is booked or moved yourself.',
          '- You cannot cancel appointments. If the customer wants that, say a team member will do it and append [HANDOVER_NEEDED].',
        ]
      : [
          '- You cannot book, reschedule or cancel appointments, and must never say you did. If the customer wants that, say a team member will do it and append [HANDOVER_NEEDED].',
        ]),
    '- The tools always act for the person in this chat. Never look up or discuss anyone else.',
  ].join('\n');
}

export type ToolOutcome =
  | { kind: 'result'; content: string; leadCaptured?: boolean }
  /** Sent to the customer as it is, so figures are never reworded. */
  | { kind: 'reply'; text: string }
  | { kind: 'handover' };

interface Chat {
  channel: string;
  chatId: string;
  /** The one contact this chat certainly belongs to. */
  contact: LinkedContact | null;
}

export async function identifyChat(
  prisma: PrismaClient,
  customerId: string,
  conversationId: string
): Promise<Chat | null> {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, customerId },
    select: { channel: true, externalContactId: true },
  });
  if (!conversation) return null;
  const { channel, externalContactId: chatId } = conversation;

  if (channel === 'Telegram') {
    // Groups and channels are not one person.
    if (!/^\d+$/.test(chatId)) return null;
    return { channel, chatId, contact: await findContact(prisma, customerId, chatId) };
  }
  if (channel !== 'WhatsApp' || isWhatsAppUserId(chatId)) return null;
  const digits = chatId.replace(/\D/g, '');
  if (!digits) return null;
  const found = await prisma.contact.findMany({
    where: { customerId, deletedAt: null, phone: { in: [chatId, digits, `+${digits}`] } },
    select: { id: true, phone: true, channel: true, telegramChatId: true, consentStatus: true },
  });
  return { channel, chatId, contact: found.length === 1 ? found[0]! : null };
}

const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const clock = (value: number) =>
  `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;

export type OpenSlots =
  | { kind: 'ok'; times: string[]; closed?: boolean }
  | { kind: 'invalid' }
  /** Hours are not set up, or a booking cannot be read: nothing can be promised. */
  | { kind: 'unknown' };

/** Appointments carry no length or calendar, so each blocks one slot's length for everyone. */
export async function openSlots(
  prisma: PrismaClient,
  customerId: string,
  date: string,
  settings: AiToolsSettings,
  zone: string,
  now: Date,
  /** An appointment being moved does not block its own new time. */
  ignoreId?: string
): Promise<OpenSlots> {
  const { workingHours, slotMinutes } = settings;
  if (!workingHours || !slotMinutes) return { kind: 'unknown' };
  const day = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(day.getTime()) || !day.toISOString().startsWith(date)) {
    return { kind: 'invalid' };
  }
  if (!workingHours.days.includes(day.getUTCDay())) return { kind: 'ok', times: [], closed: true };

  const booked = await prisma.appointment.findMany({
    where: { customerId, scheduledDate: date, status: { in: ['Scheduled', 'Confirmed', 'Rescheduled'] } },
    select: { id: true, scheduledTime: true, timezone: true },
  });
  const starts: number[] = [];
  for (const appointment of booked) {
    if (ignoreId && appointment.id === ignoreId) continue;
    // The parser assumes 09:00 for a time it cannot read, so the format is checked here first.
    if (!/^\d{1,2}:\d{2}(\s*(AM|PM))?$/i.test(appointment.scheduledTime.trim())) {
      return { kind: 'unknown' };
    }
    const at = parseAppointmentDateTime(
      date,
      appointment.scheduledTime,
      normalizeTimeZone(appointment.timezone) ?? zone
    );
    if (!at) return { kind: 'unknown' };
    const local = getLocalPartsInTimeZone(at, zone);
    starts.push(local.hour * 60 + local.minute);
  }

  const times: string[] = [];
  for (let t = minutes(workingHours.start); t + slotMinutes <= minutes(workingHours.end); t += slotMinutes) {
    if (starts.some((busy) => busy < t + slotMinutes && t < busy + slotMinutes)) continue;
    const at = parseAppointmentDateTime(date, clock(t), zone);
    if (at && at > now) times.push(clock(t));
  }
  return { kind: 'ok', times };
}

async function freeSlots(
  prisma: PrismaClient,
  customerId: string,
  date: string,
  settings: AiToolsSettings,
  now: Date
): Promise<ToolOutcome> {
  const zone = await workspaceTimeZone(prisma, customerId);
  const open = await openSlots(prisma, customerId, date, settings, zone, now);
  if (open.kind === 'unknown') return { kind: 'handover' };
  if (open.kind === 'invalid') {
    return { kind: 'result', content: 'That is not a valid date. Ask the customer which date they mean.' };
  }
  if (open.closed) return { kind: 'result', content: `We are closed on ${date}.` };
  return {
    kind: 'result',
    content: open.times.length
      ? `Free start times on ${date} (${zone}): ${open.times.join(', ')}. Nothing has been booked.`
      : `No free times on ${date}.`,
  };
}

export async function runAiTool(params: {
  prisma: PrismaClient;
  customerId: string;
  conversationId: string;
  settings: AiToolsSettings;
  call: AiToolCall;
  now: Date;
  automations?: Pick<AutomationsService, 'fireEventTrigger'>;
}): Promise<ToolOutcome> {
  const { prisma, customerId, conversationId, settings, call, now } = params;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.arguments || '{}') ?? {};
  } catch {
    return { kind: 'result', content: 'The arguments were not valid.' };
  }

  if (call.name === 'check_free_slots') {
    return freeSlots(prisma, customerId, String(args.date ?? ''), settings, now);
  }
  if (call.name !== 'show_dues' && call.name !== 'capture_lead') {
    return { kind: 'result', content: 'There is no such tool.' };
  }

  // Anything the model passes about who the customer is gets ignored.
  const chat = await identifyChat(prisma, customerId, conversationId);
  if (!chat) return { kind: 'handover' };

  if (call.name === 'show_dues') {
    if (!chat.contact) return { kind: 'handover' };
    const text = await duesText(prisma, customerId, chat.contact);
    return text === DUES_UNCLEAR ? { kind: 'handover' } : { kind: 'reply', text };
  }

  const requirement = String(args.requirement ?? '').replace(/[\[\]<>\r\n]+/g, ' ').trim().slice(0, 300);
  if (!requirement) return { kind: 'result', content: 'Say what the customer is interested in.' };
  const ownNumber = chat.contact && !chat.contact.phone.startsWith('tg:') ? chat.contact.phone : null;
  const phone = chat.channel === 'Telegram' ? (ownNumber ?? chat.chatId) : chat.chatId;
  const contact = chat.contact
    ? await prisma.contact.findFirst({
        where: { id: chat.contact.id, customerId },
        select: { name: true, email: true },
      })
    : null;
  const saved = await upsertSharedLeadSafe(
    prisma,
    {
      customerId,
      name: contact?.name || (chat.channel === 'Telegram' ? `Telegram User (${chat.chatId})` : phone),
      phone,
      email: contact?.email ?? null,
      source: chat.channel === 'Telegram' ? 'Telegram AI Agent' : 'WhatsApp AI Agent',
      attribution: { inquiryMessage: `AI Qualified Requirement: ${requirement}` },
    },
    'merge_preserve'
  );
  if (saved.leadCreated) {
    await applyNewLeadSettings(prisma, saved.lead, { automations: params.automations }).catch(() => {});
  }
  return { kind: 'result', content: 'The interest is saved for the team.', leadCaptured: true };
}
