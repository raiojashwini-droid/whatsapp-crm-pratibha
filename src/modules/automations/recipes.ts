import { z } from 'zod';

/** Recipe settings, kept in `Automation.conditions.recipe`, and the date rules behind them. */

const HOUR_MS = 60 * 60 * 1000;
/** A date reminder that could not go out by this local hour is dropped for the day. */
export const LAST_SEND_HOUR = 21;
/** A booking confirmation is pointless this long after the booking. */
export const CONFIRMATION_WINDOW_MS = 24 * HOUR_MS;

const message = {
  templateId: z.string().uuid().nullable().optional(),
  variableMappings: z.record(z.string(), z.unknown()).optional(),
  telegramText: z.string().max(4096).optional(),
};
/** Absent means WhatsApp. */
const channel = z.enum(['WhatsApp', 'Telegram']).optional();
const reminder = (hoursBefore: number) =>
  z
    .object({
      enabled: z.boolean().default(true),
      hoursBefore: z.number().int().min(1).max(168).default(hoursBefore),
      ...message,
    })
    .default({ enabled: true, hoursBefore });

/** Fee and renewal reminders: any number of messages, each some days from the record's date. */
const datedReminders = (min: number, max: number, defaults: number[]) =>
  z
    .array(
      z.object({
        offsetDays: z.number().int().min(min).max(max),
        enabled: z.boolean().default(true),
        ...message,
      })
    )
    .min(1)
    .max(8)
    .refine((list) => new Set(list.map((r) => r.offsetDays)).size === list.length, {
      message: 'Each reminder needs a different day',
    })
    .default(defaults.map((offsetDays) => ({ offsetDays, enabled: true })));
const sendTime = (fallback: string) =>
  z
    .string()
    .regex(/^([01]\d|20):[0-5]\d$/, 'Send time must be between 00:00 and 20:59')
    .default(fallback);

/** Dates a custom reminder can follow, besides the workspace's own date fields. */
export const BUILTIN_DATE_FIELDS = {
  birth_date: 'Birth date',
  customer_since: 'Customer since',
  plan_start: 'Plan start date',
  plan_expiry: 'Plan expiry date',
  appointment_date: 'Appointment date',
  invoice_due: 'Invoice due date',
} as const;
export type BuiltinDateField = keyof typeof BUILTIN_DATE_FIELDS;
/** These belong to one booking, invoice or plan term, so they do not come round again. */
export const ONE_OFF_FIELDS = new Set<string>(['plan_expiry', 'appointment_date', 'invoice_due']);

export const recipeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('custom'),
    channel,
    dateField: z.object({
      source: z.enum(['builtin', 'own']),
      key: z.string().trim().min(1).max(64),
    }),
    repeat: z.enum(['once', 'monthly', 'yearly']).default('once'),
    sendTime: sendTime('10:00'),
    reminders: datedReminders(-365, 365, [0]),
    stop: z
      .object({
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        maxSends: z.number().int().min(1).max(100).nullable().optional(),
        label: z.string().trim().max(64).nullable().optional(),
      })
      .default({}),
    effectiveFrom: z.string().optional(),
  }),
  z.object({
    kind: z.literal('fee'),
    channel,
    sendTime: sendTime('10:00'),
    reminders: datedReminders(-60, 60, [-7, -1, 0, 3, 7]),
    effectiveFrom: z.string().optional(),
  }),
  z.object({
    kind: z.literal('renewal'),
    channel,
    sendTime: sendTime('10:00'),
    reminders: datedReminders(-365, -1, [-30, -15, -7, -1]),
    effectiveFrom: z.string().optional(),
  }),
  z.object({
    kind: z.literal('birthday'),
    channel,
    sendTime: sendTime('09:00'),
    effectiveFrom: z.string().optional(),
    ...message,
  }),
  z.object({
    kind: z.literal('appointment'),
    channel,
    confirmation: z
      .object({ enabled: z.boolean().default(true), ...message })
      .default({ enabled: true }),
    early: reminder(24),
    late: reminder(2),
    effectiveFrom: z.string().optional(),
  }),
]);

export type Recipe = z.infer<typeof recipeSchema>;
export interface RecipeStep {
  name: string;
  /** An old rule for this event would send the same message, so the two never run together. */
  legacyEvent: string;
  templateId?: string | null;
  variableMappings?: Record<string, unknown>;
  telegramText?: string;
  channel?: 'Telegram';
  hoursBefore: number;
  /** Days from the due or expiry date; negative is before it. */
  offsetDays?: number;
}

