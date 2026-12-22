import { Injectable } from '@nestjs/common';
import type { ClientDetail, ClientRow, Contact, Note, Page } from '@docchase/types';
import type { clientListQuery, clientSchema } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { DatabaseService } from '../../database/database.service';
import { OPEN_SQL, Params, clientScope, likePattern, orgToday, paginate } from '../../database/sql';

export type ClientData = Omit<z.output<typeof clientSchema>, 'assignedUserId' | 'tags' | 'notes' | 'allowDuplicate' | 'clientCode'>;

const FROM = `clients c
  LEFT JOIN client_assignments ca ON ca.client_id = c.id AND ca.is_primary
  LEFT JOIN users u ON u.id = ca.user_id
  LEFT JOIN LATERAL (
    SELECT count(DISTINCT r.id) AS open_requests, count(DISTINCT r.id) FILTER (WHERE r.due_date < ${orgToday('c.organization_id')}) AS overdue_requests,
      count(ri.id) FILTER (WHERE ri.is_required AND ri.status IN ('pending', 'rejected')) AS missing_documents, min(r.due_date) AS next_deadline
    FROM document_requests r LEFT JOIN request_items ri ON ri.request_id = r.id
    WHERE r.client_id = c.id AND r.status IN ${OPEN_SQL} AND r.archived_at IS NULL
  ) q ON true`;
const SELECT = `c.id, c.client_code, c.company_name, c.contact_person, c.email, c.phone, c.business_type, c.industry, c.country, c.currency, c.status, c.created_at,
  ca.user_id AS assigned_user_id, u.full_name AS assigned_user_name, q.open_requests, q.overdue_requests, q.missing_documents, q.next_deadline,
  COALESCE((SELECT array_agg(t.name ORDER BY lower(t.name)) FROM client_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.client_id = c.id), '{}') AS tags`;
const DETAIL = `SELECT ${SELECT}, c.address, c.tax_id, c.financial_year_start_month,
    (SELECT max(d.created_at) FROM documents d WHERE d.client_id = c.id AND d.deleted_at IS NULL) AS last_submission_at,
    (SELECT count(*) FROM document_requests r WHERE r.client_id = c.id AND r.status = 'completed') AS completed_requests,
    (SELECT count(*) FROM documents d WHERE d.client_id = c.id AND d.status = 'rejected' AND d.deleted_at IS NULL) AS rejected_documents,
    COALESCE((SELECT round(100.0 * count(*) FILTER (WHERE ri.status IN ('uploaded', 'under_review', 'approved')) / NULLIF(count(*), 0))
      FROM request_items ri JOIN document_requests r ON r.id = ri.request_id WHERE r.client_id = c.id AND r.status IN ${OPEN_SQL} AND r.archived_at IS NULL AND ri.is_required AND ri.status <> 'not_applicable'), 0) AS submission_percent
  FROM ${FROM} WHERE c.id = $1 AND c.organization_id = $2`;

@Injectable()
export class ClientsRepository {
  constructor(private readonly db: DatabaseService) {}

  list(ctx: AuthContext, q: z.output<typeof clientListQuery>): Promise<Page<ClientRow>> {
    const p = new Params();
    const where = [`c.organization_id = ${p.add(ctx.organizationId)}`, ...clientScope(p, ctx, 'c.id')];
    where.push(q.status.length ? `c.status = ANY(${p.add(q.status)})` : `c.status <> 'archived'`);
    if (q.search) { const s = p.add(likePattern(q.search)); where.push(`(c.company_name ILIKE ${s} OR c.contact_person ILIKE ${s} OR c.email ILIKE ${s} OR c.client_code ILIKE ${s})`); }
    if (q.assignedUserId) where.push(q.assignedUserId === 'none' ? 'ca.user_id IS NULL' : `ca.user_id = ${p.add(q.assignedUserId)}`);
    if (q.tagId) where.push(`EXISTS (SELECT 1 FROM client_tags ct WHERE ct.client_id = c.id AND ct.tag_id = ${p.add(q.tagId)})`);
    if (q.country) where.push(`c.country = ${p.add(q.country)}`);
    return paginate<ClientRow>(this.db, {
      select: SELECT, from: FROM, where, params: p, query: q, defaultSort: 'lower(c.company_name)', tieBreaker: 'c.id',
      sortable: { companyName: 'lower(c.company_name)', clientCode: 'c.client_code', status: 'c.status', createdAt: 'c.created_at', openRequests: 'q.open_requests', missingDocuments: 'q.missing_documents', nextDeadline: 'q.next_deadline', assignedUserName: 'u.full_name', country: 'c.country' },
    });
  }
  detail(organizationId: string, id: string): Promise<ClientDetail | null> { return this.db.one<ClientDetail>(DETAIL, [id, organizationId]); }

