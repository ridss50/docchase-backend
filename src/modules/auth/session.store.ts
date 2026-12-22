import { Injectable } from '@nestjs/common';
import type { Permission, RoleKey } from '@docchase/shared';
import type { AuthContext, PortalContext } from '../../common/context';
import { csrfFor, hashToken, newToken } from '../../common/utils/crypto';
import { AppConfig } from '../../config/app-config';
import { DatabaseService } from '../../database/database.service';

interface StaffRow { sessionId: string; userId: string; email: string; fullName: string; organizationId: string | null; organizationName: string | null; role: RoleKey | null; permissions: Permission[]; timezone: string | null; stale: boolean }

const FIND_STAFF = `
  SELECT s.id AS session_id, u.id AS user_id, u.email, u.full_name, o.id AS organization_id, o.name AS organization_name, r.key AS role, os.timezone,
    s.last_seen_at < now() - interval '5 minutes' AS stale,
    COALESCE((SELECT array_agg(rp.permission_key) FROM role_permissions rp WHERE rp.role_id = r.id), '{}') AS permissions
  FROM sessions s
  JOIN users u ON u.id = s.user_id AND u.is_active
  LEFT JOIN organization_members m ON m.organization_id = s.organization_id AND m.user_id = u.id AND m.status = 'active'
  LEFT JOIN organizations o ON o.id = m.organization_id
  LEFT JOIN organization_settings os ON os.organization_id = o.id
  LEFT JOIN roles r ON r.id = m.role_id
  WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`;

/** The request must still be open to the client, otherwise the portal session is dead even if the row is not expired. */
const FIND_PORTAL = `
  SELECT ps.id AS session_id, ps.organization_id, ps.request_id, ps.recipient_id, cc.id AS contact_id, cc.name AS contact_name, cc.email AS contact_email, dr.client_id, os.timezone
  FROM portal_sessions ps
  JOIN portal_access_tokens t ON t.id = ps.access_token_id AND t.revoked_at IS NULL AND t.expires_at > now()
  JOIN request_recipients rr ON rr.id = ps.recipient_id
  JOIN client_contacts cc ON cc.id = rr.contact_id AND cc.archived_at IS NULL AND cc.can_access_portal
  JOIN document_requests dr ON dr.id = ps.request_id AND dr.status NOT IN ('draft', 'cancelled')
  JOIN organization_settings os ON os.organization_id = ps.organization_id
  WHERE ps.token_hash = $1 AND ps.revoked_at IS NULL AND ps.expires_at > now()`;

@Injectable()
export class SessionStore {
  constructor(private readonly db: DatabaseService, private readonly config: AppConfig) {}

  async createStaff(userId: string, organizationId: string | null, ip: string | undefined, userAgent: string | undefined): Promise<{ token: string; expiresAt: Date }> {
    const token = newToken();
    const expiresAt = new Date(Date.now() + this.config.env.SESSION_TTL_HOURS * 3_600_000);
    await this.db.exec(
      'INSERT INTO sessions (user_id, organization_id, token_hash, ip_address, user_agent, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [userId, organizationId, hashToken(token), ip ?? null, userAgent?.slice(0, 300) ?? null, expiresAt],
    );
    return { token, expiresAt };
  }
  async findStaff(token: string | undefined): Promise<AuthContext | null> {
    if (!token) return null;
    const tokenHash = hashToken(token);
    const row = await this.db.one<StaffRow>(FIND_STAFF, [tokenHash]);
    if (!row) return null;
    if (row.stale) await this.db.exec('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.sessionId]);
    const permissions = new Set(row.permissions);
    return {
      sessionId: row.sessionId, userId: row.userId, email: row.email, fullName: row.fullName, csrfToken: csrfFor(this.config.env.SESSION_SECRET, tokenHash),
      organizationId: row.organizationId ?? '', organizationName: row.organizationName ?? '', role: row.role ?? 'accountant', permissions,
      scopeUserId: permissions.has('clients.view_all') ? null : row.userId, timezone: row.timezone ?? 'UTC',
    };
  }
  async createPortal(t: { accessTokenId: string; organizationId: string; requestId: string; recipientId: string; tokenExpiresAt: Date }, ip: string | undefined): Promise<{ token: string; expiresAt: Date; csrfToken: string }> {
    const token = newToken();
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Math.min(Date.now() + this.config.env.PORTAL_SESSION_TTL_HOURS * 3_600_000, t.tokenExpiresAt.getTime()));
    await this.db.exec(
      'INSERT INTO portal_sessions (access_token_id, organization_id, request_id, recipient_id, token_hash, ip_address, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [t.accessTokenId, t.organizationId, t.requestId, t.recipientId, tokenHash, ip ?? null, expiresAt],
    );
    return { token, expiresAt, csrfToken: csrfFor(this.config.env.SESSION_SECRET, tokenHash) };
  }
  async findPortal(token: string | undefined): Promise<PortalContext | null> {
    if (!token) return null;
    const tokenHash = hashToken(token);
    const row = await this.db.one<Omit<PortalContext, 'csrfToken'>>(FIND_PORTAL, [tokenHash]);
    return row && { ...row, csrfToken: csrfFor(this.config.env.SESSION_SECRET, tokenHash) };
  }
}