export function recipeOf(rule: { conditions?: unknown }): Recipe | null {
  const raw = (rule.conditions as { recipe?: unknown } | null | undefined)?.recipe;
  if (!raw) return null;
  const parsed = recipeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** What a recipe reminds about; two Active recipes may not share it. */
export function subjectOf(recipe: Recipe): string {
  if (recipe.kind === 'birthday') return 'birth_date';
  if (recipe.kind === 'appointment') return 'appointment_date';
  if (recipe.kind === 'fee') return 'invoice_due';
  if (recipe.kind === 'renewal') return 'plan_expiry';
  const { source, key } = recipe.dateField;
  return source === 'builtin' ? key : `own:${key.toLowerCase()}`;
}

/** Events of the old rules that would repeat a custom reminder on a built-in date. */
const OLD_EVENTS: Record<string, string> = {
  birth_date: 'birthday',
  appointment_date: 'appointment.booked|appointment.reminder|appointment.day_reminder',
  invoice_due: 'payment.due',
  plan_expiry: 'renewal',
};

export function enabledSteps(recipe: Recipe): RecipeStep[] {
  const steps = stepsOf(recipe);
  if (recipe.channel !== 'Telegram') return steps;
  return steps.map((step) => ({ ...step, channel: 'Telegram' as const }));
}

function stepsOf(recipe: Recipe): RecipeStep[] {
  if (recipe.kind === 'birthday') {
    const { templateId, variableMappings, telegramText } = recipe;
    return [
      { name: 'birthday', legacyEvent: 'birthday', templateId, variableMappings, telegramText, hoursBefore: 0 },
    ];
  }
  if (recipe.kind === 'fee' || recipe.kind === 'renewal' || recipe.kind === 'custom') {
    const legacyEvent = OLD_EVENTS[subjectOf(recipe)] ?? '';
    return recipe.reminders
      .filter((reminder) => reminder.enabled)
      .map(({ offsetDays, templateId, variableMappings, telegramText }) => ({
        name:
          offsetDays === 0
            ? 'due day'
            : `${Math.abs(offsetDays)} days ${offsetDays < 0 ? 'before' : 'after'}`,
        legacyEvent,
        templateId,
        variableMappings,
        telegramText,
        offsetDays,
        hoursBefore: 0,
      }));
  }
  const all = [
    { name: 'confirmation' as const, legacyEvent: 'appointment.booked', ...recipe.confirmation, hoursBefore: 0 },
    { name: 'early' as const, legacyEvent: 'appointment.reminder', ...recipe.early },
    { name: 'late' as const, legacyEvent: 'appointment.day_reminder', ...recipe.late },
  ];
  return all.filter((step) => step.enabled);
}

/** Changing any of these restarts the "nothing due before this" clock. */
export function timingSignature(recipe: Recipe): string {
  if (recipe.kind === 'custom') {
    const offsets = recipe.reminders.map((x) => [x.offsetDays, x.enabled]);
    return JSON.stringify([recipe.sendTime, recipe.repeat, subjectOf(recipe), offsets]);
  }
  if (recipe.kind === 'fee' || recipe.kind === 'renewal') {
    return JSON.stringify([recipe.sendTime, recipe.reminders.map((r) => [r.offsetDays, r.enabled])]);
  }
  return recipe.kind === 'birthday'
    ? recipe.sendTime
    : JSON.stringify(
        [recipe.confirmation, recipe.early, recipe.late].map((s) => [
          s.enabled,
          'hoursBefore' in s ? s.hoursBefore : 0,
        ])
      );
}

/** 29 February birthdays are celebrated on 28 February in common years. */
export function isBirthdayOn(dob: Date, today: { year: number; month: number; day: number }): boolean {
  const month = dob.getUTCMonth() + 1;
  const day = dob.getUTCDate();
  if (month === today.month && day === today.day) return true;
  const leap = new Date(Date.UTC(today.year, 1, 29)).getUTCMonth() === 1;
  return month === 2 && day === 29 && !leap && today.month === 2 && today.day === 28;
}

/** Whether a date, or its monthly or yearly return, falls on the target day (UTC midnights). */
export function occursOn(base: number, target: number, repeat: 'once' | 'monthly' | 'yearly'): boolean {
  if (repeat === 'once' || target <= base) return base === target;
  const day = new Date(target);
  const parts = { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate() };
  if (repeat === 'yearly') return isBirthdayOn(new Date(base), parts);
  // The 31st falls on the last day of a shorter month.
  const last = new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate();
  return parts.day === Math.min(new Date(base).getUTCDate(), last);
}

/** Latest useful time for a reminder: half its lead time (24h reminder: 12h; 2h reminder: 1h). */
export function reminderDeadline(appointmentAt: Date, hoursBefore: number): Date {
  return new Date(appointmentAt.getTime() - (hoursBefore / 2) * HOUR_MS);
}

export function retryGapMs(hoursBefore: number): number {
  return hoursBefore > 0 && hoursBefore <= 4 ? HOUR_MS / 4 : HOUR_MS;
}
