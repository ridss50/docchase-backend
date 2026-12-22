import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { OPEN_REQUEST_STATUSES, addDays, dateInTimezone, formatDate, type RequestStatus } from '@docchase/shared';
import type { BulkJob, Comment, RequestDetail } from '@docchase/types';
import { requestUpdateSchema, type RequestCoreInput, type bulkRequestSchema, type commentSchema, type requestCreateSchema } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type Actor, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { JobsService, QUEUES } from '../../jobs/jobs.service';
import { DeliveryService } from '../../mail/delivery.service';
import { OutboxService } from '../../mail/outbox.service';
import { ActivityService } from '../audit-logs/activity.service';
import { ClientAccess } from '../clients/client-access';
import { RemindersService } from '../reminders/reminders.service';
import { RequestStateService } from './request-state.service';
import { RequestsRepository } from './requests.repository';

export interface CreateInput { organizationId: string; clientId: string; core: RequestCoreInput; contactIds?: string[] | undefined; send: boolean; actor: Actor; recurringRequestId?: string }
export const COMMENTS = `SELECT cm.id, cm.body, cm.visibility, cm.author_name, cm.author_user_id IS NULL AS from_client, cm.request_item_id, cm.document_id, COALESCE(i.name, d.display_name) AS item_name, cm.created_at
  FROM document_comments cm LEFT JOIN request_items i ON i.id = cm.request_item_id LEFT JOIN documents d ON d.id = cm.document_id`;

