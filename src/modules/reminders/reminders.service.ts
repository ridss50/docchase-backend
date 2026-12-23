import { Injectable, Logger } from '@nestjs/common';
import { OPEN_REQUEST_STATUSES, dateInTimezone, formatDate, planReminders, type RequestStatus } from '@docchase/shared';
import type { Page, ReminderRow } from '@docchase/types';
import type { requestListQuery } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope, likePattern, orgToday, paginate } from '../../database/sql';
import { TransactionService } from '../../database/transaction.service';
import { OutboxService } from '../../mail/outbox.service';
import { ActivityService } from '../audit-logs/activity.service';
import { ClientAccess } from '../clients/client-access';
import { NotificationsService } from '../notifications/notifications.service';
import { hourInTimezone, inQuietHours, reminderSkipReason, resolveTimezone, withOverdueRepeats } from '../../jobs/automation-rules';
import { mapLimit } from '../../jobs/map-limit';
import { DEADLINE_CANDIDATES, DUE_REMINDERS, LOAD_DUE, LOAD_PLAN, REMINDER_FROM, REMINDER_OPEN, REMINDER_SELECT } from './reminders.queries';

interface DueRow {
  id: string; organizationId: string; requestId: string; audience: 'client' | 'accountant'; dueDate: string; scheduledFor: Date; status: RequestStatus; title: string; clientId: string; remindersPaused: boolean; archivedAt: Date | null;
  maxReminders: number; assignedUserId: string | null; companyName: string; clientArchived: boolean; timezone: string; automationEnabled: boolean; quietHoursStart: number | null; quietHoursEnd: number | null;
  pendingCount: number; sentCount: number; replaced: boolean;
}
/** What happened (or, in a dry run, would happen) to one due reminder. Ids only: no names or addresses. */
export interface ReminderDecision {
  reminderId: string; organizationId: string; requestId: string; audience: 'client' | 'accountant'; scheduledFor: string;
  action: 'send' | 'escalate' | 'skip' | 'defer'; reason?: string; emailType?: 'upcoming_deadline' | 'overdue_reminder'; recipients?: number;
}
export interface ReminderSummary {
  due: number; queued: number; escalated: number; skipped: number; deferred: number; failed: number;
  /** Due reminders left for the next run because the time limit was reached. */
  notReached: number;
  reasons: Record<string, number>;
  /** Filled in dry runs only. */
  items: ReminderDecision[];
}

