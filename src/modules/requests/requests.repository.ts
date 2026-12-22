import { Injectable } from '@nestjs/common';
import type { ItemDocument, Page, RequestDetail, RequestItem, RequestRow } from '@docchase/types';
import type { RequestCoreInput, requestListQuery } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { OPEN_SQL, Params, clientScope, likePattern, orgToday, paginate, progressColumns, progressLateral } from '../../database/sql';
import { ITEM_COLUMNS, checkExampleKeys } from '../templates/templates.repository';

const FROM = `document_requests r JOIN clients c ON c.id = r.client_id LEFT JOIN users u ON u.id = r.assigned_user_id ${progressLateral('r.id')}`;
const OVERDUE = `(r.status IN ${OPEN_SQL} AND r.due_date < ${orgToday('r.organization_id')})`;
const SELECT = `r.id, r.title, r.client_id, c.company_name AS client_name, r.assigned_user_id, u.full_name AS assigned_user_name, r.status, r.priority, r.accounting_period_start AS period_start, r.accounting_period_end AS period_end,
  r.due_date, ${OVERDUE} AS is_overdue, r.reminders_paused, r.archived_at, r.sent_at, r.completed_at, r.created_at, ${progressColumns()}`;

const ITEMS = `SELECT ${ITEM_COLUMNS}, i.expected_period_start, i.expected_period_end, i.status, i.unavailable_reason, i.unavailable_at, i.waived_at
  FROM request_items i LEFT JOIN document_categories dc ON dc.id = i.category_id WHERE i.request_id = $1 ORDER BY i.position`;
/** Documents, current version, version list and latest rejection in one round trip. */
const ITEM_DOCUMENTS = `
  SELECT d.request_item_id, d.id, d.display_name, d.status, d.current_version, v.id AS version_id, v.original_filename, v.extension, v.mime_type, v.size_bytes, v.validation_status, v.created_at AS uploaded_at,
    CASE WHEN d.status = 'rejected' THEN rv.reason END AS rejection_reason, CASE WHEN d.status = 'rejected' THEN rv.instructions END AS rejection_instructions,
    (SELECT json_agg(json_build_object('id', x.id, 'versionNumber', x.version_number, 'originalFilename', x.original_filename, 'sizeBytes', x.size_bytes, 'createdAt', x.created_at) ORDER BY x.version_number DESC) FROM document_versions x WHERE x.document_id = d.id) AS versions
  FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version_number = d.current_version
  LEFT JOIN LATERAL (SELECT reason, instructions FROM document_reviews WHERE document_id = d.id ORDER BY created_at DESC LIMIT 1) rv ON true
  WHERE d.request_id = $1 AND d.deleted_at IS NULL ORDER BY d.created_at`;
const RECIPIENTS = `
  SELECT rr.id, rr.contact_id, cc.name, cc.email, count(t.id) FILTER (WHERE t.revoked_at IS NULL AND t.expires_at > now()) AS active_links, max(t.last_used_at) AS last_access_at
  FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id LEFT JOIN portal_access_tokens t ON t.recipient_id = rr.id
  WHERE rr.request_id = $1 AND cc.archived_at IS NULL GROUP BY rr.id, cc.id ORDER BY cc.is_primary DESC, cc.name`;

export type RequestStorage = RequestCoreInput & { recurringRequestId?: string | null };

@Injectable()
export class RequestsRepository {
  constructor(private readonly db: DatabaseService) {}

