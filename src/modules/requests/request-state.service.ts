import { Injectable } from '@nestjs/common';
import { deriveItemStatus, deriveRequestStatus, type DocumentStatus, type ItemStatus, type RequestEvent, type RequestStatus } from '@docchase/shared';
import type { Actor } from '../../common/context';
import { DatabaseService } from '../../database/database.service';
import { OutboxService } from '../../mail/outbox.service';
import { ActivityService } from '../audit-logs/activity.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RemindersService } from '../reminders/reminders.service';

interface Locked { id: string; organizationId: string; clientId: string; title: string; status: RequestStatus; assignedUserId: string | null; companyName: string }

/** The only code that moves items and requests between statuses. Always call it inside a transaction. */
@Injectable()
export class RequestStateService {
  constructor(
    private readonly db: DatabaseService, private readonly reminders: RemindersService, private readonly outbox: OutboxService, private readonly activity: ActivityService, private readonly notifications: NotificationsService,
  ) {}

  /** Serializes everything that happens to one request, so parallel uploads and reviews see consistent counts. */
  async lock(requestId: string): Promise<Locked> {
    return this.db.get<Locked>('SELECT r.id, r.organization_id, r.client_id, r.title, r.status, r.assigned_user_id, c.company_name FROM document_requests r JOIN clients c ON c.id = r.client_id WHERE r.id = $1 FOR UPDATE OF r', [requestId]);
  }

  async apply(requestId: string, event: RequestEvent, actor: Actor): Promise<RequestStatus> {
    const request = await this.lock(requestId);
    const items = await this.db.many<{ id: string; status: ItemStatus; isRequired: boolean; minFiles: number; waived: boolean; docs: DocumentStatus[] }>(
      `SELECT i.id, i.status, i.is_required, i.min_files, i.waived_at IS NOT NULL AS waived, COALESCE(array_agg(d.status) FILTER (WHERE d.id IS NOT NULL), '{}') AS docs
       FROM request_items i LEFT JOIN documents d ON d.request_item_id = i.id AND d.deleted_at IS NULL WHERE i.request_id = $1 GROUP BY i.id`, [requestId]);
    for (const item of items) {
      const next = deriveItemStatus(item.docs, item.minFiles, item.waived);
      if (next !== item.status) { await this.db.exec('UPDATE request_items SET status = $2 WHERE id = $1', [item.id, next]); item.status = next; }
    }
    const required = items.filter((i) => i.isRequired && i.status !== 'not_applicable');
    const next = deriveRequestStatus(request.status, event, {
      requiredTotal: required.length, requiredApproved: required.filter((i) => i.status === 'approved').length, waived: items.filter((i) => i.isRequired && i.waived).length,
      rejected: items.filter((i) => i.status === 'rejected').length, underReview: items.reduce((n, i) => n + i.docs.filter((d) => d === 'under_review').length, 0), documents: items.reduce((n, i) => n + i.docs.length, 0),
    });
    if (next === 'completed' && request.status !== 'completed') { await this.complete(request, actor); return next; }
    await this.db.exec(
      `UPDATE document_requests SET status = $2, viewed_at = CASE WHEN $3 = 'viewed' THEN COALESCE(viewed_at, now()) ELSE viewed_at END, first_upload_at = CASE WHEN $3 = 'client_upload' THEN COALESCE(first_upload_at, now()) ELSE first_upload_at END,
       submitted_at = CASE WHEN $3 = 'client_submit' THEN now() ELSE submitted_at END WHERE id = $1`, [requestId, next, event]);
    return next;
  }

  async complete(request: Locked, actor: Actor): Promise<void> {
    await this.db.exec(`UPDATE document_requests SET status = 'completed', completed_at = now() WHERE id = $1`, [request.id]);
    await this.reminders.cancel(request.id);
    const { n } = await this.db.get<{ n: number }>(`SELECT count(*) AS n FROM activity_logs WHERE request_id = $1 AND action = 'request.completed'`, [request.id]);
    await this.activity.log({ organizationId: request.organizationId, actor, action: 'request.completed', entityType: 'request', entityId: request.id, clientId: request.clientId, requestId: request.id, summary: `Completed ${request.title}` });
    await this.outbox.enqueueForRequest(request.organizationId, request.id, 'request_completion', `completed:${request.id}:${n}`);
    await this.notifications.notify({ organizationId: request.organizationId, userIds: [request.assignedUserId], type: 'document_approved', title: `${request.companyName} is complete`, body: request.title, link: `/requests/${request.id}` });
  }
}
