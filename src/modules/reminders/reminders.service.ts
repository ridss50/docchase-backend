import { Injectable } from '@nestjs/common';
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
import { CLAIM_DUE, DEADLINE_CANDIDATES, LOAD_PLAN, REMINDER_FROM, REMINDER_OPEN, REMINDER_SELECT } from './reminders.queries';

interface DueRow {
  id: string; organizationId: string; requestId: string; audience: 'client' | 'accountant'; dueDate: string; status: RequestStatus; title: string; clientId: string; remindersPaused: boolean; archivedAt: Date | null;
  maxReminders: number; assignedUserId: string | null; companyName: string; pendingCount: number; sentCount: number;
}

@Injectable()
export class RemindersService {
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly outbox: OutboxService, private readonly notifications: NotificationsService,
    private readonly activity: ActivityService, private readonly access: ClientAccess,
  ) {}

  /** Rebuilds future reminders from the current deadline and settings. Already sent reminders are never repeated. */
  async reschedule(requestId: string, now = new Date()): Promise<void> {
    await this.cancel(requestId);
    const r = await this.db.get<{ organizationId: string; status: RequestStatus; dueDate: string; reminderOffsets: number[]; escalationOffset: number | null; excludeWeekends: boolean; timezone: string; reminderHour: number }>(LOAD_PLAN, [requestId]);
    if (!OPEN_REQUEST_STATUSES.includes(r.status)) return;
    const plan = planReminders({ dueDate: r.dueDate, offsets: r.reminderOffsets, timezone: r.timezone, hour: r.reminderHour, excludeWeekends: r.excludeWeekends, escalationOffset: r.escalationOffset, now });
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

  /** Turns due reminders into outbox messages. If several piled up while the app was off, only the newest is sent. */
  async processDue(now: Date, organizationId: string | null = null): Promise<{ queued: number; skipped: number }> {
    return this.tx.run(async () => {
      const due = await this.db.many<DueRow>(CLAIM_DUE, [now, organizationId]);
      const seen = new Set<string>();
      let queued = 0;
      const skip = (id: string, note: string): Promise<number> => this.db.exec(`UPDATE scheduled_reminders SET status = 'skipped', note = $2, processed_at = $3 WHERE id = $1`, [id, note, now]);
      for (const r of due) {
        const group = `${r.requestId}:${r.audience}`;
        const reason = !OPEN_REQUEST_STATUSES.includes(r.status) ? `Request is ${r.status}` : r.archivedAt ? 'Request is archived' : r.remindersPaused ? 'Reminders are paused' : r.pendingCount === 0 ? 'Nothing is missing'
          : seen.has(group) ? 'Replaced by a more recent reminder' : r.audience === 'client' && r.sentCount >= r.maxReminders ? 'Reminder limit reached' : null;
        seen.add(group);
        if (reason) { await skip(r.id, reason); continue; }
        if (r.audience === 'accountant') {
          await this.notifications.notify({ organizationId: r.organizationId, userIds: [r.assignedUserId], type: 'reminder_escalation', title: `${r.companyName} still has ${r.pendingCount} missing document${r.pendingCount === 1 ? '' : 's'}`, body: `${r.title} was due ${formatDate(r.dueDate)}. Automatic reminders have not worked.`, link: `/requests/${r.requestId}`, dedupeKey: `escalation:${r.id}` });
          await this.db.exec(`UPDATE scheduled_reminders SET status = 'sent', pending_count = $2, processed_at = $3 WHERE id = $1`, [r.id, r.pendingCount, now]);
          queued++;
          continue;
        }
        const { timezone } = await this.db.get<{ timezone: string }>('SELECT timezone FROM organization_settings WHERE organization_id = $1', [r.organizationId]);
        const type = r.dueDate < dateInTimezone(now, timezone) ? 'overdue_reminder' : 'upcoming_deadline';
        if (!(await this.outbox.enqueueForRequest(r.organizationId, r.requestId, type, `reminder:${r.id}`, { reminderId: r.id }))) { await skip(r.id, 'No contact with portal access'); continue; }
        await this.db.exec(`UPDATE scheduled_reminders SET status = 'queued', pending_count = $2, processed_at = $3 WHERE id = $1`, [r.id, r.pendingCount, now]);
        queued++;
      }
      return { queued, skipped: due.length - queued };
    });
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
