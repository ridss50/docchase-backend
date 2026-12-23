import { Injectable, Logger } from '@nestjs/common';
import { addDays, dateInTimezone, formatPeriod, nextRunOn, occurrenceFor, upcomingOccurrences, type Occurrence, type RecurrenceRule } from '@docchase/shared';
import { catchUpPlan, hourInTimezone, inQuietHours, resolveTimezone } from '../../jobs/automation-rules';
import { mapLimit } from '../../jobs/map-limit';
import type { Page, RecurrenceRun, Recurring } from '@docchase/types';
import { requestUpdateSchema, type listQuery, type recurringSchema } from '@docchase/validation';
import type { z } from 'zod';
import { SYSTEM, actorOf, type Actor, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope, likePattern, paginate } from '../../database/sql';
import { TransactionService } from '../../database/transaction.service';
import { ActivityService } from '../audit-logs/activity.service';
import { ClientAccess } from '../clients/client-access';
import { NotificationsService } from '../notifications/notifications.service';
import { RequestsService } from '../requests/requests.service';
import { TemplatesService } from '../templates/templates.service';

type Row = RecurrenceRule & { id: string; organizationId: string; name: string; templateId: string; assignedUserId: string | null; timezone: string; reminderOffsets: number[]; status: string; nextRunOn: string | null };
type Input = z.output<typeof recurringSchema>;
type Trigger = 'schedule' | 'manual' | 'retry';
type Locked = Row & { orgTimezone: string; sendHour: number; quietHoursStart: number | null; quietHoursEnd: number | null; automationEnabled: boolean };
/** What one schedule did (or, in a dry run, would do) in one run. Ids and periods only: no names. */
export interface RecurringDecision {
  scheduleId: string; organizationId: string; action: 'generate' | 'missed' | 'defer' | 'none';
  /** Period keys ("2026-12-01_2026-12-31") generated now, or recorded as missed. */
  generated: string[]; missed: string[]; clients: number; created: number; failed: number; reason?: string;
}
export interface RecurringSummary { due: number; created: number; failed: number; missed: number; deferred: number; errors: number; notReached: number; items: RecurringDecision[] }
const COLUMNS = 'rr.id, rr.organization_id, rr.name, rr.template_id, rr.assigned_user_id, rr.frequency, rr.generation_day, rr.period_rule, rr.due_rule, rr.due_value, rr.start_date, rr.end_date, rr.timezone, rr.reminder_offsets, rr.status, rr.next_run_on';
const LOCKED = `SELECT ${COLUMNS}, s.timezone AS org_timezone, s.reminder_hour AS send_hour, s.quiet_hours_start, s.quiet_hours_end, s.automation_enabled
  FROM recurring_requests rr JOIN organization_settings s ON s.organization_id = rr.organization_id WHERE rr.id = $1 AND rr.status = 'active'`;

