import { Injectable } from '@nestjs/common';
import type { Comment, DocumentDetail, DocumentRow, DocumentVersion, Page } from '@docchase/types';
import type { documentListQuery } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope, likePattern, paginate } from '../../database/sql';

const FROM = `documents d JOIN clients c ON c.id = d.client_id
  JOIN document_versions v ON v.document_id = d.id AND v.version_number = d.current_version
  LEFT JOIN document_requests r ON r.id = d.request_id LEFT JOIN request_items ri ON ri.id = d.request_item_id LEFT JOIN document_categories dc ON dc.id = d.category_id
  LEFT JOIN users au ON au.id = r.assigned_user_id LEFT JOIN users uu ON uu.id = v.uploaded_by_user_id LEFT JOIN client_contacts uc ON uc.id = v.uploaded_by_contact_id`;
const SELECT = `d.id, d.display_name, d.client_id, c.company_name AS client_name, d.request_id, r.title AS request_title, d.request_item_id, ri.name AS item_name, d.category_id, dc.name AS category_name, d.status, v.validation_status, d.current_version,
  v.id AS version_id, v.original_filename, v.extension, v.mime_type, v.size_bytes, d.accounting_period_start AS period_start, d.accounting_period_end AS period_end, v.created_at AS uploaded_at, d.submitted_at, COALESCE(uu.full_name, uc.name) AS uploaded_by_name,
  r.assigned_user_id AS reviewer_id, au.full_name AS reviewer_name, d.archived_at, d.deleted_at`;
/** The year a period belongs to under the client's own financial year, labelled by its starting year. */
const FY = `extract(year FROM d.accounting_period_start - make_interval(months => c.financial_year_start_month - 1))::int`;
const VIEW = { active: 'd.deleted_at IS NULL AND d.archived_at IS NULL', archived: 'd.deleted_at IS NULL AND d.archived_at IS NOT NULL', trash: 'd.deleted_at IS NOT NULL' };
export interface FileRef { documentId: string; versionId: string; storageKey: string; filename: string; mimeType: string; sizeBytes: number }

@Injectable()
export class DocumentsRepository {
  constructor(private readonly db: DatabaseService) {}