@Injectable()
export class RemindersService {
  private readonly logger = new Logger('Reminders');
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly outbox: OutboxService, private readonly notifications: NotificationsService,
    private readonly activity: ActivityService, private readonly access: ClientAccess,
  ) {}

  /** Rebuilds future reminders from the current deadline and settings. Already sent reminders are never repeated. */
  async reschedule(requestId: string, now = new Date()): Promise<void> {
    await this.cancel(requestId);
    const r = await this.db.get<{ organizationId: string; status: RequestStatus; dueDate: string; reminderOffsets: number[]; escalationOffset: number | null; excludeWeekends: boolean; maxReminders: number; timezone: string; reminderHour: number; overdueRepeatDays: number | null }>(LOAD_PLAN, [requestId]);
    if (!OPEN_REQUEST_STATUSES.includes(r.status)) return;
    const offsets = withOverdueRepeats(r.reminderOffsets, r.overdueRepeatDays, r.maxReminders);
    const plan = planReminders({ dueDate: r.dueDate, offsets, timezone: resolveTimezone(r.timezone), hour: r.reminderHour, excludeWeekends: r.excludeWeekends, escalationOffset: r.escalationOffset, now });
    if (!plan.length) return;
    await this.db.exec(
      `INSERT INTO scheduled_reminders (organization_id, request_id, audience, offset_days, due_date, scheduled_for)
       SELECT $1, $2, x.audience, x.offset_days, $3, x.at FROM unnest($4::text[], $5::int[], $6::timestamptz[]) AS x(audience, offset_days, at)
       ON CONFLICT (request_id, audience, offset_days, due_date) WHERE kind = 'auto' AND status <> 'cancelled' DO NOTHING`,
      [r.organizationId, requestId, r.dueDate, plan.map((p) => p.audience), plan.map((p) => p.offsetDays), plan.map((p) => p.scheduledFor.toISOString())]);
  }
  async cancel(requestId: string): Promise<void> {
    await this.db.exec(`UPDATE scheduled_reminders SET status = 'cancelled', processed_at = now() WHERE request_id = $1 AND status = 'scheduled'`, [requestId]);
  }

  /** The old entry point (worker and development simulator): one pass with default limits. */
  async processDue(now: Date, organizationId: string | null = null): Promise<{ queued: number; skipped: number }> {
    const r = await this.runDue(now, { organizationId, limit: 500 });
    return { queued: r.queued, skipped: r.skipped };
  }

  /**
   * Handles due reminders one by one, each in its own short transaction, so one failure never stops the others. If
   * several reminders of a request piled up (downtime), only the newest is sent; reminders more than 36 hours late are
   * recorded as missed, never sent late. Emails are queued in the transaction and sent after it commits.
   */
  async runDue(now: Date, opts: { organizationId?: string | null; limit: number; concurrency?: number; deadline?: number; dryRun?: boolean }): Promise<ReminderSummary> {
    const ids = (await this.db.many<{ id: string }>(DUE_REMINDERS, [now, opts.organizationId ?? null, opts.limit])).map((r) => r.id);
    const summary: ReminderSummary = { due: ids.length, queued: 0, escalated: 0, skipped: 0, deferred: 0, failed: 0, notReached: 0, reasons: {}, items: [] };
    await mapLimit(ids, opts.concurrency ?? 1, async (id) => {
      if (opts.deadline && Date.now() > opts.deadline) { summary.notReached++; return; }
      try {
        const d = await this.processOne(id, now, !!opts.dryRun);
        if (!d) return;
        summary.items.push(d);
        if (d.action === 'skip') { summary.skipped++; summary.reasons[d.reason!] = (summary.reasons[d.reason!] ?? 0) + 1; }
        else if (d.action === 'defer') summary.deferred++;
        else if (d.action === 'escalate') summary.escalated++;
        else summary.queued++;
      } catch (error) {
        summary.failed++;
        this.logger.error(`Reminder ${id} failed: ${(error as Error).message}`);
      }
    });
    if (!opts.dryRun) summary.items = summary.items.slice(0, 0);
    return summary;
  }

  /** Decides one reminder and, unless this is a dry run, acts on it. Returns null if another run holds it. */
  private async processOne(id: string, now: Date, dryRun: boolean): Promise<ReminderDecision | null> {
    const work = async (): Promise<ReminderDecision | null> => {
      const r = await this.db.one<DueRow>(dryRun ? LOAD_DUE : `${LOAD_DUE} FOR UPDATE OF sr SKIP LOCKED`, [id, now]);
      if (!r) return null;
      const base = { reminderId: r.id, organizationId: r.organizationId, requestId: r.requestId, audience: r.audience, scheduledFor: new Date(r.scheduledFor).toISOString() };
      const tz = resolveTimezone(r.timezone);
      if (!r.automationEnabled) return { ...base, action: 'defer', reason: 'Automation is off for this organization' };
      const reason = reminderSkipReason({
        requestStatus: r.status, requestArchived: !!r.archivedAt, clientArchived: r.clientArchived, paused: r.remindersPaused, audience: r.audience, pendingCount: r.pendingCount,
        sentCount: r.sentCount, maxReminders: r.maxReminders, scheduledFor: new Date(r.scheduledFor), now, replaced: r.replaced,
      });
      if (reason) {
        if (!dryRun) await this.db.exec(`UPDATE scheduled_reminders SET status = 'skipped', note = $2, processed_at = $3 WHERE id = $1`, [r.id, reason, now]);
        return { ...base, action: 'skip', reason };
      }
      if (inQuietHours(hourInTimezone(now, tz), r.quietHoursStart, r.quietHoursEnd)) return { ...base, action: 'defer', reason: 'Quiet hours' };
      if (r.audience === 'accountant') {
        if (!dryRun) {
          await this.notifications.notify({ organizationId: r.organizationId, userIds: [r.assignedUserId], type: 'reminder_escalation', title: `${r.companyName} still has ${r.pendingCount} missing document${r.pendingCount === 1 ? '' : 's'}`, body: `${r.title} was due ${formatDate(r.dueDate)}. Automatic reminders have not worked.`, link: `/requests/${r.requestId}`, dedupeKey: `escalation:${r.id}` });
          await this.db.exec(`UPDATE scheduled_reminders SET status = 'sent', pending_count = $2, processed_at = $3 WHERE id = $1`, [r.id, r.pendingCount, now]);
        }
        return { ...base, action: 'escalate' };
      }
      const type = r.dueDate < dateInTimezone(now, tz) ? 'overdue_reminder' : 'upcoming_deadline';
      if (dryRun) {
        const { n } = await this.db.get<{ n: number }>(`SELECT count(*)::int AS n FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id WHERE rr.request_id = $1 AND cc.archived_at IS NULL AND cc.can_access_portal`, [r.requestId]);
        return n ? { ...base, action: 'send', emailType: type, recipients: n } : { ...base, action: 'skip', reason: 'No contact with portal access' };
      }
      const recipients = await this.outbox.enqueueForRequest(r.organizationId, r.requestId, type, `reminder:${r.id}`, { reminderId: r.id });
      if (!recipients) {
        await this.db.exec(`UPDATE scheduled_reminders SET status = 'skipped', note = $2, processed_at = $3 WHERE id = $1`, [r.id, 'No contact with portal access', now]);
        return { ...base, action: 'skip', reason: 'No contact with portal access' };
      }
      await this.db.exec(`UPDATE scheduled_reminders SET status = 'queued', pending_count = $2, processed_at = $3 WHERE id = $1`, [r.id, r.pendingCount, now]);
      return { ...base, action: 'send', emailType: type, recipients };
    };
    return dryRun ? work() : this.tx.run(work);
  }
  async notifyDeadlines(now: Date, organizationId: string | null = null): Promise<number> {
    const rows = await this.db.many<{ id: string; organizationId: string; title: string; dueDate: string; assignedUserId: string | null; companyName: string; overdue: boolean }>(DEADLINE_CANDIDATES, [now, organizationId]);
    for (const r of rows) {
      await this.notifications.notify({
        organizationId: r.organizationId, userIds: [r.assignedUserId], type: r.overdue ? 'request_overdue' : 'deadline_approaching', title: r.overdue ? `${r.companyName} is overdue` : `${r.companyName} is due ${formatDate(r.dueDate)}`,
        body: r.title, link: `/requests/${r.id}`, dedupeKey: `${r.overdue ? 'overdue' : 'deadline'}:${r.id}:${r.dueDate}`,
      });
    }
    return rows.length;
  }

  async sendManual(ctx: AuthContext, requestId: string): Promise<{ pending: number }> {
    const request = await this.access.assertRequest(ctx, requestId);
    if (!OPEN_REQUEST_STATUSES.includes(request.status)) throw AppError.conflict(`This request is ${request.status}, so no reminder is needed`);
    return this.tx.run(async () => {
      const r = await this.db.get<{ dueDate: string; overdue: boolean; pending: number; recent: number; today: number }>(
        `SELECT r.due_date, r.due_date < ${orgToday('r.organization_id')} AS overdue, (SELECT count(*) FROM request_items ri WHERE ri.request_id = r.id AND ri.is_required AND (ri.status = 'rejected' OR (ri.status = 'pending' AND ri.unavailable_at IS NULL))) AS pending,
          (SELECT count(*) FROM scheduled_reminders s WHERE s.request_id = r.id AND s.kind = 'manual' AND s.created_at > now() - interval '1 minute') AS recent,
          (SELECT count(*) FROM scheduled_reminders s WHERE s.request_id = r.id AND s.kind = 'manual' AND s.created_at > now() - interval '24 hours') AS today FROM document_requests r WHERE r.id = $1 FOR UPDATE OF r`, [requestId]);
      if (!r.pending) throw AppError.conflict('Nothing is missing, so there is nothing to remind about', 'NOTHING_PENDING');
      if (r.recent) throw AppError.conflict('A reminder was sent less than a minute ago', 'DUPLICATE_REMINDER');
      if (r.today >= 5) throw new AppError(429, 'TOO_MANY_REMINDERS', 'Five reminders were already sent for this request today. Try again tomorrow.');
      const reminder = await this.db.get<{ id: string }>(`INSERT INTO scheduled_reminders (organization_id, request_id, kind, due_date, scheduled_for, status, pending_count, processed_at) VALUES ($1, $2, 'manual', $3, now(), 'queued', $4, now()) RETURNING id`, [ctx.organizationId, requestId, r.dueDate, r.pending]);
      const queued = await this.outbox.enqueueForRequest(ctx.organizationId, requestId, r.overdue ? 'overdue_reminder' : 'upcoming_deadline', `reminder:${reminder.id}`, { reminderId: reminder.id });
      if (!queued) throw AppError.conflict('This client has no contact with portal access');
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'reminder.requested', entityType: 'request', entityId: requestId, clientId: request.clientId, requestId, summary: `Sent a manual reminder for ${r.pending} document${r.pending === 1 ? '' : 's'}` });
      return { pending: r.pending };
    });
  }
  async setPaused(ctx: AuthContext, requestId: string, paused: boolean): Promise<void> {
    const r = await this.access.assertRequest(ctx, requestId);
    await this.db.exec('UPDATE document_requests SET reminders_paused = $2 WHERE id = $1', [requestId, paused]);
    await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: paused ? 'reminder.paused' : 'reminder.resumed', entityType: 'request', entityId: requestId, clientId: r.clientId, requestId, summary: paused ? 'Paused reminders' : 'Resumed reminders' });
  }
  list(ctx: AuthContext, q: z.output<typeof requestListQuery>): Promise<Page<ReminderRow>> {
    const p = new Params();
    const where = [`r.organization_id = ${p.add(ctx.organizationId)}`, REMINDER_OPEN, ...clientScope(p, ctx, 'r.client_id')];
    if (q.search) where.push(`(r.title ILIKE ${p.add(likePattern(q.search))} OR c.company_name ILIKE $${p.values.length})`);
    if (q.clientId) where.push(`r.client_id = ${p.add(q.clientId)}`);
    if (q.assignedUserId) where.push(`r.assigned_user_id = ${p.add(q.assignedUserId)}`);
    if (q.overdue !== undefined) where.push(`${q.overdue ? '' : 'NOT '}(r.due_date < ${orgToday('r.organization_id')})`);
    return paginate<ReminderRow>(this.db, { select: REMINDER_SELECT, from: REMINDER_FROM, where, params: p, query: q, sortable: { dueDate: 'r.due_date', clientName: 'c.company_name', nextReminderAt: 'q.next_reminder_at', lastReminderAt: 'q.last_reminder_at', reminderCount: 'q.reminder_count' }, defaultSort: 'q.next_reminder_at NULLS LAST, r.due_date', tieBreaker: 'r.id' });
  }
  async history(ctx: AuthContext, requestId: string) {
    await this.access.assertRequest(ctx, requestId);
    return this.db.many(`SELECT id, kind, audience, offset_days, scheduled_for, status, pending_count, note, processed_at FROM scheduled_reminders WHERE request_id = $1 AND status <> 'cancelled' ORDER BY scheduled_for`, [requestId]);
  }
}
