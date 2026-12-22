import {
  addDays, avoidWeekend, calculateProgress, dateInTimezone, deriveItemStatus, deriveRequestStatus, formatPeriod, needsReminder, nextRunOn, occurrenceFor, planReminders, renderTemplate, unknownVariables, upcomingOccurrences, zonedToUtc,
  type ItemStatus, type RecurrenceRule,
} from '@docchase/shared';

const rule = (r: Partial<RecurrenceRule> = {}): RecurrenceRule => ({ frequency: 'monthly', generationDay: 1, startDate: '2026-12-15', periodRule: 'previous', dueRule: 'day_of_month', dueValue: 7, ...r });
const list = (spec: Partial<Record<ItemStatus, number>>, isRequired = true) => Object.entries(spec).flatMap(([status, n]) => Array.from({ length: n }, () => ({ isRequired, status: status as ItemStatus })));

describe('progress', () => {
  it('matches the 10 / 8 / 6 example', () => expect(calculateProgress(list({ approved: 6, under_review: 2, pending: 2 }))).toMatchObject({ requiredTotal: 10, submitted: 8, approved: 6, missing: 2, submissionPercent: 80, approvalPercent: 60 }));
  it('treats rejected as outstanding and ignores optional and waived items', () => expect(calculateProgress([...list({ approved: 1, rejected: 1, not_applicable: 3 }), ...list({ pending: 5 }, false)])).toMatchObject({ requiredTotal: 2, submitted: 1, missing: 1, submissionPercent: 50 }));
  it('handles zero required documents', () => expect(calculateProgress(list({ pending: 2 }, false))).toMatchObject({ requiredTotal: 0, submissionPercent: 0, approvalPercent: 0 }));
});
describe('status rules', () => {
  it('derives item status from documents', () => {
    expect(deriveItemStatus([], 1, false)).toBe('pending');
    expect(deriveItemStatus(['approved'], 2, false)).toBe('pending');
    expect(deriveItemStatus(['approved', 'rejected'], 1, false)).toBe('rejected');
    expect(deriveItemStatus(['approved', 'under_review'], 1, false)).toBe('under_review');
    expect(deriveItemStatus(['approved'], 1, false)).toBe('approved');
    expect(deriveItemStatus(['approved'], 1, true)).toBe('not_applicable');
  });
  const c = { requiredTotal: 2, requiredApproved: 0, waived: 0, rejected: 0, underReview: 0, documents: 1 };
  it('moves through the lifecycle', () => {
    expect(deriveRequestStatus('sent', 'viewed', { ...c, documents: 0 })).toBe('viewed');
    expect(deriveRequestStatus('viewed', 'client_upload', c)).toBe('in_progress');
    expect(deriveRequestStatus('in_progress', 'client_submit', c)).toBe('submitted');
    expect(deriveRequestStatus('submitted', 'review', { ...c, rejected: 1 })).toBe('changes_requested');
    expect(deriveRequestStatus('changes_requested', 'client_upload', { ...c, underReview: 1 })).toBe('under_review');
    expect(deriveRequestStatus('under_review', 'review', { ...c, requiredApproved: 2 })).toBe('completed');
  });
  it('never completes drafts or requests with nothing decided', () => {
    expect(deriveRequestStatus('draft', 'staff_change', { ...c, requiredTotal: 0 })).toBe('draft');
    expect(deriveRequestStatus('sent', 'staff_change', { ...c, requiredTotal: 0, documents: 0 })).toBe('sent');
  });
});
describe('recurrence', () => {
  it('generates December 2026 bookkeeping on 1 January 2027', () => {
    expect(nextRunOn(rule(), '2026-12-15')).toBe('2027-01-01');
    expect(occurrenceFor(rule(), '2027-01-01')).toMatchObject({ periodStart: '2026-12-01', periodEnd: '2026-12-31', dueDate: '2027-01-07' });
  });
  it('clamps month ends without drifting, including leap years', () => expect(upcomingOccurrences(rule({ generationDay: 31, startDate: '2028-01-31' }), '2028-01-01', 4).map((o) => o.runOn)).toEqual(['2028-01-31', '2028-02-29', '2028-03-31', '2028-04-30']));
  it('supports weekly, quarterly, half-yearly and annual schedules', () => {
    expect(upcomingOccurrences(rule({ frequency: 'weekly', generationDay: 1, dueRule: 'days_after', dueValue: 3, startDate: '2026-12-16' }), '2026-12-16', 2)).toMatchObject([{ runOn: '2026-12-21', periodStart: '2026-12-14', periodEnd: '2026-12-20', dueDate: '2026-12-24' }, { runOn: '2026-12-28' }]);
    expect(occurrenceFor(rule({ frequency: 'quarterly', startDate: '2027-01-01' }), '2027-01-01')).toMatchObject({ periodStart: '2026-10-01', periodEnd: '2026-12-31' });
    expect(upcomingOccurrences(rule({ frequency: 'half_yearly', startDate: '2027-01-01' }), '2027-01-01', 2).map((o) => o.runOn)).toEqual(['2027-01-01', '2027-07-01']);
    expect(upcomingOccurrences(rule({ frequency: 'annually', generationDay: 29, startDate: '2028-02-29' }), '2028-02-01', 2).map((o) => o.runOn)).toEqual(['2028-02-29', '2029-02-28']);
  });
  it('stops at the end date', () => expect(upcomingOccurrences(rule({ endDate: '2027-02-01' }), '2026-12-01', 5)).toHaveLength(2));
});
describe('timezones', () => {
  it('converts wall time across DST', () => {
    expect(zonedToUtc('2026-07-01', 9, 'America/New_York').toISOString()).toBe('2026-07-01T13:00:00.000Z');
    expect(zonedToUtc('2026-12-01', 9, 'America/New_York').toISOString()).toBe('2026-12-01T14:00:00.000Z');
    expect(zonedToUtc('2026-12-01', 9, 'Asia/Kolkata').toISOString()).toBe('2026-12-01T03:30:00.000Z');
  });
  it('finds the local calendar date', () => expect(dateInTimezone(new Date('2026-12-31T20:00:00Z'), 'Asia/Kolkata')).toBe('2027-01-01'));
});
describe('reminders', () => {
  const plan = (o = {}) => planReminders({ dueDate: '2027-01-07', offsets: [-3, -1, 0, 2, 5, 10], timezone: 'UTC', hour: 9, excludeWeekends: false, escalationOffset: 10, now: new Date('2026-12-21T00:00:00Z'), ...o });
  it('builds the default sequence with an escalation', () => { expect(plan()).toHaveLength(7); expect(plan()[0]).toMatchObject({ offsetDays: -3, localDate: '2027-01-04' }); expect(plan().at(-1)).toMatchObject({ audience: 'accountant' }); });
  it('skips moments that already passed', () => expect(plan({ now: new Date('2027-01-08T00:00:00Z') }).map((p) => p.offsetDays)).toEqual([2, 5, 10, 10]));
  it('moves weekend reminders and merges collisions', () => { expect(avoidWeekend('2027-01-09', 2)).toBe('2027-01-11'); expect(avoidWeekend('2027-01-09', -2)).toBe('2027-01-08'); expect(plan({ offsets: [2, 3], excludeWeekends: true, escalationOffset: null })).toHaveLength(1); });
  it('only targets required, missing or rejected items', () => {
    expect((['pending', 'rejected', 'uploaded', 'under_review', 'approved', 'not_applicable'] as const).filter((status) => needsReminder({ isRequired: true, status }))).toEqual(['pending', 'rejected']);
    expect(needsReminder({ isRequired: false, status: 'pending' })).toBe(false);
    expect(needsReminder({ isRequired: true, status: 'pending', unavailableAt: new Date() })).toBe(false);
  });
});
describe('text helpers', () => {
  it('formats periods', () => expect([formatPeriod('2026-12-01', '2026-12-31'), formatPeriod('2026-10-01', '2026-12-31'), formatPeriod('2026-01-01', '2026-12-31')]).toEqual(['December 2026', 'Q4 2026', 'Year 2026']));
  it('renders variables and reports unknown ones', () => { expect(renderTemplate('Hi {{ client_name }} {{x}}', { client_name: '$& Ann' })).toBe('Hi $& Ann {{x}}'); expect(unknownVariables('{{client_name}} {{password}}')).toEqual(['password']); });
  it('adds days over a leap day', () => expect(addDays('2028-02-28', 2)).toBe('2028-03-01'));
});
