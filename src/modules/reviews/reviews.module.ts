import { Controller, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { REJECTION_REASONS, type DocumentStatus, type RequestStatus } from '@docchase/shared';
import { documentListQuery, rejectSchema } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { ZBody, ZQuery } from '../../common/zod';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope } from '../../database/sql';
import { TransactionService } from '../../database/transaction.service';
import { OutboxService } from '../../mail/outbox.service';
import { ActivityService } from '../audit-logs/activity.service';
import { ClientAccess } from '../clients/client-access';
import { DocumentsModule } from '../documents/documents.module';
import { DocumentsRepository } from '../documents/documents.repository';
import { NotificationsService } from '../notifications/notifications.service';
import { RequestStateModule } from '../requests/request-state.module';
import { RequestStateService } from '../requests/request-state.service';

interface Target { id: string; displayName: string; status: DocumentStatus; versionId: string; requestId: string; requestItemId: string; clientId: string }
export interface ReviewResult { requestStatus: RequestStatus; nextDocumentId: string | null }

@Injectable()
export class ReviewsService {
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly access: ClientAccess, private readonly state: RequestStateService, private readonly outbox: OutboxService,
    private readonly activity: ActivityService, private readonly notifications: NotificationsService,
  ) {}

  /** Opening a submitted document marks its request as under review. */
  async open(ctx: AuthContext, documentId: string): Promise<void> {
    const d = await this.access.assertDocument(ctx, documentId);
    if (d.requestId) await this.db.exec(`UPDATE document_requests SET status = 'under_review' WHERE id = $1 AND status = 'submitted'`, [d.requestId]);
  }
  /** Locks the request first, then the document, so two reviewers cannot decide the same version. */
  private async loadForDecision(ctx: AuthContext, documentId: string): Promise<{ doc: Target; assignedUserId: string | null; title: string; companyName: string }> {
    const d = await this.access.assertDocument(ctx, documentId);
    if (!d.requestId) throw AppError.conflict('Only requested documents go through review');
    const request = await this.state.lock(d.requestId);
    const doc = await this.db.get<Target>(`SELECT d.id, d.display_name, d.status, v.id AS version_id, d.request_id, d.request_item_id, d.client_id FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version_number = d.current_version WHERE d.id = $1 AND d.deleted_at IS NULL FOR UPDATE OF d`, [documentId]);
    if (request.status === 'completed' || request.status === 'cancelled') throw AppError.conflict(`This request is ${request.status}`);
    return { doc, assignedUserId: request.assignedUserId, title: request.title, companyName: request.companyName };
  }
  approve(ctx: AuthContext, documentId: string): Promise<ReviewResult> {
    return this.tx.run(async () => {
      const { doc, assignedUserId, title, companyName } = await this.loadForDecision(ctx, documentId);
      if (doc.status === 'approved') throw AppError.conflict('This document is already approved');
      if (doc.status === 'rejected') throw AppError.conflict('This document was rejected. Wait for the replacement.');
      await this.db.exec(`UPDATE documents SET status = 'approved', submitted_at = COALESCE(submitted_at, now()) WHERE id = $1`, [doc.id]);
      await this.db.exec(`INSERT INTO document_reviews (organization_id, document_id, version_id, reviewer_id, decision) VALUES ($1, $2, $3, $4, 'approved')`, [ctx.organizationId, doc.id, doc.versionId, ctx.userId]);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'document.approved', entityType: 'document', entityId: doc.id, clientId: doc.clientId, requestId: doc.requestId, summary: `Approved ${doc.displayName}` });
      if (assignedUserId && assignedUserId !== ctx.userId) await this.notifications.notify({ organizationId: ctx.organizationId, userIds: [assignedUserId], type: 'document_approved', title: `${doc.displayName} approved`, body: `${companyName}: ${title}`, link: `/requests/${doc.requestId}` });
      return { requestStatus: await this.state.apply(doc.requestId, 'review', actorOf(ctx)), nextDocumentId: await this.next(ctx, doc) };
    });
  }
  reject(ctx: AuthContext, documentId: string, input: z.output<typeof rejectSchema>, resubmission: boolean): Promise<ReviewResult> {
    return this.tx.run(async () => {
      const { doc, assignedUserId, title, companyName } = await this.loadForDecision(ctx, documentId);
      if (doc.status === 'rejected') throw AppError.conflict('This document is already waiting for a replacement');
      await this.db.exec(`UPDATE documents SET status = 'rejected' WHERE id = $1`, [doc.id]);
      const review = await this.db.get<{ id: string }>(`INSERT INTO document_reviews (organization_id, document_id, version_id, reviewer_id, decision, reason, instructions) VALUES ($1, $2, $3, $4, 'rejected', $5, $6) RETURNING id`, [ctx.organizationId, doc.id, doc.versionId, ctx.userId, input.reason, input.instructions]);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'document.rejected', entityType: 'document', entityId: doc.id, clientId: doc.clientId, requestId: doc.requestId, summary: `${resubmission ? 'Asked for a replacement of' : 'Rejected'} ${doc.displayName}: ${REJECTION_REASONS[input.reason]}`, changes: { reason: input.reason, instructions: input.instructions } });
      if (assignedUserId && assignedUserId !== ctx.userId) await this.notifications.notify({ organizationId: ctx.organizationId, userIds: [assignedUserId], type: 'document_rejected', title: `${doc.displayName} rejected`, body: `${companyName}: ${title}`, link: `/requests/${doc.requestId}` });
      const requestStatus = await this.state.apply(doc.requestId, 'review', actorOf(ctx));
      await this.outbox.enqueueForRequest(ctx.organizationId, doc.requestId, resubmission ? 'resubmission_request' : 'document_rejection', `reject:${review.id}`, { itemIds: [doc.requestItemId], reviewId: review.id });
      return { requestStatus, nextDocumentId: await this.next(ctx, doc) };
    });
  }
  /** The same request first, then the oldest submission elsewhere. */
  private async next(ctx: AuthContext, doc: Target): Promise<string | null> {
    const p = new Params();
    const where = [`d.organization_id = ${p.add(ctx.organizationId)}`, `d.status = 'under_review'`, 'd.deleted_at IS NULL', 'd.archived_at IS NULL', `d.id <> ${p.add(doc.id)}`, ...clientScope(p, ctx, 'd.client_id')];
    return (await this.db.one<{ id: string }>(`SELECT d.id FROM documents d WHERE ${where.join(' AND ')} ORDER BY (d.request_id = ${p.add(doc.requestId)}) DESC, d.submitted_at, d.id LIMIT 1`, p.values))?.id ?? null;
  }
}

