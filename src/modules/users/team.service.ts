import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { RoleKey } from '@docchase/shared';
import type { Invitation, TeamMember } from '@docchase/types';
import type { inviteSchema, memberUpdateSchema } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { OPEN_SQL, orgToday } from '../../database/sql';
import { TransactionService } from '../../database/transaction.service';
import { OutboxService } from '../../mail/outbox.service';
import { ActivityService } from '../audit-logs/activity.service';
import { ClientAccess } from '../clients/client-access';
import { NotificationsService } from '../notifications/notifications.service';

const MEMBERS = `
  SELECT m.user_id, u.full_name, u.email, u.job_title, r.key AS role, m.status, u.last_login_at, m.created_at AS joined_at,
    (SELECT count(*) FROM client_assignments ca JOIN clients c ON c.id = ca.client_id WHERE ca.organization_id = $1 AND ca.user_id = m.user_id AND c.status <> 'archived') AS client_count,
    q.open_requests, q.overdue_requests,
    (SELECT count(*) FROM documents d JOIN document_requests dr ON dr.id = d.request_id WHERE d.organization_id = $1 AND dr.assigned_user_id = m.user_id AND d.status = 'under_review' AND d.deleted_at IS NULL) AS pending_reviews
  FROM organization_members m JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = m.role_id
  LEFT JOIN LATERAL (SELECT count(*) AS open_requests, count(*) FILTER (WHERE dr.due_date < ${orgToday('$1')}) AS overdue_requests
    FROM document_requests dr WHERE dr.organization_id = $1 AND dr.assigned_user_id = m.user_id AND dr.status IN ${OPEN_SQL} AND dr.archived_at IS NULL) q ON true
  WHERE m.organization_id = $1 AND m.status <> 'removed' ORDER BY u.full_name`;

