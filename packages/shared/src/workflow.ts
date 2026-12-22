import type { DocumentStatus, ItemStatus, RequestStatus } from './constants.js';
import { addDays, dateInTimezone, isoWeekday, zonedToUtc, type IsoDate } from './dates.js';

export interface ItemForProgress { isRequired: boolean; status: ItemStatus }
export interface Progress {
  requiredTotal: number; submitted: number; approved: number; missing: number; rejected: number;
  submissionPercent: number; approvalPercent: number;
}
const SUBMITTED: readonly ItemStatus[] = ['uploaded', 'under_review', 'approved'];
export const percent = (n: number, total: number): number => (total > 0 ? Math.round((n / total) * 100) : 0);

/** Waived (not applicable) and optional items are excluded from both numerator and denominator. */
export const calculateProgress = (items: readonly ItemForProgress[]): Progress => {
  const required = items.filter((i) => i.isRequired && i.status !== 'not_applicable');
  const submitted = required.filter((i) => SUBMITTED.includes(i.status)).length;
  const approved = required.filter((i) => i.status === 'approved').length;
  return {
    requiredTotal: required.length, submitted, approved,
    missing: required.length - submitted,
    rejected: required.filter((i) => i.status === 'rejected').length,
    submissionPercent: percent(submitted, required.length), approvalPercent: percent(approved, required.length),
  };
};

/** Item status follows its live documents: rejected > too few files > uploaded > under review > approved. */
export const deriveItemStatus = (docs: readonly DocumentStatus[], minFiles: number, waived: boolean): ItemStatus => {
  if (waived) return 'not_applicable';
  if (docs.includes('rejected')) return 'rejected';
  if (docs.length < Math.max(1, minFiles)) return 'pending';
  if (docs.includes('uploaded')) return 'uploaded';
  if (docs.includes('under_review')) return 'under_review';
  return 'approved';
};

export type RequestEvent = 'viewed' | 'client_upload' | 'client_submit' | 'review' | 'staff_change';
export interface RequestCounts { requiredTotal: number; requiredApproved: number; waived: number; rejected: number; underReview: number; documents: number }

/** Pure lifecycle transition. Draft, cancelled and completed requests only move through explicit actions. */
export const deriveRequestStatus = (current: RequestStatus, event: RequestEvent, c: RequestCounts): RequestStatus => {
  if (current === 'draft' || current === 'cancelled' || current === 'completed') return current;
  if (event === 'viewed') return current === 'sent' ? 'viewed' : current;
  // Nothing decided yet means nothing to complete: an all-optional request needs an explicit "Mark complete".
  if ((event === 'review' || event === 'staff_change') && c.requiredApproved + c.waived > 0 && c.requiredApproved === c.requiredTotal) return 'completed';
  if (c.rejected > 0) return 'changes_requested';
  if (event === 'client_submit') return 'submitted';
  if (event === 'review') return c.underReview > 0 ? 'under_review' : 'in_progress';
  if (current === 'changes_requested') return c.underReview > 0 ? 'under_review' : 'in_progress';
  if (event === 'client_upload' && (current === 'sent' || current === 'viewed')) return c.documents > 0 ? 'in_progress' : current;
  return current;
};

export interface ReminderPlanInput {
  dueDate: IsoDate; offsets: readonly number[]; timezone: string; hour: number; excludeWeekends: boolean;
  escalationOffset?: number | null; now: Date;
}
export interface PlannedReminder { offsetDays: number; audience: 'client' | 'accountant'; localDate: IsoDate; scheduledFor: Date }

/** Weekend dates before the deadline move back to Friday; on or after the deadline they move to Monday. */
export const avoidWeekend = (d: IsoDate, offset: number): IsoDate => {
  const wd = isoWeekday(d);
  if (wd < 6) return d;
  return offset < 0 ? addDays(d, 5 - wd) : addDays(d, 8 - wd);
};
export const planReminders = (p: ReminderPlanInput): PlannedReminder[] => {
  const byDate = new Map<string, PlannedReminder>();
  const add = (offsetDays: number, audience: PlannedReminder['audience']): void => {
    const raw = addDays(p.dueDate, offsetDays);
    const localDate = p.excludeWeekends ? avoidWeekend(raw, offsetDays) : raw;
    const scheduledFor = zonedToUtc(localDate, p.hour, p.timezone);
    // Offsets whose moment already passed are skipped, never sent as a burst.
    if (scheduledFor <= p.now) return;
    byDate.set(`${audience}:${localDate}`, { offsetDays, audience, localDate, scheduledFor });
  };
  [...new Set(p.offsets)].sort((a, b) => a - b).forEach((o) => add(o, 'client'));
  if (p.escalationOffset !== null && p.escalationOffset !== undefined) add(p.escalationOffset, 'accountant');
  return [...byDate.values()].sort((a, b) => a.scheduledFor.getTime() - b.scheduledFor.getTime());
};

export interface ReminderCandidate { isRequired: boolean; status: ItemStatus; unavailableAt?: unknown }
/** Only required, missing or rejected items the client has not already flagged as unavailable. */
export const needsReminder = (i: ReminderCandidate): boolean =>
  i.isRequired && (i.status === 'rejected' || (i.status === 'pending' && !i.unavailableAt));

export const isOverdue = (dueDate: IsoDate | null, status: RequestStatus, now: Date, tz: string): boolean =>
  !!dueDate && !['draft', 'completed', 'cancelled'].includes(status) && dueDate < dateInTimezone(now, tz);