@Injectable()
export class RequestsService {
  constructor(
    private readonly repo: RequestsRepository, private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly access: ClientAccess, private readonly state: RequestStateService,
    private readonly reminders: RemindersService, private readonly outbox: OutboxService, private readonly delivery: DeliveryService, private readonly activity: ActivityService, private readonly jobs: JobsService,
  ) {}
  private log(ctx: AuthContext, r: { id: string; clientId: string }, action: string, summary: string, changes?: Record<string, unknown>): Promise<void> {
    return this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action, entityType: 'request', entityId: r.id, clientId: r.clientId, requestId: r.id, summary, ...(changes ? { changes } : {}) });
  }

  async get(ctx: AuthContext, id: string): Promise<RequestDetail> {
    await this.access.assertRequest(ctx, id);
    return (await this.repo.detail(ctx.organizationId, id))!;
  }
  async create(ctx: AuthContext, input: z.output<typeof requestCreateSchema>): Promise<{ id: string }> {
    const client = await this.access.assertClient(ctx, input.clientId);
    if (client.status === 'archived') throw AppError.conflict('Restore this client before creating a request');
    if (input.assignedUserId) await this.access.assertMember(ctx, input.assignedUserId);
    return this.createInternal({ organizationId: ctx.organizationId, clientId: input.clientId, core: input, contactIds: input.contactIds, send: input.send, actor: actorOf(ctx) });
  }
  /** Shared by the builder, bulk jobs and the recurring engine. Each call creates one fully independent request. */
  createInternal(i: CreateInput): Promise<{ id: string }> {
    return this.tx.run(async () => {
      const assigned = i.core.assignedUserId ?? (await this.db.one<{ userId: string }>('SELECT user_id FROM client_assignments WHERE client_id = $1 AND is_primary', [i.clientId]))?.userId ?? null;
      const id = await this.repo.insert(i.organizationId, i.clientId, { ...i.core, assignedUserId: assigned, recurringRequestId: i.recurringRequestId ?? null }, i.actor.type === 'user' ? i.actor.userId : null);
      // Item ids belong to a template or another request, so a new request always gets fresh rows.
      await this.repo.syncChecklist(i.organizationId, id, { ...i.core, sections: i.core.sections.map((s) => ({ ...s, items: s.items.map((item) => ({ ...item, id: undefined })) })) });
      await this.repo.setRecipients(i.organizationId, id, i.clientId, i.contactIds);
      await this.activity.log({ organizationId: i.organizationId, actor: i.actor, action: 'request.created', entityType: 'request', entityId: id, clientId: i.clientId, requestId: id, summary: `Created ${i.core.title}` });
      if (i.send) await this.publishInternal(i.organizationId, id, i.actor);
      return { id };
    });
  }
  private async publishInternal(organizationId: string, id: string, actor: Actor): Promise<void> {
    const r = await this.state.lock(id);
    if (r.status !== 'draft') throw AppError.conflict('This request was already sent');
    const { items, recipients } = await this.db.get<{ items: number; recipients: number }>(`SELECT (SELECT count(*) FROM request_items WHERE request_id = $1) AS items,
      (SELECT count(*) FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id WHERE rr.request_id = $1 AND cc.archived_at IS NULL AND cc.can_access_portal) AS recipients`, [id]);
    if (!items) throw AppError.invalid('Add at least one document before sending', 'EMPTY_REQUEST');
    if (!recipients) throw AppError.invalid('This client has no contact with portal access', 'NO_RECIPIENT');
    await this.db.exec(`UPDATE document_requests SET status = 'sent', sent_at = now() WHERE id = $1`, [id]);
    await this.outbox.enqueueForRequest(organizationId, id, 'document_request', `request:${id}:initial`);
    await this.reminders.reschedule(id);
    await this.activity.log({ organizationId, actor, action: 'request.published', entityType: 'request', entityId: id, clientId: r.clientId, requestId: id, summary: `Sent ${r.title}` });
  }
  async publish(ctx: AuthContext, id: string): Promise<void> {
    const r = await this.access.assertRequest(ctx, id);
    await this.tx.run(async () => {
      // Contacts may have changed since the draft was saved.
      await this.repo.setRecipients(ctx.organizationId, id, r.clientId, (await this.db.many<{ contactId: string }>('SELECT contact_id FROM request_recipients WHERE request_id = $1', [id])).map((x) => x.contactId));
      await this.publishInternal(ctx.organizationId, id, actorOf(ctx));
    });
  }
  async update(ctx: AuthContext, id: string, input: RequestCoreInput): Promise<void> {
    const r = await this.access.assertRequest(ctx, id);
    if (r.status === 'completed' || r.status === 'cancelled') throw AppError.conflict(`A ${r.status} request cannot be edited`);
    if (input.assignedUserId) await this.access.assertMember(ctx, input.assignedUserId);
    if (r.status !== 'draft' && !input.sections.some((s) => s.items.length)) throw AppError.invalid('A sent request needs at least one document', 'EMPTY_REQUEST');
    await this.tx.run(async () => {
      await this.state.lock(id);
      await this.repo.update(id, input);
      await this.repo.syncChecklist(ctx.organizationId, id, input);
      await this.state.apply(id, 'staff_change', actorOf(ctx));
      await this.reminders.reschedule(id);
      await this.log(ctx, r, 'request.updated', `Edited ${input.title}`);
    });
  }
  async duplicate(ctx: AuthContext, id: string): Promise<{ id: string }> {
    const source = await this.get(ctx, id);
    const today = dateInTimezone(new Date(), ctx.timezone);
    const core = requestUpdateSchema.parse({ ...source, title: `${source.title} (copy)`.slice(0, 200), dueDate: source.dueDate > today ? source.dueDate : addDays(today, 7) });
    const created = await this.createInternal({ organizationId: ctx.organizationId, clientId: source.clientId, core, contactIds: source.recipients.map((x) => x.contactId), send: false, actor: actorOf(ctx) });
    return created;
  }
  async extendDeadline(ctx: AuthContext, id: string, dueDate: string): Promise<void> {
    const r = await this.requireOpen(ctx, id);
    await this.tx.run(async () => {
      const { dueDate: from } = await this.db.get<{ dueDate: string }>('SELECT due_date FROM document_requests WHERE id = $1 FOR UPDATE', [id]);
      await this.db.exec('UPDATE document_requests SET due_date = $2 WHERE id = $1', [id, dueDate]);
      await this.reminders.reschedule(id);
      await this.log(ctx, r, 'request.deadline_changed', `Moved the deadline to ${formatDate(dueDate)}`, { from, to: dueDate });
    });
  }
  async cancel(ctx: AuthContext, id: string, reason: string): Promise<void> {
    const r = await this.access.assertRequest(ctx, id);
    if (r.status === 'completed' || r.status === 'cancelled') throw AppError.conflict(`This request is already ${r.status}`);
    await this.tx.run(async () => {
      await this.state.lock(id);
      await this.db.exec(`UPDATE document_requests SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [id]);
      await this.revoke(id);
      await this.reminders.cancel(id);
      await this.log(ctx, r, 'request.cancelled', `Cancelled ${r.title}`, reason ? { reason } : undefined);
      // Only clients who were asked for documents hear that they are no longer needed.
      if (r.status !== 'draft') await this.outbox.enqueueForRequest(ctx.organizationId, id, 'request_cancelled', `cancelled:${id}`);
    });
  }
  async complete(ctx: AuthContext, id: string): Promise<void> {
    await this.requireOpen(ctx, id);
    await this.tx.run(async () => {
      const r = await this.state.lock(id);
      const { blocking, total } = await this.db.get<{ blocking: number; total: number }>(`SELECT count(*) AS total, count(*) FILTER (WHERE is_required AND status NOT IN ('approved', 'not_applicable')) AS blocking FROM request_items WHERE request_id = $1`, [id]);
      if (!total || blocking) throw AppError.conflict(`${blocking} required document${blocking === 1 ? ' is' : 's are'} not approved yet. Approve or waive ${blocking === 1 ? 'it' : 'them'} first.`, 'NOT_READY');
      await this.state.complete(r, actorOf(ctx));
    });
  }
  async reopen(ctx: AuthContext, id: string, reason: string): Promise<void> {
    const r = await this.access.assertRequest(ctx, id);
    if (r.status !== 'completed') throw AppError.conflict('Only completed requests can be reopened');
    await this.tx.run(async () => {
      await this.state.lock(id);
      await this.db.exec(`UPDATE document_requests SET status = 'under_review', completed_at = NULL WHERE id = $1`, [id]);
      await this.reminders.reschedule(id);
      await this.log(ctx, r, 'request.reopened', `Reopened ${r.title}`, reason ? { reason } : undefined);
    });
  }
  async setArchived(ctx: AuthContext, id: string, archived: boolean): Promise<void> {
    const r = await this.access.assertRequest(ctx, id);
    if (archived && OPEN_REQUEST_STATUSES.includes(r.status)) throw AppError.conflict('Complete or cancel this request before archiving it');
    await this.db.exec('UPDATE document_requests SET archived_at = CASE WHEN $2 THEN now() END WHERE id = $1', [id, archived]);
    await this.log(ctx, r, archived ? 'request.archived' : 'request.restored', `${archived ? 'Archived' : 'Restored'} ${r.title}`);
  }
  async waive(ctx: AuthContext, id: string, itemId: string, waived: boolean): Promise<void> {
    const r = await this.requireOpen(ctx, id);
    await this.tx.run(async () => {
      await this.state.lock(id);
      const item = await this.db.one<{ name: string }>(waived
        ? `UPDATE request_items SET status = 'not_applicable', waived_at = now(), waived_by = $3 WHERE id = $1 AND request_id = $2 AND waived_at IS NULL RETURNING name`
        : `UPDATE request_items SET status = 'pending', waived_at = NULL, waived_by = NULL, unavailable_at = NULL, unavailable_reason = NULL WHERE id = $1 AND request_id = $2 AND waived_at IS NOT NULL AND $3::uuid IS NOT NULL RETURNING name`, [itemId, id, ctx.userId]);
      if (!item) throw AppError.notFound('Checklist item');
      await this.log(ctx, r, waived ? 'item.waived' : 'item.unwaived', waived ? `Marked ${item.name} as not applicable` : `Made ${item.name} required again`);
      await this.state.apply(id, waived ? 'review' : 'staff_change', actorOf(ctx));
    });
  }
  private async requireOpen(ctx: AuthContext, id: string): Promise<{ id: string; clientId: string; status: RequestStatus; title: string }> {
    const r = await this.access.assertRequest(ctx, id);
    if (!OPEN_REQUEST_STATUSES.includes(r.status)) throw AppError.conflict(`This request is ${r.status}`);
    return r;
  }

  // ----- secure links -----
  /** The full link is returned once to the member who asked for it and is never stored. */
  async createLink(ctx: AuthContext, id: string, recipientId: string): Promise<{ url: string; expiresAt: Date }> {
    const r = await this.requireOpen(ctx, id);
    const recipient = await this.db.one<{ name: string }>('SELECT cc.name FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id WHERE rr.id = $1 AND rr.request_id = $2 AND cc.archived_at IS NULL AND cc.can_access_portal', [recipientId, id]);
    if (!recipient) throw AppError.notFound('Recipient');
    return this.tx.run(async () => {
      const link = await this.delivery.createPortalLink(ctx.organizationId, id, recipientId);
      await this.log(ctx, r, 'link.created', `Created a secure link for ${recipient.name}`);
      return link;
    });
  }
  async emailLink(ctx: AuthContext, id: string, recipientId: string): Promise<void> {
    await this.requireOpen(ctx, id);
    const found = await this.db.one('SELECT id FROM request_recipients WHERE id = $1 AND request_id = $2', [recipientId, id]);
    if (!found) throw AppError.notFound('Recipient');
    const recent = await this.db.one(`SELECT 1 AS x FROM notification_outbox WHERE organization_id = $1 AND type = 'document_request' AND payload->>'recipientId' = $2 AND created_at > now() - interval '2 minutes'`, [ctx.organizationId, recipientId]);
    if (recent) throw new AppError(429, 'RESEND_TOO_SOON', 'A link was emailed to this contact less than two minutes ago. Wait a moment before sending another.');
    await this.tx.run(() => this.outbox.enqueue(ctx.organizationId, 'document_request', `request:${id}:link:${randomUUID()}`, { kind: 'request', requestId: id, recipientId }));
  }
  private async revoke(requestId: string): Promise<number> {
    await this.db.exec('UPDATE portal_sessions SET revoked_at = now() WHERE request_id = $1 AND revoked_at IS NULL', [requestId]);
    return this.db.exec('UPDATE portal_access_tokens SET revoked_at = now() WHERE request_id = $1 AND revoked_at IS NULL', [requestId]);
  }
  async revokeLinks(ctx: AuthContext, id: string): Promise<{ revoked: number }> {
    const r = await this.access.assertRequest(ctx, id);
    return this.tx.run(async () => {
      const revoked = await this.revoke(id);
      await this.log(ctx, r, 'link.revoked', 'Revoked all secure links');
      return { revoked };
    });
  }

  // ----- comments -----
  async comments(ctx: AuthContext, id: string): Promise<Comment[]> {
    await this.access.assertRequest(ctx, id);
    return this.db.many<Comment>(`${COMMENTS} WHERE cm.request_id = $1 ORDER BY cm.created_at`, [id]);
  }
  async addComment(ctx: AuthContext, id: string, input: z.output<typeof commentSchema>): Promise<{ id: string }> {
    await this.access.assertRequest(ctx, id);
    if (input.documentId && (await this.access.assertDocument(ctx, input.documentId)).requestId !== id) throw AppError.notFound('Document');
    return this.db.get('INSERT INTO document_comments (organization_id, request_id, request_item_id, document_id, visibility, author_user_id, author_name, body) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
      [ctx.organizationId, id, input.requestItemId, input.documentId, input.visibility, ctx.userId, ctx.fullName, input.body]);
  }

  // ----- bulk -----
  async createBulk(ctx: AuthContext, input: z.output<typeof bulkRequestSchema>): Promise<{ id: string }> {
    const { clientIds, send, ...core } = input;
    await this.access.assertClients(ctx, clientIds);
    if (send && !core.sections.some((s) => s.items.length)) throw AppError.invalid('Add at least one document before sending', 'EMPTY_REQUEST');
    return this.tx.run(async () => {
      const job = await this.db.get<{ id: string }>('INSERT INTO bulk_request_jobs (organization_id, created_by, payload, send_immediately) VALUES ($1, $2, $3, $4) RETURNING id', [ctx.organizationId, ctx.userId, core, send]);
      await this.db.exec('INSERT INTO bulk_request_items (organization_id, job_id, client_id) SELECT $1, $2, x FROM (SELECT DISTINCT unnest($3::uuid[]) AS x) s', [ctx.organizationId, job.id, clientIds]);
      await this.jobs.send(QUEUES.bulk, { jobId: job.id });
      return job;
    });
  }
  /** Runs in the worker. Safe to run twice: each client row is locked and only `pending` rows are processed. */
  async processBulk(jobId: string): Promise<void> {
    const job = await this.db.one<{ organizationId: string; createdBy: string; payload: RequestCoreInput; sendImmediately: boolean; name: string }>('SELECT j.organization_id, j.created_by, j.payload, j.send_immediately, u.full_name AS name FROM bulk_request_jobs j JOIN users u ON u.id = j.created_by WHERE j.id = $1', [jobId]);
    if (!job) return;
    for (const item of await this.db.many<{ id: string; clientId: string }>(`SELECT id, client_id FROM bulk_request_items WHERE job_id = $1 AND status = 'pending' ORDER BY id`, [jobId])) {
      try {
        await this.tx.run(async () => {
          const claimed = await this.db.one<{ archived: boolean }>(`SELECT c.status = 'archived' AS archived FROM bulk_request_items b JOIN clients c ON c.id = b.client_id WHERE b.id = $1 AND b.status = 'pending' FOR UPDATE OF b SKIP LOCKED`, [item.id]);
          if (!claimed) return;
          if (claimed.archived) throw new Error('The client is archived');
          const { id } = await this.createInternal({ organizationId: job.organizationId, clientId: item.clientId, core: job.payload, send: job.sendImmediately, actor: { type: 'user', userId: job.createdBy, name: job.name } });
          await this.db.exec(`UPDATE bulk_request_items SET status = 'succeeded', request_id = $2, error = NULL WHERE id = $1`, [item.id, id]);
        });
      } catch (e) {
        await this.db.exec(`UPDATE bulk_request_items SET status = 'failed', error = $2 WHERE id = $1 AND status = 'pending'`, [item.id, (e as Error).message.slice(0, 300)]);
      }
    }
  }
  async bulkStatus(ctx: AuthContext, id: string): Promise<BulkJob> {
    const job = await this.db.one<{ id: string; createdAt: string }>('SELECT id, created_at FROM bulk_request_jobs WHERE id = $1 AND organization_id = $2 AND ($3::uuid IS NULL OR created_by = $3)', [id, ctx.organizationId, ctx.scopeUserId]);
    if (!job) throw AppError.notFound('Bulk job');
    const items = await this.db.many<BulkJob['items'][number]>('SELECT b.client_id, c.company_name AS client_name, b.status, b.error, b.request_id FROM bulk_request_items b JOIN clients c ON c.id = b.client_id WHERE b.job_id = $1 ORDER BY c.company_name', [id]);
    const count = (s: string): number => items.filter((i) => i.status === s).length;
    return { ...job, total: items.length, succeeded: count('succeeded'), failed: count('failed'), pending: count('pending'), items };
  }
  async retryBulk(ctx: AuthContext, id: string): Promise<void> {
    await this.bulkStatus(ctx, id);
    await this.tx.run(async () => {
      await this.db.exec(`UPDATE bulk_request_items SET status = 'pending', error = NULL WHERE job_id = $1 AND status = 'failed'`, [id]);
      await this.jobs.send(QUEUES.bulk, { jobId: id });
    });
  }
}