@Injectable()
export class TeamService {
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly activity: ActivityService, private readonly outbox: OutboxService,
    private readonly access: ClientAccess, private readonly notifications: NotificationsService,
  ) {}

  members(ctx: AuthContext): Promise<TeamMember[]> { return this.db.many<TeamMember>(MEMBERS, [ctx.organizationId]); }
  /** Names only, for pickers. Available to every member. */
  assignable(ctx: AuthContext): Promise<{ id: string; name: string; role: RoleKey }[]> {
    return this.db.many(`SELECT u.id, u.full_name AS name, r.key AS role FROM organization_members m JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = m.role_id WHERE m.organization_id = $1 AND m.status = 'active' ORDER BY u.full_name`, [ctx.organizationId]);
  }
  invitations(ctx: AuthContext): Promise<Invitation[]> {
    return this.db.many<Invitation>(`SELECT i.id, i.email, i.full_name, r.key AS role, u.full_name AS invited_by_name, i.expires_at, i.expires_at <= now() AS is_expired, i.created_at
      FROM invitations i JOIN roles r ON r.id = i.role_id JOIN users u ON u.id = i.invited_by WHERE i.organization_id = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL ORDER BY i.created_at DESC`, [ctx.organizationId]);
  }
  private assertCanGrant(ctx: AuthContext, role: RoleKey | undefined): void {
    if (role === 'owner' && ctx.role !== 'owner') throw AppError.forbidden('Only an owner can manage owners');
  }
  async invite(ctx: AuthContext, input: z.output<typeof inviteSchema>): Promise<{ id: string }> {
    this.assertCanGrant(ctx, input.role);
    return this.tx.run(async () => {
      const member = await this.db.one(`SELECT 1 AS x FROM organization_members m JOIN users u ON u.id = m.user_id WHERE m.organization_id = $1 AND u.email = $2 AND m.status <> 'removed'`, [ctx.organizationId, input.email]);
      if (member) throw AppError.conflict('This person is already on your team', 'ALREADY_MEMBER', [{ path: 'email', message: 'Already on your team' }]);
      await this.db.exec(`UPDATE invitations SET revoked_at = now() WHERE organization_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at <= now()`, [ctx.organizationId, input.email]);
      const inv = await this.db.one<{ id: string }>(`INSERT INTO invitations (organization_id, email, full_name, role_id, invited_by, expires_at)
        SELECT $1, $2, $3, r.id, $5, now() + interval '7 days' FROM roles r WHERE r.organization_id = $1 AND r.key = $4
        ON CONFLICT (organization_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL DO NOTHING RETURNING id`, [ctx.organizationId, input.email, input.fullName, input.role, ctx.userId]);
      if (!inv) throw AppError.conflict('An invitation is already open for this email. Resend it instead.', 'ALREADY_INVITED', [{ path: 'email', message: 'Already invited' }]);
      await this.outbox.enqueue(ctx.organizationId, 'team_invitation', `invite:${inv.id}:${randomUUID()}`, { kind: 'invitation', invitationId: inv.id });
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'team.invited', entityType: 'invitation', entityId: inv.id, summary: `Invited ${input.fullName} as ${input.role}` });
      return inv;
    });
  }
  async resendInvitation(ctx: AuthContext, id: string): Promise<void> {
    await this.tx.run(async () => {
      const n = await this.db.exec(`UPDATE invitations SET expires_at = now() + interval '7 days' WHERE id = $1 AND organization_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`, [id, ctx.organizationId]);
      if (!n) throw AppError.notFound('Invitation');
      await this.outbox.enqueue(ctx.organizationId, 'team_invitation', `invite:${id}:${randomUUID()}`, { kind: 'invitation', invitationId: id });
    });
  }
  async revokeInvitation(ctx: AuthContext, id: string): Promise<void> {
    const n = await this.db.exec('UPDATE invitations SET revoked_at = now() WHERE id = $1 AND organization_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL', [id, ctx.organizationId]);
    if (!n) throw AppError.notFound('Invitation');
  }

  /** Locks the organization's owner rows first, so two concurrent demotions cannot leave it without an owner. */
  private async loadForChange(ctx: AuthContext, userId: string, losesOwnership: (role: RoleKey) => boolean): Promise<{ role: RoleKey; status: string; fullName: string }> {
    const owners = await this.db.many<{ userId: string }>(`SELECT m.user_id FROM organization_members m JOIN roles r ON r.id = m.role_id WHERE m.organization_id = $1 AND r.key = 'owner' AND m.status = 'active' ORDER BY m.id FOR UPDATE OF m`, [ctx.organizationId]);
    const target = await this.db.one<{ role: RoleKey; status: string; fullName: string }>(`SELECT r.key AS role, m.status, u.full_name FROM organization_members m JOIN roles r ON r.id = m.role_id JOIN users u ON u.id = m.user_id WHERE m.organization_id = $1 AND m.user_id = $2 AND m.status <> 'removed'`, [ctx.organizationId, userId]);
    if (!target) throw AppError.notFound('Team member');
    this.assertCanGrant(ctx, target.role);
    if (losesOwnership(target.role) && owners.length === 1 && owners[0]!.userId === userId) throw AppError.conflict('An organization needs at least one active owner. Make someone else an owner first.', 'LAST_OWNER');
    return target;
  }
  async updateMember(ctx: AuthContext, userId: string, input: z.output<typeof memberUpdateSchema>): Promise<void> {
    this.assertCanGrant(ctx, input.role);
    await this.tx.run(async () => {
      const before = await this.loadForChange(ctx, userId, (role) => role === 'owner' && ((!!input.role && input.role !== 'owner') || input.status === 'inactive'));
      await this.db.exec(`UPDATE organization_members m SET role_id = COALESCE((SELECT id FROM roles WHERE organization_id = $1 AND key = $3), m.role_id), status = COALESCE($4, m.status) WHERE m.organization_id = $1 AND m.user_id = $2`, [ctx.organizationId, userId, input.role ?? null, input.status ?? null]);
      if (input.status === 'inactive') await this.endSessions(ctx.organizationId, userId);
      const what = input.role && input.role !== before.role ? `Changed ${before.fullName} from ${before.role} to ${input.role}` : `${input.status === 'inactive' ? 'Deactivated' : 'Activated'} ${before.fullName}`;
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'team.updated', entityType: 'member', entityId: userId, summary: what, changes: { from: { role: before.role, status: before.status }, to: input } });
    });
  }
  async removeMember(ctx: AuthContext, userId: string): Promise<void> {
    await this.tx.run(async () => {
      const before = await this.loadForChange(ctx, userId, (role) => role === 'owner');
      await this.db.exec(`UPDATE organization_members SET status = 'removed' WHERE organization_id = $1 AND user_id = $2`, [ctx.organizationId, userId]);
      await this.moveWork(ctx.organizationId, userId, null, ctx.userId);
      await this.endSessions(ctx.organizationId, userId);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'team.removed', entityType: 'member', entityId: userId, summary: `Removed ${before.fullName} from the team` });
    });
  }
  async reassign(ctx: AuthContext, fromUserId: string, toUserId: string | null): Promise<{ clients: number }> {
    if (toUserId) await this.access.assertMember(ctx, toUserId);
    return this.tx.run(async () => {
      const clients = await this.moveWork(ctx.organizationId, fromUserId, toUserId, ctx.userId);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'team.reassigned', entityType: 'member', entityId: fromUserId, summary: `Reassigned ${clients} clients`, changes: { fromUserId, toUserId } });
      if (toUserId && clients) await this.notifications.notify({ organizationId: ctx.organizationId, userIds: [toUserId], type: 'member_assigned', title: `${clients} clients assigned to you`, link: '/clients' });
      return { clients };
    });
  }
  private async moveWork(organizationId: string, from: string, to: string | null, by: string): Promise<number> {
    const moved = await this.db.many<{ clientId: string; isPrimary: boolean }>('DELETE FROM client_assignments WHERE organization_id = $1 AND user_id = $2 RETURNING client_id, is_primary', [organizationId, from]);
    if (to && moved.length) {
      await this.db.exec(`INSERT INTO client_assignments (organization_id, client_id, user_id, is_primary, assigned_by) SELECT $1, x.id, $3, x.is_primary, $4 FROM unnest($2::uuid[], $5::boolean[]) AS x(id, is_primary)
        ON CONFLICT (client_id, user_id) DO UPDATE SET is_primary = client_assignments.is_primary OR EXCLUDED.is_primary`, [organizationId, moved.map((m) => m.clientId), to, by, moved.map((m) => m.isPrimary)]);
    }
    await this.db.exec(`UPDATE document_requests SET assigned_user_id = $3 WHERE organization_id = $1 AND assigned_user_id = $2 AND status NOT IN ('completed', 'cancelled')`, [organizationId, from, to]);
    await this.db.exec(`UPDATE recurring_requests SET assigned_user_id = $3 WHERE organization_id = $1 AND assigned_user_id = $2 AND status <> 'stopped'`, [organizationId, from, to]);
    return moved.length;
  }
  private async endSessions(organizationId: string, userId: string): Promise<void> {
    await this.db.exec('UPDATE sessions SET revoked_at = now() WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL', [organizationId, userId]);
  }
}