const Id = () => Param('id', ParseUUIDPipe);
@ApiTags('reviews')
@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService, private readonly documents: DocumentsRepository) {}
  @Get() @Requires('documents.review')
  queue(@Ctx() ctx: AuthContext, @ZQuery(documentListQuery) q: z.output<typeof documentListQuery>) { return this.documents.list(ctx, { ...q, view: 'active', submittedOnly: q.status.includes('uploaded') ? undefined : true, status: q.status.length ? q.status : ['under_review'] }, 'd.submitted_at NULLS LAST'); }
  @Post(':id/open') @Requires('documents.review') @HttpCode(204) open(@Ctx() ctx: AuthContext, @Id() id: string) { return this.reviews.open(ctx, id); }
  @Post(':id/approve') @Requires('documents.review') @HttpCode(200) approve(@Ctx() ctx: AuthContext, @Id() id: string) { return this.reviews.approve(ctx, id); }
  @Post(':id/reject') @Requires('documents.review') @HttpCode(200) reject(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(rejectSchema) body: z.output<typeof rejectSchema>) { return this.reviews.reject(ctx, id, body, false); }
  @Post(':id/request-replacement') @Requires('documents.review') @HttpCode(200) replacement(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(rejectSchema) body: z.output<typeof rejectSchema>) { return this.reviews.reject(ctx, id, body, true); }
}

@Module({ imports: [DocumentsModule, RequestStateModule], controllers: [ReviewsController], providers: [ReviewsService] })
export class ReviewsModule {}
