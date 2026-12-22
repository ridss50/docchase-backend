import { Injectable } from '@nestjs/common';
import { OPEN_REQUEST_STATUSES, calculateProgress, dateInTimezone, diffDays, type DateFormat, type FileFormat, type RequestStatus } from '@docchase/shared';
import type { Comment, PortalRequest } from '@docchase/types';
import { portalActor, type PortalContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { hashToken } from '../../common/utils/crypto';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { OutboxService } from '../../mail/outbox.service';
import { MIME } from '../../storage/file-inspector';
import { FileStorage } from '../../storage/storage.service';
import { ActivityService } from '../audit-logs/activity.service';
import { SessionStore } from '../auth/session.store';
import { NotificationsService } from '../notifications/notifications.service';
import { RequestStateService } from '../requests/request-state.service';
import { RequestsRepository } from '../requests/requests.repository';
import { COMMENTS } from '../requests/requests.service';

interface TokenRow { accessTokenId: string; organizationId: string; requestId: string; recipientId: string; tokenExpiresAt: Date; expired: boolean; revoked: boolean; status: RequestStatus; contactActive: boolean; contactName: string; companyName: string; assignedUserId: string | null; title: string }
type Head = PortalRequest['request'] & { clientName: string; firmName: string; brandColor: string; hasLogo: boolean; firmPhone: string | null; firmEmail: string | null; firmWebsite: string | null; welcomeMessage: string; dateFormat: DateFormat; accountantName: string | null; accountantEmail: string | null };

const FIND_TOKEN = `SELECT t.id AS access_token_id, t.organization_id, t.request_id, t.recipient_id, t.expires_at AS token_expires_at, t.expires_at <= now() AS expired, t.revoked_at IS NOT NULL AS revoked, r.status, r.title, r.assigned_user_id,
    cc.archived_at IS NULL AND cc.can_access_portal AS contact_active, cc.name AS contact_name, c.company_name
  FROM portal_access_tokens t JOIN document_requests r ON r.id = t.request_id JOIN request_recipients rr ON rr.id = t.recipient_id JOIN client_contacts cc ON cc.id = rr.contact_id JOIN clients c ON c.id = r.client_id WHERE t.token_hash = $1`;

@Injectable()
export class PortalService {
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly sessions: SessionStore, private readonly requests: RequestsRepository, private readonly state: RequestStateService,
    private readonly activity: ActivityService, private readonly notifications: NotificationsService, private readonly outbox: OutboxService, private readonly storage: FileStorage,
  ) {}

  /** Swaps the emailed token for a restricted, HTTP-only session bound to one request and one contact. */
  async exchange(token: string, ip: string | undefined): Promise<{ token: string; expiresAt: Date }> {
    const t = await this.db.one<TokenRow>(FIND_TOKEN, [hashToken(token)]);
    if (!t || t.status === 'draft') throw new AppError(404, 'LINK_INVALID', 'This link is not valid');
    if (t.status === 'cancelled') throw new AppError(410, 'REQUEST_CANCELLED', 'This request was cancelled');
    if (t.revoked || !t.contactActive) throw new AppError(410, 'LINK_REVOKED', 'This link was turned off');
    if (t.expired) throw new AppError(410, 'LINK_EXPIRED', 'This link has expired');
    return this.tx.run(async () => {
      await this.db.exec('UPDATE portal_access_tokens SET last_used_at = now() WHERE id = $1', [t.accessTokenId]);
      const session = await this.sessions.createPortal(t, ip);
      if (t.status === 'sent') {
        const { contactId } = await this.db.get<{ contactId: string }>('SELECT contact_id FROM request_recipients WHERE id = $1', [t.recipientId]);
        const actor = { type: 'client' as const, contactId, name: t.contactName };
        await this.state.apply(t.requestId, 'viewed', actor);
        await this.activity.log({ organizationId: t.organizationId, actor, action: 'request.viewed', entityType: 'request', entityId: t.requestId, requestId: t.requestId, clientId: (await this.state.lock(t.requestId)).clientId, summary: `Opened ${t.title}` });
      }
      return { token: session.token, expiresAt: session.expiresAt };
    });
  }
  /** Always answers the same way. The firm is told who asked; the caller learns nothing. */
  async requestNewLink(token: string): Promise<void> {
    const t = await this.db.one<TokenRow>(FIND_TOKEN, [hashToken(token)]);
    if (!t || !OPEN_REQUEST_STATUSES.includes(t.status)) return;
    await this.notifications.notify({ organizationId: t.organizationId, userIds: [t.assignedUserId], type: 'link_requested', title: `${t.contactName} needs a new portal link`, body: `${t.companyName}: ${t.title}`, link: `/requests/${t.requestId}`, dedupeKey: `link:${t.accessTokenId}:${new Date().toISOString().slice(0, 13)}` });
  }

  async view(ctx: PortalContext): Promise<PortalRequest> {
    const h = await this.db.get<Head>(
      `SELECT r.id, r.title, r.description, r.instructions, r.accounting_period_start AS period_start, r.accounting_period_end AS period_end, r.due_date, r.status, r.submitted_at, c.company_name AS client_name,
        o.name AS firm_name, o.brand_color, o.logo_storage_key IS NOT NULL AS has_logo, o.phone AS firm_phone, o.contact_email AS firm_email, o.website AS firm_website, s.portal_welcome_message AS welcome_message, s.date_format, u.full_name AS accountant_name, u.email AS accountant_email
       FROM document_requests r JOIN clients c ON c.id = r.client_id JOIN organizations o ON o.id = r.organization_id JOIN organization_settings s ON s.organization_id = o.id LEFT JOIN users u ON u.id = r.assigned_user_id WHERE r.id = $1`, [ctx.requestId]);
    // Each item is rebuilt from an explicit list of fields, so nothing internal can reach the client by accident.
    const sections = (await this.requests.sections(ctx.requestId)).map((s) => ({ id: s.id, name: s.name, items: s.items.map((i) => ({
      id: i.id, name: i.name, categoryId: i.categoryId, categoryName: i.categoryName, description: i.description, instructions: i.instructions, isRequired: i.isRequired, acceptedFormats: i.acceptedFormats, maxFileSizeMb: i.maxFileSizeMb, allowMultiple: i.allowMultiple, minFiles: i.minFiles,
      expectedPeriodStart: i.expectedPeriodStart ?? null, expectedPeriodEnd: i.expectedPeriodEnd ?? null, exampleFilename: i.exampleFilename, position: i.position, status: i.status, unavailableReason: i.unavailableReason, unavailableAt: i.unavailableAt,
      documents: i.documents.map(({ validationStatus: _v, ...d }) => d),
    })) }));
    const p = calculateProgress(sections.flatMap((s) => s.items));
    const comments = await this.db.many<Comment>(`${COMMENTS} WHERE cm.request_id = $1 AND cm.visibility = 'client' ORDER BY cm.created_at`, [ctx.requestId]);
    const history = await this.db.many<PortalRequest['history'][number]>(
      `SELECT id, summary, actor_name, created_at FROM activity_logs WHERE request_id = $1 AND action = ANY($2) ORDER BY created_at DESC LIMIT 50`,
      [ctx.requestId, ['document.uploaded', 'document.replaced', 'document.removed', 'request.submitted', 'document.approved', 'document.rejected', 'request.completed', 'item.unavailable']]);
    return {
      csrfToken: ctx.csrfToken, contactName: ctx.contactName, companyName: h.clientName, sections, comments, history,
      firm: { name: h.firmName, brandColor: h.brandColor, hasLogo: h.hasLogo, phone: h.firmPhone, email: h.firmEmail, website: h.firmWebsite, welcomeMessage: h.welcomeMessage, dateFormat: h.dateFormat, timezone: ctx.timezone },
      accountant: h.accountantName && h.accountantEmail ? { name: h.accountantName, email: h.accountantEmail } : null,
      request: {
        id: h.id, title: h.title, description: h.description, instructions: h.instructions, periodStart: h.periodStart, periodEnd: h.periodEnd, dueDate: h.dueDate, daysRemaining: diffDays(h.dueDate, dateInTimezone(new Date(), ctx.timezone)), status: h.status, submittedAt: h.submittedAt,
        requiredTotal: p.requiredTotal, submittedCount: p.submitted, approvedCount: p.approved, missingCount: p.missing, rejectedCount: p.rejected, submissionPercent: p.submissionPercent, approvalPercent: p.approvalPercent,
      },
    };
  }
  private async lockOpen(ctx: PortalContext) {
    const r = await this.state.lock(ctx.requestId);
    if (!OPEN_REQUEST_STATUSES.includes(r.status)) throw AppError.conflict(`This request is ${r.status}`, 'REQUEST_CLOSED');
    return r;
  }
  async assertDocument(ctx: PortalContext, documentId: string): Promise<{ status: string; name: string }> {
    const d = await this.db.one<{ status: string; name: string }>('SELECT status, display_name AS name FROM documents WHERE id = $1 AND request_id = $2 AND organization_id = $3 AND deleted_at IS NULL', [documentId, ctx.requestId, ctx.organizationId]);
    if (!d) throw AppError.notFound('Document');
    return d;
  }
  /** Only files that were never submitted can be taken back. */
  async removeDocument(ctx: PortalContext, documentId: string): Promise<void> {
    await this.tx.run(async () => {
      const r = await this.lockOpen(ctx);
      const d = await this.assertDocument(ctx, documentId);
      if (d.status !== 'uploaded') throw AppError.conflict('This file was already submitted. Upload a replacement instead.');
      await this.db.exec('UPDATE documents SET deleted_at = now() WHERE id = $1', [documentId]);
      await this.activity.log({ organizationId: ctx.organizationId, actor: portalActor(ctx), action: 'document.removed', entityType: 'document', entityId: documentId, clientId: r.clientId, requestId: r.id, summary: `Removed ${d.name}` });
      await this.state.apply(r.id, 'client_upload', portalActor(ctx));
    });
  }
  /** Records an explanation. The item stays outstanding until an accountant waives it. */
  async setUnavailable(ctx: PortalContext, itemId: string, reason: string | null): Promise<void> {
    await this.tx.run(async () => {
      const r = await this.lockOpen(ctx);
      const item = await this.db.one<{ name: string }>(`UPDATE request_items SET unavailable_reason = $3, unavailable_at = CASE WHEN $3::text IS NULL THEN NULL ELSE now() END WHERE id = $1 AND request_id = $2 AND status IN ('pending', 'rejected') RETURNING name`, [itemId, ctx.requestId, reason]);
      if (!item) throw AppError.notFound('Checklist item');
      if (!reason) return;
      await this.activity.log({ organizationId: ctx.organizationId, actor: portalActor(ctx), action: 'item.unavailable', entityType: 'request_item', entityId: itemId, clientId: r.clientId, requestId: r.id, summary: `Marked ${item.name} as unavailable`, changes: { reason } });
      await this.notifications.notify({ organizationId: ctx.organizationId, userIds: [r.assignedUserId], type: 'client_comment', title: `${r.companyName} cannot provide ${item.name}`, body: reason.slice(0, 200), link: `/requests/${r.id}` });
    });
  }
  async submit(ctx: PortalContext): Promise<void> {
    await this.tx.run(async () => {
      const r = await this.lockOpen(ctx);
      const n = await this.db.exec(`UPDATE documents SET status = 'under_review', submitted_at = now() WHERE request_id = $1 AND status = 'uploaded' AND deleted_at IS NULL`, [r.id]);
      if (!n) throw AppError.invalid('Upload at least one new document before submitting', 'NOTHING_TO_SUBMIT');
      await this.state.apply(r.id, 'client_submit', portalActor(ctx));
      const { key } = await this.db.get<{ key: string }>(`SELECT to_char(now(), 'YYYYMMDDHH24MISSUS') AS key`);
      await this.activity.log({ organizationId: ctx.organizationId, actor: portalActor(ctx), action: 'request.submitted', entityType: 'request', entityId: r.id, clientId: r.clientId, requestId: r.id, summary: `Submitted ${n} document${n === 1 ? '' : 's'} for review` });
      await this.outbox.enqueue(ctx.organizationId, 'submission_confirmation', `submitted:${r.id}:${key}`, { kind: 'request', requestId: r.id, recipientId: ctx.recipientId });
      // One email to the responsible staff per submission, saying whether everything required is now in.
      const { missing } = await this.db.get<{ missing: number }>(`SELECT count(*)::int AS missing FROM request_items WHERE request_id = $1 AND is_required AND (status = 'rejected' OR (status = 'pending' AND unavailable_at IS NULL))`, [r.id]);
      await this.outbox.enqueueForStaff(ctx.organizationId, missing ? 'client_submission' : 'documents_received', `submitted-staff:${r.id}:${key}`, r.assignedUserId, { requestId: r.id });
      await this.notifications.notify({ organizationId: ctx.organizationId, userIds: [r.assignedUserId], type: 'request_submitted', title: `${r.companyName} submitted ${n} document${n === 1 ? '' : 's'}`, body: r.title, link: `/requests/${r.id}` });
    });
  }
  async comment(ctx: PortalContext, body: string, requestItemId: string | undefined): Promise<void> {
    await this.tx.run(async () => {
      const r = await this.state.lock(ctx.requestId);
      await this.db.exec(`INSERT INTO document_comments (organization_id, request_id, request_item_id, visibility, author_contact_id, author_name, body) VALUES ($1, $2, $3, 'client', $4, $5, $6)`, [ctx.organizationId, ctx.requestId, requestItemId, ctx.contactId, ctx.contactName, body]);
      await this.notifications.notify({ organizationId: ctx.organizationId, userIds: [r.assignedUserId], type: 'client_comment', title: `${ctx.contactName} left a comment`, body: body.slice(0, 200), link: `/requests/${r.id}?tab=comments` });
    });
  }
  async example(ctx: PortalContext, itemId: string) {
    const row = await this.db.one<{ key: string | null; name: string }>('SELECT example_storage_key AS key, example_filename AS name FROM request_items WHERE id = $1 AND request_id = $2', [itemId, ctx.requestId]);
    if (!row?.key) throw AppError.notFound('Example');
    return { ...(await this.storage.open(row.key)), filename: row.name, mimeType: MIME[row.name.split('.').pop()!.toLowerCase() as FileFormat] };
  }
}