  list(ctx: AuthContext, q: z.output<typeof requestListQuery>): Promise<Page<RequestRow>> {
    const p = new Params();
    const where = [`r.organization_id = ${p.add(ctx.organizationId)}`, `r.archived_at IS ${q.archived ? 'NOT ' : ''}NULL`, ...clientScope(p, ctx, 'r.client_id')];
    if (q.status.length) where.push(`r.status = ANY(${p.add(q.status)})`);
    if (q.priority.length) where.push(`r.priority = ANY(${p.add(q.priority)})`);
    if (q.clientId) where.push(`r.client_id = ${p.add(q.clientId)}`);
    if (q.assignedUserId) where.push(`r.assigned_user_id = ${p.add(q.assignedUserId)}`);
    if (q.overdue !== undefined) where.push(`${q.overdue ? '' : 'NOT '}${OVERDUE}`);
    if (q.open) where.push(`r.status IN ${OPEN_SQL}`);
    if (q.dueFrom) where.push(`r.due_date >= ${p.add(q.dueFrom)}`);
    if (q.dueTo) where.push(`r.due_date <= ${p.add(q.dueTo)}`);
    if (q.completedFrom) where.push(`(r.completed_at AT TIME ZONE ${p.add(ctx.timezone)})::date >= ${p.add(q.completedFrom)}`);
    if (q.completedTo) where.push(`(r.completed_at AT TIME ZONE ${p.add(ctx.timezone)})::date <= ${p.add(q.completedTo)}`);
    if (q.search) where.push(`(r.title ILIKE ${p.add(likePattern(q.search))} OR c.company_name ILIKE $${p.values.length})`);
    return paginate<RequestRow>(this.db, {
      select: SELECT, from: FROM, where, params: p, query: q, defaultSort: 'r.created_at DESC', tieBreaker: 'r.id',
      sortable: { title: 'lower(r.title)', clientName: 'lower(c.company_name)', status: 'r.status', dueDate: 'r.due_date', createdAt: 'r.created_at', submissionPercent: 'p.submission_percent', assignedUserName: 'u.full_name', priority: `array_position(ARRAY['low','normal','high','urgent'], r.priority)`, completedAt: 'r.completed_at' },
    });
  }
  async detail(organizationId: string, id: string): Promise<RequestDetail | null> {
    const head = await this.db.one<Omit<RequestDetail, 'sections' | 'recipients'>>(
      `SELECT ${SELECT}, r.description, r.instructions, r.internal_notes, r.template_id, r.recurring_request_id, r.reminder_offsets, r.escalation_offset, r.exclude_weekends, r.max_reminders, r.viewed_at, r.submitted_at, r.cancelled_at
       FROM ${FROM} WHERE r.id = $1 AND r.organization_id = $2`, [id, organizationId]);
    if (!head) return null;
    return { ...head, sections: await this.sections(id), recipients: await this.db.many(RECIPIENTS, [id]) };
  }
  async sections(requestId: string): Promise<RequestDetail['sections']> {
    const sections = await this.db.many<{ id: string; name: string }>('SELECT id, name FROM request_sections WHERE request_id = $1 ORDER BY position', [requestId]);
    const items = await this.db.many<RequestItem & { sectionId: string }>(ITEMS, [requestId]);
    const docs = await this.db.many<ItemDocument & { requestItemId: string }>(ITEM_DOCUMENTS, [requestId]);
    return sections.map((s) => ({ ...s, items: items.filter((i) => i.sectionId === s.id).map(({ sectionId: _s, ...i }) => ({ ...i, documents: docs.filter((d) => d.requestItemId === i.id).map(({ requestItemId: _r, ...d }) => d) })) }));
  }
  async insert(organizationId: string, clientId: string, r: RequestStorage, createdBy: string | null): Promise<string> {
    const { id } = await this.db.get<{ id: string }>(
      `INSERT INTO document_requests (organization_id, client_id, assigned_user_id, template_id, recurring_request_id, title, description, instructions, internal_notes, accounting_period_start, accounting_period_end, due_date, priority, reminder_offsets, escalation_offset, exclude_weekends, max_reminders, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
      [organizationId, clientId, r.assignedUserId, r.templateId, r.recurringRequestId, r.title, r.description, r.instructions, r.internalNotes, r.periodStart, r.periodEnd, r.dueDate, r.priority, r.reminderOffsets, r.escalationOffset, r.excludeWeekends, r.maxReminders, createdBy]);
    return id;
  }
  async update(id: string, r: RequestCoreInput): Promise<void> {
    await this.db.exec(
      `UPDATE document_requests SET assigned_user_id = $2, title = $3, description = $4, instructions = $5, internal_notes = $6, accounting_period_start = $7, accounting_period_end = $8, due_date = $9, priority = $10, reminder_offsets = $11, escalation_offset = $12, exclude_weekends = $13, max_reminders = $14 WHERE id = $1`,
      [id, r.assignedUserId, r.title, r.description, r.instructions, r.internalNotes, r.periodStart, r.periodEnd, r.dueDate, r.priority, r.reminderOffsets, r.escalationOffset, r.excludeWeekends, r.maxReminders]);
  }
  /** Writes the request's own copy of the checklist. Existing items keep their id, status and documents. */
  async syncChecklist(organizationId: string, requestId: string, r: RequestCoreInput): Promise<void> {
    await checkExampleKeys(this.db, organizationId, r.sections);
    const existing = new Map((await this.db.many<{ id: string; name: string; documents: number }>('SELECT i.id, i.name, (SELECT count(*) FROM documents d WHERE d.request_item_id = i.id) AS documents FROM request_items i WHERE i.request_id = $1', [requestId])).map((i) => [i.id, i]));
    const oldSections = (await this.db.many<{ id: string }>('SELECT id FROM request_sections WHERE request_id = $1', [requestId])).map((s) => s.id);
    let position = 0;
    for (const [index, s] of r.sections.entries()) {
      const section = await this.db.get<{ id: string }>('INSERT INTO request_sections (organization_id, request_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id', [organizationId, requestId, s.name, index]);
      for (const i of s.items) {
        const values = [organizationId, requestId, section.id, i.categoryId, i.name, i.description, i.instructions, i.isRequired, i.acceptedFormats, i.maxFileSizeMb, i.allowMultiple, i.minFiles, i.expectedPeriodStart ?? r.periodStart, i.expectedPeriodEnd ?? r.periodEnd, i.exampleStorageKey, i.exampleFilename, position++];
        if (i.id && existing.has(i.id)) {
          await this.db.exec(`UPDATE request_items SET section_id = $3, category_id = $4, name = $5, description = $6, instructions = $7, is_required = $8, accepted_formats = $9, max_file_size_mb = $10, allow_multiple = $11, min_files = $12, expected_period_start = $13, expected_period_end = $14, example_storage_key = $15, example_filename = $16, position = $17 WHERE organization_id = $1 AND request_id = $2 AND id = $18`, [...values, i.id]);
          existing.delete(i.id);
        } else {
          await this.db.exec(`INSERT INTO request_items (organization_id, request_id, section_id, category_id, name, description, instructions, is_required, accepted_formats, max_file_size_mb, allow_multiple, min_files, expected_period_start, expected_period_end, example_storage_key, example_filename, position)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`, values);
        }
      }
    }
    for (const gone of existing.values()) if (gone.documents) throw AppError.conflict(`"${gone.name}" already has documents. Mark it as not applicable instead of removing it.`);
    await this.db.exec('DELETE FROM request_items WHERE request_id = $1 AND id = ANY($2::uuid[])', [requestId, [...existing.keys()]]);
    await this.db.exec('DELETE FROM request_sections WHERE id = ANY($1::uuid[])', [oldSections]);
  }
  /** Defaults to every contact of the client who may use the portal. */
  setRecipients(organizationId: string, requestId: string, clientId: string, contactIds: string[] | undefined): Promise<number> {
    return this.db.exec(`INSERT INTO request_recipients (organization_id, request_id, client_id, contact_id) SELECT $1, $2, $3, cc.id FROM client_contacts cc
      WHERE cc.client_id = $3 AND cc.organization_id = $1 AND cc.archived_at IS NULL AND cc.can_access_portal AND ($4::uuid[] IS NULL OR cc.id = ANY($4)) ON CONFLICT DO NOTHING`, [organizationId, requestId, clientId, contactIds?.length ? contactIds : null]);
  }
}
