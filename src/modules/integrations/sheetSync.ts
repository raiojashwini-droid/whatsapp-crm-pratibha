import crypto from 'node:crypto';

/** LD-1 helpers: opt-in proof, row change detection and write-back values. */

export const SHEET_STATUS_HEADER = 'crm status';
export const SHEETS_WRITE_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
/** Kept inside LeadSource.metadata; never sent to or accepted from the browser. */
export const SHEET_STATE_KEY = '_sheetSync';

export type SheetRowCode = 'i' | 'n' | 'x';

export const SHEET_ROW_STATUS: Record<SheetRowCode, string> = {
  i: 'Imported - opted in',
  n: 'Imported - no WhatsApp opt-in',
  x: 'Not imported - invalid phone',
};

export interface SheetSyncState {
  /** spreadsheet + tab; a different one starts a new baseline */
  key: string;
  /** row hash -> result, for rows already processed */
  rows: Record<string, SheetRowCode>;
  /** phone hashes of new rows still waiting for opt-in */
  pending: string[];
}

export function hashValue(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

export function readSheetState(metadata: unknown): SheetSyncState | null {
  const state = (metadata as Record<string, unknown> | null | undefined)?.[SHEET_STATE_KEY] as
    | SheetSyncState
    | undefined;
  return state && typeof state.key === 'string' && state.rows ? state : null;
}

export function withoutSheetState<T>(metadata: T): T {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  const copy = { ...(metadata as Record<string, unknown>) };
  delete copy[SHEET_STATE_KEY];
  return copy as T;
}

/**
 * ISO (2026-03-25T10:30:00+05:30) or DD/MM/YYYY [HH:mm[:ss] [AM|PM]].
 * A value without a time zone is read as IST. Returns null for anything else.
 */
export function parseOptInTimestamp(raw: string, now = new Date()): Date | null {
  const value = String(raw || '').trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(value);
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i.exec(value);
  if (!iso && !dmy) return null;

  const [year, month, day] = iso
    ? [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    : [Number(dmy![3]), Number(dmy![2]), Number(dmy![1])];
  let hour = Number((iso ? iso[4] : dmy![4]) || 0);
  const minute = Number((iso ? iso[5] : dmy![5]) || 0);
  const second = Number((iso ? iso[6] : dmy![6]) || 0);
  const meridiem = dmy?.[7]?.toUpperCase();
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem === 'PM' ? 12 : 0);
  }

  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // Rejects 31/02, month 13, hour 25 and the like.
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() !== month - 1 ||
    wall.getUTCDate() !== day ||
    wall.getUTCHours() !== hour ||
    wall.getUTCMinutes() !== minute
  ) {
    return null;
  }

  const zone = iso?.[7]?.toUpperCase() ?? '+05:30';
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    offsetMinutes = (zone.startsWith('-') ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
  }
  const result = new Date(wall.getTime() - offsetMinutes * 60_000);
  // A consent given in the future is not proof (one day of slack for clock differences).
  return result.getTime() > now.getTime() + 86_400_000 ? null : result;
}

export function isOptInText(raw: string): boolean {
  const value = String(raw || '').trim();
  return value !== '' && !/^(no|n|false|0|none|na|n\/a|-+|not opted.*|opted.?out)$/i.test(value);
}
