import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { TransactionService } from '../database/transaction.service';
import { NotificationsService } from '../modules/notifications/notifications.service';

export interface ProviderEvent { id: string; provider: string; type: string; messageId: string | null; occurredAt: Date | null; detail: string | null; permanent?: boolean }
type Status = 'accepted' | 'delayed' | 'delivered' | 'failed' | 'bounced' | 'complained' | 'suppressed';

/** Provider event type to delivery status. Opens and clicks are not tracked, and other types are stored and ignored. */
const STATUS_OF: Record<string, Status> = {
  'email.sent': 'accepted', 'email.delivered': 'delivered', 'email.delivery_delayed': 'delayed', 'email.bounced': 'bounced',
  'email.complained': 'complained', 'email.failed': 'failed', 'email.suppressed': 'suppressed',
};
/**
 * Events can arrive in any order. A status only replaces one of lower or equal rank, so a late "sent" never hides a
 * "delivered", and a complaint after delivery still shows. Timestamps are kept whatever the order.
 */
const RANK: Record<string, number> = { pending: 0, processing: 0, cancelled: 0, accepted: 1, delayed: 2, delivered: 3, failed: 4, bounced: 4, suppressed: 4, complained: 5 };
const FAILURES = new Set<Status>(['failed', 'bounced', 'complained', 'suppressed']);

interface LogRow { id: string; organizationId: string | null; toEmail: string; deliveryStatus: string; requestId: string | null; outboxId: string | null }

/** Applies signed provider webhooks to email history, once each, and keeps the suppression list. */
@Injectable()
export class EmailEventsService {
  private readonly logger = new Logger('EmailEvents');
  constructor(private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly notifications: NotificationsService) {}

  /** Stores and applies one event. Returns "duplicate" when this event id was seen before. */
  async handle(event: ProviderEvent): Promise<'applied' | 'waiting' | 'ignored' | 'duplicate'> {
    const result = await this.tx.run(async () => {
      const stored = await this.db.one<{ id: string }>(
        `INSERT INTO email_webhook_events (id, provider, type, provider_message_id, occurred_at, detail, permanent) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [event.id, event.provider, event.type, event.messageId, event.occurredAt, event.detail?.slice(0, 500) ?? null, event.permanent ?? null]);
      if (!stored) return 'duplicate' as const;
      const status = STATUS_OF[event.type];
      if (!status || !event.messageId) { await this.markProcessed(event.id); return 'ignored' as const; }
      const log = await this.findLog(event.provider, event.messageId);
      // The send result may not be recorded yet: the event waits and is applied when it is.
      if (!log) return 'waiting' as const;
      await this.apply(log, event, status);
      return 'applied' as const;
    });
    // Also catch up on events that arrived just before their message was recorded.
    await this.applyWaiting();
    return result;
  }

  /** Applies stored events whose message is now known. Called after each send and each webhook. */
  async applyWaiting(limit = 100): Promise<number> {
    const waiting = await this.db.many<{ id: string; provider: string; type: string; messageId: string; occurredAt: Date | null; detail: string | null; permanent: boolean | null }>(
      `SELECT e.id, e.provider, e.type, e.provider_message_id AS message_id, e.occurred_at, e.detail, e.permanent FROM email_webhook_events e
       WHERE e.processed_at IS NULL AND EXISTS (SELECT 1 FROM email_logs l WHERE l.provider = e.provider AND l.provider_message_id = e.provider_message_id)
       ORDER BY e.occurred_at NULLS FIRST, e.received_at LIMIT $1`, [limit]);
    for (const w of waiting) {
      await this.tx.run(async () => {
        const fresh = await this.db.one('SELECT 1 AS x FROM email_webhook_events WHERE id = $1 AND processed_at IS NULL FOR UPDATE SKIP LOCKED', [w.id]);
        const log = fresh ? await this.findLog(w.provider, w.messageId) : null;
        if (!log) return;
        await this.apply(log, { id: w.id, provider: w.provider, type: w.type, messageId: w.messageId, occurredAt: w.occurredAt, detail: w.detail, ...(w.permanent === null ? {} : { permanent: w.permanent }) }, STATUS_OF[w.type]!);
      });
    }
    return waiting.length;
  }

  private findLog(provider: string, messageId: string): Promise<LogRow | null> {
    return this.db.one<LogRow>('SELECT id, organization_id, to_email, delivery_status, request_id, outbox_id FROM email_logs WHERE provider = $1 AND provider_message_id = $2 FOR UPDATE', [provider, messageId]);
  }
  private async markProcessed(id: string): Promise<void> { await this.db.exec('UPDATE email_webhook_events SET processed_at = now() WHERE id = $1', [id]); }

  private async apply(log: LogRow, event: ProviderEvent, raw: Status): Promise<void> {
    // A temporary bounce is a delay: the receiving server may still accept the message later.
    const status: Status = raw === 'bounced' && event.permanent === false ? 'delayed' : raw;
    const wins = RANK[status]! >= (RANK[log.deliveryStatus] ?? 0) && status !== log.deliveryStatus;
    const at = event.occurredAt ?? new Date();
    await this.db.exec(
      `UPDATE email_logs SET
         delivery_status = CASE WHEN $2 THEN $3 ELSE delivery_status END,
         status = CASE WHEN $2 THEN (CASE WHEN $3 IN ('failed', 'bounced', 'complained', 'suppressed') THEN 'failed' ELSE 'sent' END) ELSE status END,
         accepted_at = COALESCE(accepted_at, $4),
         delivered_at = CASE WHEN $3 = 'delivered' THEN COALESCE(delivered_at, $4) ELSE delivered_at END,
         failed_at = CASE WHEN $3 IN ('failed', 'bounced', 'complained', 'suppressed') THEN COALESCE(failed_at, $4) ELSE failed_at END,
         error = CASE WHEN $2 AND $3 IN ('failed', 'bounced', 'complained', 'suppressed', 'delayed') THEN $5 ELSE error END
       WHERE id = $1`, [log.id, wins, status, at, event.detail ? event.detail.slice(0, 500) : null]);
    await this.markProcessed(event.id);
    if (!FAILURES.has(status)) return;
    // Permanent bounces, complaints and provider suppressions stop all further mail to the address.
    if (status !== 'failed') {
      const reason = status === 'complained' ? 'complained' : status === 'bounced' ? 'bounced' : 'suppressed';
      await this.db.exec('INSERT INTO email_suppressions (email, reason, detail, provider_message_id) VALUES (lower($1), $2, $3, $4) ON CONFLICT (email) DO NOTHING', [log.toEmail, reason, event.detail?.slice(0, 300) ?? null, event.messageId]);
    }
    if (log.organizationId) {
      const assigned = log.requestId ? (await this.db.one<{ userId: string | null }>('SELECT assigned_user_id AS user_id FROM document_requests WHERE id = $1', [log.requestId]))?.userId : null;
      const what = ({ bounced: 'bounced', complained: 'was reported as spam', suppressed: 'was not sent to a blocked address', failed: 'failed' } as Record<string, string>)[status] ?? status;
      await this.notifications.notify({ organizationId: log.organizationId, userIds: assigned ? [assigned] : [], type: 'email_failed', title: `An email ${what}`, body: `${log.toEmail}${event.detail ? `: ${event.detail.slice(0, 200)}` : ''}`, link: log.requestId ? `/requests/${log.requestId}` : '/email-templates?tab=history', dedupeKey: `email-event:${log.id}:${status}` });
    }
    this.logger.warn(`Email ${log.id} ${status}`);
  }
}
