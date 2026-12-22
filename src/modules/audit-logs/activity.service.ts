import { Injectable } from '@nestjs/common';
import type { ActivityLog, Page } from '@docchase/types';
import type { activityQuery } from '@docchase/validation';
import type { z } from 'zod';
import type { Actor, AuthContext } from '../../common/context';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope, likePattern, paginate } from '../../database/sql';

export interface ActivityInput {
  organizationId: string; actor: Actor; action: string; entityType: string; entityId?: string | null; clientId?: string | null; requestId?: string | null; summary: string;
  /** Field-level changes only. Never pass tokens, passwords or document contents. */
  changes?: Record<string, unknown>;
}
const INSERT = `INSERT INTO activity_logs (organization_id, actor_type, actor_user_id, actor_contact_id, actor_name, action, entity_type, entity_id, client_id, request_id, summary, changes)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;

@Injectable()
export class ActivityService {
  constructor(private readonly db: DatabaseService) {}

  async log(a: ActivityInput): Promise<void> {
    await this.db.exec(INSERT, [
      a.organizationId, a.actor.type, a.actor.type === 'user' ? a.actor.userId : null, a.actor.type === 'client' ? a.actor.contactId : null, a.actor.name,
      a.action, a.entityType, a.entityId ?? null, a.clientId ?? null, a.requestId ?? null, a.summary, a.changes ?? {},
    ]);
  }
  list(ctx: AuthContext, q: z.output<typeof activityQuery>): Promise<Page<ActivityLog>> {
    const p = new Params();
    const where = [`a.organization_id = ${p.add(ctx.organizationId)}`];
    if (ctx.scopeUserId) where.push(`(a.actor_user_id = ${p.add(ctx.scopeUserId)} OR ${clientScope(p, ctx, 'a.client_id')[0]})`);
    if (q.clientId) where.push(`a.client_id = ${p.add(q.clientId)}`);
    if (q.requestId) where.push(`a.request_id = ${p.add(q.requestId)}`);
    if (q.userId) where.push(`a.actor_user_id = ${p.add(q.userId)}`);
    if (q.entityType) where.push(`a.entity_type = ${p.add(q.entityType)}`);
    if (q.search) where.push(`(a.summary ILIKE ${p.add(likePattern(q.search))} OR a.actor_name ILIKE $${p.values.length})`);
    const tz = p.add(ctx.timezone);
    where.push(`${tz}::text IS NOT NULL`);
    if (q.from) where.push(`(a.created_at AT TIME ZONE ${tz})::date >= ${p.add(q.from)}`);
    if (q.to) where.push(`(a.created_at AT TIME ZONE ${tz})::date <= ${p.add(q.to)}`);
    return paginate<ActivityLog>(this.db, {
      select: 'a.id, a.actor_type, a.actor_name, a.action, a.entity_type, a.entity_id, a.client_id, c.company_name AS client_name, a.request_id, a.summary, a.changes, a.created_at',
      from: 'activity_logs a LEFT JOIN clients c ON c.id = a.client_id', where, params: p, query: q,
      sortable: { createdAt: 'a.created_at', actorName: 'a.actor_name', action: 'a.action' }, defaultSort: 'a.created_at DESC', tieBreaker: 'a.id',
    });
  }
}
