import { dateInTimezone, occurrenceFor, planReminders, upcomingOccurrences, zonedToUtc, type RecurrenceRule, type RequestStatus } from '@docchase/shared';
import { parseEnv } from '../../src/config/app-config';
import { REMINDER_GRACE_MS, catchUpPlan, hourInTimezone, inQuietHours, reminderSkipReason, resolveTimezone, withOverdueRepeats, type ReminderFacts } from '../../src/jobs/automation-rules';

const monthly = (over: Partial<RecurrenceRule> = {}): RecurrenceRule => ({ frequency: 'monthly', generationDay: 1, startDate: '2026-01-01', endDate: null, periodRule: 'previous', dueRule: 'day_of_month', dueValue: 7, ...over });

describe('recurring schedules', () => {
  it('generates the previous month on the 1st, once the send hour has passed', () => {
    const rule = monthly();
    expect(catchUpPlan(rule, '2027-01-01', '2027-01-01', 8, 9)).toEqual({ missed: [], generate: null, nextRunOn: '2027-01-01' });
    const plan = catchUpPlan(rule, '2027-01-01', '2027-01-01', 9, 9);
    expect(plan.generate).toEqual({ runOn: '2027-01-01', periodStart: '2026-12-01', periodEnd: '2026-12-31', dueDate: '2027-01-07', periodKey: '2026-12-01_2026-12-31' });
    expect(plan.nextRunOn).toBe('2027-02-01');
  });
  it('rolls over January and December boundaries', () => {
    expect(occurrenceFor(monthly(), '2027-01-01')).toMatchObject({ periodStart: '2026-12-01', periodEnd: '2026-12-31' });
    expect(occurrenceFor(monthly({ periodRule: 'current' }), '2026-12-01')).toMatchObject({ periodStart: '2026-12-01', periodEnd: '2026-12-31', dueDate: '2026-12-07' });
    expect(occurrenceFor(monthly({ dueValue: 5 }), '2026-12-20')).toMatchObject({ dueDate: '2027-01-05' });
    expect(occurrenceFor(monthly({ frequency: 'quarterly' }), '2027-01-05')).toMatchObject({ periodStart: '2026-10-01', periodEnd: '2026-12-31' });
    expect(occurrenceFor(monthly({ frequency: 'half_yearly' }), '2027-01-01')).toMatchObject({ periodStart: '2026-07-01', periodEnd: '2026-12-31' });
    expect(occurrenceFor(monthly({ frequency: 'annually' }), '2027-01-01')).toMatchObject({ periodStart: '2026-01-01', periodEnd: '2026-12-31' });
  });
  it('clamps the 29th, 30th and 31st to short months and leap years without drifting', () => {
    for (const day of [29, 30, 31]) {
      const runs = upcomingOccurrences(monthly({ generationDay: day, startDate: '2027-01-01' }), '2027-01-01', 4).map((o) => o.runOn);
      expect(runs).toEqual([`2027-01-${day}`, '2027-02-28', `2027-03-${day}`, day === 31 ? '2027-04-30' : `2027-04-${day}`]);
    }
    expect(upcomingOccurrences(monthly({ generationDay: 31, startDate: '2028-01-15' }), '2028-01-15', 2).map((o) => o.runOn)).toEqual(['2028-01-31', '2028-02-29']);
    expect(occurrenceFor(monthly({ dueValue: 31, periodRule: 'current' }), '2028-02-01').dueDate).toBe('2028-02-29');
    expect(occurrenceFor(monthly(), '2028-03-01')).toMatchObject({ periodStart: '2028-02-01', periodEnd: '2028-02-29' });
  });
  it('after downtime generates only the most recent period and records the rest as missed', () => {
    const plan = catchUpPlan(monthly(), '2026-11-01', '2027-01-03', 10, 9);
    expect(plan.missed.map((o) => o.runOn)).toEqual(['2026-11-01', '2026-12-01']);
    expect(plan.generate?.periodKey).toBe('2026-12-01_2026-12-31');
    expect(plan.nextRunOn).toBe('2027-02-01');
  });
  it('never generates a period that fell due more than 7 days ago', () => {
    const plan = catchUpPlan(monthly(), '2026-12-01', '2026-12-09', 10, 9);
    expect(plan.generate).toBeNull();
    expect(plan.missed.map((o) => o.runOn)).toEqual(['2026-12-01']);
    expect(plan.nextRunOn).toBe('2027-01-01');
    expect(catchUpPlan(monthly(), '2026-12-01', '2026-12-08', 10, 9).generate?.runOn).toBe('2026-12-01');
  });
  it('stops at the end date and handles weekly schedules', () => {
    expect(catchUpPlan(monthly({ endDate: '2027-01-15' }), '2027-01-01', '2027-01-01', 10, 9).nextRunOn).toBeNull();
    const weekly: RecurrenceRule = { ...monthly(), frequency: 'weekly', generationDay: 1 };
    expect(catchUpPlan(weekly, '2027-01-04', '2027-01-04', 9, 9).generate).toMatchObject({ periodStart: '2026-12-28', periodEnd: '2027-01-03' });
  });
});

