import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { NotificationType, RoleKey } from '@docchase/shared';
import type { Me } from '@docchase/types';
import type { acceptInvitationSchema, registerSchema } from '@docchase/validation';
import { password as passwordSchema } from '@docchase/validation';
import argon2 from 'argon2';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { hashToken } from '../../common/utils/crypto';
import { AppConfig } from '../../config/app-config';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { OutboxService } from '../../mail/outbox.service';
import { ActivityService } from '../audit-logs/activity.service';
import { OrganizationsRepository } from '../organizations/organizations.repository';
import { SessionStore } from './session.store';

export interface ClientInfo { ip: string | undefined; userAgent: string | undefined }
export type NewSession = { token: string; expiresAt: Date };
export const hashPassword = (value: string): Promise<string> => argon2.hash(value, { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
interface InvitationRow { id: string; organizationId: string; organizationName: string; email: string; fullName: string; role: RoleKey; userExists: boolean; invitedBy: string }

@Injectable()
export class AuthService {
  /** Verified when the email is unknown, so response time does not reveal which accounts exist. */
  private readonly decoy = hashPassword(randomUUID());
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly sessions: SessionStore, private readonly orgs: OrganizationsRepository,
    private readonly outbox: OutboxService, private readonly activity: ActivityService, private readonly config: AppConfig,
  ) {}

  async register(input: z.output<typeof registerSchema>, info: ClientInfo): Promise<NewSession> {
    const hash = await hashPassword(input.password);
    return this.tx.run(async () => {
      const user = await this.db.one<{ id: string }>('INSERT INTO users (email, password_hash, full_name) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id', [input.email, hash, input.fullName]);
      if (!user) throw AppError.conflict('An account with this email already exists. Sign in instead.', 'EMAIL_TAKEN', [{ path: 'email', message: 'This email is already registered' }]);
      const organizationId = await this.orgs.provision(input.organizationName, user.id);
      await this.outbox.enqueue(organizationId, 'account_verification', `verify:${user.id}:${randomUUID()}`, { kind: 'user', userId: user.id });
      await this.activity.log({ organizationId, actor: { type: 'user', userId: user.id, name: input.fullName }, action: 'organization.created', entityType: 'organization', entityId: organizationId, summary: `Created ${input.organizationName}` });
      return this.sessions.createStaff(user.id, organizationId, info.ip, info.userAgent);
    });
  }
  async login(email: string, password: string, info: ClientInfo): Promise<NewSession> {
    const user = await this.db.one<{ id: string; passwordHash: string; isActive: boolean }>('SELECT id, password_hash, is_active FROM users WHERE email = $1', [email]);
    const ok = await argon2.verify(user?.passwordHash ?? (await this.decoy), password);
    if (!user || !ok || !user.isActive) throw new AppError(401, 'INVALID_CREDENTIALS', 'The email or password is incorrect');
    const org = await this.db.one<{ organizationId: string }>(
      `SELECT m.organization_id FROM organization_members m LEFT JOIN sessions s ON s.user_id = m.user_id AND s.organization_id = m.organization_id
       WHERE m.user_id = $1 AND m.status = 'active' GROUP BY m.organization_id, m.created_at ORDER BY max(s.created_at) DESC NULLS LAST, m.created_at LIMIT 1`, [user.id]);
    await this.db.exec('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
    return this.sessions.createStaff(user.id, org?.organizationId ?? null, info.ip, info.userAgent);
  }
  async logout(sessionId: string): Promise<void> { await this.db.exec('UPDATE sessions SET revoked_at = now() WHERE id = $1', [sessionId]); }

  async me(ctx: AuthContext): Promise<Me> {
    const user = await this.db.get<Me['user']>('SELECT id, email, full_name, job_title, phone, email_verified_at IS NOT NULL AS email_verified FROM users WHERE id = $1', [ctx.userId]);
    const memberships = await this.db.many<Me['memberships'][number]>(
      `SELECT o.id AS organization_id, o.name, r.key AS role FROM organization_members m JOIN organizations o ON o.id = m.organization_id JOIN roles r ON r.id = m.role_id WHERE m.user_id = $1 AND m.status = 'active' ORDER BY o.name`, [ctx.userId]);
    const org = ctx.organizationId ? await this.orgs.find(ctx.organizationId) : null;
    const prefs = org ? await this.db.one<{ theme: Me['preferences']['theme']; mutedNotifications: NotificationType[] }>('SELECT theme, muted_notifications FROM user_preferences WHERE user_id = $1 AND organization_id = $2', [ctx.userId, org.id]) : null;
    return {
      csrfToken: ctx.csrfToken, user, organization: org, settings: org ? await this.orgs.settings(org.id) : null, role: org ? ctx.role : null, permissions: [...ctx.permissions], memberships,
      preferences: prefs ?? { theme: 'system', mutedNotifications: [] }, devTools: this.config.devTools,
    };
  }

  /** Always succeeds from the caller's point of view, so it cannot be used to discover accounts. */
  async forgotPassword(email: string): Promise<void> {
    const user = await this.db.one<{ id: string }>('SELECT id FROM users WHERE email = $1 AND is_active', [email]);
    if (user) await this.tx.run(() => this.outbox.enqueue(null, 'password_reset', `reset:${user.id}:${randomUUID()}`, { kind: 'user', userId: user.id }));
  }
  async resetPassword(token: string, password: string): Promise<void> {
    const hash = await hashPassword(password);
    await this.tx.run(async () => {
      const row = await this.db.one<{ userId: string }>('UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id', [hashToken(token)]);
      if (!row) throw AppError.invalid('This reset link is invalid or has expired. Request a new one.', 'INVALID_TOKEN');
      await this.db.exec('UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [row.userId, hash]);
      await this.db.exec('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [row.userId]);
      await this.db.exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [row.userId]);
      await this.outbox.enqueue(null, 'password_changed', `password-changed:${row.userId}:${randomUUID()}`, { kind: 'user', userId: row.userId });
    });
  }
  async verifyEmail(token: string): Promise<void> {
    await this.tx.run(async () => {
      const row = await this.db.one<{ userId: string }>('UPDATE email_verification_tokens SET used_at = COALESCE(used_at, now()) WHERE token_hash = $1 AND expires_at > now() RETURNING user_id', [hashToken(token)]);
      if (!row) throw AppError.invalid('This verification link is invalid or has expired', 'INVALID_TOKEN');
      // The welcome email goes out once, when the address is confirmed for the first time.
      const first = await this.db.one<{ organizationId: string | null }>(
        `UPDATE users u SET email_verified_at = now() WHERE u.id = $1 AND u.email_verified_at IS NULL
         RETURNING (SELECT m.organization_id FROM organization_members m WHERE m.user_id = u.id AND m.status = 'active' ORDER BY m.created_at LIMIT 1) AS organization_id`, [row.userId]);
      if (first) await this.outbox.enqueue(first.organizationId, 'welcome', `welcome:${row.userId}`, { kind: 'user', userId: row.userId });
    });
  }
  async resendVerification(ctx: AuthContext): Promise<void> {
    await this.tx.run(() => this.outbox.enqueue(ctx.organizationId || null, 'account_verification', `verify:${ctx.userId}:${randomUUID()}`, { kind: 'user', userId: ctx.userId }));
  }
  async changePassword(ctx: AuthContext, current: string, next: string): Promise<void> {
    const { passwordHash } = await this.db.get<{ passwordHash: string }>('SELECT password_hash FROM users WHERE id = $1', [ctx.userId]);
    if (!(await argon2.verify(passwordHash, current))) throw AppError.badRequest('Your current password is incorrect', [{ path: 'currentPassword', message: 'Incorrect password' }]);
    const hash = await hashPassword(next);
    await this.tx.run(async () => {
      await this.db.exec('UPDATE users SET password_hash = $2 WHERE id = $1', [ctx.userId, hash]);
      await this.db.exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [ctx.userId, ctx.sessionId]);
      await this.outbox.enqueue(null, 'password_changed', `password-changed:${ctx.userId}:${randomUUID()}`, { kind: 'user', userId: ctx.userId });
    });
  }
  listSessions(ctx: AuthContext) {
    return this.db.many(`SELECT id, ip_address, user_agent, created_at, last_seen_at, id = $2 AS is_current FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC`, [ctx.userId, ctx.sessionId]);
  }
  /** Pass null to end every session except the current one. */
  async revokeSession(ctx: AuthContext, id: string | null): Promise<void> {
    await this.db.exec('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND CASE WHEN $2::uuid IS NULL THEN id <> $3 ELSE id = $2 END', [ctx.userId, id, ctx.sessionId]);
  }

  private async findInvitation(token: string): Promise<InvitationRow> {
    const row = await this.db.one<InvitationRow>(
      `SELECT i.id, i.organization_id, o.name AS organization_name, i.email, i.full_name, r.key AS role, i.invited_by, EXISTS (SELECT 1 FROM users u WHERE u.email = i.email) AS user_exists
       FROM invitations i JOIN organizations o ON o.id = i.organization_id JOIN roles r ON r.id = i.role_id
       WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() FOR UPDATE OF i`, [hashToken(token)]);
    if (!row) throw AppError.invalid('This invitation is invalid, expired or already used', 'INVALID_TOKEN');
    return row;
  }
  async previewInvitation(token: string) {
    const { organizationName, email, fullName, role, userExists } = await this.findInvitation(token);
    return { organizationName, email, fullName, role, userExists };
  }
  /** Existing users prove who they are with their password; new users choose one. */
  async acceptInvitation(input: z.output<typeof acceptInvitationSchema>, info: ClientInfo): Promise<NewSession> {
    return this.tx.run(async () => {
      const inv = await this.findInvitation(input.token);
      let userId: string;
      if (inv.userExists) {
        const user = await this.db.get<{ id: string; passwordHash: string }>('SELECT id, password_hash FROM users WHERE email = $1', [inv.email]);
        if (!(await argon2.verify(user.passwordHash, input.password ?? ''))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Enter the password of your existing DocChase account');
        userId = user.id;
      } else {
        const parsed = passwordSchema.safeParse(input.password ?? '');
        if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]!.message, [{ path: 'password', message: parsed.error.issues[0]!.message }]);
        userId = (await this.db.get<{ id: string }>('INSERT INTO users (email, password_hash, full_name, email_verified_at) VALUES ($1, $2, $3, now()) RETURNING id', [inv.email, await hashPassword(parsed.data), input.fullName || inv.fullName])).id;
      }
      await this.orgs.addMember(inv.organizationId, userId, inv.role);
      await this.db.exec('UPDATE invitations SET accepted_at = now() WHERE id = $1', [inv.id]);
      if (inv.invitedBy !== userId) await this.outbox.enqueue(inv.organizationId, 'invitation_accepted', `invite-accepted:${inv.id}`, { kind: 'staff', userId: inv.invitedBy, memberUserId: userId });
      await this.activity.log({ organizationId: inv.organizationId, actor: { type: 'user', userId, name: input.fullName || inv.fullName }, action: 'team.joined', entityType: 'member', entityId: userId, summary: `Joined as ${inv.role}` });
      return this.sessions.createStaff(userId, inv.organizationId, info.ip, info.userAgent);
    });
  }
  async updateProfile(ctx: AuthContext, input: { fullName: string; jobTitle: string | null; phone: string | null }): Promise<void> {
    await this.db.exec('UPDATE users SET full_name = $2, job_title = $3, phone = $4 WHERE id = $1', [ctx.userId, input.fullName, input.jobTitle, input.phone]);
  }
  async updatePreferences(ctx: AuthContext, input: { theme?: string | undefined; mutedNotifications?: string[] | undefined }): Promise<void> {
    await this.db.exec(`INSERT INTO user_preferences (user_id, organization_id, theme, muted_notifications) VALUES ($1, $2, COALESCE($3, 'system'), COALESCE($4::text[], '{}'))
      ON CONFLICT (user_id, organization_id) DO UPDATE SET theme = COALESCE($3, user_preferences.theme), muted_notifications = COALESCE($4::text[], user_preferences.muted_notifications), updated_at = now()`,
    [ctx.userId, ctx.organizationId, input.theme ?? null, input.mutedNotifications ?? null]);
  }
}
