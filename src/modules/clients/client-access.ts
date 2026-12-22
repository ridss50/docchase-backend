import { Injectable } from '@nestjs/common';
import type { RequestStatus } from '@docchase/shared';
import type { AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope } from '../../database/sql';

/** Single place that answers "may this member touch this client?". Outsiders always get 404, never 403. */
@Injectable()
export class ClientAccess {
  constructor(private readonly db: DatabaseService) {}

  async assertClient(ctx: AuthContext, clientId: string): Promise<{ id: string; companyName: string; status: string }> {
    const p = new Params();
    const where = [`c.organization_id = ${p.add(ctx.organizationId)}`, `c.id = ${p.add(clientId || null)}`, ...clientScope(p, ctx, 'c.id')];
    const row = await this.db.one<{ id: string; companyName: string; status: string }>(`SELECT c.id, c.company_name, c.status FROM clients c WHERE ${where.join(' AND ')}`, p.values);
    if (!row) throw AppError.notFound('Client');
    return row;
  }
  async assertClients(ctx: AuthContext, ids: readonly string[]): Promise<void> {
    const p = new Params();
    const where = [`c.organization_id = ${p.add(ctx.organizationId)}`, `c.id = ANY(${p.add([...ids])}::uuid[])`, ...clientScope(p, ctx, 'c.id')];
    const { n } = await this.db.get<{ n: number }>(`SELECT count(*) AS n FROM clients c WHERE ${where.join(' AND ')}`, p.values);
    if (n !== new Set(ids).size) throw AppError.notFound('One or more clients');
  }
  async assertRequest(ctx: AuthContext, requestId: string): Promise<{ id: string; clientId: string; status: RequestStatus; title: string; assignedUserId: string | null }> {
    const p = new Params();
    const where = [`r.organization_id = ${p.add(ctx.organizationId)}`, `r.id = ${p.add(requestId)}`, ...clientScope(p, ctx, 'r.client_id')];
    const row = await this.db.one<{ id: string; clientId: string; status: RequestStatus; title: string; assignedUserId: string | null }>(
      `SELECT r.id, r.client_id, r.status, r.title, r.assigned_user_id FROM document_requests r WHERE ${where.join(' AND ')}`, p.values);
    if (!row) throw AppError.notFound('Request');
    return row;
  }
  async assertDocument(ctx: AuthContext, documentId: string): Promise<{ id: string; clientId: string; requestId: string | null; requestItemId: string | null }> {
    const p = new Params();
    const where = [`d.organization_id = ${p.add(ctx.organizationId)}`, `d.id = ${p.add(documentId)}`, ...clientScope(p, ctx, 'd.client_id')];
    const row = await this.db.one<{ id: string; clientId: string; requestId: string | null; requestItemId: string | null }>(
      `SELECT d.id, d.client_id, d.request_id, d.request_item_id FROM documents d WHERE ${where.join(' AND ')}`, p.values);
    if (!row) throw AppError.notFound('Document');
    return row;
  }
  async assertMember(ctx: AuthContext, userId: string): Promise<{ userId: string; fullName: string }> {
    const row = await this.db.one<{ userId: string; fullName: string }>(
      `SELECT m.user_id, u.full_name FROM organization_members m JOIN users u ON u.id = m.user_id WHERE m.organization_id = $1 AND m.user_id = $2 AND m.status = 'active'`,
      [ctx.organizationId, userId]);
    if (!row) throw AppError.notFound('Team member');
    return row;
  }
}
