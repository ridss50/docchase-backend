import type { DueRule, Frequency, PeriodRule } from './constants.js';
import { addDays, isoWeekday, makeDate, monthEnd, monthStart, parts, type IsoDate } from './dates.js';

export interface RecurrenceRule {
  frequency: Frequency;
  /** Day of month (1-31, clamped to month end) or ISO weekday (1-7) for weekly rules. */
  generationDay: number;
  startDate: IsoDate;
  endDate?: IsoDate | null;
  periodRule: PeriodRule;
  dueRule: DueRule;
  dueValue: number;
}
export interface Occurrence { runOn: IsoDate; periodStart: IsoDate; periodEnd: IsoDate; dueDate: IsoDate; periodKey: string }

const STEP_MONTHS: Record<Exclude<Frequency, 'weekly'>, number> = { monthly: 1, quarterly: 3, half_yearly: 6, annually: 12 };

/** First run date on or after `from`. Month rules stay anchored to the start month, so month-end clamping never drifts. */
export const nextRunOn = (rule: RecurrenceRule, from: IsoDate): IsoDate | null => {
  const floor = from > rule.startDate ? from : rule.startDate;
  let run: IsoDate;
  if (rule.frequency === 'weekly') {
    run = addDays(floor, (rule.generationDay - isoWeekday(floor) + 7) % 7);
  } else {
    const step = STEP_MONTHS[rule.frequency];
    const s = parts(rule.startDate);
    const f = parts(floor);
    // If the generation day already passed in the start month, the series begins one month later.
    const anchor = makeDate(s.year, s.month, rule.generationDay) >= rule.startDate ? s.month : s.month + 1;
    let k = Math.max(0, Math.floor(((f.year - s.year) * 12 + f.month - anchor) / step));
    run = makeDate(s.year, anchor + k * step, rule.generationDay);
    while (run < floor) { k += 1; run = makeDate(s.year, anchor + k * step, rule.generationDay); }
  }
  return rule.endDate && run > rule.endDate ? null : run;
};

export const occurrenceFor = (rule: RecurrenceRule, runOn: IsoDate): Occurrence => {
  const shift = { previous: -1, current: 0, next: 1 }[rule.periodRule];
  let periodStart: IsoDate;
  let periodEnd: IsoDate;
  if (rule.frequency === 'weekly') {
    periodStart = addDays(runOn, 1 - isoWeekday(runOn) + shift * 7);
    periodEnd = addDays(periodStart, 6);
  } else {
    const step = STEP_MONTHS[rule.frequency];
    const p = parts(monthStart(runOn));
    periodStart = makeDate(p.year, p.month + shift * step, 1);
    const ps = parts(periodStart);
    periodEnd = monthEnd(makeDate(ps.year, ps.month + step - 1, 1));
  }
  let dueDate: IsoDate;
  if (rule.dueRule === 'days_after') dueDate = addDays(runOn, rule.dueValue);
  else {
    const p = parts(runOn);
    dueDate = makeDate(p.year, p.month, rule.dueValue);
    if (dueDate < runOn) dueDate = makeDate(p.year, p.month + 1, rule.dueValue);
  }
  return { runOn, periodStart, periodEnd, dueDate, periodKey: `${periodStart}_${periodEnd}` };
};

export const upcomingOccurrences = (rule: RecurrenceRule, from: IsoDate, count: number): Occurrence[] => {
  const out: Occurrence[] = [];
  let cursor: IsoDate | null = nextRunOn(rule, from);
  while (cursor && out.length < count) {
    out.push(occurrenceFor(rule, cursor));
    cursor = nextRunOn(rule, addDays(cursor, 1));
  }
  return out;
};
