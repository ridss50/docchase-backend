import { OPEN_REQUEST_STATUSES, addDays, diffDays, isValidTimezone, nextRunOn, occurrenceFor, type IsoDate, type Occurrence, type RecurrenceRule, type RequestStatus } from '@docchase/shared';

/**
 * The decisions of scheduled automation, as pure functions so they can be tested with fixed clocks and reused by the dry
 * run. Everything is calculated in the relevant local timezone; nothing depends on the server's own timezone.
 */

/** A due reminder is sent only within this window after its planned moment; older ones count as missed. */
export const REMINDER_GRACE_MS = 36 * 3_600_000;
/** A recurring occurrence is generated only if it fell due at most this many days ago; older ones count as missed. */
export const RECURRING_CATCH_UP_DAYS = 7;

/** The first valid IANA timezone of the candidates (schedule, then organization), else UTC. */
export const resolveTimezone = (...candidates: (string | null | undefined)[]): string => candidates.find((tz): tz is string => !!tz && isValidTimezone(tz)) ?? 'UTC';

export const hourInTimezone = (at: Date, timezone: string): number =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone: resolveTimezone(timezone), hourCycle: 'h23', hour: '2-digit' }).format(at));

/** Whether a local hour falls in the quiet window [start, end). The window may wrap midnight (20 -> 7). */
export const inQuietHours = (hour: number, start: number | null | undefined, end: number | null | undefined): boolean => {
  if (start === null || start === undefined || end === null || end === undefined || start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
};

export interface CatchUpPlan {
  /** Occurrences that fell due but will not be generated: superseded by a later one, or too old. */
  missed: Occurrence[];
  /** The one occurrence to generate now, if any. */
  generate: Occurrence | null;
  /** The schedule's next run date after everything above, or null when the series has ended. */
  nextRunOn: IsoDate | null;
}
/**
 * What a recurring schedule should do now. An occurrence is due once its run date has arrived in the schedule's
 * timezone and the local send hour has passed. After downtime only the most recent due occurrence is generated, and
 * only if it is at most RECURRING_CATCH_UP_DAYS old; every other missed occurrence is recorded, never sent late.
 */
export function catchUpPlan(rule: RecurrenceRule, next: IsoDate | null, today: IsoDate, hour: number, sendHour: number): CatchUpPlan {
  const due: Occurrence[] = [];
  let cursor = next;
  while (cursor && (cursor < today || (cursor === today && hour >= sendHour)) && due.length < 1000) {
    due.push(occurrenceFor(rule, cursor));
    cursor = nextRunOn(rule, addDays(cursor, 1));
  }
  if (!due.length) return { missed: [], generate: null, nextRunOn: next };
  const latest = due[due.length - 1]!;
  const fresh = diffDays(today, latest.runOn) <= RECURRING_CATCH_UP_DAYS;
  return { missed: fresh ? due.slice(0, -1) : due, generate: fresh ? latest : null, nextRunOn: cursor };
}

export interface ReminderFacts {
  requestStatus: RequestStatus; requestArchived: boolean; clientArchived: boolean; paused: boolean; audience: 'client' | 'accountant';
  pendingCount: number; sentCount: number; maxReminders: number; scheduledFor: Date; now: Date;
  /** A more recent reminder for the same request and audience is also due. */
  replaced: boolean;
}
/**
 * Why a due reminder must not be sent, or null when it should be. Checked again inside the locked transaction right
 * before the email is queued. "Nothing is missing" covers requests where every required document was uploaded and
 * waits for staff review: those are not chased.
 */
export function reminderSkipReason(f: ReminderFacts): string | null {
  if (!OPEN_REQUEST_STATUSES.includes(f.requestStatus)) return `Request is ${f.requestStatus}`;
  if (f.requestArchived) return 'Request is archived';
  if (f.clientArchived) return 'Client is archived';
  if (f.paused) return 'Reminders are paused';
  if (f.replaced) return 'Replaced by a more recent reminder';
  if (f.now.getTime() - f.scheduledFor.getTime() > REMINDER_GRACE_MS) return 'Missed: automation was not running when it was due';
  if (f.pendingCount === 0) return 'Nothing is missing';
  if (f.audience === 'client' && f.sentCount >= f.maxReminders) return 'Reminder limit reached';
  return null;
}

/**
 * Adds repeated overdue reminders: after the last configured offset (or the due date), every `repeatDays` days, up to
 * 120 days overdue and never beyond the maximum number of reminders.
 */
export function withOverdueRepeats(offsets: number[], repeatDays: number | null | undefined, maxReminders: number): number[] {
  const base = [...new Set(offsets)].sort((a, b) => a - b);
  if (!repeatDays) return base;
  const out = [...base];
  for (let day = Math.max(0, ...base) + repeatDays; day <= 120 && out.length < Math.max(maxReminders, base.length); day += repeatDays) out.push(day);
  return out;
}
