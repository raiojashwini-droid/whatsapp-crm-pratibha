import crypto from 'node:crypto';
import type { PricingCategory, Prisma, PrismaClient } from '@prisma/client';
import { ACTIVE_ROLES, type ActiveRole } from '../../common/constants/roles';
import { BadRequestError, NotFoundError } from '../../common/errors/AppError';
import { buildPaginationMeta } from '../../common/utils/pagination';
import { buildSignatureHeaders } from '../../common/utils/requestSignature';
import type { WriteBack } from '../integrations/writeBack';
import {
  parsePublicUrl,
  safePublicRequest,
  UnsafeUrlError,
  type HostLookup,
  type PageTransport,
} from '../../common/utils/safePublicFetch';
import type { AppEnv } from '../../config/env';
import {
  isAllowedAuthHeader,
  maskWorkflowSecrets,
  protectWorkflowSecrets,
  revealSecret,
} from './workflowSecrets';
import {
  BUILTIN_DATE_FIELDS,
  CONFIRMATION_WINDOW_MS,
  enabledSteps,
  isBirthdayOn,
  LAST_SEND_HOUR,
  occursOn,
  ONE_OFF_FIELDS,
  subjectOf,
  recipeOf,
  recipeSchema,
  reminderDeadline,
  type BuiltinDateField,
  retryGapMs,
  timingSignature,
  type Recipe,
  type RecipeStep,
} from './recipes';
import { importCutoff, type ImportRecordType } from './importMarks';
import {
  checkInvoice,
  checkPlan,
  DAY_MS,
  dayOf,
  withContact,
  type RecordCheck,
} from './moneyRecipes';
import { getPrismaClient } from '../../config/database';
import { DEFAULT_QUIET_HOURS, DEFAULT_QUIET_TIMEZONE } from '../../common/utils/quietDefaults';
import { enqueueAutomationJob, type AutomationRunJobData } from '../../queues';
import { normalizePhoneE164 } from '../ingest/ingest.service';
import type { WhatsAppDispatchService } from '../whatsapp/whatsappDispatch.service';
import {
  workflowGraphSchema,
  type CreateAutomationDto,
  type ExecuteWorkflowDto,
  type ListAutomationsQuery,
  type TestAutomationDto,
  type UpdateAutomationDto,
  type WorkflowGraph,
  type WorkflowNode,
} from './automations.dto';
import {
  buildTemplateSendComponents,
  getBodyPlaceholderKeys,
  type SendableTemplate,
  type TemplateSendResult,
  type TemplateValueMapping,
} from '../templates/templateSend';
import type { TelegramDispatchService } from '../campaigns/telegramDispatch.service';

export interface AutomationActorContext {
  userId: string;
  role: ActiveRole;
  tenantCustomerId: string | null;
}

export const SUPPORTED_AUTOMATION_EVENTS = [
  'appointment.booked',
  'appointment.reminder',
  'appointment.day_reminder',
  'appointment.rescheduled',
  'appointment.cancelled',
  'payment.due',
  'payment.received',
  'birthday',
  'lead.created',
  'external.event',
] as const;

export type AutomationEventType = (typeof SUPPORTED_AUTOMATION_EVENTS)[number] | string;

export interface FireEventTriggerInput {
  customerId: string;
  eventType: AutomationEventType;
  recipientName: string;
  recipientPhone: string;
  duplicateKey?: string;
  variables?: Record<string, string>;
  appointmentId?: string;
  invoiceId?: string;
  contactId?: string;
}

export interface AppointmentReminderTarget {
  id: string;
  customerId: string;
  contactId?: string | null;
  customerName: string;
  phone: string;
  appointmentType: string;
  counselorName?: string | null;
  scheduledDate: string;
  scheduledTime: string;
  timezone?: string | null;
  status: string;
}

const LEGACY_TYPE_ALIASES: Record<string, string[]> = {
  'appointment.booked': ['appointment_booked', 'appointment_confirmation'],
  'appointment.reminder': ['appointment_reminder'],
  'appointment.day_reminder': ['appointment_day_reminder', 'appointment_reminder'],
  'appointment.rescheduled': ['appointment_reschedule', 'appointment_rescheduled'],
  'appointment.cancelled': ['appointment_cancelled', 'appointment_cancel'],
  'payment.due': ['payment_reminder', 'payment_due'],
  'payment.received': ['payment_received'],
  birthday: ['birthday'],
  festival: ['festival'],
  'lead.created': ['lead_welcome', 'new_lead', 'custom'],
  'external.event': ['external_event', 'custom'],
};

const URGENT_TRANSACTIONAL_EVENTS = new Set([
  'appointment.booked',
  'appointment.rescheduled',
  'appointment.cancelled',
  'payment.received',
]);

const FOLLOW_UP_EVENT_TYPES = new Set([
  'lead.created',
  'lead.followup',
  'lead_followup',
  'follow_up',
  'followup',
]);

const TIMEZONE_DISPLAY_ALIASES: Record<string, string> = {
  'GMT+5:30 (IST - India)': 'Asia/Kolkata',
  'GMT+0:00 (UTC / London)': 'UTC',
  'GMT+4:00 (GST - Dubai)': 'Asia/Dubai',
  'GMT-5:00 (EST - New York)': 'America/New_York',
  'GMT+8:00 (SGT / HKT)': 'Asia/Singapore',
  'GMT+1:00 (CET - Berlin/Paris)': 'Europe/Berlin',
};

export function normalizeTimeZone(tz: string | null | undefined): string | null {
  if (!tz || typeof tz !== 'string') return null;
  const trimmed = tz.trim();
  if (!trimmed) return null;
  const mapped = TIMEZONE_DISPLAY_ALIASES[trimmed] ?? trimmed;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: mapped });
    return mapped;
  } catch {
    return null;
  }
}

export function isValidTimeZone(tz: string | null | undefined): tz is string {
  return normalizeTimeZone(tz) !== null;
}