@Injectable()
export class RecurringService {
  private readonly logger = new Logger('Recurring');
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly access: ClientAccess, private readonly templates: TemplatesService, private readonly requests: RequestsService,
    private readonly activity: ActivityService, private readonly notifications: NotificationsService,
  ) {}

  list(ctx: AuthContext, q: z.output<typeof listQuery>, clientId?: string, id?: string): Promise<Page<Recurring>> {
    const p = new Params();
    const where = [`rr.organization_id = ${p.add(ctx.organizationId)}`];
    if (id) where.push(`rr.id = ${p.add(id)}`);
    if (clientId) where.push(`EXISTS (SELECT 1 FROM recurring_request_clients x WHERE x.recurring_request_id = rr.id AND x.client_id = ${p.add(clientId)})`);
    if (ctx.scopeUserId) where.push(`EXISTS (SELECT 1 FROM recurring_request_clients x WHERE x.recurring_request_id = rr.id AND ${clientScope(p, ctx, 'x.client_id')[0]})`);
    if (q.search) where.push(`(rr.name ILIKE ${p.add(likePattern(q.search))} OR t.name ILIKE $${p.values.length})`);
    const visible = ctx.scopeUserId ? `AND EXISTS (SELECT 1 FROM client_assignments sc WHERE sc.client_id = c.id AND sc.user_id = ${p.add(ctx.scopeUserId)})` : '';
    return paginate<Recurring>(this.db, {
      select: `${COLUMNS.replace('rr.organization_id, ', '')}, rr.created_at, t.name AS template_name, u.full_name AS assigned_user_name,
        COALESCE((SELECT json_agg(json_build_object('id', c.id, 'name', c.company_name) ORDER BY c.company_name) FROM recurring_request_clients rc JOIN clients c ON c.id = rc.client_id WHERE rc.recurring_request_id = rr.id ${visible}), '[]') AS clients,
        (SELECT count(*) FROM recurrence_runs x WHERE x.recurring_request_id = rr.id AND x.status = 'failed') AS failed_runs`,
      from: 'recurring_requests rr JOIN request_templates t ON t.id = rr.template_id LEFT JOIN users u ON u.id = rr.assigned_user_id', where, params: p, query: q,
      sortable: { name: 'lower(rr.name)', nextRunOn: 'rr.next_run_on', status: 'rr.status' }, defaultSort: `array_position(ARRAY['active','paused','stopped'], rr.status), rr.next_run_on NULLS LAST`, tieBreaker: 'rr.id',
    });
  }
  async get(ctx: AuthContext, id: string): Promise<Recurring> {
    const row = (await this.list(ctx, { page: 1, pageSize: 1, order: 'asc' }, undefined, id)).data[0];
    if (!row) throw AppError.notFound('Recurring request');
    return row;
  }
  async save(ctx: AuthContext, id: string | null, input: Input): Promise<{ id: string }> {
    await this.access.assertClients(ctx, input.clientIds);
    if ((await this.templates.get(ctx.organizationId, input.templateId)).archivedAt) throw AppError.conflict('This template is archived');
    if (input.assignedUserId) await this.access.assertMember(ctx, input.assignedUserId);
    const before = id ? await this.get(ctx, id) : null;
    if (before?.status === 'stopped') throw AppError.conflict('A stopped schedule cannot be edited. Create a new one.');
    // Editing never regenerates the past: the next run is the first one from today onwards.
    const today = dateInTimezone(new Date(), input.timezone);
    const next = nextRunOn(input, today);
    if (!next) throw AppError.invalid('This schedule has no future run. Move the end date.', 'NO_OCCURRENCE');
    return this.tx.run(async () => {
      const values = [ctx.organizationId, input.name, input.templateId, input.assignedUserId, input.frequency, input.generationDay, input.periodRule, input.dueRule, input.dueValue, input.startDate, input.endDate, input.timezone, input.reminderOffsets, next];
      const row = id
        ? await this.db.get<{ id: string }>('UPDATE recurring_requests SET name = $2, template_id = $3, assigned_user_id = $4, frequency = $5, generation_day = $6, period_rule = $7, due_rule = $8, due_value = $9, start_date = $10, end_date = $11, timezone = $12, reminder_offsets = $13, next_run_on = $14 WHERE organization_id = $1 AND id = $15 RETURNING id', [...values, id])
        : await this.db.get<{ id: string }>('INSERT INTO recurring_requests (organization_id, name, template_id, assigned_user_id, frequency, generation_day, period_rule, due_rule, due_value, start_date, end_date, timezone, reminder_offsets, next_run_on, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id', [...values, ctx.userId]);
      await this.db.exec('DELETE FROM recurring_request_clients WHERE recurring_request_id = $1 AND NOT client_id = ANY($2::uuid[])', [row.id, input.clientIds]);
      await this.db.exec('INSERT INTO recurring_request_clients (organization_id, recurring_request_id, client_id) SELECT $1, $2, x FROM (SELECT DISTINCT unnest($3::uuid[]) AS x) s ON CONFLICT DO NOTHING', [ctx.organizationId, row.id, input.clientIds]);
      await this.log(ctx, row.id, id ? 'recurring.updated' : 'recurring.created', `${id ? 'Updated' : 'Created'} recurring request ${input.name}`);
      return row;
    });
  }
  private log(ctx: AuthContext, id: string, action: string, summary: string): Promise<void> {
    return this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action, entityType: 'recurring_request', entityId: id, summary });
  }
  preview(rule: RecurrenceRule, timezone: string, count = 5): (Occurrence & { title: string })[] {
    return upcomingOccurrences(rule, dateInTimezone(new Date(), timezone), count).map((o) => ({ ...o, title: formatPeriod(o.periodStart, o.periodEnd) }));
  }
  async setStatus(ctx: AuthContext, id: string, status: 'active' | 'paused' | 'stopped'): Promise<void> {
    const r = await this.get(ctx, id);
    if (r.status === 'stopped') throw AppError.conflict('This schedule was stopped and cannot be restarted');
    // Runs that fell inside a pause are not generated afterwards.
    const next = status === 'active' ? nextRunOn(r, dateInTimezone(new Date(), r.timezone)) : status === 'paused' ? r.nextRunOn : null;
    await this.db.exec('UPDATE recurring_requests SET status = $2, next_run_on = $3 WHERE id = $1', [id, status, next]);
    await this.log(ctx, id, `recurring.${status}`, `${{ active: 'Resumed', paused: 'Paused', stopped: 'Stopped' }[status]} ${r.name}`);
  }
  async skipNext(ctx: AuthContext, id: string): Promise<void> {
    await this.get(ctx, id);
    await this.tx.run(async () => {
      const r = await this.db.get<Row>(`SELECT ${COLUMNS} FROM recurring_requests rr WHERE rr.id = $1 FOR UPDATE`, [id]);
      if (r.status !== 'active' || !r.nextRunOn) throw AppError.conflict('There is no upcoming run to skip');
      const o = occurrenceFor(r, r.nextRunOn);
      await this.db.exec(`INSERT INTO recurrence_runs (organization_id, recurring_request_id, client_id, period_key, scheduled_for, status, trigger) SELECT organization_id, recurring_request_id, client_id, $2, $3, 'skipped', 'manual' FROM recurring_request_clients WHERE recurring_request_id = $1 ON CONFLICT DO NOTHING`, [id, o.periodKey, o.runOn]);
      await this.advance(r, o.runOn);
      await this.log(ctx, id, 'recurring.skipped', `Skipped ${formatPeriod(o.periodStart, o.periodEnd)} for ${r.name}`);
    });
  }
  async runs(ctx: AuthContext, id: string): Promise<RecurrenceRun[]> {
    await this.get(ctx, id);
    const p = new Params();
    const where = [`x.recurring_request_id = ${p.add(id)}`, ...clientScope(p, ctx, 'x.client_id')];
    return this.db.many<RecurrenceRun>(`SELECT x.id, x.client_id, c.company_name AS client_name, x.period_key, x.scheduled_for, x.status, x.trigger, x.request_id, x.error, x.attempts, x.created_at FROM recurrence_runs x JOIN clients c ON c.id = x.client_id WHERE ${where.join(' AND ')} ORDER BY x.scheduled_for DESC, c.company_name LIMIT 200`, p.values);
  }

  // ----- engine -----
  private async advance(r: Row, ranOn: string): Promise<void> {
    await this.db.exec('UPDATE recurring_requests SET next_run_on = $2 WHERE id = $1', [r.id, nextRunOn(r, addDays(ranOn, 1))]);
  }
  /** The old entry point (worker and development simulator): one pass with default limits. */
  async processDue(now: Date, organizationId: string | null = null, onlyId: string | null = null): Promise<{ created: number; failed: number }> {
    const r = await this.runDue(now, { organizationId, onlyId, limit: 500 });
    return { created: r.created, failed: r.failed };
  }

  /**
   * Handles schedules that are due, each in its own transaction, so one failing schedule never stops the others.
   * Policy for downtime: only the most recent due occurrence is generated, if it is at most 7 days old; earlier ones are
   * recorded as "missed" and never generated or emailed late (see catchUpPlan).
   */
  async runDue(now: Date, opts: { organizationId?: string | null; onlyId?: string | null; limit: number; concurrency?: number; deadline?: number; dryRun?: boolean }): Promise<RecurringSummary> {
    const due = await this.db.many<{ id: string }>(
      `SELECT rr.id FROM recurring_requests rr JOIN organization_settings s ON s.organization_id = rr.organization_id
       WHERE rr.status = 'active' AND s.automation_enabled AND rr.next_run_on <= ($1::timestamptz AT TIME ZONE rr.timezone)::date
         AND ($2::uuid IS NULL OR rr.organization_id = $2) AND ($3::uuid IS NULL OR rr.id = $3) ORDER BY rr.next_run_on LIMIT $4`, [now, opts.organizationId ?? null, opts.onlyId ?? null, opts.limit]);
    const summary: RecurringSummary = { due: due.length, created: 0, failed: 0, missed: 0, deferred: 0, errors: 0, notReached: 0, items: [] };
    await mapLimit(due, opts.concurrency ?? 1, async ({ id }) => {
      if (opts.deadline && Date.now() > opts.deadline) { summary.notReached++; return; }
      try {
        const d = opts.dryRun ? await this.evaluate(id, now) : await this.runScheduled(id, now);
        if (!d) return;
        summary.created += d.created; summary.failed += d.failed; summary.missed += d.missed.length * d.clients;
        if (d.action === 'defer') summary.deferred++;
        if (opts.dryRun) summary.items.push(d);
      } catch (error) {
        summary.errors++;
        this.logger.error(`Schedule ${id} failed: ${(error as Error).message}`);
      }
    });
    return summary;
  }

  /** The decision for a locked or read schedule row, without acting on it. */
  private decide(r: Locked, now: Date): { plan: ReturnType<typeof catchUpPlan>; quiet: boolean } | null {
    if (!r.nextRunOn || !r.automationEnabled) return null;
    const tz = resolveTimezone(r.timezone, r.orgTimezone);
    const hour = hourInTimezone(now, tz);
    const plan = catchUpPlan(r, r.nextRunOn, dateInTimezone(now, tz), hour, r.sendHour);
    if (!plan.generate && !plan.missed.length) return null;
    return { plan, quiet: inQuietHours(hour, r.quietHoursStart, r.quietHoursEnd) };
  }
  private async activeClients(id: string): Promise<string[]> {
    return (await this.db.many<{ clientId: string }>(`SELECT rc.client_id FROM recurring_request_clients rc JOIN clients c ON c.id = rc.client_id WHERE rc.recurring_request_id = $1 AND c.status <> 'archived'`, [id])).map((c) => c.clientId);
  }
  /** Dry run: what runScheduled would do, without locking or writing anything. */
  private async evaluate(id: string, now: Date): Promise<RecurringDecision | null> {
    const r = await this.db.one<Locked>(LOCKED, [id]);
    const d = r ? this.decide(r, now) : null;
    if (!r || !d) return null;
    const clients = (await this.activeClients(id)).length;
    const template = await this.db.one<{ archived: boolean }>('SELECT archived_at IS NOT NULL AS archived FROM request_templates WHERE id = $1', [r.templateId]);
    const generate = d.plan.generate && !d.quiet ? [d.plan.generate.periodKey] : [];
    return {
      scheduleId: r.id, organizationId: r.organizationId, action: generate.length ? 'generate' : d.plan.missed.length ? 'missed' : 'defer', generated: generate, missed: d.plan.missed.map((o) => o.periodKey), clients,
      created: generate.length && !template?.archived ? clients : 0, failed: generate.length && template?.archived ? clients : 0,
      ...(d.quiet && d.plan.generate ? { reason: 'Quiet hours' } : template?.archived ? { reason: 'The template is archived' } : {}),
    } as RecurringDecision & { missed: string[] };
  }

  /** One scheduled run of one schedule: records missed periods, generates the current one, and advances the schedule. */
  private runScheduled(id: string, now: Date): Promise<(RecurringDecision & { missed: string[] }) | null> {
    return this.tx.run(async () => {
      const r = await this.db.one<Locked>(`${LOCKED} FOR UPDATE OF rr SKIP LOCKED`, [id]);
      const d = r ? this.decide(r, now) : null;
      if (!r || !d) return null;
      const clients = await this.activeClients(id);
      const { plan, quiet } = d;
      const reason = plan.generate ? 'Not generated: a later period was already due when automation ran' : 'Missed: automation was not running when it was due';
      for (const o of plan.missed) {
        await this.db.exec(
          `INSERT INTO recurrence_runs (organization_id, recurring_request_id, client_id, period_key, scheduled_for, status, trigger, error)
           SELECT $1, $2, x, $3, $4, 'missed', 'schedule', $5 FROM unnest($6::uuid[]) x ON CONFLICT DO NOTHING`, [r.organizationId, r.id, o.periodKey, o.runOn, reason, clients]);
      }
      if (plan.missed.length) {
        const last = plan.missed[plan.missed.length - 1]!;
        await this.notifications.notify({ organizationId: r.organizationId, userIds: [r.assignedUserId], type: 'recurring_generated', title: `${r.name}: ${plan.missed.length} period${plan.missed.length === 1 ? '' : 's'} not generated`, body: `${formatPeriod(last.periodStart, last.periodEnd)} and earlier fell due while automation was not running. Open the schedule to create them by hand if needed.`, link: `/recurring?open=${r.id}`, dedupeKey: `recurring-missed:${r.id}:${last.periodKey}` });
      }
      const base = { scheduleId: r.id, organizationId: r.organizationId, missed: plan.missed.map((o) => o.periodKey), clients: clients.length };
      // Quiet hours: record what was missed, and keep the current period for the first run after the quiet window.
      if (plan.generate && quiet) {
        await this.db.exec('UPDATE recurring_requests SET next_run_on = $2 WHERE id = $1', [r.id, plan.generate.runOn]);
        return { ...base, action: 'defer', generated: [], created: 0, failed: 0, reason: 'Quiet hours' };
      }
      const result = { created: 0, failed: 0 };
      if (plan.generate) {
        for (const clientId of clients) {
          const outcome = await this.generate(r, clientId, plan.generate, 'schedule', SYSTEM);
          if (outcome === 'created') result.created++; else if (outcome === 'failed') result.failed++;
        }
        await this.announce(r, plan.generate, result);
      }
      await this.db.exec('UPDATE recurring_requests SET next_run_on = $2 WHERE id = $1', [r.id, plan.nextRunOn]);
      return { ...base, action: plan.generate ? 'generate' : 'missed', generated: plan.generate ? [plan.generate.periodKey] : [], ...result };
    });
  }
  private async announce(r: Row, o: Occurrence, result: { created: number; failed: number }): Promise<void> {
    if (result.failed) await this.notifications.notify({ organizationId: r.organizationId, type: 'recurring_generated', title: `${r.name}: ${result.failed} request${result.failed === 1 ? '' : 's'} failed`, body: 'Open the schedule to see the reason and retry.', link: `/recurring?open=${r.id}` });
    if (result.created) await this.notifications.notify({ organizationId: r.organizationId, userIds: [r.assignedUserId], type: 'recurring_generated', title: `${r.name}: ${result.created} request${result.created === 1 ? '' : 's'} created`, body: formatPeriod(o.periodStart, o.periodEnd), link: `/recurring?open=${r.id}`, dedupeKey: `recurring:${r.id}:${o.periodKey}` });
  }
  /** `now = null` runs the next occurrence immediately, whatever its date. */
  private runOccurrence(id: string, now: Date | null, trigger: Trigger, actor: Actor): Promise<{ created: number; failed: number } | null> {
    return this.tx.run(async () => {
      const r = await this.db.one<Row>(`SELECT ${COLUMNS} FROM recurring_requests rr WHERE rr.id = $1 AND rr.status = 'active' FOR UPDATE SKIP LOCKED`, [id]);
      if (!r?.nextRunOn || (now && r.nextRunOn > dateInTimezone(now, r.timezone))) return null;
      const occurrence = occurrenceFor(r, r.nextRunOn);
      const clients = await this.db.many<{ clientId: string }>(`SELECT rc.client_id FROM recurring_request_clients rc JOIN clients c ON c.id = rc.client_id WHERE rc.recurring_request_id = $1 AND c.status <> 'archived'`, [id]);
      const result = { created: 0, failed: 0 };
      for (const { clientId } of clients) {
        const outcome = await this.generate(r, clientId, occurrence, trigger, actor);
        if (outcome === 'created') result.created++; else if (outcome === 'failed') result.failed++;
      }
      await this.advance(r, occurrence.runOn);
      if (result.created) await this.notifications.notify({ organizationId: r.organizationId, userIds: [r.assignedUserId], type: 'recurring_generated', title: `${r.name}: ${result.created} request${result.created === 1 ? '' : 's'} created`, body: formatPeriod(occurrence.periodStart, occurrence.periodEnd), link: `/recurring?open=${r.id}`, dedupeKey: `recurring:${r.id}:${occurrence.periodKey}` });
      if (result.failed) await this.notifications.notify({ organizationId: r.organizationId, type: 'recurring_generated', title: `${r.name}: ${result.failed} request${result.failed === 1 ? '' : 's'} failed`, body: 'Open the schedule to see the reason and retry.', link: `/recurring?open=${r.id}` });
      return result;
    });
  }
  /** The unique (schedule, client, period) row is claimed first, so a duplicate job finds nothing left to do. */
  private async generate(r: Row, clientId: string, o: Occurrence, trigger: Trigger, actor: Actor): Promise<'created' | 'failed' | 'exists'> {
    const run = await this.db.one<{ id: string }>(
      `INSERT INTO recurrence_runs (organization_id, recurring_request_id, client_id, period_key, scheduled_for, status, trigger) VALUES ($1, $2, $3, $4, $5, 'running', $6)
       ON CONFLICT (recurring_request_id, client_id, period_key) DO UPDATE SET status = 'running', attempts = recurrence_runs.attempts + 1, trigger = EXCLUDED.trigger WHERE recurrence_runs.status IN ('failed', 'missed') RETURNING id`,
      [r.organizationId, r.id, clientId, o.periodKey, o.runOn, trigger]);
    if (!run) return 'exists';
    try {
      const request = await this.tx.run(async () => {
        const t = await this.templates.get(r.organizationId, r.templateId);
        // An archived template means the firm stopped using it: fail visibly instead of sending outdated checklists.
        if (t.archivedAt) throw AppError.conflict('The template of this schedule is archived. Choose another template.');
        const s = await this.db.get<{ excludeWeekends: boolean; maxReminders: number; escalationOffset: number | null }>(`SELECT s.exclude_weekends, s.max_reminders, (SELECT min(offset_days) FROM reminder_rules rl WHERE rl.organization_id = s.organization_id AND rl.audience = 'accountant' AND rl.is_active) AS escalation_offset FROM organization_settings s WHERE s.organization_id = $1`, [r.organizationId]);
        const core = requestUpdateSchema.parse({ ...s, title: `${formatPeriod(o.periodStart, o.periodEnd)} ${t.name}`, assignedUserId: r.assignedUserId, templateId: t.id, description: t.description, instructions: t.instructions, periodStart: o.periodStart, periodEnd: o.periodEnd, dueDate: o.dueDate, reminderOffsets: r.reminderOffsets, sections: t.sections });
        return this.requests.createInternal({ organizationId: r.organizationId, clientId, core, send: true, actor, recurringRequestId: r.id });
      });
      await this.db.exec(`UPDATE recurrence_runs SET status = 'succeeded', request_id = $2, error = NULL WHERE id = $1`, [run.id, request.id]);
      return 'created';
    } catch (e) {
      this.logger.warn(`Schedule ${r.id} failed for client ${clientId}: ${(e as Error).message}`);
      await this.db.exec(`UPDATE recurrence_runs SET status = 'failed', error = $2 WHERE id = $1`, [run.id, (e as Error).message.slice(0, 300)]);
      return 'failed';
    }
  }
  async runNow(ctx: AuthContext, id: string): Promise<{ created: number; failed: number }> {
    await this.get(ctx, id);
    const result = await this.runOccurrence(id, null, 'manual', actorOf(ctx));
    if (!result) throw AppError.conflict('Resume this schedule before running it');
    return result;
  }
  async retryRun(ctx: AuthContext, id: string, runId: string): Promise<{ outcome: string }> {
    await this.get(ctx, id);
    return this.tx.run(async () => {
      const run = await this.db.one<{ clientId: string; scheduledFor: string; periodKey: string }>(`SELECT client_id, scheduled_for, period_key FROM recurrence_runs WHERE id = $1 AND recurring_request_id = $2 AND status IN ('failed', 'missed')`, [runId, id]);
      // Failed and missed periods can be created deliberately by staff; nothing else retries a missed period.
      if (!run) throw AppError.notFound('Failed run');
      await this.access.assertClient(ctx, run.clientId);
      const r = await this.db.get<Row>(`SELECT ${COLUMNS} FROM recurring_requests rr WHERE rr.id = $1 FOR UPDATE`, [id]);
      // Keep the period that failed, even if the schedule was edited since.
      const [periodStart = '', periodEnd = ''] = run.periodKey.split('_');
      return { outcome: await this.generate(r, run.clientId, { ...occurrenceFor(r, run.scheduledFor), periodStart, periodEnd, periodKey: run.periodKey }, 'retry', actorOf(ctx)) };
    });
  }
}