  /** Serialized per organization by an advisory lock so concurrent inserts cannot pick the same number. */
  async nextCode(organizationId: string): Promise<string> {
    await this.db.exec('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [organizationId]);
    const { n } = await this.db.get<{ n: number }>(`SELECT COALESCE(max(substring(client_code FROM '^CL-(\\d+)$')::int), 1000) + 1 AS n FROM clients WHERE organization_id = $1`, [organizationId]);
    return `CL-${n}`;
  }
  async insert(organizationId: string, code: string, d: ClientData, userId: string): Promise<string> {
    return (await this.db.get<{ id: string }>(
      `INSERT INTO clients (organization_id, client_code, company_name, contact_person, email, phone, business_type, industry, country, currency, address, tax_id, financial_year_start_month, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [organizationId, code, d.companyName, d.contactPerson, d.email, d.phone, d.businessType, d.industry, d.country, d.currency, d.address, d.taxId, d.financialYearStartMonth, d.status, userId])).id;
  }
  async update(organizationId: string, id: string, code: string | null, d: ClientData): Promise<void> {
    await this.db.exec(
      `UPDATE clients SET client_code = COALESCE($3, client_code), company_name = $4, contact_person = $5, email = $6, phone = $7, business_type = $8, industry = $9, country = $10, currency = $11, address = $12, tax_id = $13,
       financial_year_start_month = $14, status = $15, archived_at = NULL WHERE organization_id = $1 AND id = $2`,
      [organizationId, id, code, d.companyName, d.contactPerson, d.email, d.phone, d.businessType, d.industry, d.country, d.currency, d.address, d.taxId, d.financialYearStartMonth, d.status]);
  }
  findDuplicates(organizationId: string, emails: string[], names: string[], excludeId: string | null = null): Promise<{ id: string; companyName: string; email: string; clientCode: string }[]> {
    return this.db.many(`SELECT id, company_name, email, client_code FROM clients WHERE organization_id = $1 AND (email = ANY($2) OR lower(company_name) = ANY($3)) AND ($4::uuid IS NULL OR id <> $4)`,
      [organizationId, emails, names.map((n) => n.toLowerCase()), excludeId]);
  }
  async setTags(organizationId: string, clientId: string, tags: string[]): Promise<void> {
    await this.db.exec('DELETE FROM client_tags WHERE client_id = $1', [clientId]);
    if (!tags.length) return;
    await this.db.exec('INSERT INTO tags (organization_id, name) SELECT $1, x FROM unnest($2::text[]) x ON CONFLICT (organization_id, lower(name)) DO NOTHING', [organizationId, tags]);
    await this.db.exec('INSERT INTO client_tags (organization_id, client_id, tag_id) SELECT $1, $2, t.id FROM tags t WHERE t.organization_id = $1 AND lower(t.name) = ANY($3) ON CONFLICT DO NOTHING', [organizationId, clientId, tags.map((t) => t.toLowerCase())]);
  }
  /** Sets the primary accountant and moves the client's unfinished work with it. */
  async assign(organizationId: string, clientIds: string[], userId: string | null, by: string): Promise<void> {
    await this.db.exec('DELETE FROM client_assignments WHERE organization_id = $1 AND client_id = ANY($2::uuid[]) AND (is_primary OR user_id = $3)', [organizationId, clientIds, userId]);
    if (userId) await this.db.exec('INSERT INTO client_assignments (organization_id, client_id, user_id, is_primary, assigned_by) SELECT $1, x, $3, true, $4 FROM unnest($2::uuid[]) x', [organizationId, clientIds, userId, by]);
    await this.db.exec(`UPDATE document_requests SET assigned_user_id = $3 WHERE organization_id = $1 AND client_id = ANY($2::uuid[]) AND status NOT IN ('completed', 'cancelled')`, [organizationId, clientIds, userId]);
  }
  async setArchived(organizationId: string, ids: string[], archived: boolean): Promise<number> {
    return this.db.exec(archived
      ? `UPDATE clients SET status = 'archived', archived_at = now() WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND status <> 'archived'`
      : `UPDATE clients SET status = 'active', archived_at = NULL WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND status = 'archived'`, [organizationId, ids]);
  }

  contacts(clientId: string): Promise<Contact[]> {
    return this.db.many<Contact>('SELECT id, name, email, phone, title, is_primary, can_access_portal FROM client_contacts WHERE client_id = $1 AND archived_at IS NULL ORDER BY is_primary DESC, name', [clientId]);
  }
  async saveContact(organizationId: string, clientId: string, id: string | null, c: Omit<Contact, 'id'>): Promise<string | null> {
    if (c.isPrimary) await this.db.exec('UPDATE client_contacts SET is_primary = false WHERE client_id = $1 AND is_primary AND ($2::uuid IS NULL OR id <> $2)', [clientId, id]);
    const values = [organizationId, clientId, c.name, c.email, c.phone, c.title, c.isPrimary, c.canAccessPortal];
    const row = id
      ? await this.db.one<{ id: string }>('UPDATE client_contacts SET name = $3, email = $4, phone = $5, title = $6, is_primary = $7, can_access_portal = $8 WHERE organization_id = $1 AND client_id = $2 AND id = $9 AND archived_at IS NULL RETURNING id', [...values, id])
      : await this.db.one<{ id: string }>('INSERT INTO client_contacts (organization_id, client_id, name, email, phone, title, is_primary, can_access_portal) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id', values);
    return row?.id ?? null;
  }
  async archiveContact(clientId: string, id: string): Promise<number> {
    // Ending the contact's links immediately removes portal access.
    await this.db.exec('UPDATE portal_access_tokens t SET revoked_at = now() FROM request_recipients rr WHERE rr.id = t.recipient_id AND rr.contact_id = $1 AND t.revoked_at IS NULL', [id]);
    return this.db.exec('UPDATE client_contacts SET archived_at = now() WHERE client_id = $1 AND id = $2 AND archived_at IS NULL AND NOT is_primary', [clientId, id]);
  }
  notes(clientId: string): Promise<Note[]> {
    return this.db.many<Note>('SELECT n.id, n.body, n.author_id, u.full_name AS author_name, n.created_at, n.updated_at FROM client_notes n JOIN users u ON u.id = n.author_id WHERE n.client_id = $1 AND n.deleted_at IS NULL ORDER BY n.created_at DESC', [clientId]);
  }
  addNote(organizationId: string, clientId: string, authorId: string, body: string): Promise<{ id: string }> {
    return this.db.get('INSERT INTO client_notes (organization_id, client_id, author_id, body) VALUES ($1, $2, $3, $4) RETURNING id', [organizationId, clientId, authorId, body]);
  }
  updateNote(clientId: string, id: string, authorId: string, body: string | null): Promise<number> {
    return this.db.exec('UPDATE client_notes SET body = COALESCE($4, body), deleted_at = CASE WHEN $4::text IS NULL THEN now() END WHERE client_id = $1 AND id = $2 AND author_id = $3 AND deleted_at IS NULL', [clientId, id, authorId, body]);
  }
}
