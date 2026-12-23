import { Controller, Get, Injectable } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Page } from '@docchase/types';
import { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { ZQuery } from '../../common/zod';
import { AppConfig } from '../../config/app-config';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope, paginate } from '../../database/sql';
import { AutomationService, type AutomationSummary } from '../../jobs/automation.service';

export const AUTOMATION_STATUSES = ['pending', 'processing', 'succeeded', 'failed', 'skipped', 'missed', 'cancelled'] as const;
const csv = <T extends string>(values: readonly T[]) => z.string().optional().transform((v, ctx) => {
  const out = (v ?? '').split(',').filter(Boolean);
  const bad = out.find((x) => !(values as readonly string[]).includes(x));
  if (bad) { ctx.addIssue({ code: 'custom', message: `Unknown value "${bad}"` }); return z.NEVER; }
  return out as T[];
});
const uuid = z.uuid();
export const automationHistoryQuery = z.object({
  page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25),
  sort: z.enum(['executedAt', 'scheduledFor', 'status']).optional(), order: z.enum(['asc', 'desc']).default('desc'),
  type: z.enum(['reminder', 'recurring']).optional(), status: csv(AUTOMATION_STATUSES),
  clientId: uuid.optional(), requestId: uuid.optional(), recurringRequestId: uuid.optional(),
  from: z.iso.date().optional(), to: z.iso.date().optional(),
});
type HistoryQuery = z.output<typeof automationHistoryQuery>;

export interface AutomationEvent {
  id: string; type: 'reminder' | 'recurring'; status: (typeof AUTOMATION_STATUSES)[number];
  /** The table's own status: scheduled/queued/sent/skipped/cancelled/failed for reminders; running/succeeded/failed/skipped/missed for recurring. */
  rawStatus: string; reason: string | null; trigger: string;
  clientId: string; clientName: string; requestId: string | null; requestTitle: string | null; recurringRequestId: string | null; scheduleName: string | null;
  audience: 'client' | 'accountant' | null; offsetDays: number | null; periodKey: string | null;
  scheduledFor: string; executedAt: string | null; attempts: number; nextRetryAt: string | null; emailLogIds: string[];
}

/** Reminder occurrences and recurring runs as one list. Normalized statuses follow recurrence_runs ("succeeded"). */
const HISTORY = (p: Params, organizationId: string) => `(
  SELECT sr.id, 'reminder' AS type,
    CASE sr.status WHEN 'scheduled' THEN 'pending' WHEN 'queued' THEN (CASE WHEN o.sent THEN 'succeeded' ELSE 'processing' END) WHEN 'sent' THEN 'succeeded' ELSE sr.status END AS status,
    sr.status AS raw_status, sr.note AS reason, sr.kind AS trigger, sr.organization_id, r.client_id, c.company_name AS client_name, sr.request_id, r.title AS request_title,
    NULL::uuid AS recurring_request_id, NULL::text AS schedule_name, sr.audience, sr.offset_days, NULL::text AS period_key, sr.scheduled_for, sr.processed_at AS executed_at,
    COALESCE(o.attempts, 0) AS attempts, o.next_retry_at, COALESCE(o.email_log_ids, '{}') AS email_log_ids
  FROM scheduled_reminders sr JOIN document_requests r ON r.id = sr.request_id JOIN clients c ON c.id = r.client_id
  LEFT JOIN LATERAL (SELECT max(ob.attempts)::int AS attempts, min(ob.next_attempt_at) FILTER (WHERE ob.status = 'pending') AS next_retry_at, bool_or(ob.status = 'sent') AS sent,
      array_agg(e.id) FILTER (WHERE e.id IS NOT NULL) AS email_log_ids
    FROM notification_outbox ob LEFT JOIN email_logs e ON e.outbox_id = ob.id WHERE ob.payload ? 'reminderId' AND ob.payload->>'reminderId' = sr.id::text) o ON true
  WHERE sr.organization_id = ${p.add(organizationId)} AND sr.status <> 'cancelled'
  UNION ALL
  SELECT x.id, 'recurring', CASE x.status WHEN 'running' THEN 'processing' ELSE x.status END, x.status, x.error, x.trigger, x.organization_id, x.client_id, c.company_name, x.request_id, dr.title,
    x.recurring_request_id, rr.name, NULL, NULL, x.period_key, x.scheduled_for::timestamptz, x.updated_at, x.attempts, NULL::timestamptz, '{}'::uuid[]
  FROM recurrence_runs x JOIN clients c ON c.id = x.client_id JOIN recurring_requests rr ON rr.id = x.recurring_request_id LEFT JOIN document_requests dr ON dr.id = x.request_id
  WHERE x.organization_id = $${p.values.length}
) h`;

@Injectable()
export class AutomationQueries {
  constructor(private readonly db: DatabaseService, private readonly config: AppConfig) {}

