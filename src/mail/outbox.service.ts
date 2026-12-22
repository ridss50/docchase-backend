import { Injectable, Logger } from '@nestjs/common';
import type { EmailType } from '@docchase/shared';
import { AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { TransactionService } from '../database/transaction.service';
import { JobsService, QUEUES } from '../jobs/jobs.service';
import { DeliveryService } from './delivery.service';

export type OutboxPayload =
  | { kind: 'user'; userId: string }
  | { kind: 'invitation'; invitationId: string }
  | { kind: 'request'; requestId: string; recipientId: string; reminderId?: string; itemIds?: string[]; reviewId?: string }
  | { kind: 'staff'; userId: string; requestId?: string; memberUserId?: string };

/** At most this many emails are sent inline after one commit, and for at most this long; the rest wait for a retry run. */
const INLINE_LIMIT = 10;
const INLINE_BUDGET_MS = 20_000;

/**
 * Emails are recorded in the same transaction as the change that caused them, and the dedupe key makes that
 * idempotent. With EMAIL_DELIVERY=immediate the API then sends them itself, right after the commit and before it
 * answers, so no worker is needed. A worker, a scheduler run or a manual retry picks up anything left pending.
 */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger('Outbox');
  private readonly batches = new WeakMap<object, string[]>();
  constructor(private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly jobs: JobsService, private readonly delivery: DeliveryService, private readonly config: AppConfig) {}

  async enqueue(organizationId: string | null, type: EmailType, dedupeKey: string, payload: OutboxPayload): Promise<boolean> {
    const row = await this.db.one<{ id: string }>(
      'INSERT INTO notification_outbox (organization_id, type, dedupe_key, payload) VALUES ($1, $2, $3, $4) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id',
      [organizationId, type, dedupeKey, payload]);
    if (!row) return false;
    await this.jobs.send(QUEUES.outbox, { outboxId: row.id });
    if (this.config.env.EMAIL_DELIVERY === 'immediate') await this.deliverAfterCommit(row.id);
    return true;
  }
  /** One email per contact who is allowed to use the portal. */
  async enqueueForRequest(organizationId: string, requestId: string, type: EmailType, key: string, extra: { reminderId?: string; itemIds?: string[]; reviewId?: string } = {}): Promise<number> {
    const recipients = await this.db.many<{ id: string }>(
      `SELECT rr.id FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id
       WHERE rr.request_id = $1 AND rr.organization_id = $2 AND cc.archived_at IS NULL AND cc.can_access_portal`, [requestId, organizationId]);
    let queued = 0;
    for (const r of recipients) if (await this.enqueue(organizationId, type, `${key}:${r.id}`, { kind: 'request', requestId, recipientId: r.id, ...extra })) queued++;
    return queued;
  }
  /** One email per responsible team member: the assigned accountant, or else the owners and admins. */
  async enqueueForStaff(organizationId: string, type: EmailType, key: string, assignedUserId: string | null, payload: { requestId?: string; memberUserId?: string }): Promise<number> {
    const users = assignedUserId ? [{ userId: assignedUserId }] : await this.db.many<{ userId: string }>(
      `SELECT m.user_id FROM organization_members m JOIN roles r ON r.id = m.role_id WHERE m.organization_id = $1 AND m.status = 'active' AND r.key IN ('owner', 'admin')`, [organizationId]);
    let queued = 0;
    for (const u of users) if (await this.enqueue(organizationId, type, `${key}:${u.userId}`, { kind: 'staff', userId: u.userId, ...payload })) queued++;
    return queued;
  }

  /** Collects ids per transaction and registers one after-commit flush for them. A rolled-back savepoint drops its own batch. */
  private async deliverAfterCommit(id: string): Promise<void> {
    const state = this.db.tx.getStore();
    if (!state) { await this.flush([id]); return; }
    let batch = this.batches.get(state.afterCommit);
    if (!batch) {
      const ids: string[] = [];
      batch = ids;
      this.batches.set(state.afterCommit, ids);
      await this.tx.afterCommit(() => this.flush(ids));
    }
    batch.push(id);
  }
  private async flush(ids: string[]): Promise<void> {
    const started = Date.now();
    let healthy = true;
    for (const [i, id] of ids.entries()) {
      if (i >= INLINE_LIMIT || Date.now() - started > INLINE_BUDGET_MS) { this.logger.log(`${ids.length - i} emails left for the next delivery run`); return; }
      const outcome = await this.delivery.deliver(id);
      if (outcome === 'failed') healthy = false;
    }
    // While the provider answers, also send a few due retries of the same organization: production may have no worker,
    // and one tenant's request should not spend time on another tenant's mail. Everything else is left to the scheduler.
    if (!healthy || Date.now() - started >= INLINE_BUDGET_MS / 2) return;
    const orgs = await this.db.many<{ organizationId: string }>('SELECT DISTINCT organization_id FROM notification_outbox WHERE id = ANY($1::uuid[]) AND organization_id IS NOT NULL', [ids]);
    for (const { organizationId } of orgs.slice(0, 3)) await this.delivery.deliverPending(3, organizationId);
  }
}