export function getLocalPartsInTimeZone(
  date: Date,
  timeZone: string = 'UTC'
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const tz = normalizeTimeZone(timeZone) ?? 'UTC';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  const hour = map.hour ?? 0;
  return {
    year: map.year ?? date.getUTCFullYear(),
    month: map.month ?? date.getUTCMonth() + 1,
    day: map.day ?? date.getUTCDate(),
    hour: hour === 24 ? 0 : hour,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

export function zonedLocalToUtc(params: {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second?: number;
  timeZone?: string;
}): Date {
  const tz = isValidTimeZone(params.timeZone) ? params.timeZone.trim() : 'UTC';
  const second = params.second ?? 0;
  const targetMs = Date.UTC(params.year, params.month - 1, params.day, params.hour, params.minute, second, 0);
  if (tz === 'UTC') {
    return new Date(targetMs);
  }
  // Iterative offset resolution handles DST transitions cleanly
  let guessMs = targetMs;
  for (let i = 0; i < 3; i += 1) {
    const local = getLocalPartsInTimeZone(new Date(guessMs), tz);
    const localAsUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
      0
    );
    const diffMs = targetMs - localAsUtc;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }
  return new Date(guessMs);
}

export function parseAppointmentDateTime(
  scheduledDate: string,
  scheduledTime: string,
  timeZone: string = 'UTC'
): Date | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(scheduledDate.trim());
  if (!dateMatch) {
    const parsed = new Date(`${scheduledDate} ${scheduledTime}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);

  let hours = 9;
  let minutes = 0;
  const timeMatch = /^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i.exec(scheduledTime.trim());
  if (timeMatch) {
    hours = Number(timeMatch[1]);
    minutes = Number(timeMatch[2]);
    const meridiem = timeMatch[3]?.toUpperCase();
    if (meridiem === 'PM' && hours < 12) hours += 12;
    if (meridiem === 'AM' && hours === 12) hours = 0;
  }

  const dt = zonedLocalToUtc({
    year,
    month,
    day,
    hour: hours,
    minute: minutes,
    second: 0,
    timeZone,
  });
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function normalizePhoneVariants(phone: string): string[] {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  const variants = new Set<string>();
  if (trimmed) variants.add(trimmed);
  if (digits) {
    variants.add(digits);
    variants.add(`+${digits}`);
  }
  return Array.from(variants);
}

export { DEFAULT_QUIET_HOURS, DEFAULT_QUIET_TIMEZONE };
/** A deferred job claimed longer ago than this is treated as abandoned (worker crash). */
const STALE_PROCESSING_JOB_MS = 10 * 60 * 1000;

/** Rule setting wins, then the workspace setting, then the 9 PM - 9 AM default. */
export function resolveQuietHours(
  ruleQuietHours: unknown,
  brandingConfig: unknown
): { quietHours: unknown; workspaceTimezone: string | null } {
  const config = (brandingConfig && typeof brandingConfig === 'object' ? brandingConfig : {}) as {
    timezone?: string;
    quietHours?: unknown;
  };
  const isSet = (value: unknown): boolean =>
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { enabled?: unknown }).enabled === 'boolean';
  return {
    quietHours: isSet(ruleQuietHours)
      ? ruleQuietHours
      : isSet(config.quietHours)
      ? config.quietHours
      : DEFAULT_QUIET_HOURS,
    workspaceTimezone: isValidTimeZone(config.timezone) ? config.timezone.trim() : null,
  };
}

export function isWithinQuietHours(
  quietHours: unknown,
  now: Date = new Date(),
  fallbackTimeZone: string = 'UTC'
): boolean {
  if (!quietHours || typeof quietHours !== 'object') return false;
  const qh = quietHours as {
    enabled?: boolean;
    startHour?: number;
    endHour?: number;
    timezone?: string;
  };
  if (!qh.enabled) return false;
  const start = typeof qh.startHour === 'number' ? qh.startHour : 21;
  const end = typeof qh.endHour === 'number' ? qh.endHour : 9;
  const tz = isValidTimeZone(qh.timezone) ? qh.timezone.trim() : fallbackTimeZone;
  const hour = getLocalPartsInTimeZone(now, tz).hour;

  if (start === end) return false;
  if (start > end) {
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

export function computeNextQuietHoursEndUtc(
  quietHours: unknown,
  now: Date = new Date(),
  fallbackTimeZone: string = 'UTC'
): Date {
  const qh =
    quietHours && typeof quietHours === 'object'
      ? (quietHours as { startHour?: number; endHour?: number; timezone?: string })
      : {};
  const start = typeof qh.startHour === 'number' ? qh.startHour : 21;
  const end = typeof qh.endHour === 'number' ? qh.endHour : 9;
  const tz = isValidTimeZone(qh.timezone) ? qh.timezone.trim() : fallbackTimeZone;
  const local = getLocalPartsInTimeZone(now, tz);

  let addDays = 0;
  if (start > end) {
    if (local.hour >= start) {
      addDays = 1;
    }
  } else if (local.hour >= end) {
    addDays = 1;
  }

  const targetDateUtc = new Date(Date.UTC(local.year, local.month - 1, local.day + addDays));
  return zonedLocalToUtc({
    year: targetDateUtc.getUTCFullYear(),
    month: targetDateUtc.getUTCMonth() + 1,
    day: targetDateUtc.getUTCDate(),
    hour: end,
    minute: 0,
    second: 0,
    timeZone: tz,
  });
}

function renderTemplateText(body: string, variables: Record<string, string>): string {
  let rendered = body;
  const values = Object.values(variables);
  values.forEach((val, idx) => {
    rendered = rendered.replace(new RegExp(`\\{\\{${idx + 1}\\}\\}`, 'g'), val);
  });
  for (const [k, v] of Object.entries(variables)) {
    rendered = rendered.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'gi'), v);
  }
  return rendered;
}

const APPOINTMENT_REMINDER_EVENTS = new Set(['appointment.reminder', 'appointment.day_reminder']);
/** A pulled-forward reminder goes this long before quiet hours, so the 60s poller has time. */
const PRE_QUIET_MARGIN_MS = 10 * 60 * 1000;
const REMINDER_LOOKAHEAD_MS = 48 * 60 * 60 * 1000;

/** Start of the quiet window that contains `at`. */
export function computeQuietHoursStartUtc(
  quietHours: unknown,
  at: Date,
  timeZone: string
): Date {
  const qh = (quietHours ?? {}) as { startHour?: number; endHour?: number; timezone?: string };
  const start = typeof qh.startHour === 'number' ? qh.startHour : 21;
  const end = typeof qh.endHour === 'number' ? qh.endHour : 9;
  const tz = isValidTimeZone(qh.timezone) ? qh.timezone.trim() : timeZone;
  const windowEnd = getLocalPartsInTimeZone(
    computeNextQuietHoursEndUtc(quietHours, at, timeZone),
    tz
  );
  const day = new Date(
    Date.UTC(windowEnd.year, windowEnd.month - 1, windowEnd.day - (start > end ? 1 : 0))
  );
  return zonedLocalToUtc({
    year: day.getUTCFullYear(),
    month: day.getUTCMonth() + 1,
    day: day.getUTCDate(),
    hour: start,
    minute: 0,
    second: 0,
    timeZone: tz,
  });
}

/**
 * Decides when an appointment reminder may go out so that it never lands after the appointment:
 * on time, pulled forward to just before quiet hours, or not at all.
 */
export function planReminder(params: {
  sendAt: Date;
  now: Date;
  appointmentAt: Date;
  quietHours: unknown;
  timeZone: string;
}): { sendAt: Date } | { skipReason: string } {
  const { sendAt, now, appointmentAt, quietHours, timeZone } = params;
  const effective = sendAt > now ? sendAt : now;
  if (effective >= appointmentAt) {
    return { skipReason: 'Skipped: appointment time has already passed' };
  }
  if (!isWithinQuietHours(quietHours, effective, timeZone)) return { sendAt };
  const windowEnd = computeNextQuietHoursEndUtc(quietHours, effective, timeZone);
  if (windowEnd.getTime() + PRE_QUIET_MARGIN_MS < appointmentAt.getTime()) return { sendAt };

  const windowStart = computeQuietHoursStartUtc(quietHours, effective, timeZone);
  if (now >= windowStart) {
    return { skipReason: 'Skipped: quiet hours would delay this reminder past the appointment' };
  }
  return { sendAt: new Date(Math.max(windowStart.getTime() - PRE_QUIET_MARGIN_MS, now.getTime())) };
}

/** Limits for sends that the minute poller would otherwise repeat. */
const MAX_SEND_ATTEMPTS = 3;
const SEND_RETRY_GAP_MS = 60 * 60 * 1000;
/** Left on an attempt whose outcome was never recorded; it is not retried, so it cannot send twice. */
const SEND_STARTED = 'Send started, result not recorded';
/** Ends the logged reason of a permanent failure, which the minute poller must not send again. */
const NOT_RETRIED = ' (not retried)';
const loggedFailure = (reason: string, permanent: boolean): string =>
  permanent ? reason.slice(0, 255 - NOT_RETRIED.length) + NOT_RETRIED : reason.slice(0, 255);
const TELEGRAM_UNCONFIRMED = 'Telegram delivery not confirmed; not retried';

const isTelegramRule = (rule: { conditions?: unknown }) =>
  (rule.conditions as { channel?: unknown } | null | undefined)?.channel === 'Telegram';

/** A template of a money reminder may only use these; "custom" is fixed text. */
const DATED_VARIABLES: Partial<Record<Recipe['kind'], string[]>> = {
  fee: ['name', 'amount', 'dueDate', 'invoiceNumber', 'paymentLink', 'custom'],
  renewal: ['name', 'planName', 'expiryDate', 'custom'],
  custom: ['name', 'date', 'fieldName', 'custom'],
};

/** Placeholders a recipe's Telegram message may use. */
const TELEGRAM_VARIABLES: Record<Recipe['kind'], string[]> = {
  birthday: ['name'],
  appointment: ['name', 'appointmentType', 'date', 'time', 'counselorName'],
  fee: ['name', 'amount', 'dueDate', 'invoiceNumber', 'paymentLink'],
  renewal: ['name', 'planName', 'expiryDate'],
  custom: ['name', 'date', 'fieldName'],
};

/** Contacts that could have a Telegram chat: linked, or created by the bot. */
const TELEGRAM_CONTACTS: Prisma.ContactWhereInput = {
  OR: [{ telegramChatId: { not: null } }, { channel: 'Telegram' }],
};

type CustomRecipe = Extract<Recipe, { kind: 'custom' }>;

/** Which record a custom reminder is about, for the client-pull cutoff. */
function importMarkOf(
  field: { source: string; key: string },
  record: { id: string; contactId?: string | null }
): Candidate['mark'] {
  if (field.source !== 'own') {
    if (field.key === 'invoice_due') return { type: 'invoice', id: record.id, dated: true };
    if (field.key === 'appointment_date') return { type: 'appointment', id: record.id, dated: true };
    if (field.key === 'plan_expiry') return { type: 'membership', id: record.id, dated: true };
    if (field.key === 'plan_start') return { type: 'membership', id: record.id, dated: false };
  }
  // Birthdays, "customer since" and own dates belong to the contact and return every year.
  return { type: 'contact', id: record.contactId ?? record.id, dated: false };
}

interface Candidate {
  id: string;
  date: Date;
  /** The record a client pull may have marked; `dated` when its date passing makes it past due. */
  mark: { type: ImportRecordType; id: string; dated: boolean };
  step: RecipeStep;
  check: () => Promise<RecordCheck>;
}

interface DateRecord {
  id: string;
  date: Date | null;
  contactId: string | null;
  /** Set when the record holds its own number, which must match the contact's. */
  phone?: string;
  /** Appointment time of day, so a same-day reminder is never late. */
  time?: string;
  problem?: string;
}

interface RecipeContext {
  rule: { id: string; customerId: string };
  now: Date;
  quietHours: unknown;
  timeZone: string;
  /** Nothing that was due before this is sent. */
  since: Date;
}

async function forEachPage<T extends { id: string }>(
  load: (cursor: { take: number; cursor?: { id: string }; skip?: number }) => Promise<T[]>,
  handle: (row: T) => Promise<void>
): Promise<void> {
  const take = 250;
  let last: string | undefined;
  for (;;) {
    const rows = await load({ take, ...(last ? { cursor: { id: last }, skip: 1 } : {}) });
    for (const row of rows) await handle(row);
    const next = rows[rows.length - 1]?.id;
    if (rows.length < take || !next || next === last) return;
    last = next;
  }
}

export class AutomationsService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly whatsappDispatch?: WhatsAppDispatchService,
    private readonly options: {
      env?: AppEnv;
      transport?: PageTransport;
      telegram?: Pick<TelegramDispatchService, 'sendAutomationMessage'>;
      lookup?: HostLookup;
      writeBack?: Pick<WriteBack, 'link'>;
    } = {}
  ) {}

  private resolveCustomerId(
    dtoCustomerId: string | undefined,
    actor: AutomationActorContext
  ): string {
    const customerId =
      actor.role === ACTIVE_ROLES.SUPER_ADMIN
        ? (dtoCustomerId ?? actor.tenantCustomerId)
        : actor.tenantCustomerId;
    if (!customerId) {
      throw new BadRequestError('customerId is required');
    }
    return customerId;
  }

  async list(query: ListAutomationsQuery, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const where: Prisma.AutomationWhereInput = {
      deletedAt: null,
      ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { type: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      prisma.automation.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.automation.count({ where }),
    ]);

    return {
      items: items.map(maskWorkflowSecrets),
      meta: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async listExecutions(actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    return prisma.automationExecution.findMany({
      where: {
        ...(actor.tenantCustomerId ? { customerId: actor.tenantCustomerId } : {}),
      },
      include: {
        automation: { select: { id: true, name: true, type: true } },
      },
      orderBy: { executedAt: 'desc' },
      take: 100,
    });
  }

  async create(dto: CreateAutomationDto, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const customerId = this.resolveCustomerId(dto.customerId, actor);

    if (
      dto.templateId &&
      typeof (prisma as unknown as { whatsAppTemplate?: { findFirst?: unknown } }).whatsAppTemplate
        ?.findFirst === 'function'
    ) {
      const scopedTemplate = await prisma.whatsAppTemplate.findFirst({
        where: { id: dto.templateId, customerId, deletedAt: null },
        select: { id: true },
      });
      if (!scopedTemplate) {
        throw new BadRequestError('WhatsApp template not found in this workspace');
      }
    }

    if (dto.conditions && typeof dto.conditions === 'object' && 'workflowGraph' in dto.conditions) {
      workflowGraphSchema.parse((dto.conditions as { workflowGraph: unknown }).workflowGraph);
    }

    this.assertChannel(dto.conditions);
    let conditions: unknown = protectWorkflowSecrets(dto.conditions, null, this.options.env);
    let status = dto.status;
    let type = dto.type;
    let templateId = dto.templateId ?? null;
    if ((dto.conditions as { recipe?: unknown } | null | undefined)?.recipe) {
      const recipe = this.parseRecipe((dto.conditions as { recipe: unknown }).recipe);
      delete recipe.effectiveFrom;
      conditions = { recipe };
      status = 'Draft';
      type = `recipe_${recipe.kind}`;
      templateId = null;
    }

    const created = await prisma.automation.create({
      data: {
        customerId,
        templateId,
        name: dto.name,
        description: dto.description ?? null,
        type,
        triggerType: dto.triggerType,
        quietHours: dto.quietHours ? (dto.quietHours as Prisma.InputJsonValue) : undefined,
        conditions: conditions ? (conditions as Prisma.InputJsonValue) : undefined,
        audienceConfig: dto.audienceConfig
          ? (dto.audienceConfig as Prisma.InputJsonValue)
          : undefined,
        variableMappings: dto.variableMappings
          ? (dto.variableMappings as Prisma.InputJsonValue)
          : undefined,
        schedule: dto.schedule ? (dto.schedule as Prisma.InputJsonValue) : undefined,
        status,
      },
    });
    return maskWorkflowSecrets(created);
  }

  private async findScopedAutomation(id: string, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const item = await prisma.automation.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(actor.role !== ACTIVE_ROLES.SUPER_ADMIN && actor.tenantCustomerId
          ? { customerId: actor.tenantCustomerId }
          : {}),
      },
    });
    if (!item) {
      throw new NotFoundError('Automation not found');
    }
    return item;
  }

  async update(id: string, dto: UpdateAutomationDto, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const existing = await this.findScopedAutomation(id, actor);

    if (
      dto.templateId &&
      typeof (prisma as unknown as { whatsAppTemplate?: { findFirst?: unknown } }).whatsAppTemplate
        ?.findFirst === 'function'
    ) {
      const scopedTemplate = await prisma.whatsAppTemplate.findFirst({
        where: { id: dto.templateId, customerId: existing.customerId, deletedAt: null },
        select: { id: true },
      });
      if (!scopedTemplate) {
        throw new BadRequestError('WhatsApp template not found in this workspace');
      }
    }

    if (dto.conditions && typeof dto.conditions === 'object' && 'workflowGraph' in dto.conditions) {
      workflowGraphSchema.parse((dto.conditions as { workflowGraph: unknown }).workflowGraph);
    }

    this.assertChannel(dto.conditions);
    let conditions: unknown = protectWorkflowSecrets(
      dto.conditions,
      existing.conditions,
      this.options.env
    );
    const recipeConditions = await this.prepareRecipeUpdate(existing, dto);
    if (recipeConditions) conditions = recipeConditions;

    const updated = await prisma.automation.update({
      where: { id },
      data: {
        ...(dto.templateId !== undefined ? { templateId: dto.templateId } : {}),
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.type !== undefined && !recipeConditions ? { type: dto.type } : {}),
        ...(dto.triggerType !== undefined ? { triggerType: dto.triggerType } : {}),
        ...(dto.quietHours !== undefined
          ? { quietHours: dto.quietHours as Prisma.InputJsonValue }
          : {}),
        ...(dto.conditions !== undefined || recipeConditions
          ? { conditions: conditions as Prisma.InputJsonValue }
          : {}),
        ...(dto.audienceConfig !== undefined
          ? { audienceConfig: dto.audienceConfig as Prisma.InputJsonValue }
          : {}),
        ...(dto.variableMappings !== undefined
          ? { variableMappings: dto.variableMappings as Prisma.InputJsonValue }
          : {}),
        ...(dto.schedule !== undefined
          ? { schedule: dto.schedule as Prisma.InputJsonValue }
          : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        // The reason for a template pause goes once the user switches the rule on again.
        ...(dto.status === 'Active' && (existing.stats as Prisma.JsonObject | null)?.pauseReason
          ? { stats: { ...(existing.stats as Prisma.JsonObject), pauseReason: null } }
          : {}),
      },
    });
    return maskWorkflowSecrets(updated);
  }

  async softDelete(id: string, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    await this.findScopedAutomation(id, actor);
    await prisma.automation.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  private interpolateTemplate(text: string, vars: Record<string, string>): string {
    return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => vars[key] ?? '');
  }

  private evaluateFilterNode(node: WorkflowNode, vars: Record<string, string>): boolean {
    const cfg = node.config || {};
    const field = String(cfg.field || 'phone');
    const operator = String(cfg.operator || 'exists');
    const expected = String(cfg.value || '');
    const actual = vars[field] ?? '';

    if (operator === 'equals') return actual.toLowerCase() === expected.toLowerCase();
    if (operator === 'not_equals') return actual.toLowerCase() !== expected.toLowerCase();
    if (operator === 'contains') return actual.toLowerCase().includes(expected.toLowerCase());
    return actual.trim().length > 0;
  }

  private evaluateBranchNode(
    node: WorkflowNode,
    replyText: string,
    buttonPayload: string
  ): boolean {
    const cfg = node.config || {};
    const rawKeywords = Array.isArray(cfg.keywords)
      ? cfg.keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean)
      : String(cfg.keywords || '')
          .split(',')
          .map((k) => k.trim().toLowerCase())
          .filter(Boolean);
    const candidate = (buttonPayload || replyText || '').trim().toLowerCase();
    if (!candidate || rawKeywords.length === 0) return false;
    return rawKeywords.some((kw) => candidate === kw || candidate.includes(kw));
  }

  /**
   * Runs an HTTP or webhook step. The returned detail is stored and shown to users, so it holds
   * only the method, host and status: never the path, query, headers, body or a raw error.
   */
  private async runHttpNode(params: {
    node: WorkflowNode;
    vars: Record<string, string>;
    automationId: string;
    recipientName: string;
    phone: string;
    isTest: boolean;
  }): Promise<{ ok: boolean; detail: string }> {
    const { node, vars } = params;
    const config = node.config || {};
    const restricted = { ok: false, detail: 'Invalid or restricted HTTP/Webhook URL' };

    let url: URL;
    try {
      url = parsePublicUrl(String(config.url || ''));
    } catch {
      return restricted;
    }
    const method =
      node.type === 'webhook' ? 'POST' : String(config.method || 'POST').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      return { ok: false, detail: 'Unsupported HTTP method' };
    }
    const target = `${method} ${url.host}`;

    if (params.isTest) {
      return { ok: true, detail: `Test: ${target} not called` };
    }

    const bodyRaw = this.interpolateTemplate(
      String(
        config.bodyTemplate ||
          JSON.stringify({
            automationId: params.automationId,
            name: params.recipientName,
            phone: params.phone,
          })
      ),
      vars
    );
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };

    let secret = '';
    let authValue = '';
    try {
      if (node.type === 'webhook' && typeof config.secret === 'string' && config.secret) {
        secret = revealSecret(config.secret, this.options.env);
      }
      if (typeof config.authHeaderValue === 'string' && config.authHeaderValue) {
        authValue = revealSecret(config.authHeaderValue, this.options.env);
      }
    } catch {
      return { ok: false, detail: `Stored secret could not be read; save it again (${target})` };
    }

    const authName = String(config.authHeaderName || '').trim();
    if (authName && authValue) {
      if (!isAllowedAuthHeader(authName, authValue)) {
        return { ok: false, detail: `Invalid auth header (${target})` };
      }
      headers[authName] = authValue;
    }

    if (secret) {
      // INT-2: timestamped HMAC-SHA256 over `${timestamp}.${body}`.
      const signed = buildSignatureHeaders(secret, bodyRaw);
      headers['X-WCRM-Timestamp'] = signed.timestamp;
      if (config.signatureVersion === 'v1') {
        headers['X-WCRM-Signature'] = signed.signature; // sha256=<hex>
      } else {
        // Legacy receivers keep working: bare hex of the body in X-WCRM-Signature.
        // New receivers verify the additive X-WCRM-Signature-V1 header instead.
        headers['X-WCRM-Signature'] = crypto.createHmac('sha256', secret).update(bodyRaw).digest('hex');
        headers['X-WCRM-Signature-V1'] = signed.signature;
      }
    }

    try {
      const { status } = await safePublicRequest(url.toString(), {
        method,
        headers,
        body: method === 'GET' ? undefined : bodyRaw,
        timeoutMs: 8000,
        transport: this.options.transport,
        lookup: this.options.lookup,
      });
      if (status >= 300 && status < 400) {
        return { ok: false, detail: `Unsafe HTTP redirect (${status}) blocked: ${target}` };
      }
      return { ok: status >= 200 && status < 300, detail: `${target} -> ${status}` };
    } catch (err) {
      if (err instanceof UnsafeUrlError) return restricted;
      return { ok: false, detail: `${target} failed: no response` };
    }
  }

  async executeWorkflowGraph(params: {
    automation: {
      id: string;
      customerId: string;
      name: string;
      templateId: string | null;
      conditions: unknown;
      variableMappings?: unknown;
    };
    graph: WorkflowGraph;
    recipientName: string;
    recipientPhone: string;
    replyText?: string;
    buttonPayload?: string;
    variables?: Record<string, string>;
    sequenceStartedAt?: string;
    startNodeId?: string;
    isTest: boolean;
  }) {
    const prisma = this.getPrisma();
    const normalizedPhone = normalizePhoneE164(params.recipientPhone) || params.recipientPhone;
    const vars: Record<string, string> = {
      name: params.recipientName,
      phone: normalizedPhone,
      replyText: params.replyText ?? '',
      buttonPayload: params.buttonPayload ?? '',
      ...(params.variables ?? {}),
    };

    const nodeMap = new Map(params.graph.nodes.map((n) => [n.id, n]));
    let current: WorkflowNode | undefined = params.startNodeId
      ? nodeMap.get(params.startNodeId)
      : params.graph.nodes.find((n) => n.type === 'trigger');
    const stepResults: Array<{
      nodeId: string;
      type: string;
      label: string;
      status: 'completed' | 'scheduled' | 'skipped' | 'failed';
      detail: string;
    }> = [];

    let steps = 0;
    let overallStatus: 'Success' | 'Failed' = 'Success';
    let failureReason: string | null = null;

    while (current && steps < 30) {
      steps += 1;
      let nextCondition: 'default' | 'true' | 'false' | 'matched' | 'fallback' = 'default';

      if (current.type === 'trigger') {
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: `Triggered for ${params.recipientName} (${normalizedPhone})`,
        });
      } else if (current.type === 'filter') {
        const passed = this.evaluateFilterNode(current, vars);
        nextCondition = passed ? 'true' : 'false';
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: `Condition evaluated to ${passed}`,
        });
      } else if (current.type === 'branch') {
        const matched = this.evaluateBranchNode(
          current,
          vars.replyText ?? '',
          vars.buttonPayload ?? ''
        );
        nextCondition = matched ? 'matched' : 'fallback';
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: matched ? 'Reply/button branch matched' : 'Routed to fallback branch',
        });
      } else if (current.type === 'delay') {
        const delayMinutes = Number(current.config?.delayMinutes ?? 0);
        const nextEdge =
          params.graph.edges.find(
            (e) => e.source === current!.id && e.condition === 'default'
          ) ?? params.graph.edges.find((e) => e.source === current!.id);

        if (!params.isTest && delayMinutes > 0 && nextEdge) {
          await enqueueAutomationJob(
            {
              customerId: params.automation.customerId,
              automationId: params.automation.id,
              recipientPhone: normalizedPhone,
              recipientName: params.recipientName,
              workflowResumeNodeId: nextEdge.target,
              sequenceStartedAt: params.sequenceStartedAt ?? new Date().toISOString(),
              replyText: params.replyText,
              buttonPayload: params.buttonPayload,
              variables: params.variables,
              isTest: false,
            },
            { delayMs: Math.round(delayMinutes * 60_000) }
          );
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'scheduled',
            detail: `Delayed ${delayMinutes} min; queued async resumption at ${nextEdge.target}`,
          });
          break;
        }

        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: 'completed',
          detail: `Delay step (${delayMinutes} min)`,
        });
      } else if (current.type === 'action') {
        const messageText = this.interpolateTemplate(
          String(current.config?.message || `Hello ${params.recipientName}`),
          vars
        );
        if (params.isTest) {
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'completed',
            detail: `Test WhatsApp action prepared: "${messageText.slice(0, 80)}"`,
          });
        } else {
          const consent = await this.checkRecipientConsent(prisma, {
            customerId: params.automation.customerId,
            recipientPhone: normalizedPhone,
          });
          if (!consent.allowed) {
            overallStatus = 'Failed';
            failureReason = consent.reason || 'Consent check blocked action';
            stepResults.push({
              nodeId: current.id,
              type: current.type,
              label: current.label,
              status: 'failed',
              detail: failureReason,
            });
            break;
          }
          if (this.whatsappDispatch) {
            const templateId =
              typeof current.config?.templateId === 'string' && current.config.templateId
                ? current.config.templateId
                : params.automation.templateId;
            const template = templateId
              ? await prisma.whatsAppTemplate.findFirst({
                  where: { id: templateId, customerId: params.automation.customerId, deletedAt: null },
                })
              : null;

            const variableMappings =
              current.config?.variableMappings ?? params.automation.variableMappings;
            const templateVars: Record<string, string> = {
              name: params.recipientName,
              phone: normalizedPhone,
              ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v ?? '')])),
            };
            const bodyParameters = template
              ? this.resolveTemplateParameters({
                  variableMappings,
                  templateBody: template.body,
                  vars: templateVars,
                })
              : [];
            const built: TemplateSendResult = template
              ? this.buildTemplateComponents({
                  template,
                  bodyParameters,
                  variableMappings,
                  vars: templateVars,
                })
              : { ok: true, components: undefined };

            const dispatchRes = !built.ok ? built : await this.whatsappDispatch.sendDirectMessage({
              customerId: params.automation.customerId,
              phone: normalizedPhone,
              contactName: params.recipientName,
              type: template ? 'template' : 'text',
              body: template
                ? renderTemplateText(
                    template.body,
                    Object.fromEntries(bodyParameters.map((v, i) => [String(i + 1), v]))
                  )
                : messageText,
              templateName: template?.name,
              templateLanguage: template?.language,
              templateComponents: built.components,
              pricingCategory: template?.category ?? 'Utility',
              note: `Workflow: ${params.automation.name}`,
            });
            if (!dispatchRes.ok) {
              overallStatus = 'Failed';
              failureReason = dispatchRes.errorReason || 'WhatsApp dispatch failed';
              stepResults.push({
                nodeId: current.id,
                type: current.type,
                label: current.label,
                status: 'failed',
                detail: failureReason,
              });
              break;
            }
          }
          stepResults.push({
            nodeId: current.id,
            type: current.type,
            label: current.label,
            status: 'completed',
            detail: `WhatsApp message dispatched to ${normalizedPhone}`,
          });
        }
      } else if (current.type === 'http' || current.type === 'webhook') {
        const outcome = await this.runHttpNode({
          node: current,
          vars,
          automationId: params.automation.id,
          recipientName: params.recipientName,
          phone: normalizedPhone,
          isTest: params.isTest,
        });
        stepResults.push({
          nodeId: current.id,
          type: current.type,
          label: current.label,
          status: outcome.ok ? 'completed' : 'failed',
          detail: outcome.detail,
        });
        if (!outcome.ok) {
          overallStatus = 'Failed';
          failureReason = outcome.detail;
          break;
        }
      }

      const nextEdge =
        params.graph.edges.find(
          (e) => e.source === current!.id && e.condition === nextCondition
        ) ??
        params.graph.edges.find(
          (e) => e.source === current!.id && e.condition === 'default'
        );
      current = nextEdge ? nodeMap.get(nextEdge.target) : undefined;
    }

    const execRecord = await prisma.automationExecution.create({
      data: {
        customerId: params.automation.customerId,
        automationId: params.automation.id,
        recipientName: params.recipientName,
        recipientPhone: normalizedPhone,
        status: overallStatus,
        reason: failureReason ?? `Workflow executed (${stepResults.length} step(s))`,
        isTest: params.isTest,
      },
    });

    return {
      ...execRecord,
      stepResults,
    };
  }

  async executeWorkflow(id: string, dto: ExecuteWorkflowDto, actor: AutomationActorContext) {
    const automation = await this.findScopedAutomation(id, actor);
    const rawGraph =
      automation.conditions &&
      typeof automation.conditions === 'object' &&
      'workflowGraph' in automation.conditions
        ? (automation.conditions as { workflowGraph: unknown }).workflowGraph
        : null;

    if (!rawGraph) {
      throw new BadRequestError('This automation does not contain a visual workflowGraph');
    }

    const graph = workflowGraphSchema.parse(rawGraph);
    return this.executeWorkflowGraph({
      automation,
      graph,
      recipientName: dto.recipientName,
      recipientPhone: dto.recipientPhone,
      replyText: dto.replyText,
      buttonPayload: dto.buttonPayload,
      variables: dto.variables,
      isTest: dto.isTest,
    });
  }

  async testRun(id: string, dto: TestAutomationDto, actor: AutomationActorContext) {
    const prisma = this.getPrisma();
    const automation = await this.findScopedAutomation(id, actor);

    const rawGraph =
      automation.conditions &&
      typeof automation.conditions === 'object' &&
      'workflowGraph' in automation.conditions
        ? (automation.conditions as { workflowGraph: unknown }).workflowGraph
        : null;

    if (rawGraph) {
      const graph = workflowGraphSchema.parse(rawGraph);
      return this.executeWorkflowGraph({
        automation,
        graph,
        recipientName: dto.recipientName,
        recipientPhone: dto.recipientPhone,
        replyText: dto.replyText,
        buttonPayload: dto.buttonPayload,
        variables: dto.variables,
        isTest: true,
      });
    }

    const execRecord = await prisma.automationExecution.create({
      data: {
        customerId: automation.customerId,
        automationId: automation.id,
        recipientName: dto.recipientName,
        recipientPhone: dto.recipientPhone,
        status: 'Success',
        reason: 'Test simulation recorded (no live WhatsApp dispatch)',
        isTest: true,
      },
    });

    return execRecord;
  }

  private matchesEvent(
    rule: { type: string; conditions: unknown },
    eventType: AutomationEventType
  ): boolean {
    if (recipeOf(rule)) return false;
    if (rule.type === eventType) return true;
    if (rule.conditions && typeof rule.conditions === 'object') {
      const condEvent = (rule.conditions as { eventType?: string }).eventType;
      if (condEvent === eventType) return true;
    }
    const aliases = LEGACY_TYPE_ALIASES[eventType] ?? [];
    return aliases.includes(rule.type);
  }

  async resolveTenantTimeZone(
    prisma: PrismaClient,
    customerId: string,
    preferredTz?: string | null
  ): Promise<string> {
    if (isValidTimeZone(preferredTz)) {
      return preferredTz.trim();
    }
    const customerModel = (prisma as unknown as {
      customer?: { findFirst?: (args: unknown) => Promise<{ brandingConfig?: unknown } | null> };
    }).customer;
    if (typeof customerModel?.findFirst === 'function') {
      const cust = await customerModel
        .findFirst({
          where: { id: customerId },
          select: { brandingConfig: true },
        })
        .catch(() => null);
      const cfg =
        cust?.brandingConfig && typeof cust.brandingConfig === 'object'
          ? (cust.brandingConfig as { timezone?: string })
          : null;
      if (isValidTimeZone(cfg?.timezone)) {
        return cfg.timezone.trim();
      }
    }
    return 'UTC';
  }

  private resolveRuleTimeZone(
    rule: { quietHours?: unknown; schedule?: unknown; conditions?: unknown },
    fallbackTimeZone: string
  ): string {
    const qhTz =
      rule.quietHours && typeof rule.quietHours === 'object'
        ? (rule.quietHours as { timezone?: string }).timezone
        : undefined;
    if (isValidTimeZone(qhTz)) return qhTz.trim();
    const schedTz =
      rule.schedule && typeof rule.schedule === 'object'
        ? (rule.schedule as { timezone?: string }).timezone
        : undefined;
    if (isValidTimeZone(schedTz)) return schedTz.trim();
    const condTz =
      rule.conditions && typeof rule.conditions === 'object'
        ? (rule.conditions as { timezone?: string }).timezone
        : undefined;
    if (isValidTimeZone(condTz)) return condTz.trim();
    return fallbackTimeZone;
  }

  private async checkRecipientConsent(
    prisma: PrismaClient,
    params: { customerId: string; recipientPhone: string; contactId?: string }
  ): Promise<{ allowed: boolean; reason: string }> {
    const phoneVariants = normalizePhoneVariants(params.recipientPhone);

    const convModel = (prisma as unknown as {
      conversation?: { findFirst?: (args: unknown) => Promise<{ optedOut?: boolean } | null> };
    }).conversation;
    if (typeof convModel?.findFirst === 'function') {
      for (const variant of phoneVariants) {
        const conv = await convModel
          .findFirst({
            where: {
              customerId: params.customerId,
              channel: 'WhatsApp',
              externalContactId: variant,
            },
            select: { optedOut: true },
          })
          .catch(() => null);
        if (conv?.optedOut) {
          return { allowed: false, reason: 'Skipped: Contact has opted out (STOP)' };
        }
      }
    }

    let matchedContact: { consentStatus?: string } | null = null;
    const contactModel = (prisma as unknown as {
      contact?: { findFirst?: (args: unknown) => Promise<{ consentStatus?: string } | null> };
    }).contact;
    if (typeof contactModel?.findFirst === 'function') {
      if (params.contactId) {
        matchedContact = await contactModel
          .findFirst({
            where: { id: params.contactId, customerId: params.customerId, deletedAt: null },
            select: { consentStatus: true },
          })
          .catch(() => null);
      }
      if (!matchedContact) {
        for (const variant of phoneVariants) {
          const found = await contactModel
            .findFirst({
              where: { customerId: params.customerId, phone: variant, deletedAt: null },
              select: { consentStatus: true },
            })
            .catch(() => null);
          if (found) {
            matchedContact = found;
            break;
          }
        }
      }
    }

    if (matchedContact?.consentStatus === 'Opted_Out') {
      return { allowed: false, reason: 'Skipped: Contact has opted out' };
    }
    if (matchedContact?.consentStatus === 'Opted_In') {
      return { allowed: true, reason: 'Opted_In' };
    }

    let matchedLead: { consentStatus?: string } | null = null;
    const leadModel = (prisma as unknown as {
      lead?: { findFirst?: (args: unknown) => Promise<{ consentStatus?: string } | null> };
    }).lead;
    if (typeof leadModel?.findFirst === 'function') {
      for (const variant of phoneVariants) {
        const found = await leadModel
          .findFirst({
            where: { customerId: params.customerId, phone: variant, deletedAt: null },
            select: { consentStatus: true },
          })
          .catch(() => null);
        if (found) {
          matchedLead = found;
          break;
        }
      }
    }

    if (matchedLead?.consentStatus === 'Opted_Out') {
      return { allowed: false, reason: 'Skipped: Lead has opted out' };
    }
    if (matchedLead?.consentStatus === 'Opted_In') {
      return { allowed: true, reason: 'Opted_In' };
    }

    return { allowed: false, reason: 'Skipped: Missing WhatsApp opt-in consent' };
  }

  private toMappingRecord(variableMappings: unknown): Record<string, TemplateValueMapping> {
    const mappingRecord: Record<string, TemplateValueMapping> = {};

    if (Array.isArray(variableMappings)) {
      for (const item of variableMappings) {
        if (item && typeof item === 'object' && 'key' in item) {
          const k = String((item as { key: unknown }).key ?? '').trim();
          if (k) {
            mappingRecord[k] = item as TemplateValueMapping;
          }
        }
      }
    } else if (
      variableMappings &&
      typeof variableMappings === 'object'
    ) {
      for (const [k, v] of Object.entries(
        variableMappings as Record<string, unknown>
      )) {
        if (v && typeof v === 'object') {
          mappingRecord[k] = v as TemplateValueMapping;
        }
      }
    }

    return mappingRecord;
  }

  /** Header and button values of a template, taken from the same mappings as the body. */
  private buildTemplateComponents(params: {
    template: SendableTemplate;
    bodyParameters: string[];
    variableMappings: unknown;
    vars: Record<string, string>;
  }): TemplateSendResult {
    const mappingRecord = this.toMappingRecord(params.variableMappings);
    return buildTemplateSendComponents({
      template: params.template,
      bodyParameters: params.bodyParameters,
      resolveExtra: (key) => {
        const mapping = mappingRecord[key];
        if (!mapping) return undefined;
        const value =
          !mapping.source || mapping.source === 'custom'
            ? mapping.customValue
            : params.vars[mapping.source];
        return value?.trim() ? value : mapping.fallback;
      },
    });
  }

  private resolveTemplateParameters(params: {
    variableMappings: unknown;
    templateBody?: string | null;
    vars: Record<string, string>;
  }): string[] {
    const expectedKeys = getBodyPlaceholderKeys(params.templateBody);
    // Meta rejects a template that gets more values than it has placeholders
    if (params.templateBody && expectedKeys.length === 0) return [];

    const mappingRecord = this.toMappingRecord(params.variableMappings);

    const mappingKeys = Object.keys(mappingRecord)
      .filter((k) => /^\d+$/.test(k))
      .sort((a, b) => Number(a) - Number(b));

    if (mappingKeys.length > 0) {
      const targetKeys = expectedKeys.length > 0 ? expectedKeys : mappingKeys;
      return targetKeys.map((k) => {
        const m = mappingRecord[k];
        if (!m) {
          return String(params.vars[k] ?? params.vars.name ?? '');
        }
        if (m.source === 'custom') {
          return String(
            m.customValue?.trim() || m.fallback || params.vars[k] || ''
          );
        }
        const srcKey = m.source || k;
        return String(
          params.vars[srcKey] || params.vars[k] || m.fallback || ''
        );
      });
    }

    const fallbackValues = Object.values(params.vars).map((v) => String(v));
    if (expectedKeys.length > 0) {
      return expectedKeys.map((_, idx) => fallbackValues[idx] ?? '');
    }
    return fallbackValues;
  }

  async executeAutomationForRecipient(params: {
    automationId: string;
    customerId: string;
    recipientName: string;
    recipientPhone: string;
    eventType?: string;
    duplicateKey?: string;
    variables?: Record<string, string>;
    contactId?: string;
    appointmentId?: string;
    invoiceId?: string;
    now?: Date;
    deferIfQuietHours?: boolean;
    /** A recipe step: it brings its own template, and the poller has already applied the timing. */
    step?: RecipeStep;
    /** Reads the record again just before sending; a reason means do not send. */
    revalidate?: () => Promise<RecordCheck>;
  }): Promise<{ status: 'Success' | 'Failed' | 'Skipped'; reason: string; deferredFor?: Date }> {
    const prisma = this.getPrisma();

    if (params.duplicateKey) {
      const alreadyRan = await prisma.automationExecution.findFirst({
        where: {
          customerId: params.customerId,
          automationId: params.automationId,
          duplicateKey: params.duplicateKey,
          status: 'Success',
        },
        select: { id: true },
      });
      if (alreadyRan) {
        return { status: 'Skipped', reason: 'Duplicate trigger prevented' };
      }
    }

    // Birthdays are re-checked every minute, so their retries and skip logs are limited.
    const polled =
      (params.eventType === 'birthday' || Boolean(params.step)) && Boolean(params.duplicateKey);
    const retryGap = params.step ? retryGapMs(params.step.hoursBefore) : SEND_RETRY_GAP_MS;
    if (polled) {
      const failures = await prisma.automationExecution.findMany({
        where: {
          customerId: params.customerId,
          automationId: params.automationId,
          duplicateKey: params.duplicateKey,
          status: 'Failed',
        },
        select: { reason: true, executedAt: true },
      });
      const retryAfter = (params.now ?? new Date()).getTime() - retryGap;
      if (
        failures.length >= MAX_SEND_ATTEMPTS ||
        failures.some(
          (f) =>
            f.reason === SEND_STARTED ||
            f.reason?.endsWith(NOT_RETRIED) ||
            f.executedAt.getTime() > retryAfter
        )
      ) {
        return { status: 'Skipped', reason: 'Retry limit reached or waiting to retry' };
      }
      // A birthday wish from an old rule is not retried late at night or the next morning.
      if (failures.length > 0 && params.eventType === 'birthday') {
        const now = params.now ?? new Date();
        const zone = await this.resolveTenantTimeZone(prisma, params.customerId);
        if (getLocalPartsInTimeZone(now, zone).hour >= LAST_SEND_HOUR) {
          return { status: 'Skipped', reason: 'Too late to retry' };
        }
      }
    }

    const automation = await prisma.automation.findFirst({
      where: { id: params.automationId, customerId: params.customerId, deletedAt: null },
      include: { template: true },
    });

    if (!automation || automation.status !== 'Active') {
      return { status: 'Skipped', reason: 'Automation rule is not active' };
    }
    if (params.step?.channel === 'Telegram') {
      automation.conditions = { channel: 'Telegram', telegramText: params.step.telegramText ?? '' };
    } else if (params.step) {
      const template = await prisma.whatsAppTemplate.findFirst({
        where: { id: params.step.templateId ?? '', customerId: params.customerId, deletedAt: null },
      });
      if (!template || template.status !== 'Approved') {
        return { status: 'Skipped', reason: 'Recipe template is not approved' };
      }
      automation.template = template;
      automation.variableMappings = (params.step.variableMappings ?? {}) as Prisma.JsonObject;
    }

    const now = params.now ?? new Date();
    const { quietHours, timeZone: effectiveTz } = await this.resolveQuietWindow(
      prisma,
      params.customerId,
      automation
    );

    if (params.appointmentId && APPOINTMENT_REMINDER_EVENTS.has(params.eventType ?? '')) {
      const appointmentAt = (
        await this.resolveAppointmentTimes(prisma, params.customerId, [params.appointmentId])
      ).get(params.appointmentId);
      const plan = appointmentAt
        ? planReminder({ sendAt: now, now, appointmentAt, quietHours, timeZone: effectiveTz })
        : null;
      if (plan && 'skipReason' in plan) {
        await prisma.automationExecution.create({
          data: {
            customerId: params.customerId,
            automationId: automation.id,
            recipientName: params.recipientName,
            recipientPhone: params.recipientPhone,
            status: 'Skipped',
            reason: plan.skipReason,
            duplicateKey: null,
          },
        });
        return { status: 'Skipped', reason: plan.skipReason };
      }
    }

    if (
      params.eventType &&
      !URGENT_TRANSACTIONAL_EVENTS.has(params.eventType) &&
      isWithinQuietHours(quietHours, now, effectiveTz)
    ) {
      const deferredFor = computeNextQuietHoursEndUtc(quietHours, now, effectiveTz);

      if (
        params.deferIfQuietHours !== false &&
        typeof (prisma as unknown as { scheduledAutomationJob?: unknown })
          .scheduledAutomationJob === 'object'
      ) {
        const existingPending = await prisma.scheduledAutomationJob
          .findFirst({
            where: {
              customerId: params.customerId,
              automationId: automation.id,
              recipientPhone: params.recipientPhone,
              eventType: params.eventType,
              status: 'Pending',
              scheduledFor: deferredFor,
              appointmentId: params.appointmentId ?? null,
              invoiceId: params.invoiceId ?? null,
            },
            select: { id: true },
          })
          .catch(() => null);

        if (!existingPending) {
          // Not swallowed: a failed insert here would silently lose the message.
          await prisma.scheduledAutomationJob.create({
            data: {
              customerId: params.customerId,
              automationId: automation.id,
              appointmentId: params.appointmentId ?? null,
              invoiceId: params.invoiceId ?? null,
              contactId: params.contactId ?? null,
              eventType: params.eventType,
              recipientName: params.recipientName,
              recipientPhone: params.recipientPhone,
              scheduledFor: deferredFor,
              status: 'Pending',
              payload: {
                ...(params.variables ?? {}),
                timezone: effectiveTz,
                // Reused on replay so the same event can never send twice.
                ...(params.duplicateKey ? { __duplicateKey: params.duplicateKey } : {}),
              },
            },
          });
        }
      }

      await this.recordSkip(
        {
          customerId: params.customerId,
          automationId: automation.id,
          recipientName: params.recipientName,
          recipientPhone: params.recipientPhone,
          reason: `Deferred due to quiet hours window until ${deferredFor.toISOString()}`,
        },
        polled ? this.dailyLogKey(params.duplicateKey!, 'quiet', now, effectiveTz) : null
      );
      return { status: 'Skipped', reason: 'Quiet hours active', deferredFor };
    }

    // Telegram has its own opt-in and text; WhatsApp consent and templates do not apply.
    const telegram = isTelegramRule(automation);
    const consent = telegram
      ? { allowed: true, reason: '' }
      : await this.checkRecipientConsent(prisma, {
          customerId: params.customerId,
          recipientPhone: params.recipientPhone,
          contactId: params.contactId,
        });
    if (!consent.allowed) {
      await this.recordSkip(
        {
          customerId: params.customerId,
          automationId: automation.id,
          recipientName: params.recipientName,
          recipientPhone: params.recipientPhone,
          reason: consent.reason.slice(0, 255),
        },
        polled ? this.dailyLogKey(params.duplicateKey!, 'consent', now, effectiveTz) : null
      );
      return { status: 'Skipped', reason: consent.reason };
    }

    let variables = params.variables;
    if (params.revalidate) {
      let fresh = await params.revalidate();
      if (fresh.send) {
        const values = fresh.variables;
        const empty = Object.values(this.toMappingRecord(automation.variableMappings)).some(
          (m) => m.source && m.source !== 'custom' && m.source !== 'phone' && !values[m.source]?.trim()
        );
        if (empty) fresh = { ...fresh, send: false, reason: 'a template value is missing' };
      }
      if (!fresh.send || fresh.phone !== params.recipientPhone) {
        const reason = `Skipped: ${fresh.send ? 'phone number changed' : fresh.reason}`;
        await this.recordSkip(
          {
            customerId: params.customerId,
            automationId: automation.id,
            recipientName: params.recipientName,
            recipientPhone: params.recipientPhone,
            reason: reason.slice(0, 255),
          },
          polled ? this.dailyLogKey(params.duplicateKey!, 'check', now, effectiveTz) : null
        );
        return { status: 'Skipped', reason };
      }
      variables = fresh.variables;
    }

    if (telegram) {
      return this.sendTelegramRule(automation, { ...params, variables }, now, effectiveTz, polled);
    }

    const vars: Record<string, string> = {
      name: params.recipientName,
      phone: params.recipientPhone,
      ...(variables ?? {}),
    };

    const resolvedParams = this.resolveTemplateParameters({
      variableMappings: automation.variableMappings,
      templateBody: automation.template?.body,
      vars,
    });

    const bodyText = automation.template
      ? renderTemplateText(
          automation.template.body,
          resolvedParams.length > 0
            ? Object.fromEntries(resolvedParams.map((v, i) => [String(i + 1), v]))
            : vars
        )
      : renderTemplateText(
          automation.description || `Automated update: ${automation.name}`,
          vars
        );

    let execStatus: 'Success' | 'Failed' = 'Success';
    let execReason = 'WhatsApp message dispatched';

    const record = {
      customerId: params.customerId,
      automationId: automation.id,
      recipientName: params.recipientName,
      recipientPhone: params.recipientPhone,
      duplicateKey: params.duplicateKey ?? null,
    };
    const attempt =
      polled && this.whatsappDispatch
        ? await prisma.automationExecution.create({
            data: { ...record, status: 'Failed', reason: SEND_STARTED, executedAt: now },
          })
        : null;

    if (this.whatsappDispatch) {
      const category: PricingCategory = automation.template?.category ?? 'Utility';
      const built: TemplateSendResult = automation.template
        ? this.buildTemplateComponents({
            template: automation.template,
            bodyParameters: resolvedParams,
            variableMappings: automation.variableMappings,
            vars,
          })
        : { ok: true, components: undefined };

      const send = async () =>
        !built.ok ? built : await this.whatsappDispatch!.sendDirectMessage({
          customerId: params.customerId,
          phone: params.recipientPhone,
          contactName: params.recipientName,
          type: automation.template ? 'template' : 'text',
          body: bodyText,
          templateName: automation.template?.name,
          templateLanguage: automation.template?.language,
          templateComponents: built.components,
          pricingCategory: category,
          note: `Automation (${params.eventType || automation.type}): ${automation.name}`,
        });
      // A polled send that throws is a counted failure and must not stop the other contacts.
      const res = attempt
        ? await send().catch(() => ({ ok: false as const, errorReason: 'WhatsApp dispatch failed' }))
        : await send();

      if (!res.ok) {
        execStatus = 'Failed';
        // A template that cannot be filled (!built.ok) fails the same way every time.
        const permanent = !built.ok || ('retryable' in res && res.retryable === false);
        execReason = loggedFailure(res.errorReason || 'WhatsApp dispatch failed', polled && permanent);
      } else if ('messageId' in res && res.messageId) {
        await this.options.writeBack?.link(params.customerId, res.messageId, {
          appointmentId: params.appointmentId,
          invoiceId: params.invoiceId,
        });
      }
    } else {
      execReason = 'Dispatch service unavailable in current context';
    }

    if (attempt) {
      await prisma.automationExecution.update({
        where: { id: attempt.id },
        data: { status: execStatus, reason: execReason },
      });
    } else {
      await prisma.automationExecution.create({
        data: { ...record, status: execStatus, reason: execReason },
      });
    }

    return { status: execStatus, reason: execReason };
  }

  /** The private chat this recipient opted in with, or why there is none. */
  private async findTelegramChat(
    customerId: string,
    phone: string,
    contactId?: string
  ): Promise<{ chatId: string } | { reason: string }> {
    const prisma = this.getPrisma();
    const contacts = await prisma.contact.findMany({
      where: {
        customerId,
        deletedAt: null,
        ...(contactId
          ? { id: contactId }
          : { phone: { in: phone.startsWith('tg:') ? [phone] : normalizePhoneVariants(phone) } }),
      },
      select: { phone: true, channel: true, telegramChatId: true, consentStatus: true },
    });
    const chats = new Set<string>();
    for (const contact of contacts) {
      // A contact made by the bot itself carries its chat id as the phone.
      const own = contact.channel === 'Telegram' ? /^tg:(\d+)$/.exec(contact.phone)?.[1] : undefined;
      if (own && contact.consentStatus === 'Opted_Out') continue;
      const chatId = contact.telegramChatId ?? own;
      if (chatId && /^\d+$/.test(chatId)) chats.add(chatId);
    }
    const [chatId, other] = [...chats];
    if (!chatId) return { reason: 'Skipped: not linked to Telegram' };
    if (other) return { reason: 'Skipped: more than one Telegram chat matches this number' };
    const conversation = await prisma.conversation.findFirst({
      where: { customerId, channel: 'Telegram', externalContactId: chatId },
      select: { optedOut: true },
    });
    if (!conversation) return { reason: 'Skipped: not linked to Telegram' };
    if (conversation.optedOut) return { reason: 'Skipped: opted out on Telegram' };
    return { chatId };
  }

  private async sendTelegramRule(
    automation: { id: string; name: string; conditions: unknown },
    params: {
      customerId: string;
      recipientName: string;
      recipientPhone: string;
      duplicateKey?: string;
      variables?: Record<string, string>;
      contactId?: string;
    },
    now: Date,
    timeZone: string,
    polled: boolean
  ): Promise<{ status: 'Success' | 'Failed' | 'Skipped'; reason: string }> {
    const prisma = this.getPrisma();
    const record = {
      customerId: params.customerId,
      automationId: automation.id,
      recipientName: params.recipientName,
      recipientPhone: params.recipientPhone,
    };
    const skip = async (reason: string) => {
      await this.recordSkip(
        { ...record, reason },
        polled ? this.dailyLogKey(params.duplicateKey!, 'consent', now, timeZone) : null
      );
      return { status: 'Skipped' as const, reason };
    };

    if (params.duplicateKey) {
      const unsure = await prisma.automationExecution.findFirst({
        where: {
          customerId: params.customerId,
          automationId: automation.id,
          duplicateKey: params.duplicateKey,
          reason: { in: [SEND_STARTED, TELEGRAM_UNCONFIRMED] },
        },
        select: { id: true },
      });
      if (unsure) return { status: 'Skipped', reason: 'Duplicate trigger prevented' };
    }

    const chat = await this.findTelegramChat(
      params.customerId,
      params.recipientPhone,
      params.contactId
    );
    if ('reason' in chat) return skip(chat.reason);

    const vars: Record<string, string> = {
      name: params.recipientName,
      phone: params.recipientPhone,
      ...(params.variables ?? {}),
    };
    let missing = false;
    const source = String((automation.conditions as { telegramText?: unknown }).telegramText ?? '');
    const text = source.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
      if (!vars[key]?.trim()) missing = true;
      return vars[key] ?? '';
    });
    if (missing || !text.trim()) return skip('Skipped: a message value is missing');

    // Written before sending, so a crash can never lead to a second message.
    const attempt = await prisma.automationExecution.create({
      data: {
        ...record,
        duplicateKey: params.duplicateKey ?? null,
        status: 'Failed',
        reason: SEND_STARTED,
        executedAt: now,
      },
    });
    const result = this.options.telegram
      ? await this.options.telegram
          .sendAutomationMessage({ customerId: params.customerId, chatId: chat.chatId, text })
          .catch(() => ({ ok: false as const, errorReason: '', unconfirmed: true }))
      : { ok: false as const, errorReason: 'Telegram sending is unavailable' };

    const status = result.ok ? ('Success' as const) : ('Failed' as const);
    const reason = result.ok
      ? 'Telegram message dispatched'
      : 'unconfirmed' in result && result.unconfirmed
        ? TELEGRAM_UNCONFIRMED
        : loggedFailure(result.errorReason, polled && 'retryable' in result && result.retryable === false);
    await prisma.automationExecution.update({
      where: { id: attempt.id },
      data: { status, reason },
    });
    return { status, reason };
  }

  /** Only for saves that send conditions; rules without a channel stay on WhatsApp. */
  private assertChannel(conditions: unknown): void {
    const value = conditions as
      | { channel?: unknown; telegramText?: unknown; recipe?: unknown; workflowGraph?: unknown }
      | null
      | undefined;
    if (value?.channel === undefined || value.channel === 'WhatsApp') return;
    if (value.channel !== 'Telegram') throw new BadRequestError('Channel must be WhatsApp or Telegram');
    if (value.recipe || value.workflowGraph) {
      throw new BadRequestError('Telegram is not available for this kind of automation yet');
    }
    const text = typeof value.telegramText === 'string' ? value.telegramText.trim() : '';
    if (!text || text.length > 4096) {
      throw new BadRequestError('Enter the Telegram message (up to 4096 characters)');
    }
  }

  private dailyLogKey(key: string, kind: string, now: Date, timeZone: string): string {
    const { year, month, day } = getLocalPartsInTimeZone(now, timeZone);
    return `${key}:${kind}:${year}-${month}-${day}`;
  }

  /** Writes a Skipped row; with a log key, only the first one for that key. */
  private async recordSkip(
    row: {
      customerId: string;
      automationId: string;
      recipientName: string;
      recipientPhone: string;
      reason: string;
    },
    logKey: string | null
  ): Promise<void> {
    const prisma = this.getPrisma();
    if (logKey) {
      const logged = await prisma.automationExecution.findFirst({
        where: {
          customerId: row.customerId,
          automationId: row.automationId,
          duplicateKey: logKey,
          status: 'Skipped',
        },
        select: { id: true },
      });
      if (logged) return;
    }
    await prisma.automationExecution.create({
      data: { ...row, status: 'Skipped', duplicateKey: logKey },
    });
  }

  async fireEventTrigger(
    input: FireEventTriggerInput & { now?: Date; deferIfQuietHours?: boolean }
  ): Promise<{
    matchedRules: number;
    executed: number;
    skipped: number;
    failed: number;
    deferredFor?: Date;
  }> {
    const prisma = this.getPrisma();
    const activeRules = await prisma.automation.findMany({
      where: {
        customerId: input.customerId,
        status: 'Active',
        deletedAt: null,
      },
    });

    const matching = activeRules.filter((rule) => this.matchesEvent(rule, input.eventType));
    let executed = 0;
    let skipped = 0;
    let failed = 0;
    let deferredFor: Date | undefined;

    for (const rule of matching) {
      const dupKey = input.duplicateKey
        ? `${rule.id}:${input.duplicateKey}`
        : undefined;
      const result = await this.executeAutomationForRecipient({
        automationId: rule.id,
        customerId: input.customerId,
        recipientName: input.recipientName,
        recipientPhone: input.recipientPhone,
        eventType: input.eventType,
        duplicateKey: dupKey,
        variables: input.variables,
        contactId: input.contactId,
        appointmentId: input.appointmentId,
        invoiceId: input.invoiceId,
        now: input.now,
        deferIfQuietHours: input.deferIfQuietHours,
      });

      if (result.status === 'Success') executed += 1;
      else if (result.status === 'Skipped') {
        skipped += 1;
        if (result.deferredFor && (!deferredFor || result.deferredFor < deferredFor)) {
          deferredFor = result.deferredFor;
        }
      } else failed += 1;
    }

    return {
      matchedRules: matching.length,
      executed,
      skipped,
      failed,
      ...(deferredFor ? { deferredFor } : {}),
    };
  }

  private async hasRepliedSince(customerId: string, phone: string, since: string): Promise<boolean> {
    const digits = phone.replace(/\D/g, '');
    const conversation = await this.getPrisma().conversation?.findFirst?.({
      where: {
        customerId,
        externalContactId: { in: [digits, `+${digits}`] },
        lastInboundAt: { gt: new Date(since) },
      },
      select: { id: true },
    });
    return Boolean(conversation);
  }

  async cancelPendingFollowUpsForLead(params: {
    customerId: string;
    phone: string;
    /** A Telegram reply stops only the follow-ups that go out on Telegram. */
    channel?: 'Telegram';
  }): Promise<number> {
    const prisma = this.getPrisma();
    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob !==
      'object'
    ) {
      return 0;
    }

    const variants = normalizePhoneVariants(params.phone);
    if (variants.length === 0) return 0;

    const contactIds: string[] = [];
    const contactModel = (prisma as unknown as {
      contact?: { findMany?: (args: unknown) => Promise<Array<{ id: string }>> };
    }).contact;
    if (typeof contactModel?.findMany === 'function') {
      const contacts = await contactModel
        .findMany({
          where: {
            customerId: params.customerId,
            deletedAt: null,
            phone: { in: variants },
          },
          select: { id: true },
        })
        .catch(() => []);
      for (const c of contacts) {
        if (c.id) contactIds.push(c.id);
      }
    }

    let ruleIds: string[] | undefined;
    if (params.channel === 'Telegram') {
      const rules = await prisma.automation.findMany({ where: { customerId: params.customerId } });
      ruleIds = rules.filter(isTelegramRule).map((rule) => rule.id);
      if (ruleIds.length === 0) return 0;
    }

    const res = await prisma.scheduledAutomationJob.updateMany({
      where: {
        customerId: params.customerId,
        status: 'Pending',
        ...(ruleIds ? { automationId: { in: ruleIds } } : {}),
        eventType: { in: Array.from(FOLLOW_UP_EVENT_TYPES) },
        OR: [
          { recipientPhone: { in: variants } },
          ...(contactIds.length > 0 ? [{ contactId: { in: contactIds } }] : []),
        ],
      },
      data: {
        status: 'Cancelled',
        cancelReason: 'Cancelled due to inbound lead reply',
      },
    });

    return res.count;
  }

  async cancelAppointmentReminders(
    customerId: string,
    appointmentId: string,
    reason: string
  ): Promise<number> {
    const prisma = this.getPrisma();
    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob !==
      'object'
    ) {
      return 0;
    }

    const res = await prisma.scheduledAutomationJob.updateMany({
      where: {
        customerId,
        appointmentId,
        status: 'Pending',
      },
      data: {
        status: 'Cancelled',
        cancelReason: reason.slice(0, 255),
      },
    });

    return res.count;
  }

  async scheduleAppointmentReminders(
    appointment: AppointmentReminderTarget,
    options: { now?: Date } = {}
  ): Promise<{ scheduledCount: number }> {
    const prisma = this.getPrisma();
    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob !==
      'object'
    ) {
      return { scheduledCount: 0 };
    }

    if (appointment.status === 'Cancelled' || appointment.status === 'Completed') {
      return { scheduledCount: 0 };
    }

    const effectiveTz = await this.resolveAppointmentTimeZone(
      prisma,
      appointment.customerId,
      appointment.timezone
    );
    const appointmentAt = parseAppointmentDateTime(
      appointment.scheduledDate,
      appointment.scheduledTime,
      effectiveTz
    );
    if (!appointmentAt) {
      return { scheduledCount: 0 };
    }

    const now = options.now ?? new Date();
    const oneDayBefore = new Date(appointmentAt.getTime() - 24 * 60 * 60 * 1000);
    const twoHoursBefore = new Date(appointmentAt.getTime() - 2 * 60 * 60 * 1000);
    const localAppt = getLocalPartsInTimeZone(appointmentAt, effectiveTz);
    const morningOfDay = zonedLocalToUtc({
      year: localAppt.year,
      month: localAppt.month,
      day: localAppt.day,
      hour: 9,
      minute: 0,
      second: 0,
      timeZone: effectiveTz,
    });
    const dayReminderAt =
      morningOfDay.getTime() < twoHoursBefore.getTime() ? morningOfDay : twoHoursBefore;

    const jobsToCreate: Array<{ eventType: string; scheduledFor: Date }> = [];
    if (oneDayBefore.getTime() > now.getTime()) {
      jobsToCreate.push({ eventType: 'appointment.reminder', scheduledFor: oneDayBefore });
    }
    if (dayReminderAt.getTime() > now.getTime() && dayReminderAt.getTime() < appointmentAt.getTime()) {
      jobsToCreate.push({ eventType: 'appointment.day_reminder', scheduledFor: dayReminderAt });
    }

    for (const job of jobsToCreate) {
      await prisma.scheduledAutomationJob.create({
        data: {
          customerId: appointment.customerId,
          appointmentId: appointment.id,
          contactId: appointment.contactId ?? null,
          eventType: job.eventType,
          recipientName: appointment.customerName,
          recipientPhone: appointment.phone,
          scheduledFor: job.scheduledFor,
          status: 'Pending',
          payload: {
            appointmentId: appointment.id,
            appointmentType: appointment.appointmentType,
            counselorName: appointment.counselorName ?? '',
            scheduledDate: appointment.scheduledDate,
            scheduledTime: appointment.scheduledTime,
            timezone: effectiveTz,
          },
        },
      });
    }

    return { scheduledCount: jobsToCreate.length };
  }

  async handleAppointmentBooked(appointment: AppointmentReminderTarget): Promise<void> {
    await this.scheduleAppointmentReminders(appointment);
    await this.fireEventTrigger({
      customerId: appointment.customerId,
      eventType: 'appointment.booked',
      recipientName: appointment.customerName,
      recipientPhone: appointment.phone,
      appointmentId: appointment.id,
      duplicateKey: `appointment.booked:${appointment.id}`,
      variables: {
        name: appointment.customerName,
        appointmentType: appointment.appointmentType,
        date: appointment.scheduledDate,
        time: appointment.scheduledTime,
      },
    });
  }

  async handleAppointmentRescheduled(appointment: AppointmentReminderTarget): Promise<{
    cancelledPrevious: number;
    scheduledNext: number;
  }> {
    const cancelledPrevious = await this.cancelAppointmentReminders(
      appointment.customerId,
      appointment.id,
      'Appointment rescheduled'
    );
    const { scheduledCount } = await this.scheduleAppointmentReminders(appointment);

    await this.fireEventTrigger({
      customerId: appointment.customerId,
      eventType: 'appointment.rescheduled',
      recipientName: appointment.customerName,
      recipientPhone: appointment.phone,
      appointmentId: appointment.id,
      duplicateKey: `appointment.rescheduled:${appointment.id}:${appointment.scheduledDate}:${appointment.scheduledTime}`,
      variables: {
        name: appointment.customerName,
        appointmentType: appointment.appointmentType,
        date: appointment.scheduledDate,
        time: appointment.scheduledTime,
      },
    });

    return { cancelledPrevious, scheduledNext: scheduledCount };
  }

  async handleAppointmentCancelled(appointment: AppointmentReminderTarget): Promise<{
    cancelledPrevious: number;
  }> {
    const cancelledPrevious = await this.cancelAppointmentReminders(
      appointment.customerId,
      appointment.id,
      'Appointment cancelled'
    );

    await this.fireEventTrigger({
      customerId: appointment.customerId,
      eventType: 'appointment.cancelled',
      recipientName: appointment.customerName,
      recipientPhone: appointment.phone,
      appointmentId: appointment.id,
      duplicateKey: `appointment.cancelled:${appointment.id}`,
      variables: {
        name: appointment.customerName,
        appointmentType: appointment.appointmentType,
        date: appointment.scheduledDate,
        time: appointment.scheduledTime,
      },
    });

    return { cancelledPrevious };
  }

  /** Queued messages follow an invoice's balance: stopped when nothing is owed. Sends nothing. */
  async syncQueuedPaymentJobs(params: {
    customerId: string;
    invoiceId: string;
    currency: string;
    outstanding: number;
  }): Promise<void> {
    const prisma = this.getPrisma();
    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob !==
      'object'
    ) {
      return;
    }
    const queued = {
      customerId: params.customerId,
      invoiceId: params.invoiceId,
      status: 'Pending',
    };
    if (params.outstanding <= 0) {
      await prisma.scheduledAutomationJob.updateMany({
        where: queued,
        data: { status: 'Cancelled', cancelReason: 'Payment received' },
      });
      return;
    }
    // Part payment: reminders stay queued and quote the balance, not the old amount.
    const jobs = await prisma.scheduledAutomationJob.findMany({ where: queued });
    for (const job of jobs) {
      const payload = (job.payload ?? {}) as Prisma.JsonObject;
      if (job.eventType === 'payment.received' || !payload.amount) continue;
      await prisma.scheduledAutomationJob.update({
        where: { id: job.id },
        data: {
          payload: { ...payload, amount: `${params.currency} ${params.outstanding.toFixed(2)}` },
        },
      });
    }
  }

  /**
   * An appointment as a client pull left it: reminders are queued, moved or cancelled to match.
   * No booking, reschedule or cancellation message is sent.
   */
  async syncImportedAppointment(
    appointment: AppointmentReminderTarget,
    moved: boolean,
    now: Date
  ): Promise<void> {
    const { customerId, id } = appointment;
    if (['Cancelled', 'Completed', 'Missed'].includes(String(appointment.status))) {
      await this.cancelAppointmentReminders(customerId, id, `Appointment ${String(appointment.status).toLowerCase()}`);
      return;
    }
    if (moved) {
      await this.cancelAppointmentReminders(customerId, id, 'Appointment rescheduled');
    } else {
      const queued = await this.getPrisma().scheduledAutomationJob.findFirst({
        where: { customerId, appointmentId: id },
        select: { id: true },
      });
      if (queued) return;
    }
    await this.scheduleAppointmentReminders(appointment, { now });
  }

  async handlePaymentEvent(params: {
    customerId: string;
    invoiceId: string;
    invoiceNumber: string;
    clientName: string;
    phone: string;
    eventType: 'payment.due' | 'payment.received';
    amount: number;
    currency: string;
    dueDate: Date;
    /** Balance still owed after this event. Queued reminders stop only when it is zero. */
    outstanding: number;
  }): Promise<void> {
    const prisma = this.getPrisma();

    if (params.eventType === 'payment.received') {
      await this.syncQueuedPaymentJobs(params);
    }

    await this.fireEventTrigger({
      customerId: params.customerId,
      eventType: params.eventType,
      recipientName: params.clientName,
      recipientPhone: params.phone,
      invoiceId: params.invoiceId,
      duplicateKey: `${params.eventType}:${params.invoiceId}:${params.dueDate.toISOString().slice(0, 10)}`,
      variables: {
        name: params.clientName,
        invoiceNumber: params.invoiceNumber,
        amount: `${params.currency} ${params.amount.toFixed(2)}`,
        dueDate: params.dueDate.toISOString().slice(0, 10),
      },
    });
  }

  async runAutomationJob(data: AutomationRunJobData): Promise<void> {
    const prisma = this.getPrisma();
    if (data.workflowResumeNodeId) {
      const automation = await prisma.automation.findFirst({
        where: { id: data.automationId, customerId: data.customerId, deletedAt: null },
      });
      if (
        automation &&
        automation.conditions &&
        typeof automation.conditions === 'object' &&
        'workflowGraph' in automation.conditions
      ) {
        // A delayed step of a workflow that was paused meanwhile is dropped, not sent later.
        if (!data.isTest && (automation.status === 'Paused' || automation.status === 'Disabled')) {
          return;
        }
        if (!data.isTest) {
          const { quietHours, timeZone } = await this.resolveQuietWindow(
            prisma,
            data.customerId,
            automation
          );
          const now = new Date();
          if (isWithinQuietHours(quietHours, now, timeZone)) {
            const resumeAt = computeNextQuietHoursEndUtc(quietHours, now, timeZone);
            await enqueueAutomationJob(data, {
              delayMs: Math.max(1000, resumeAt.getTime() - now.getTime()),
            });
            return;
          }
        }
        const graph = workflowGraphSchema.parse(
          (automation.conditions as { workflowGraph: unknown }).workflowGraph
        );
        // Only lead follow-ups stop on reply; reply-driven and appointment flows carry on.
        const trigger = graph.nodes.find((n) => n.type === 'trigger');
        if (
          data.sequenceStartedAt &&
          FOLLOW_UP_EVENT_TYPES.has(String(trigger?.config?.eventType ?? '')) &&
          (await this.hasRepliedSince(data.customerId, data.recipientPhone, data.sequenceStartedAt))
        ) {
          return;
        }
        await this.executeWorkflowGraph({
          sequenceStartedAt: data.sequenceStartedAt,
          automation,
          graph,
          recipientName: data.recipientName,
          recipientPhone: data.recipientPhone,
          replyText: data.replyText,
          buttonPayload: data.buttonPayload,
          variables: data.variables,
          startNodeId: data.workflowResumeNodeId,
          isTest: Boolean(data.isTest),
        });
        return;
      }
    }

    const res = await this.executeAutomationForRecipient({
      automationId: data.automationId,
      customerId: data.customerId,
      recipientName: data.recipientName,
      recipientPhone: data.recipientPhone,
      variables: data.variables,
    });

    if (
      data.scheduledJobId &&
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob ===
        'object'
    ) {
      await prisma.scheduledAutomationJob
        .update({
          where: { id: data.scheduledJobId },
          data: {
            status: res.status === 'Success' ? 'Executed' : res.status,
            executedAt: new Date(),
          },
        })
        .catch(() => {});
    }
  }

  private dueJobsRunning = false;

  async processDueScheduledJobs(now: Date = new Date()): Promise<{
    processedJobs: number;
    birthdaysTriggered: number;
  }> {
    // The poller ticks every minute; a slow run must not overlap the next one.
    if (this.dueJobsRunning) return { processedJobs: 0, birthdaysTriggered: 0 };
    this.dueJobsRunning = true;
    try {
      return await this.runDueScheduledJobs(now);
    } finally {
      this.dueJobsRunning = false;
    }
  }

  private async resolveQuietWindow(
    prisma: PrismaClient,
    customerId: string,
    rule: { quietHours?: unknown; schedule?: unknown; conditions?: unknown }
  ): Promise<{ quietHours: unknown; timeZone: string }> {
    const customerModel = (prisma as unknown as {
      customer?: { findFirst?: (args: unknown) => Promise<{ brandingConfig?: unknown } | null> };
    }).customer;
    const cust =
      typeof customerModel?.findFirst === 'function'
        ? await customerModel
            .findFirst({ where: { id: customerId }, select: { brandingConfig: true } })
            .catch(() => null)
        : null;
    const { quietHours, workspaceTimezone } = resolveQuietHours(
      rule.quietHours,
      cust?.brandingConfig
    );
    const ruleTz = this.resolveRuleTimeZone(rule, workspaceTimezone ?? '');
    const quietTz = (quietHours as { timezone?: string }).timezone;
    return {
      quietHours,
      timeZone: isValidTimeZone(ruleTz)
        ? ruleTz
        : isValidTimeZone(quietTz)
        ? quietTz.trim()
        : DEFAULT_QUIET_TIMEZONE,
    };
  }

  private async resolveAppointmentTimes(
    prisma: PrismaClient,
    customerId: string,
    appointmentIds: string[]
  ): Promise<Map<string, Date>> {
    const times = new Map<string, Date>();
    const model = (prisma as unknown as { appointment?: PrismaClient['appointment'] }).appointment;
    if (typeof model?.findMany !== 'function' || appointmentIds.length === 0) return times;
    const rows = await model.findMany({
      where: { customerId, id: { in: appointmentIds } },
      select: { id: true, scheduledDate: true, scheduledTime: true, timezone: true },
    });
    for (const row of rows) {
      const zone = await this.resolveAppointmentTimeZone(prisma, customerId, row.timezone);
      const at = parseAppointmentDateTime(row.scheduledDate, row.scheduledTime, zone);
      if (at) times.set(row.id, at);
    }
    return times;
  }

  private async resolveAppointmentTimeZone(
    prisma: PrismaClient,
    customerId: string,
    preferred?: string | null
  ): Promise<string> {
    if (isValidTimeZone(preferred)) return preferred.trim();
    const customerModel = (prisma as unknown as {
      customer?: { findFirst?: (args: unknown) => Promise<{ brandingConfig?: unknown } | null> };
    }).customer;
    const cust =
      typeof customerModel?.findFirst === 'function'
        ? await customerModel
            .findFirst({ where: { id: customerId }, select: { brandingConfig: true } })
            .catch(() => null)
        : null;
    const configured = (cust?.brandingConfig as { timezone?: string } | null | undefined)?.timezone;
    return isValidTimeZone(configured) ? configured.trim() : DEFAULT_QUIET_TIMEZONE;
  }

  /**
   * Runs before quiet hours begin: pending reminders that would otherwise be held past their
   * appointment are moved ahead of the window.
   */
  private async pullForwardAppointmentReminders(prisma: PrismaClient, now: Date): Promise<void> {
    const jobs = await prisma.scheduledAutomationJob.findMany({
      where: {
        status: 'Pending',
        eventType: { in: [...APPOINTMENT_REMINDER_EVENTS] },
        scheduledFor: { gt: now, lte: new Date(now.getTime() + REMINDER_LOOKAHEAD_MS) },
      },
      orderBy: { scheduledFor: 'asc' },
    });

    for (const job of jobs) {
      if (!job.appointmentId) continue;
      const appointmentAt = (
        await this.resolveAppointmentTimes(prisma, job.customerId, [job.appointmentId])
      ).get(job.appointmentId);
      if (!appointmentAt) continue;

      const active = await prisma.automation.findMany({
        where: { customerId: job.customerId, status: 'Active', deletedAt: null },
      });
      const rules = active.filter((rule) =>
        job.automationId
          ? rule.id === job.automationId
          : this.matchesEvent(rule, job.eventType as AutomationEventType)
      );

      const plans: Array<{ ruleId: string; sendAt: Date; moved: boolean }> = [];
      for (const rule of rules) {
        const { quietHours, timeZone } = await this.resolveQuietWindow(prisma, job.customerId, rule);
        const plan = planReminder({
          sendAt: job.scheduledFor,
          now,
          appointmentAt,
          quietHours,
          timeZone,
        });
        // A reminder that can only be skipped keeps its time and is logged when it comes due.
        const sendAt = 'sendAt' in plan ? plan.sendAt : job.scheduledFor;
        plans.push({ ruleId: rule.id, sendAt, moved: sendAt < job.scheduledFor });
      }
      if (!plans.some((plan) => plan.moved)) continue;

      const claimed = await prisma.scheduledAutomationJob.updateMany({
        where: { id: job.id, status: 'Pending' },
        data: { status: 'Processing' },
      });
      if (claimed.count === 0) continue;

      if (job.automationId) {
        await prisma.scheduledAutomationJob.update({
          where: { id: job.id },
          data: { status: 'Pending', scheduledFor: plans[0]!.sendAt },
        });
        continue;
      }

      // Rules can have different quiet hours, so each one gets its own job.
      const payload = (job.payload ?? {}) as Record<string, string>;
      for (const plan of plans) {
        await prisma.scheduledAutomationJob.create({
          data: {
            customerId: job.customerId,
            automationId: plan.ruleId,
            appointmentId: job.appointmentId,
            contactId: job.contactId,
            eventType: job.eventType,
            recipientName: job.recipientName,
            recipientPhone: job.recipientPhone,
            scheduledFor: plan.sendAt,
            status: 'Pending',
            payload: {
              ...payload,
              __duplicateKey: `${plan.ruleId}:${job.eventType}:${job.appointmentId}:${job.scheduledFor
                .toISOString()
                .slice(0, 13)}`,
            },
          },
        });
      }
      await prisma.scheduledAutomationJob.update({
        where: { id: job.id },
        data: { status: 'Skipped', cancelReason: 'Moved ahead of quiet hours', executedAt: new Date() },
      });
    }
  }

  private async runDueScheduledJobs(now: Date): Promise<{
    processedJobs: number;
    birthdaysTriggered: number;
  }> {
    const prisma = this.getPrisma();
    let processedJobs = 0;
    let birthdaysTriggered = 0;

    if (
      typeof (prisma as unknown as { scheduledAutomationJob?: unknown }).scheduledAutomationJob ===
      'object'
    ) {
      // Release jobs abandoned mid-run so they are not stuck in Processing forever.
      if (
        typeof (prisma.scheduledAutomationJob as unknown as { updateMany?: unknown })
          .updateMany === 'function'
      ) {
        await prisma.scheduledAutomationJob.updateMany({
          where: {
            status: 'Processing',
            updatedAt: { lt: new Date(Date.now() - STALE_PROCESSING_JOB_MS) },
          },
          data: { status: 'Pending' },
        });
      }

      // A failure here must not stop the jobs that are already due.
      await this.pullForwardAppointmentReminders(prisma, now).catch(() => {});

      const dueJobs = await prisma.scheduledAutomationJob.findMany({
        where: {
          status: 'Pending',
          scheduledFor: { lte: now },
        },
        orderBy: { scheduledFor: 'asc' },
        take: 50,
      });

      for (const job of dueJobs) {
        if (
          typeof (prisma.scheduledAutomationJob as unknown as { updateMany?: unknown })
            .updateMany === 'function'
        ) {
          const claimed = await prisma.scheduledAutomationJob.updateMany({
            where: { id: job.id, status: 'Pending' },
            data: { status: 'Processing' },
          });
          if (claimed.count === 0) continue;
        }

        const payloadObj =
          job.payload && typeof job.payload === 'object'
            ? (job.payload as Record<string, string>)
            : {};

        // Kept across retries, which move scheduledFor, so a rule that already sent stays sent.
        const fallbackKey =
          payloadObj.__dedupeBase ||
          `${job.eventType}:${job.appointmentId || job.invoiceId || job.id}:${job.scheduledFor
            .toISOString()
            .slice(0, 13)}`;

        try {
          const variables = {
            ...Object.fromEntries(
              Object.entries(payloadObj).filter(
                ([key, value]) => !key.startsWith('__') && typeof value === 'string'
              )
            ),
            name: job.recipientName,
            date: payloadObj.scheduledDate || payloadObj.date || '',
            time: payloadObj.scheduledTime || payloadObj.time || '',
            appointmentType: payloadObj.appointmentType || '',
          };
          const base = {
            customerId: job.customerId,
            eventType: job.eventType,
            recipientName: job.recipientName,
            recipientPhone: job.recipientPhone,
            appointmentId: job.appointmentId ?? undefined,
            invoiceId: job.invoiceId ?? undefined,
            contactId: job.contactId ?? undefined,
            now,
            variables,
          };

          let status: string;
          let skipReason: string | undefined;
          let deferredFor: Date | undefined;
          const deadline = payloadObj.__attempts ? await this.reminderRetryDeadline(job) : null;
          if (deadline && now > deadline) {
            status = 'Skipped';
            skipReason = 'Too late to retry';
          } else if (job.automationId) {
            // A job deferred for one rule replays that rule only.
            const result = await this.executeAutomationForRecipient({
              ...base,
              automationId: job.automationId,
              duplicateKey: payloadObj.__duplicateKey || `${job.automationId}:${fallbackKey}`,
              deferIfQuietHours: false,
            });
            deferredFor = result.deferredFor;
            status = result.status === 'Success' ? 'Executed' : result.status;
            if (result.status === 'Skipped' && !deferredFor) skipReason = result.reason;
          } else {
            // Event-level job: any rule still in quiet hours gets its own deferred job.
            const summary = await this.fireEventTrigger({ ...base, duplicateKey: fallbackKey });
            status = summary.executed > 0 ? 'Executed' : summary.failed > 0 ? 'Failed' : 'Skipped';
          }

          await prisma.scheduledAutomationJob.update({
            where: { id: job.id },
            data: deferredFor
              ? { status: 'Pending', scheduledFor: deferredFor }
              : {
                  status,
                  executedAt: new Date(),
                  ...(skipReason ? { cancelReason: skipReason.slice(0, 255) } : {}),
                },
          });
          processedJobs += 1;
        } catch {
          const attempts = Number(payloadObj.__attempts ?? 0) + 1;
          const gap = job.eventType === 'appointment.day_reminder' ? retryGapMs(2) : SEND_RETRY_GAP_MS;
          const retryAt = new Date(now.getTime() + gap);
          const deadline = await this.reminderRetryDeadline(job).catch(() => null);
          const tooLate = Boolean(deadline && retryAt > deadline);
          await prisma.scheduledAutomationJob
            .update({
              where: { id: job.id },
              data:
                attempts >= MAX_SEND_ATTEMPTS || tooLate
                  ? {
                      status: 'Failed',
                      executedAt: new Date(),
                      cancelReason: tooLate ? 'Too late to retry' : `Failed ${attempts} times`,
                    }
                  : {
                      status: 'Pending',
                      scheduledFor: retryAt,
                      payload: { ...payloadObj, __attempts: String(attempts), __dedupeBase: fallbackKey },
                    },
            })
            .catch(() => {});
        }
      }
    }

    // Daily birthday check across contacts with dateOfBirth matching today's MM-DD in tenant timezone
    if (typeof (prisma as unknown as { contact?: unknown }).contact === 'object') {
      const tzCache = new Map<string, string>();
      const BATCH_SIZE = 250;
      let cursorId: string | undefined;

      while (true) {
        const contactsWithDob = await prisma.contact.findMany({
          where: {
            deletedAt: null,
            dateOfBirth: { not: null },
            consentStatus: 'Opted_In',
          },
          select: {
            id: true,
            customerId: true,
            name: true,
            phone: true,
            dateOfBirth: true,
          },
          orderBy: { id: 'asc' },
          take: BATCH_SIZE,
          ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        });

        if (contactsWithDob.length === 0) break;

        for (const contact of contactsWithDob) {
          if (!contact.dateOfBirth) continue;
          let tenantTz = tzCache.get(contact.customerId);
          if (!tenantTz) {
            tenantTz = await this.resolveTenantTimeZone(prisma, contact.customerId);
            tzCache.set(contact.customerId, tenantTz);
          }
          const localNow = getLocalPartsInTimeZone(now, tenantTz);
          const dob = new Date(contact.dateOfBirth);
          if (!isBirthdayOn(dob, localNow)) {
            continue;
          }
          if (await this.importedToday(contact.customerId, contact.id, localNow, tenantTz)) continue;

          const res = await this.fireEventTrigger({
            customerId: contact.customerId,
            eventType: 'birthday',
            recipientName: contact.name,
            recipientPhone: contact.phone,
            contactId: contact.id,
            now,
            duplicateKey: `birthday:${contact.id}:${localNow.year}`,
            variables: { name: contact.name },
          });
          birthdaysTriggered += res.executed;
        }

        const lastId = contactsWithDob[contactsWithDob.length - 1]?.id;
        if (contactsWithDob.length < BATCH_SIZE || !lastId || lastId === cursorId) {
          break;
        }
        cursorId = lastId;
      }
    }

    await this.runTelegramBirthdays(now);
    await this.runRecipes(now);

    return { processedJobs, birthdaysTriggered };
  }

  /** Latest time a retried appointment reminder is still useful; null for other jobs. */
  private async reminderRetryDeadline(job: {
    customerId: string;
    appointmentId?: string | null;
    eventType: string;
  }): Promise<Date | null> {
    if (!job.appointmentId || !APPOINTMENT_REMINDER_EVENTS.has(job.eventType)) return null;
    const at = (
      await this.resolveAppointmentTimes(this.getPrisma(), job.customerId, [job.appointmentId])
    ).get(job.appointmentId);
    return at ? reminderDeadline(at, job.eventType === 'appointment.reminder' ? 24 : 2) : null;
  }

  private parseRecipe(raw: unknown): Recipe {
    const parsed = recipeSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Invalid recipe settings');
    }
    if (parsed.data.kind === 'custom') {
      const { dateField, repeat } = parsed.data;
      if (dateField.source === 'builtin' && !Object.hasOwn(BUILTIN_DATE_FIELDS, dateField.key)) {
        throw new BadRequestError('Unknown date field');
      }
      if (dateField.source === 'builtin' && ONE_OFF_FIELDS.has(dateField.key) && repeat !== 'once') {
        throw new BadRequestError('This date field can only be used for a one-off reminder');
      }
    }
    return parsed.data;
  }

  private async prepareRecipeUpdate(
    existing: { id: string; customerId: string; status: string; conditions: unknown },
    dto: UpdateAutomationDto
  ): Promise<{ recipe: Recipe } | null> {
    const saved = recipeOf(existing);
    const incoming = (dto.conditions as { recipe?: unknown } | null | undefined)?.recipe;
    if (!saved) {
      if (incoming) throw new BadRequestError('Create a new recipe instead of converting a rule');
      return null;
    }
    if (dto.conditions !== undefined && !incoming) {
      throw new BadRequestError('This is a recipe: change it in the recipe editor');
    }
    // Edits that touch neither the recipe nor its status (such as quiet hours) need no re-check.
    if (!incoming && dto.status === undefined) return null;
    const recipe = incoming ? this.parseRecipe(incoming) : { ...saved };
    if (recipe.kind !== saved.kind) throw new BadRequestError('The recipe kind cannot be changed');
    delete recipe.effectiveFrom;

    if ((dto.status ?? existing.status) === 'Active') {
      await this.assertRecipeCanRun(existing, recipe);
      const unchanged =
        existing.status === 'Active' && timingSignature(recipe) === timingSignature(saved);
      recipe.effectiveFrom =
        unchanged && saved.effectiveFrom ? saved.effectiveFrom : new Date().toISOString();
    }
    return { recipe };
  }

  private async assertRecipeCanRun(
    existing: { id: string; customerId: string },
    recipe: Recipe
  ): Promise<void> {
    const prisma = this.getPrisma();
    const steps = enabledSteps(recipe);
    if (steps.length === 0) throw new BadRequestError('Turn on at least one message');

    const others = (
      await prisma.automation.findMany({
        where: { customerId: existing.customerId, status: 'Active', deletedAt: null },
      })
    ).filter((rule) => rule.id !== existing.id);
    const conflict = others.find(
      (rule) =>
        this.sameSubject(rule, recipe) || steps.some((step) => this.isOldRuleFor(rule, step))
    );
    if (conflict) {
      throw new BadRequestError(`Pause "${conflict.name}" first: it sends the same messages`);
    }

    for (const step of steps) {
      if (step.channel === 'Telegram') {
        this.assertTelegramText(recipe.kind, step);
        continue;
      }
      const template = step.templateId
        ? await prisma.whatsAppTemplate.findFirst({
            where: { id: step.templateId, customerId: existing.customerId, deletedAt: null },
          })
        : null;
      if (!template || template.status !== 'Approved') {
        throw new BadRequestError(`Choose an approved template for the ${step.name} message`);
      }
      const mappings = this.toMappingRecord(step.variableMappings);
      const offered = DATED_VARIABLES[recipe.kind];
      if (offered && Object.values(mappings).some((m) => !offered.includes(m.source ?? ''))) {
        throw new BadRequestError(`Choose a value from the list for the ${step.name} message`);
      }
      if (getBodyPlaceholderKeys(template.body).some((key) => !mappings[key])) {
        throw new BadRequestError(`Fill every template variable of the ${step.name} message`);
      }
      const built = this.buildTemplateComponents({
        template,
        bodyParameters: [],
        variableMappings: step.variableMappings,
        vars: { name: 'Sample' },
      });
      if (!built.ok) throw new BadRequestError(built.errorReason);
    }
  }

  private assertTelegramText(kind: Recipe['kind'], step: RecipeStep): void {
    const text = step.telegramText?.trim();
    if (!text) throw new BadRequestError(`Write the Telegram message for the ${step.name} reminder`);
    const offered = TELEGRAM_VARIABLES[kind];
    const used = [...text.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((match) => match[1]!);
    if (used.some((key) => !offered.includes(key))) {
      throw new BadRequestError(
        `The ${step.name} message can only use ${offered.map((v) => `{{${v}}}`).join(', ')}`
      );
    }
  }

  /**
   * The birthday check above only reads WhatsApp opted-in contacts. Telegram rules also cover
   * linked contacts without that opt-in.
   */
  private async runTelegramBirthdays(now: Date): Promise<void> {
    const prisma = this.getPrisma();
    if (typeof (prisma as unknown as { contact?: unknown }).contact !== 'object') return;
    const rules = (
      await prisma.automation.findMany({ where: { status: 'Active', deletedAt: null } })
    ).filter((rule) => isTelegramRule(rule) && this.matchesEvent(rule, 'birthday'));

    for (const rule of rules) {
      const zone = await this.resolveTenantTimeZone(prisma, rule.customerId);
      const today = getLocalPartsInTimeZone(now, zone);
      await forEachPage(
        (cursor) =>
          prisma.contact.findMany({
            where: {
              customerId: rule.customerId,
              deletedAt: null,
              dateOfBirth: { not: null },
              consentStatus: { not: 'Opted_In' },
              ...TELEGRAM_CONTACTS,
            },
            select: { id: true, name: true, phone: true, dateOfBirth: true },
            orderBy: { id: 'asc' },
            ...cursor,
          }),
        async (contact) => {
          const dob = contact.dateOfBirth;
          if (!dob || !isBirthdayOn(dob, today)) return;
          if (await this.importedToday(rule.customerId, contact.id, today, zone)) return;
          await this.executeAutomationForRecipient({
            automationId: rule.id,
            customerId: rule.customerId,
            recipientName: contact.name,
            recipientPhone: contact.phone,
            contactId: contact.id,
            eventType: 'birthday',
            duplicateKey: `${rule.id}:birthday:${contact.id}:${today.year}`,
            variables: { name: contact.name },
            now,
          });
        }
      );
    }
  }

  private async runRecipes(now: Date): Promise<void> {
    const prisma = this.getPrisma();
    if (typeof (prisma as unknown as { automation?: unknown }).automation !== 'object') return;
    const active = await prisma.automation.findMany({
      where: { status: 'Active', deletedAt: null, type: { startsWith: 'recipe_' } },
    });

    for (const rule of active) {
      const recipe = recipeOf(rule);
      if (!recipe?.effectiveFrom) continue;
      try {
        const legacy = (
          await prisma.automation.findMany({
            where: { customerId: rule.customerId, status: 'Active', deletedAt: null },
          })
        ).filter((other) => other.customerId === rule.customerId);
        // An old rule switched on later keeps working; the recipe step steps aside.
        const steps = enabledSteps(recipe).filter(
          (step) => !legacy.some((other) => this.isOldRuleFor(other, step))
        );
        if (steps.length === 0) continue;
        const { quietHours, timeZone } = await this.resolveQuietWindow(prisma, rule.customerId, rule);
        if (isWithinQuietHours(quietHours, now, timeZone)) continue;

        const context = { rule, now, quietHours, timeZone, since: new Date(recipe.effectiveFrom) };
        if (recipe.kind === 'birthday') {
          await this.runBirthdayRecipe(context, recipe.sendTime, steps[0]!);
        } else if (recipe.kind === 'appointment') {
          await this.runAppointmentRecipe(context, steps);
        } else if (recipe.kind === 'custom') {
          await this.runCustomRecipe(context, recipe, steps);
        } else {
          await this.runDatedRecipe(context, recipe.kind, recipe.sendTime, steps);
        }
      } catch {
        // One broken recipe must not stop the others; it is tried again on the next tick.
      }
    }
  }

  /** An old birthday rule has no send time, so a birthday on the day of import counts as past. */
  private async importedToday(
    customerId: string,
    contactId: string,
    today: { year: number; month: number; day: number },
    timeZone: string
  ): Promise<boolean> {
    const cutoff = await importCutoff(this.getPrisma(), customerId, 'contact', contactId);
    if (!cutoff) return false;
    const local = getLocalPartsInTimeZone(cutoff, timeZone);
    return local.year === today.year && local.month === today.month && local.day === today.day;
  }

  private isOldRuleFor(
    rule: { type: string; name: string; conditions: unknown },
    step: RecipeStep
  ): boolean {
    if (recipeOf(rule)) return false;
    if (step.legacyEvent !== 'renewal') {
      return step.legacyEvent
        .split('|')
        .some((event) => Boolean(event) && this.matchesEvent(rule, event));
    }
    // Renewals had no event of their own, so old renewal rules are recognised by their wording.
    const eventType = (rule.conditions as { eventType?: string } | null)?.eventType ?? '';
    return /renew|expir/i.test(`${rule.type} ${eventType} ${rule.name}`);
  }

  /** A reminder on or before the appointment day must go at least an hour ahead of it. */
  private isTooLate(context: RecipeContext, record: DateRecord, target: number): boolean {
    if (!record.date || record.date.getTime() > target) return false;
    const date = record.date.toISOString().slice(0, 10);
    const at = parseAppointmentDateTime(date, record.time ?? '', context.timeZone);
    return !at || context.now.getTime() > at.getTime() - 3_600_000;
  }

  private sameSubject(rule: { conditions: unknown }, recipe: Recipe): boolean {
    const other = recipeOf(rule);
    return Boolean(other) && subjectOf(other!) === subjectOf(recipe);
  }

  private async checkFeeRecord(
    customerId: string,
    invoiceId: string,
    offsetDays: number,
    expectedDay: number,
    needsOptIn: boolean
  ): Promise<RecordCheck> {
    const prisma = this.getPrisma();
    const invoice = await prisma.paymentInvoice.findFirst({ where: { id: invoiceId, customerId } });
    if (!invoice) return { send: false, reason: 'invoice no longer exists', name: '', phone: '' };
    const contact = await prisma.contact.findFirst({
      where: {
        customerId,
        deletedAt: null,
        ...(invoice.contactId
          ? { id: invoice.contactId }
          : { phone: { in: normalizePhoneVariants(invoice.phone) } }),
      },
    });
    return withContact(
      checkInvoice(invoice, offsetDays, expectedDay),
      contact,
      invoice.phone,
      invoice.clientName,
      needsOptIn
    );
  }

  private async checkPlanRecord(
    customerId: string,
    planId: string,
    expectedDay: number,
    needsOptIn: boolean
  ): Promise<RecordCheck> {
    const prisma = this.getPrisma();
    const plan = await prisma.contactMembership.findFirst({ where: { id: planId, customerId } });
    if (!plan) return { send: false, reason: 'plan no longer exists', name: '', phone: '' };
    const contact = await prisma.contact.findFirst({
      where: { id: plan.contactId, customerId, deletedAt: null },
    });
    const others = await prisma.contactMembership.findMany({
      where: { customerId, contactId: plan.contactId },
    });
    return withContact(checkPlan(plan, others, expectedDay), contact, null, '', needsOptIn);
  }

  private async runDatedRecipe(
    context: RecipeContext,
    kind: 'fee' | 'renewal',
    sendTime: string,
    steps: RecipeStep[]
  ): Promise<void> {
    const { rule } = context;
    const prisma = this.getPrisma();
    const window = this.reminderDay(context, sendTime);
    if (!window) return;
    const { todayDay, sinceDay } = window;

    const candidates: Candidate[] = [];
    for (const step of steps) {
      const needsOptIn = step.channel !== 'Telegram';
      const offsetDays = step.offsetDays ?? 0;
      const target = todayDay - offsetDays * DAY_MS;
      // Records dated before activation get no messages at all, follow-ups included.
      if (target < sinceDay) continue;
      const window = { gte: new Date(target), lt: new Date(target + DAY_MS) };
      if (kind === 'fee') {
        const invoices = await prisma.paymentInvoice.findMany({
          where: { customerId: rule.customerId, dueDate: window },
        });
        for (const invoice of invoices) {
          candidates.push({
            id: invoice.id,
            date: invoice.dueDate,
            mark: { type: 'invoice', id: invoice.id, dated: true },
            step,
            check: () => this.checkFeeRecord(rule.customerId, invoice.id, offsetDays, target, needsOptIn),
          });
        }
      } else {
        const plans = await prisma.contactMembership.findMany({
          where: { customerId: rule.customerId, expiryDate: window },
        });
        for (const plan of plans) {
          candidates.push({
            id: plan.id,
            date: plan.expiryDate!,
            mark: { type: 'membership', id: plan.id, dated: true },
            step,
            check: () => this.checkPlanRecord(rule.customerId, plan.id, target, needsOptIn),
          });
        }
      }
    }
    await this.sendOnePerContact(context, candidates, window);
  }

  /** Today's workspace date once the send time has come, or null when nothing should go now. */
  private reminderDay(context: RecipeContext, sendTime: string) {
    const { now, quietHours, timeZone, since } = context;
    const today = getLocalPartsInTimeZone(now, timeZone);
    const [hour, minute] = sendTime.split(':').map(Number) as [number, number];
    let due = zonedLocalToUtc({ ...today, hour, minute, second: 0, timeZone });
    if (isWithinQuietHours(quietHours, due, timeZone)) {
      due = computeNextQuietHoursEndUtc(quietHours, due, timeZone);
    }
    // Reminders not sent by the evening are dropped, never carried to another day.
    if (now < due || due < since || today.hour >= LAST_SEND_HOUR) return null;

    const sinceLocal = getLocalPartsInTimeZone(since, timeZone);
    return {
      due,
      timeZone,
      todayDay: Date.UTC(today.year, today.month - 1, today.day),
      sinceDay: Date.UTC(sinceLocal.year, sinceLocal.month - 1, sinceLocal.day),
      dateKey: `${today.year}-${today.month}-${today.day}`,
    };
  }

  private async sendOnePerContact(
    context: RecipeContext,
    candidates: Candidate[],
    { dateKey, due, timeZone }: { dateKey: string; due: Date; timeZone: string }
  ): Promise<void> {
    const { rule, now } = context;
    // Oldest date first, so the most pressing record is the one that gets the day's message.
    candidates.sort((a, b) => dayOf(a.date) - dayOf(b.date) || a.id.localeCompare(b.id));

    const messaged = new Set<string>();
    for (const candidate of candidates) {
      try {
        const { type, id, dated } = candidate.mark;
        const cutoff = await importCutoff(this.getPrisma(), rule.customerId, type, id);
        if (cutoff) {
          const local = getLocalPartsInTimeZone(cutoff, timeZone);
          const cutoffDay = Date.UTC(local.year, local.month - 1, local.day);
          if (due < cutoff || (dated && dayOf(candidate.date) < cutoffDay)) continue;
        }
        const found = await candidate.check();
        const phone = found.phone.replace(/\D/g, '');
        const skip = (reason: string) =>
          this.recordSkip(
            {
              customerId: rule.customerId,
              automationId: rule.id,
              recipientName: found.name || 'Unknown',
              recipientPhone: found.phone || 'unknown',
              reason: `Skipped: ${reason}`.slice(0, 255),
            },
            `${rule.id}:skip:${candidate.id}:${dateKey}`
          );
        if (!found.send) {
          await skip(found.reason);
          continue;
        }
        // One message per number per day for this recipe, however many records are due.
        const dayKey = `${rule.id}:recipe.day:${phone}:${dateKey}`;
        if (messaged.has(phone)) {
          await skip('one message a day per contact');
          continue;
        }
        messaged.add(phone);
        await this.executeAutomationForRecipient({
          automationId: rule.id,
          customerId: rule.customerId,
          recipientName: found.name,
          recipientPhone: found.phone,
          contactId: found.contactId,
          duplicateKey: dayKey,
          variables: found.variables,
          now,
          step: candidate.step,
          revalidate: candidate.check,
        });
      } catch {
        // A record that cannot be read or checked is not sent; the next tick tries again.
      }
    }
  }

  private async runCustomRecipe(
    context: RecipeContext,
    recipe: CustomRecipe,
    steps: RecipeStep[]
  ): Promise<void> {
    const { rule } = context;
    const window = this.reminderDay(context, recipe.sendTime);
    if (!window) return;
    const { todayDay, sinceDay, dateKey } = window;
    if (recipe.stop.endDate && todayDay > Date.parse(recipe.stop.endDate)) return;

    // The occurrence each reminder is about today; none before activation.
    const targets = steps
      .map((step) => ({ step, target: todayDay - (step.offsetDays ?? 0) * DAY_MS }))
      .filter(({ target }) => target >= sinceDay);
    if (targets.length === 0) return;

    const candidates: Candidate[] = [];
    await this.forEachDateRecord(rule.customerId, recipe, undefined, async (record) => {
      const date = record.date;
      if (!date) return;
      for (const { step, target } of targets) {
        if (!occursOn(dayOf(date), target, recipe.repeat)) continue;
        candidates.push({
          id: record.id,
          date,
          mark: importMarkOf(recipe.dateField, record),
          step,
          check: () => this.checkCustomRecord(context, recipe, record.id, target, dateKey),
        });
      }
    });
    await this.sendOnePerContact(context, candidates, window);
  }

  /** Every record holding the recipe's date, or just one of them when an id is given. */
  private async forEachDateRecord(
    customerId: string,
    recipe: CustomRecipe,
    id: string | undefined,
    handle: (record: DateRecord) => Promise<void>
  ): Promise<void> {
    const prisma = this.getPrisma();
    const { source, key } = recipe.dateField;
    const where = { customerId, ...(id ? { id } : {}) };

    if (source === 'own') {
      await forEachPage(
        (cursor) =>
          prisma.contactDateField.findMany({
            where: { ...where, label: { equals: key, mode: 'insensitive' } },
            orderBy: { id: 'asc' },
            ...cursor,
          }),
        async (row) => {
          // The database's case-insensitive match treats _ and % as wildcards, so compare again.
          if (row.label.toLowerCase() !== key.toLowerCase()) return;
          await handle({ id: row.id, date: row.value, contactId: row.contactId });
        }
      );
      return;
    }

    switch (key) {
      case 'birth_date':
      case 'customer_since': {
        const column = key === 'birth_date' ? 'dateOfBirth' : 'customerSince';
        await forEachPage(
          (cursor) =>
            prisma.contact.findMany({
              where: { ...where, deletedAt: null, [column]: { not: null } },
              orderBy: { id: 'asc' },
              ...cursor,
            }),
          (row) => handle({ id: row.id, date: row[column], contactId: row.id })
        );
        return;
      }
      case 'plan_start':
      case 'plan_expiry':
        await forEachPage(
          (cursor) => prisma.contactMembership.findMany({ where, orderBy: { id: 'asc' }, ...cursor }),
          (row) =>
            handle({
              id: row.id,
              date: key === 'plan_start' ? row.startDate : row.expiryDate,
              contactId: row.contactId,
              problem: row.status === 'ACTIVE' ? undefined : `plan is ${row.status.toLowerCase()}`,
            })
        );
        return;
      case 'appointment_date':
        await forEachPage(
          (cursor) => prisma.appointment.findMany({ where, orderBy: { id: 'asc' }, ...cursor }),
          (row) =>
            handle({
              id: row.id,
              // Only a plain YYYY-MM-DD appointment date is trusted.
              date: /^\d{4}-\d{2}-\d{2}$/.test(row.scheduledDate)
                ? new Date(`${row.scheduledDate}T00:00:00Z`)
                : null,
              contactId: row.contactId,
              phone: row.phone,
              time: row.scheduledTime,
              problem: ['Scheduled', 'Confirmed', 'Rescheduled'].includes(row.status)
                ? undefined
                : `appointment is ${row.status.toLowerCase()}`,
            })
        );
        return;
      case 'invoice_due':
        await forEachPage(
          (cursor) => prisma.paymentInvoice.findMany({ where, orderBy: { id: 'asc' }, ...cursor }),
          (row) => {
            const unpaid =
              ['Pending', 'Overdue', 'Partially_Paid'].includes(row.status) &&
              Number(row.outstandingAmount) >= 0.01;
            return handle({
              id: row.id,
              date: row.dueDate,
              contactId: row.contactId,
              phone: row.phone,
              problem: unpaid ? undefined : 'invoice is paid or unclear',
            });
          }
        );
    }
  }

  /** Reads the record and contact afresh and applies the stop conditions. */
  private async checkCustomRecord(
    context: RecipeContext,
    recipe: CustomRecipe,
    recordId: string,
    target: number,
    dateKey: string
  ): Promise<RecordCheck> {
    const prisma = this.getPrisma();
    const { customerId, id: ruleId } = context.rule;
    let record: DateRecord | undefined;
    await this.forEachDateRecord(customerId, recipe, recordId, async (found) => {
      record = found;
    });
    if (!record) return { send: false, reason: 'record no longer exists', name: '', phone: '' };

    const contact = await prisma.contact.findFirst({
      where: {
        customerId,
        deletedAt: null,
        ...(record.contactId
          ? { id: record.contactId }
          : { phone: { in: normalizePhoneVariants(record.phone ?? '') } }),
      },
    });
    const { source, key } = recipe.dateField;
    const date = record.date;
    const problem =
      record.problem ??
      (!date || date.getTime() !== dayOf(date)
        ? 'date is missing or unclear'
        : !occursOn(date.getTime(), target, recipe.repeat)
          ? 'date changed'
          : key === 'appointment_date' && source === 'builtin' && this.isTooLate(context, record, target)
            ? 'too close to the appointment time'
            : undefined);
    const checked = withContact(
      problem
        ? { reason: problem }
        : {
            variables: {
              date: new Date(target).toISOString().slice(0, 10),
              fieldName: source === 'own' ? key : BUILTIN_DATE_FIELDS[key as BuiltinDateField],
            },
          },
      contact,
      record.phone ?? null,
      '',
      recipe.channel !== 'Telegram'
    );
    if (!checked.send) return checked;
    const stop = (reason: string): RecordCheck => ({
      send: false,
      reason,
      name: checked.name,
      phone: checked.phone,
    });

    const stopLabel = recipe.stop.label?.trim().toLowerCase();
    if (stopLabel && contact?.label?.trim().toLowerCase() === stopLabel) {
      return stop('stopped by contact label');
    }
    if (recipe.stop.maxSends) {
      const todayKey = `${ruleId}:recipe.day:${checked.phone.replace(/\D/g, '')}:${dateKey}`;
      const history = await prisma.automationExecution.findMany({
        where: { customerId, automationId: ruleId, recipientPhone: checked.phone },
      });
      const sends = history.filter(
        (e) =>
          !e.isTest &&
          e.duplicateKey !== todayKey &&
          (e.status === 'Success' ||
            e.reason === SEND_STARTED ||
            e.reason === TELEGRAM_UNCONFIRMED)
      ).length;
      if (sends >= recipe.stop.maxSends) return stop('send limit reached');
    }
    return checked;
  }

  private async runBirthdayRecipe(
    context: RecipeContext,
    sendTime: string,
    step: RecipeStep
  ): Promise<void> {
    const { rule, now, quietHours, timeZone, since } = context;
    const today = getLocalPartsInTimeZone(now, timeZone);
    const [hour, minute] = sendTime.split(':').map(Number) as [number, number];
    let due = zonedLocalToUtc({ ...today, hour, minute, second: 0, timeZone });
    // A send time inside quiet hours waits for them to end.
    if (isWithinQuietHours(quietHours, due, timeZone)) {
      due = computeNextQuietHoursEndUtc(quietHours, due, timeZone);
    }
    if (now < due || due < since || today.hour >= LAST_SEND_HOUR) return;

    await forEachPage(
      (cursor) =>
        this.getPrisma().contact.findMany({
          where: {
            customerId: rule.customerId,
            deletedAt: null,
            dateOfBirth: { not: null },
            ...(step.channel === 'Telegram' ? TELEGRAM_CONTACTS : { consentStatus: 'Opted_In' }),
          },
          select: { id: true, name: true, phone: true, dateOfBirth: true },
          orderBy: { id: 'asc' },
          ...cursor,
        }),
      async (contact) => {
        if (!contact.dateOfBirth || !isBirthdayOn(new Date(contact.dateOfBirth), today)) return;
        const cutoff = await importCutoff(this.getPrisma(), rule.customerId, 'contact', contact.id);
        if (cutoff && due < cutoff) return;
        await this.executeAutomationForRecipient({
          automationId: rule.id,
          customerId: rule.customerId,
          recipientName: contact.name,
          recipientPhone: contact.phone,
          contactId: contact.id,
          duplicateKey: `${rule.id}:recipe.birthday:${contact.id}:${today.year}`,
          variables: { name: contact.name },
          now,
          step,
        });
      }
    );
  }

  private async runAppointmentRecipe(context: RecipeContext, steps: RecipeStep[]): Promise<void> {
    const { rule, now, quietHours, timeZone, since } = context;
    const prisma = this.getPrisma();

    // Read from the record on every tick, so cancelling stops and rescheduling resets by itself.
    await forEachPage(
      (cursor) =>
        prisma.appointment.findMany({
          where: {
            customerId: rule.customerId,
            status: { in: ['Scheduled', 'Confirmed', 'Rescheduled'] },
          },
          orderBy: { id: 'asc' },
          ...cursor,
        }),
      async (appointment) => {
        const zone = await this.resolveAppointmentTimeZone(
          prisma,
          rule.customerId,
          appointment.timezone
        );
        const at = parseAppointmentDateTime(
          appointment.scheduledDate,
          appointment.scheduledTime,
          zone
        );
        if (!at || at <= now) return;
        const cutoff = await importCutoff(prisma, rule.customerId, 'appointment', appointment.id);

        for (const step of steps) {
          let key = `${rule.id}:recipe.${step.name}:${appointment.id}`;
          if (step.name === 'confirmation') {
            const bookedAt = appointment.createdAt;
            // A pulled appointment was booked in the client's software, so it gets no confirmation.
            if (cutoff || bookedAt < since || now.getTime() - bookedAt.getTime() > CONFIRMATION_WINDOW_MS) {
              continue;
            }
          } else {
            let due = new Date(at.getTime() - step.hoursBefore * 60 * 60 * 1000);
            const deadline = reminderDeadline(at, step.hoursBefore);
            if (isWithinQuietHours(quietHours, due, timeZone)) {
              const quietEnd = computeNextQuietHoursEndUtc(quietHours, due, timeZone);
              // Waiting would be too late, so it goes just before quiet hours begin.
              due =
                quietEnd <= deadline
                  ? quietEnd
                  : new Date(
                      computeQuietHoursStartUtc(quietHours, due, timeZone).getTime() -
                        PRE_QUIET_MARGIN_MS
                    );
            }
            if (now < due || now > deadline || due < since || (cutoff && due < cutoff)) continue;
            key += `:${at.toISOString()}`;
          }

          await this.executeAutomationForRecipient({
            automationId: rule.id,
            customerId: rule.customerId,
            recipientName: appointment.customerName,
            recipientPhone: appointment.phone,
            contactId: appointment.contactId ?? undefined,
            duplicateKey: key,
            variables: {
              name: appointment.customerName,
              appointmentType: appointment.appointmentType,
              counselorName: appointment.counselorName ?? '',
              date: appointment.scheduledDate,
              time: appointment.scheduledTime,
            },
            now,
            step,
          });
        }
      }
    );
  }
}