  async status(ctx: AuthContext) {
    const org = await this.db.get<{ enabled: boolean; timezone: string; reminderHour: number; quietHoursStart: number | null; quietHoursEnd: number | null; excludeWeekends: boolean; maxReminders: number; overdueRepeatDays: number | null }>(
      'SELECT automation_enabled AS enabled, timezone, reminder_hour, quiet_hours_start, quiet_hours_end, exclude_weekends, max_reminders, overdue_repeat_days FROM organization_settings WHERE organization_id = $1', [ctx.organizationId]);
    const lastRun = await this.db.one<{ startedAt: Date; finishedAt: Date | null; status: string }>('SELECT started_at, finished_at, status FROM automation_runs ORDER BY started_at DESC LIMIT 1');
    const counts = await this.db.get<{ dueReminders: number; nextReminderAt: Date | null; failedReminders: number; nextRecurringRunOn: string | null; failedRecurringRuns: number; missedRecurringRuns: number }>(
      `SELECT (SELECT count(*)::int FROM scheduled_reminders WHERE organization_id = $1 AND status = 'scheduled' AND scheduled_for <= now()) AS due_reminders,
        (SELECT min(scheduled_for) FROM scheduled_reminders WHERE organization_id = $1 AND status = 'scheduled' AND scheduled_for > now()) AS next_reminder_at,
        (SELECT count(*)::int FROM scheduled_reminders WHERE organization_id = $1 AND status = 'failed' AND processed_at > now() - interval '30 days') AS failed_reminders,
        (SELECT min(next_run_on)::text FROM recurring_requests WHERE organization_id = $1 AND status = 'active') AS next_recurring_run_on,
        (SELECT count(*)::int FROM recurrence_runs WHERE organization_id = $1 AND status = 'failed') AS failed_recurring_runs,
        (SELECT count(*)::int FROM recurrence_runs WHERE organization_id = $1 AND status = 'missed' AND updated_at > now() - interval '30 days') AS missed_recurring_runs`, [ctx.organizationId]);
    const serverEnabled = this.config.env.AUTOMATION_ENABLED;
    return {
      server: { enabled: serverEnabled, schedulerConfigured: !!this.config.schedulerSecret, lastRun },
      organization: org,
      /** Scheduled emails go out only when the server and the organization both have automation on. */
      active: serverEnabled && org.enabled,
      upcoming: { nextReminderAt: counts.nextReminderAt, nextRecurringRunOn: counts.nextRecurringRunOn },
      attention: { dueReminders: counts.dueReminders, failedReminders: counts.failedReminders, failedRecurringRuns: counts.failedRecurringRuns, missedRecurringRuns: counts.missedRecurringRuns },
    };
  }

  history(ctx: AuthContext, q: HistoryQuery): Promise<Page<AutomationEvent>> {
    const p = new Params();
    const from = HISTORY(p, ctx.organizationId);
    const where = [...clientScope(p, ctx, 'h.client_id')];
    if (q.type) where.push(`h.type = ${p.add(q.type)}`);
    if (q.status.length) where.push(`h.status = ANY(${p.add(q.status)})`);
    if (q.clientId) where.push(`h.client_id = ${p.add(q.clientId)}`);
    if (q.requestId) where.push(`h.request_id = ${p.add(q.requestId)}`);
    if (q.recurringRequestId) where.push(`h.recurring_request_id = ${p.add(q.recurringRequestId)}`);
    if (q.from) where.push(`h.scheduled_for >= ${p.add(q.from)}::date`);
    if (q.to) where.push(`h.scheduled_for < ${p.add(q.to)}::date + 1`);
    return paginate<AutomationEvent>(this.db, {
      select: 'h.id, h.type, h.status, h.raw_status, h.reason, h.trigger, h.client_id, h.client_name, h.request_id, h.request_title, h.recurring_request_id, h.schedule_name, h.audience, h.offset_days, h.period_key, h.scheduled_for, h.executed_at, h.attempts, h.next_retry_at, h.email_log_ids',
      from, where, params: p, query: { ...q, sort: q.sort ?? 'executedAt' },
      sortable: { executedAt: 'COALESCE(h.executed_at, h.scheduled_for)', scheduledFor: 'h.scheduled_for', status: 'h.status' }, defaultSort: 'COALESCE(h.executed_at, h.scheduled_for) DESC', tieBreaker: 'h.id',
    });
  }

  /** Adds readable names to a dry run for this organization's own staff. */
  async describe(summary: AutomationSummary) {
    const requestIds = (summary.reminders.items ?? []).map((i) => i.requestId);
    const scheduleIds = (summary.recurring.items ?? []).map((i) => i.scheduleId);
    const requests = new Map((await this.db.many<{ id: string; title: string; clientName: string }>('SELECT r.id, r.title, c.company_name AS client_name FROM document_requests r JOIN clients c ON c.id = r.client_id WHERE r.id = ANY($1::uuid[])', [requestIds])).map((r) => [r.id, r]));
    const schedules = new Map((await this.db.many<{ id: string; name: string }>('SELECT id, name FROM recurring_requests WHERE id = ANY($1::uuid[])', [scheduleIds])).map((s) => [s.id, s.name]));
    return {
      ...summary,
      reminders: { ...summary.reminders, items: (summary.reminders.items ?? []).map((i) => ({ ...i, requestTitle: requests.get(i.requestId)?.title ?? null, clientName: requests.get(i.requestId)?.clientName ?? null })) },
      recurring: { ...summary.recurring, items: (summary.recurring.items ?? []).map((i) => ({ ...i, scheduleName: schedules.get(i.scheduleId) ?? null })) },
    };
  }
}

/** Organization-facing automation information. The scheduler endpoint itself is internal and not part of this API. */
@ApiTags('automation')
@Controller('automation')
export class OrgAutomationController {
  constructor(private readonly queries: AutomationQueries, private readonly automation: AutomationService) {}

  @Get('status') status(@Ctx() ctx: AuthContext) { return this.queries.status(ctx); }
  @Get('history') @Requires('reminders.manage', 'automation.manage') history(@Ctx() ctx: AuthContext, @ZQuery(automationHistoryQuery) q: HistoryQuery) { return this.queries.history(ctx, q); }
  /** What the next scheduler run would do for this organization right now. Reads only: nothing is sent or changed. */
  @Get('preview') @Requires('automation.manage') async preview(@Ctx() ctx: AuthContext) {
    return this.queries.describe(await this.automation.run({ trigger: 'scheduler', dryRun: true, organizationId: ctx.organizationId }));
  }
}
