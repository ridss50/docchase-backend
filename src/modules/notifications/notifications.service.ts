import { Injectable } from '@nestjs/common';
import type { NotificationType } from '@docchase/shared';
import type { Notification, Page } from '@docchase/types';
import type { AuthContext } from '../../common/context';
import { DatabaseService } from '../../database/database.service';
import { Params, paginate, type ListQuery } from '../../database/sql';

export interface NotifyInput { organizationId: string; userIds?: (string | null | undefined)[]; type: NotificationType; title: string; body?: string; link?: string; dedupeKey?: string }

/** Falls back to owners and admins when nobody specific is responsible. Muted types and inactive members are skipped. */
const NOTIFY = `
  INSERT INTO notifications (organization_id, user_id, type, title, body, link, dedupe_key)
  SELECT m.organization_id, m.user_id, $3, $4, $5, $6, $7
  FROM organization_members m JOIN roles r ON r.id = m.role_id
  LEFT JOIN user_preferences up ON up.user_id = m.user_id AND up.organization_id = m.organization_id
  WHERE m.organization_id = $1 AND m.status = 'active'
    AND (m.user_id = ANY($2::uuid[]) OR (cardinality($2::uuid[]) = 0 AND r.key IN ('owner', 'admin')))
    AND NOT ($3 = ANY(COALESCE(up.muted_notifications, '{}')))
  ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`;

@Injectable()
export class NotificationsService {
  constructor(private readonly db: DatabaseService) {}

  async notify(n: NotifyInput): Promise<void> {
    const userIds = [...new Set((n.userIds ?? []).filter((u): u is string => !!u))];
    await this.db.exec(NOTIFY, [n.organizationId, userIds, n.type, n.title, n.body ?? '', n.link ?? null, n.dedupeKey ?? null]);
  }
  list(ctx: AuthContext, q: ListQuery, unreadOnly: boolean): Promise<Page<Notification>> {
    const p = new Params();
    const where = [`n.user_id = ${p.add(ctx.userId)}`, `n.organization_id = ${p.add(ctx.organizationId)}`];
    if (unreadOnly) where.push('n.read_at IS NULL');
    return paginate<Notification>(this.db, { select: 'n.id, n.type, n.title, n.body, n.link, n.read_at, n.created_at', from: 'notifications n', where, params: p, query: q, sortable: {}, defaultSort: 'n.created_at DESC', tieBreaker: 'n.id' });
  }
  async unreadCount(ctx: AuthContext): Promise<number> {
    return (await this.db.get<{ n: number }>('SELECT count(*) AS n FROM notifications WHERE user_id = $1 AND organization_id = $2 AND read_at IS NULL', [ctx.userId, ctx.organizationId])).n;
  }
  async markRead(ctx: AuthContext, id: string | null): Promise<void> {
    await this.db.exec('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND organization_id = $2 AND read_at IS NULL AND ($3::uuid IS NULL OR id = $3)', [ctx.userId, ctx.organizationId, id]);
  }
}
