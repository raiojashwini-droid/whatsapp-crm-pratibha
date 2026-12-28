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
};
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

export const recipeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('fee'),
    sendTime: sendTime('10:00'),
    reminders: datedReminders(-60, 60, [-7, -1, 0, 3, 7]),
    effectiveFrom: z.string().optional(),
  }),
  z.object({
    kind: z.literal('renewal'),
    sendTime: sendTime('10:00'),
    reminders: datedReminders(-365, -1, [-30, -15, -7, -1]),
    effectiveFrom: z.string().optional(),
  }),
  z.object({
    kind: z.literal('birthday'),
    sendTime: sendTime('09:00'),
    effectiveFrom: z.string().optional(),
    ...message,
  }),
  z.object({
    kind: z.literal('appointment'),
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

export function enabledSteps(recipe: Recipe): RecipeStep[] {
  if (recipe.kind === 'birthday') {
    const { templateId, variableMappings } = recipe;
    return [{ name: 'birthday', legacyEvent: 'birthday', templateId, variableMappings, hoursBefore: 0 }];
  }
  if (recipe.kind === 'fee' || recipe.kind === 'renewal') {
    const legacyEvent = recipe.kind === 'fee' ? 'payment.due' : 'renewal';
    return recipe.reminders
      .filter((reminder) => reminder.enabled)
      .map(({ offsetDays, templateId, variableMappings }) => ({
        name:
          offsetDays === 0
            ? 'due day'
            : `${Math.abs(offsetDays)} days ${offsetDays < 0 ? 'before' : 'after'}`,
        legacyEvent,
        templateId,
        variableMappings,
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

/** Latest useful time for a reminder: half its lead time (24h reminder: 12h; 2h reminder: 1h). */
export function reminderDeadline(appointmentAt: Date, hoursBefore: number): Date {
  return new Date(appointmentAt.getTime() - (hoursBefore / 2) * HOUR_MS);
}

export function retryGapMs(hoursBefore: number): number {
  return hoursBefore > 0 && hoursBefore <= 4 ? HOUR_MS / 4 : HOUR_MS;
}