describe('time zones', () => {
  it('treats Asia/Calcutta and Asia/Kolkata the same', () => {
    const at = new Date('2026-12-31T19:00:00Z');
    for (const tz of ['Asia/Calcutta', 'Asia/Kolkata']) {
      expect(dateInTimezone(at, tz)).toBe('2027-01-01');
      expect(hourInTimezone(at, tz)).toBe(0);
      expect(zonedToUtc('2027-01-01', 9, tz).toISOString()).toBe('2027-01-01T03:30:00.000Z');
    }
    expect(planReminders({ dueDate: '2027-01-10', offsets: [-1], timezone: 'Asia/Calcutta', hour: 9, excludeWeekends: false, escalationOffset: null, now: new Date('2027-01-01T00:00:00Z') })[0]!.scheduledFor.toISOString()).toBe('2027-01-09T03:30:00.000Z');
  });
  it('follows daylight saving time, moving a skipped hour forward and taking the earlier of a repeated one', () => {
    expect(zonedToUtc('2027-01-15', 9, 'America/New_York').toISOString()).toBe('2027-01-15T14:00:00.000Z');
    expect(zonedToUtc('2027-07-15', 9, 'America/New_York').toISOString()).toBe('2027-07-15T13:00:00.000Z');
    expect(zonedToUtc('2027-03-14', 2, 'America/New_York').toISOString()).toBe('2027-03-14T07:00:00.000Z');
    expect(zonedToUtc('2026-11-01', 1, 'America/New_York').toISOString()).toBe('2026-11-01T05:00:00.000Z');
    expect(zonedToUtc('2027-03-28', 1, 'Europe/London').toISOString()).toBe('2027-03-28T01:00:00.000Z');
    expect(zonedToUtc('2027-06-01', 9, 'Europe/London').toISOString()).toBe('2027-06-01T08:00:00.000Z');
    expect(zonedToUtc('2026-10-04', 2, 'Australia/Sydney').toISOString()).toBe('2026-10-03T16:00:00.000Z');
    expect(zonedToUtc('2027-01-01', 9, 'Asia/Dubai').toISOString()).toBe('2027-01-01T05:00:00.000Z');
  });
  it('prefers the schedule timezone, then the organization, then UTC, and never the server', () => {
    expect(resolveTimezone('Asia/Dubai', 'Europe/London')).toBe('Asia/Dubai');
    expect(resolveTimezone('Not/AZone', 'Europe/London')).toBe('Europe/London');
    expect(resolveTimezone(null, undefined)).toBe('UTC');
    expect(hourInTimezone(new Date('2027-01-01T10:00:00Z'), 'Not/AZone')).toBe(10);
  });
  it('applies quiet hours, including windows across midnight', () => {
    expect(inQuietHours(21, 20, 7)).toBe(true);
    expect(inQuietHours(6, 20, 7)).toBe(true);
    expect(inQuietHours(7, 20, 7)).toBe(false);
    expect(inQuietHours(12, 12, 14)).toBe(true);
    expect(inQuietHours(14, 12, 14)).toBe(false);
    expect(inQuietHours(3, null, null)).toBe(false);
  });
});

