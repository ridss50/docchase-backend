import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Permission } from '@docchase/shared';
import { AppConfig } from '../../config/app-config';
import { SessionStore } from '../../modules/auth/session.store';
import { NO_ORG, PERMISSIONS_KEY, PORTAL, PUBLIC, type AppRequest } from '../decorators';
import { AppError } from '../errors';
import { safeEqual } from '../utils/crypto';

export const SESSION_COOKIE = 'docchase_session';
export const PORTAL_COOKIE = 'docchase_portal';
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Global guard: origin check, session lookup, CSRF token, organization membership and permissions. Closed by default. */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly sessions: SessionStore, private readonly config: AppConfig) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AppRequest>();
    const meta = <T>(key: string): T | undefined => this.reflector.getAllAndOverride<T>(key, [context.getHandler(), context.getClass()]);
    const mutating = !SAFE.has(req.method);
    const origin = req.headers.origin;
    if (mutating && origin && origin !== this.config.env.WEB_URL) throw AppError.forbidden('This request came from an unexpected origin');
    if (meta<boolean>(PUBLIC)) return true;

    const cookies = req.cookies as Record<string, string | undefined>;
    if (meta<boolean>(PORTAL)) {
      const portal = await this.sessions.findPortal(cookies[PORTAL_COOKIE]);
      if (!portal) throw new AppError(401, 'PORTAL_SESSION_EXPIRED', 'Open the secure link from your email again to continue');
      this.assertCsrf(req, mutating, portal.csrfToken);
      req.portal = portal;
      return true;
    }
    const auth = await this.sessions.findStaff(cookies[SESSION_COOKIE]);
    if (!auth) throw AppError.unauthorized();
    this.assertCsrf(req, mutating, auth.csrfToken);
    req.auth = auth;
    if (!auth.organizationId && !meta<boolean>(NO_ORG)) throw new AppError(403, 'NO_ORGANIZATION', 'You do not belong to an active organization');
    const needed = meta<Permission[]>(PERMISSIONS_KEY);
    if (needed?.length && !needed.some((p) => auth.permissions.has(p))) throw AppError.forbidden();
    return true;
  }
  private assertCsrf(req: AppRequest, mutating: boolean, expected: string): void {
    if (mutating && !safeEqual(String(req.headers['x-csrf-token'] ?? ''), expected)) throw new AppError(403, 'CSRF', 'Your session changed. Refresh the page and try again.');
  }
}