  private filters(ctx: AuthContext, q: z.output<typeof documentListQuery>, p: Params): string[] {
    const where = [`d.organization_id = ${p.add(ctx.organizationId)}`, VIEW[q.view], ...clientScope(p, ctx, 'd.client_id')];
    if (q.clientId) where.push(`d.client_id = ${p.add(q.clientId)}`);
    if (q.requestId) where.push(`d.request_id = ${p.add(q.requestId)}`);
    if (q.categoryId) where.push(`d.category_id = ${p.add(q.categoryId)}`);
    if (q.assignedUserId) where.push(`r.assigned_user_id = ${p.add(q.assignedUserId)}`);
    if (q.status.length) where.push(`d.status = ANY(${p.add(q.status)})`);
    if (q.validation.length) where.push(`v.validation_status = ANY(${p.add(q.validation)})`);
    if (q.extension.length) where.push(`v.extension = ANY(${p.add(q.extension)})`);
    if (q.uploadedFrom) where.push(`(v.created_at AT TIME ZONE ${p.add(ctx.timezone)})::date >= ${p.add(q.uploadedFrom)}`);
    if (q.uploadedTo) where.push(`(v.created_at AT TIME ZONE ${p.add(ctx.timezone)})::date <= ${p.add(q.uploadedTo)}`);
    if (q.financialYear) where.push(`${FY} = ${p.add(q.financialYear)}`);
    if (q.periodMonth === 'none') where.push('d.accounting_period_start IS NULL');
    else if (q.periodMonth) where.push(`to_char(d.accounting_period_start, 'YYYY-MM') = ${p.add(q.periodMonth)}`);
    if (q.submittedOnly) where.push('d.submitted_at IS NOT NULL');
    if (q.search) { const s = p.add(likePattern(q.search)); where.push(`(d.display_name ILIKE ${s} OR v.original_filename ILIKE ${s} OR c.company_name ILIKE ${s} OR ri.name ILIKE ${s})`); }
    return where;
  }
  list(ctx: AuthContext, q: z.output<typeof documentListQuery>, defaultSort = 'v.created_at DESC'): Promise<Page<DocumentRow>> {
    const p = new Params();
    const where = this.filters(ctx, q, p);
    return paginate<DocumentRow>(this.db, {
      select: SELECT, from: FROM, where, params: p, query: q, defaultSort, tieBreaker: 'd.id',
      sortable: { displayName: 'lower(d.display_name)', clientName: 'lower(c.company_name)', categoryName: 'dc.name', periodStart: 'd.accounting_period_start', uploadedAt: 'v.created_at', submittedAt: 'd.submitted_at', sizeBytes: 'v.size_bytes', status: 'd.status', extension: 'v.extension', validationStatus: 'v.validation_status', reviewerName: 'au.full_name' },
    });
  }
  /** One level of the Client > Financial year > Month > Category tree. */
  folders(ctx: AuthContext, q: z.output<typeof documentListQuery>): Promise<{ key: string; label: string; documents: number; sizeBytes: number }[]> {
    const p = new Params();
    const where = this.filters(ctx, q, p);
    const [key, label] = !q.clientId ? ['c.id::text', 'c.company_name'] : !q.financialYear && q.periodMonth !== 'none' ? [`COALESCE(${FY}::text, 'none')`, `COALESCE('FY ' || ${FY}, 'No period')`]
      : !q.periodMonth ? [`to_char(d.accounting_period_start, 'YYYY-MM')`, `to_char(d.accounting_period_start, 'FMMonth YYYY')`] : [`COALESCE(d.category_id::text, 'none')`, `COALESCE(dc.name, 'Uncategorized')`];
    return this.db.many(`SELECT ${key} AS key, ${label} AS label, count(*) AS documents, sum(v.size_bytes) AS size_bytes FROM ${FROM} WHERE ${where.join(' AND ')} GROUP BY 1, 2 ORDER BY ${q.clientId ? '1' : 'lower(c.company_name)'}`.replace('GROUP BY 1, 2', q.clientId ? 'GROUP BY 1, 2' : 'GROUP BY 1, 2, lower(c.company_name)'), p.values);
  }
  async detail(organizationId: string, id: string): Promise<DocumentDetail | null> {
    const head = await this.db.one<Omit<DocumentDetail, 'versions' | 'comments'>>(
      `SELECT ${SELECT}, ri.expected_period_start, ri.expected_period_end, ri.instructions AS item_instructions, ri.status AS item_status, c.email AS client_email, c.contact_person FROM ${FROM} WHERE d.id = $1 AND d.organization_id = $2`, [id, organizationId]);
    if (!head) return null;
    const versions = await this.db.many<DocumentVersion>(
      `SELECT v.id, v.version_number, v.original_filename, v.extension, v.mime_type, v.size_bytes, v.sha256, v.validation_status, COALESCE(uu.full_name, uc.name) AS uploaded_by_name, v.created_at, v.extracted,
        COALESCE((SELECT json_agg(json_build_object('checkKey', x.check_key, 'kind', x.kind, 'status', x.status, 'message', x.message) ORDER BY x.created_at, x.check_key) FROM document_validations x WHERE x.version_id = v.id), '[]') AS validations,
        (SELECT json_build_object('decision', rv.decision, 'reason', rv.reason, 'instructions', rv.instructions, 'reviewerName', ru.full_name, 'createdAt', rv.created_at) FROM document_reviews rv JOIN users ru ON ru.id = rv.reviewer_id WHERE rv.version_id = v.id ORDER BY rv.created_at DESC LIMIT 1) AS review
       FROM document_versions v LEFT JOIN users uu ON uu.id = v.uploaded_by_user_id LEFT JOIN client_contacts uc ON uc.id = v.uploaded_by_contact_id WHERE v.document_id = $1 ORDER BY v.version_number DESC`, [id]);
    const comments = head.requestId ? await this.db.many<Comment>(
      `SELECT cm.id, cm.body, cm.visibility, cm.author_name, cm.author_user_id IS NULL AS from_client, cm.request_item_id, cm.document_id, COALESCE(i.name, d.display_name) AS item_name, cm.created_at
       FROM document_comments cm LEFT JOIN request_items i ON i.id = cm.request_item_id LEFT JOIN documents d ON d.id = cm.document_id
       WHERE cm.request_id = $1 AND (cm.document_id = $2 OR cm.request_item_id = $3 OR (cm.document_id IS NULL AND cm.request_item_id IS NULL)) ORDER BY cm.created_at`, [head.requestId, id, head.requestItemId]) : [];
    return { ...head, versions, comments };
  }
  /** Current version unless a specific one is requested. */
  file(organizationId: string, documentId: string, versionId: string | null): Promise<FileRef | null> {
    return this.db.one<FileRef>(
      `SELECT d.id AS document_id, v.id AS version_id, v.storage_key, v.original_filename AS filename, v.mime_type, v.size_bytes FROM documents d JOIN document_versions v ON v.document_id = d.id
       WHERE d.organization_id = $1 AND d.id = $2 AND CASE WHEN $3::uuid IS NULL THEN v.version_number = d.current_version ELSE v.id = $3 END`, [organizationId, documentId, versionId]);
  }
  filesForZip(ctx: AuthContext, by: { ids: string[] } | { requestId: string }): Promise<(FileRef & { clientName: string; financialYear: number | null; month: string | null; category: string | null; displayName: string; extension: string })[]> {
    const p = new Params();
    const where = [`d.organization_id = ${p.add(ctx.organizationId)}`, 'd.deleted_at IS NULL', ...clientScope(p, ctx, 'd.client_id'), 'ids' in by ? `d.id = ANY(${p.add(by.ids)}::uuid[])` : `d.request_id = ${p.add(by.requestId)}`];
    return this.db.many(`SELECT d.id AS document_id, v.id AS version_id, v.storage_key, v.original_filename AS filename, v.mime_type, v.size_bytes, c.company_name AS client_name, ${FY} AS financial_year, to_char(d.accounting_period_start, 'YYYY-MM') AS month, dc.name AS category, d.display_name, v.extension
      FROM ${FROM} WHERE ${where.join(' AND ')} ORDER BY c.company_name, d.created_at`, p.values);
  }
  async logAccess(organizationId: string, documentIds: string[], action: 'preview' | 'download' | 'zip', who: { userId?: string; contactId?: string }, ip: string | undefined, versionId: string | null = null): Promise<void> {
    await this.db.exec('INSERT INTO document_access_logs (organization_id, document_id, version_id, user_id, contact_id, action, ip_address) SELECT $1, x, $3, $4, $5, $6, $7 FROM unnest($2::uuid[]) x', [organizationId, documentIds, versionId, who.userId, who.contactId, action, ip]);
  }
  storage(ctx: AuthContext) {
    return this.db.get<{ files: number; versions: number; totalBytes: number }>(`SELECT count(DISTINCT v.document_id) AS files, count(*) AS versions, COALESCE(sum(v.size_bytes), 0) AS total_bytes FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.organization_id = $1 AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM client_assignments sc WHERE sc.client_id = d.client_id AND sc.user_id = $2))`, [ctx.organizationId, ctx.scopeUserId]);
  }
}
