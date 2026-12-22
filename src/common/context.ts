import type { Permission, RoleKey } from '@docchase/shared';

export interface AuthContext {
  sessionId: string; userId: string; email: string; fullName: string; csrfToken: string;
  organizationId: string; organizationName: string; role: RoleKey; permissions: ReadonlySet<Permission>;
  /** Set when the member may only see assigned clients. */
  scopeUserId: string | null;
  timezone: string;
}
export interface PortalContext {
  sessionId: string; organizationId: string; requestId: string; recipientId: string; contactId: string; contactName: string; contactEmail: string; clientId: string; csrfToken: string; timezone: string;
}
export type Actor =
  | { type: 'user'; userId: string; name: string }
  | { type: 'client'; contactId: string; name: string }
  | { type: 'system'; name: string };
export const SYSTEM: Actor = { type: 'system', name: 'DocChase' };
export const actorOf = (ctx: AuthContext): Actor => ({ type: 'user', userId: ctx.userId, name: ctx.fullName });
export const portalActor = (ctx: PortalContext): Actor => ({ type: 'client', contactId: ctx.contactId, name: ctx.contactName });
