import { Injectable } from '@nestjs/common';
import type { EmailType } from '@docchase/shared';
import { DatabaseService } from '../database/database.service';
import { JobsService, QUEUES } from '../jobs/jobs.service';

export type OutboxPayload =
  | { kind: 'user'; userId: string }
  | { kind: 'invitation'; invitationId: string }
  | { kind: 'request'; requestId: string; recipientId: string; reminderId?: string; itemIds?: string[] };

/** Emails are recorded in the same transaction as the change that caused them. The dedupe key makes enqueueing idempotent. */
@Injectable()
export class OutboxService {
  constructor(private readonly db: DatabaseService, private readonly jobs: JobsService) {}

  async enqueue(organizationId: string | null, type: EmailType, dedupeKey: string, payload: OutboxPayload): Promise<boolean> {
    const row = await this.db.one<{ id: string }>(
      'INSERT INTO notification_outbox (organization_id, type, dedupe_key, payload) VALUES ($1, $2, $3, $4) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id',
      [organizationId, type, dedupeKey, payload]);
    if (!row) return false;
    await this.jobs.send(QUEUES.outbox, { outboxId: row.id });
    return true;
  }
  /** One email per contact who is allowed to use the portal. */
  async enqueueForRequest(organizationId: string, requestId: string, type: EmailType, key: string, extra: { reminderId?: string; itemIds?: string[] } = {}): Promise<number> {
    const recipients = await this.db.many<{ id: string }>(
      `SELECT rr.id FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id
       WHERE rr.request_id = $1 AND rr.organization_id = $2 AND cc.archived_at IS NULL AND cc.can_access_portal`, [requestId, organizationId]);
    let queued = 0;
    for (const r of recipients) if (await this.enqueue(organizationId, type, `${key}:${r.id}`, { kind: 'request', requestId, recipientId: r.id, ...extra })) queued++;
    return queued;
  }
}
