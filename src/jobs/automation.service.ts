import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { AppError } from '../common/errors';
import { AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { DeliveryService } from '../mail/delivery.service';
import { EmailEventsService } from '../mail/email-events.service';
import { RecurringService, type RecurringSummary } from '../modules/recurring-requests/recurring.service';
import { RemindersService, type ReminderSummary } from '../modules/reminders/reminders.service';
import { SchedulerService } from './scheduler.service';

export type AutomationTrigger = 'scheduler' | 'worker' | 'script';
export interface AutomationSummary {
  runId: string | null;
  status: 'succeeded' | 'partial' | 'failed' | 'skipped' | 'dry_run';
  reason?: string;
  trigger: AutomationTrigger;
  startedAt: string; finishedAt: string; durationMs: number;
  /** The time limit was reached; whatever was left waits for the next run. */
  timeLimitReached: boolean;
  recurring: Omit<RecurringSummary, 'items'> & { items?: RecurringSummary['items'] };
  reminders: Omit<ReminderSummary, 'items'> & { items?: ReminderSummary['items'] };
  emails: { retried: number } | { waiting: number };
  webhookEventsApplied: number;
  housekeeping: { deadlines: number; temporaryFiles: number } | null;
  /** Steps that threw; their details are in the server log, never in this response. */
  failedSteps: string[];
}

/** Never-attempted emails younger than this are left to the immediate delivery that queued them. */
const IMMEDIATE_GRACE_MS = 2 * 60_000;
const LEASE = 'automation';

/**
 * One automation run for all organizations (or one, for scripts and tests): recurring requests, reminders, email
 * retries, webhook catch-up and housekeeping, in that order and within AUTOMATION_MAX_RUNTIME_MS. Safe to call as often
 * as wanted: a lease row lets only one run work at a time, every item is claimed with row locks, and every item and
 * step fails on its own. A dry run reads only.
 */
@Injectable()
export class AutomationService {
  private readonly logger = new Logger('Automation');
  constructor(
    private readonly config: AppConfig, private readonly db: DatabaseService, private readonly recurring: RecurringService, private readonly reminders: RemindersService,
    private readonly delivery: DeliveryService, private readonly events: EmailEventsService, private readonly scheduler: SchedulerService,
  ) {}

  private get leaseSeconds(): number { return Math.ceil(this.config.env.AUTOMATION_MAX_RUNTIME_MS / 1000) * 2 + 60; }

  async run(opts: { trigger: AutomationTrigger; dryRun?: boolean; now?: Date; organizationId?: string }): Promise<AutomationSummary> {
    const dryRun = !!opts.dryRun;
    if (!dryRun && !this.config.env.AUTOMATION_ENABLED) throw new AppError(503, 'AUTOMATION_DISABLED', 'Scheduled automation is turned off on this server (AUTOMATION_ENABLED=false)');
    const { AUTOMATION_BATCH_SIZE: limit, AUTOMATION_CONCURRENCY: concurrency, AUTOMATION_MAX_RUNTIME_MS: maxRuntime } = this.config.env;
    const now = opts.now ?? new Date();
    const started = Date.now();
    const deadline = started + maxRuntime;
    const holder = randomUUID();
    const empty = (): AutomationSummary => ({
      runId: null, status: 'skipped', trigger: opts.trigger, startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString(), durationMs: Date.now() - started, timeLimitReached: false,
      recurring: { due: 0, created: 0, failed: 0, missed: 0, deferred: 0, errors: 0, notReached: 0 }, reminders: { due: 0, queued: 0, escalated: 0, skipped: 0, deferred: 0, failed: 0, notReached: 0, reasons: {} },
      emails: { retried: 0 }, webhookEventsApplied: 0, housekeeping: null, failedSteps: [],
    });

    let runId: string | null = null;
    if (!dryRun) {
      if (!(await this.acquire(holder))) return { ...empty(), reason: 'Another automation run is in progress' };
      runId = (await this.db.get<{ id: string }>(`INSERT INTO automation_runs (trigger) VALUES ($1) RETURNING id`, [opts.trigger])).id;
    }
    const summary: AutomationSummary = { ...empty(), runId, status: dryRun ? 'dry_run' : 'succeeded' };
    const step = async <T>(name: string, work: () => Promise<T>, fallback: T): Promise<T> => {
      try { return await work(); } catch (error) {
        summary.failedSteps.push(name);
        this.logger.error(`Automation step ${name} failed: ${(error as Error).message}`);
        return fallback;
      }
    };
    try {
      const scope = { organizationId: opts.organizationId ?? null, limit, concurrency, deadline, dryRun };
      const recurring = await step('recurring', () => this.recurring.runDue(now, scope), summary.recurring as RecurringSummary);
      const reminders = await step('reminders', () => this.reminders.runDue(now, scope), summary.reminders as ReminderSummary);
      summary.recurring = dryRun ? recurring : withoutItems(recurring);
      summary.reminders = dryRun ? reminders : withoutItems(reminders);
      if (dryRun) {
        summary.emails = { waiting: (await this.db.get<{ n: number }>(`SELECT count(*)::int AS n FROM notification_outbox WHERE ((status = 'pending' AND next_attempt_at <= now()) OR (status = 'processing' AND locked_until < now())) AND ($1::uuid IS NULL OR organization_id = $1)`, [opts.organizationId ?? null])).n };
      } else {
        summary.emails = { retried: await step('emails', () => this.delivery.deliverPending(limit, opts.organizationId, { minAgeMs: IMMEDIATE_GRACE_MS, deadline }), 0) };
        summary.webhookEventsApplied = await step('webhooks', () => this.events.applyWaiting(), 0);
        summary.housekeeping = await step('housekeeping', () => this.scheduler.housekeeping(now, opts.organizationId ?? null), null);
      }
    } finally {
      summary.finishedAt = new Date().toISOString();
      summary.durationMs = Date.now() - started;
      summary.timeLimitReached = Date.now() > deadline || summary.recurring.notReached + summary.reminders.notReached > 0;
      if (!dryRun) {
        const errors = summary.failedSteps.length + summary.recurring.errors + summary.reminders.failed;
        summary.status = summary.failedSteps.length >= 3 ? 'failed' : errors ? 'partial' : 'succeeded';
        await this.db.exec(`UPDATE automation_runs SET status = $2, finished_at = now(), summary = $3 WHERE id = $1`, [runId, summary.status, { ...summary, runId: undefined }]).catch(() => undefined);
        await this.release(holder);
      }
    }
    this.logger.log(`Run ${runId ?? '(dry run)'} ${summary.status} in ${summary.durationMs} ms: ${summary.recurring.created} requests, ${summary.reminders.queued} reminders, ${summary.reminders.skipped} skipped`);
    return summary;
  }

  /** Takes the lease unless a live run holds it. Runs left "running" by a crash are closed once their lease has expired. */
  private async acquire(holder: string): Promise<boolean> {
    const got = await this.db.one(
      `INSERT INTO automation_leases (name, holder, lease_until) VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until, acquired_at = now() WHERE automation_leases.lease_until < now() RETURNING holder`, [LEASE, holder, this.leaseSeconds]);
    if (!got) return false;
    await this.db.exec(`UPDATE automation_runs SET status = 'failed', finished_at = now(), error = 'Interrupted before it finished' WHERE status = 'running' AND started_at < now() - make_interval(secs => $1)`, [this.leaseSeconds]);
    return true;
  }
  private async release(holder: string): Promise<void> {
    await this.db.exec(`UPDATE automation_leases SET lease_until = now() WHERE name = $1 AND holder = $2`, [LEASE, holder]).catch(() => undefined);
  }
}

const withoutItems = <T extends { items: unknown[] }>(s: T): Omit<T, 'items'> => { const { items: _i, ...rest } = s; return rest; };
