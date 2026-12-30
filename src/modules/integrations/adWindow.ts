import { getLocalPartsInTimeZone, zonedLocalToUtc } from '../automations/automations.service';

/** The calendar days, in the ad account's time zone, that a spend figure covers. Both inclusive. */
export interface AdWindow {
  since: string;
  until: string;
  timeZone: string;
}

export type AdPlatformKey = 'meta' | 'google';

export interface AdRangeOptions {
  startDate?: string;
  endDate?: string;
  datePreset?: string;
}

const shift = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

function localDay(at: Date, timeZone: string): string {
  const p = getLocalPartsInTimeZone(at, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** The days a sync asks Meta and Google for. Null means all time. As on both platforms, "last N days" excludes today. */
export function adWindow(options: AdRangeOptions | undefined, timeZone: string | null | undefined, now = new Date()): AdWindow | null {
  const zone = timeZone || 'UTC';
  const window = (since: string, until: string) => ({ since, until, timeZone: zone });
  if (options?.startDate && options.endDate) return window(options.startDate, options.endDate);

  const today = localDay(now, zone);
  const monthStart = `${today.slice(0, 8)}01`;
  const last = (days: number) => window(shift(today, -days), shift(today, -1));
  switch (options?.datePreset) {
    case 'maximum':
      return null;
    case 'today':
      return window(today, today);
    case 'yesterday':
      return last(1);
    case 'last_7d':
      return last(7);
    case 'last_14d':
      return last(14);
    case 'this_month':
      return window(monthStart, today);
    case 'last_month': {
      const end = shift(monthStart, -1);
      return window(`${end.slice(0, 8)}01`, end);
    }
    default:
      return last(30);
  }
}

/** Meta states the days each figure covers; those win over the days worked out here. */
export function reportedWindow(
  asked: AdWindow | null,
  row: { date_start?: string; date_stop?: string } | undefined
): AdWindow | null {
  return asked && row?.date_start && row.date_stop
    ? { ...asked, since: row.date_start, until: row.date_stop }
    : asked;
}

function startOfDay(day: string, timeZone: string): Date {
  const [year, month, date] = day.split('-').map(Number);
  return zonedLocalToUtc({ year: year!, month: month!, day: date!, hour: 0, minute: 0, timeZone });
}

export interface Bounds {
  gte: Date;
  lt: Date;
}

export const windowBounds = (w: AdWindow): Bounds => ({
  gte: startOfDay(w.since, w.timeZone),
  lt: startOfDay(shift(w.until, 1), w.timeZone),
});

export const platformOf = (value: unknown): AdPlatformKey =>
  String(value ?? '').toLowerCase().includes('google') ? 'google' : 'meta';

/**
 * The period of each platform's synced spend. A platform with no synced campaigns follows the
 * other; with no spend at all there is no period and everything is counted.
 */
export function spendBounds(campaigns: Array<Record<string, unknown>>): Partial<Record<AdPlatformKey, Bounds | null>> {
  const found: Partial<Record<AdPlatformKey, Bounds | null>> = {};
  for (const c of campaigns) {
    const platform = platformOf(c.platform);
    if (platform in found) continue;
    const saved = c.window as AdWindow | null | undefined;
    if (saved === null) found[platform] = null;
    else if (saved) found[platform] = windowBounds(saved);
    // Saved before the period was recorded: every sync then used the last 30 days.
    else if (typeof c.syncedAt === 'string') found[platform] = windowBounds(adWindow(undefined, 'UTC', new Date(c.syncedAt))!);
  }
  if (!('meta' in found) && 'google' in found) found.meta = found.google;
  if (!('google' in found) && 'meta' in found) found.google = found.meta;
  return found;
}