describe('reminder eligibility', () => {
  const now = new Date('2027-01-10T10:00:00Z');
  const facts = (over: Partial<ReminderFacts> = {}): ReminderFacts => ({ requestStatus: 'sent', requestArchived: false, clientArchived: false, paused: false, audience: 'client', pendingCount: 2, sentCount: 0, maxReminders: 5, scheduledFor: new Date('2027-01-10T09:00:00Z'), now, replaced: false, ...over });
  it('sends only for open requests with something still missing', () => {
    expect(reminderSkipReason(facts())).toBeNull();
    for (const s of ['completed', 'cancelled', 'draft'] as RequestStatus[]) expect(reminderSkipReason(facts({ requestStatus: s }))).toBe(`Request is ${s}`);
    expect(reminderSkipReason(facts({ requestArchived: true }))).toBe('Request is archived');
    expect(reminderSkipReason(facts({ clientArchived: true }))).toBe('Client is archived');
    expect(reminderSkipReason(facts({ paused: true }))).toBe('Reminders are paused');
    // Everything uploaded and waiting for staff review: nothing is chased.
    expect(reminderSkipReason(facts({ pendingCount: 0 }))).toBe('Nothing is missing');
    expect(reminderSkipReason(facts({ sentCount: 5 }))).toBe('Reminder limit reached');
    expect(reminderSkipReason(facts({ sentCount: 5, audience: 'accountant' }))).toBeNull();
  });
  it('sends one reminder after downtime and never a stale one', () => {
    expect(reminderSkipReason(facts({ replaced: true }))).toBe('Replaced by a more recent reminder');
    expect(reminderSkipReason(facts({ scheduledFor: new Date(now.getTime() - REMINDER_GRACE_MS - 1000) }))).toMatch(/^Missed/);
    expect(reminderSkipReason(facts({ scheduledFor: new Date(now.getTime() - REMINDER_GRACE_MS + 1000) }))).toBeNull();
  });
  it('adds repeated overdue reminders within the maximum', () => {
    expect(withOverdueRepeats([-3, -1, 0, 2], null, 10)).toEqual([-3, -1, 0, 2]);
    expect(withOverdueRepeats([-3, 0, 2], 3, 6)).toEqual([-3, 0, 2, 5, 8, 11]);
    expect(withOverdueRepeats([-7, -3], 7, 4)).toEqual([-7, -3, 7, 14]);
    expect(withOverdueRepeats([110], 7, 50)).toEqual([110, 117]);
  });
});

describe('automation configuration', () => {
  const BASE = { DATABASE_URL: 'postgresql://u:p@localhost:5432/docchase_test', SESSION_SECRET: 'x'.repeat(32) };
  it('is off by default and needs a strong scheduler secret', () => {
    expect(parseEnv(BASE)).toMatchObject({ AUTOMATION_ENABLED: false, AUTOMATION_BATCH_SIZE: 25, AUTOMATION_CONCURRENCY: 1, AUTOMATION_MAX_RUNTIME_MS: 25_000 });
    expect(() => parseEnv({ ...BASE, AUTOMATION_SCHEDULER_SECRET: 'short-secret' })).toThrow(/AUTOMATION_SCHEDULER_SECRET: must be at least 32 characters/);
    expect(() => parseEnv({ ...BASE, AUTOMATION_BATCH_SIZE: '1000' })).toThrow(/AUTOMATION_BATCH_SIZE/);
    expect(() => parseEnv({ ...BASE, AUTOMATION_CONCURRENCY: '10' })).toThrow(/AUTOMATION_CONCURRENCY/);
    expect(parseEnv({ ...BASE, AUTOMATION_ENABLED: 'true' }).AUTOMATION_ENABLED).toBe(true);
  });
});
