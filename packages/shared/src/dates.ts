import type { DateFormat } from './constants.js';

/** Calendar-date helpers. Dates are ISO `YYYY-MM-DD` strings so they never shift between timezones. */
export type IsoDate = string;

const DAY_MS = 86_400_000;
const toUtc = (d: IsoDate): Date => new Date(`${d}T00:00:00Z`);
const fromUtc = (d: Date): IsoDate => d.toISOString().slice(0, 10);

export const daysInMonth = (year: number, month1: number): number => new Date(Date.UTC(year, month1, 0)).getUTCDate();

/** Builds a date, rolling months over year boundaries and clamping the day to the month's length. */
export const makeDate = (year: number, month1: number, day: number): IsoDate => {
  const base = new Date(Date.UTC(year, month1 - 1, 1));
  const y = base.getUTCFullYear();
  const m = base.getUTCMonth() + 1;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(Math.min(day, daysInMonth(y, m))).padStart(2, '0')}`;
};
export const parts = (d: IsoDate): { year: number; month: number; day: number } => ({
  year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)), day: Number(d.slice(8, 10)),
});
export const addDays = (d: IsoDate, n: number): IsoDate => fromUtc(new Date(toUtc(d).getTime() + n * DAY_MS));
export const diffDays = (a: IsoDate, b: IsoDate): number => Math.round((toUtc(a).getTime() - toUtc(b).getTime()) / DAY_MS);
/** ISO weekday: 1 = Monday ... 7 = Sunday. */
export const isoWeekday = (d: IsoDate): number => toUtc(d).getUTCDay() || 7;
export const monthStart = (d: IsoDate): IsoDate => `${d.slice(0, 7)}-01`;
export const monthEnd = (d: IsoDate): IsoDate => { const p = parts(d); return makeDate(p.year, p.month, 31); };

const zonedParts = (at: Date, tz: string): Record<string, string> => {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  return Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
};
export const dateInTimezone = (at: Date, tz: string): IsoDate => {
  const p = zonedParts(at, tz);
  return `${p.year}-${p.month}-${p.day}`;
};
/**
 * Converts a wall-clock hour on a calendar date in `tz` to the matching UTC instant (DST aware). An hour that does not
 * exist that day (skipped by a daylight-saving change) becomes the first valid time after the gap; an hour that occurs
 * twice (clocks going back) is the earlier one.
 */
export const zonedToUtc = (d: IsoDate, hour: number, tz: string): Date => {
  const wall = Date.parse(`${d}T${String(hour).padStart(2, '0')}:00:00Z`);
  const offsetAt = (ms: number): number => {
    const p = zonedParts(new Date(ms), tz);
    return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - Math.floor(ms / 1000) * 1000;
  };
  let utc = wall - offsetAt(wall);
  utc = wall - offsetAt(utc);
  // In a skipped hour the result lands just before or just after the gap; only "before" needs moving forward.
  const behind = (hour - Number(zonedParts(new Date(utc), tz).hour) + 24) % 24;
  if (behind > 0 && behind <= 12) utc += behind * 3_600_000;
  return new Date(utc);
};
export const isValidTimezone = (tz: string): boolean => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
};

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "December 2026" for a full month, "Q4 2026" for a quarter, otherwise a readable range. */
export const formatPeriod = (start?: IsoDate | null, end?: IsoDate | null): string => {
  if (!start || !end) return 'No period';
  const s = parts(start); const e = parts(end);
  const full = s.day === 1 && end === monthEnd(end);
  const months = (e.year - s.year) * 12 + e.month - s.month + 1;
  if (full && months === 1) return `${MONTH_NAMES[s.month - 1]} ${s.year}`;
  if (full && months === 3 && s.month % 3 === 1) return `Q${(s.month + 2) / 3} ${s.year}`;
  if (full && months === 12 && s.month === 1) return `Year ${s.year}`;
  return `${formatDate(start)} – ${formatDate(end)}`;
};
export const formatDate = (d?: IsoDate | null, pattern: DateFormat = 'dd MMM yyyy'): string => {
  if (!d) return '—';
  const p = parts(d);
  const month = MONTH_NAMES[p.month - 1]!.slice(0, 3);
  switch (pattern) {
    case 'MMM d, yyyy': return `${month} ${p.day}, ${p.year}`;
    case 'dd/MM/yyyy': return `${d.slice(8, 10)}/${d.slice(5, 7)}/${p.year}`;
    case 'MM/dd/yyyy': return `${d.slice(5, 7)}/${d.slice(8, 10)}/${p.year}`;
    case 'yyyy-MM-dd': return d.slice(0, 10);
    default: return `${p.day} ${month} ${p.year}`;
  }
};
