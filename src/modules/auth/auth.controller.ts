import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import {
  acceptInvitationSchema, changePasswordSchema, forgotPasswordSchema, loginSchema, preferencesSchema, profileSchema, registerSchema, resetPasswordSchema, tokenSchema,
} from '@docchase/validation';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { AllowNoOrganization, Ctx, Public } from '../../common/decorators';
import { SESSION_COOKIE } from '../../common/guards/session.guard';
import { ZBody } from '../../common/zod';
import { AppConfig } from '../../config/app-config';
import { AuthService, type ClientInfo, type NewSession } from './auth.service';

const info = (req: Request): ClientInfo => ({ ip: req.ip, userAgent: req.headers['user-agent'] });
/** Credential endpoints share a strict per-IP budget (AUTH_RATE_LIMIT per minute). */
const Strict = () => Throttle({ default: { limit: () => Number(process.env.AUTH_RATE_LIMIT ?? 10), ttl: 60_000 } });

@ApiTags('auth')
@Controller('auth')
@UseGuards(ThrottlerGuard)
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly config: AppConfig) {}
  private setCookie(res: Response, s: NewSession): void {
    res.cookie(SESSION_COOKIE, s.token, { httpOnly: true, sameSite: 'lax', secure: this.config.isProduction, path: '/', expires: s.expiresAt });
  }

  @Post('register') @Public() @Strict() @HttpCode(204)
  async register(@Req() req: Request, @Res({ passthrough: true }) res: Response, @ZBody(registerSchema) body: z.output<typeof registerSchema>) { this.setCookie(res, await this.auth.register(body, info(req))); }
  @Post('login') @Public() @Strict() @HttpCode(204)
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @ZBody(loginSchema) body: z.output<typeof loginSchema>) { this.setCookie(res, await this.auth.login(body.email, body.password, info(req))); }
  @Post('logout') @AllowNoOrganization() @HttpCode(204)
  async logout(@Ctx() ctx: AuthContext, @Res({ passthrough: true }) res: Response) { await this.auth.logout(ctx.sessionId); res.clearCookie(SESSION_COOKIE, { path: '/' }); }
  @Get('me') @AllowNoOrganization() me(@Ctx() ctx: AuthContext) { return this.auth.me(ctx); }

  @Post('forgot-password') @Public() @Strict() @HttpCode(202)
  async forgot(@ZBody(forgotPasswordSchema) body: z.output<typeof forgotPasswordSchema>) { await this.auth.forgotPassword(body.email); return { message: 'If that account exists, a reset link is on its way.' }; }
  @Post('reset-password') @Public() @Strict() @HttpCode(204)
  reset(@ZBody(resetPasswordSchema) body: z.output<typeof resetPasswordSchema>) { return this.auth.resetPassword(body.token, body.password); }
  @Post('verify-email') @Public() @Strict() @HttpCode(204) verify(@ZBody(tokenSchema) body: z.output<typeof tokenSchema>) { return this.auth.verifyEmail(body.token); }
  @Post('resend-verification') @AllowNoOrganization() @Strict() @HttpCode(202) async resend(@Ctx() ctx: AuthContext) { await this.auth.resendVerification(ctx); return { message: 'Verification email sent.' }; }
  @Post('change-password') @AllowNoOrganization() @Strict() @HttpCode(204)
  change(@Ctx() ctx: AuthContext, @ZBody(changePasswordSchema) body: z.output<typeof changePasswordSchema>) { return this.auth.changePassword(ctx, body.currentPassword, body.newPassword); }

  @Get('sessions') @AllowNoOrganization() sessions(@Ctx() ctx: AuthContext) { return this.auth.listSessions(ctx); }
  @Delete('sessions/others') @AllowNoOrganization() @HttpCode(204) revokeOthers(@Ctx() ctx: AuthContext) { return this.auth.revokeSession(ctx, null); }
  @Delete('sessions/:id') @AllowNoOrganization() @HttpCode(204) revoke(@Ctx() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.auth.revokeSession(ctx, id); }

  @Post('invitations/preview') @Public() @Strict() @HttpCode(200) preview(@ZBody(tokenSchema) body: z.output<typeof tokenSchema>) { return this.auth.previewInvitation(body.token); }
  @Post('invitations/accept') @Public() @Strict() @HttpCode(204)
  async accept(@Req() req: Request, @Res({ passthrough: true }) res: Response, @ZBody(acceptInvitationSchema) body: z.output<typeof acceptInvitationSchema>) { this.setCookie(res, await this.auth.acceptInvitation(body, info(req))); }
}

@ApiTags('users')
@Controller('users/me')
export class ProfileController {
  constructor(private readonly auth: AuthService) {}
  @Patch() @AllowNoOrganization() @HttpCode(204) update(@Ctx() ctx: AuthContext, @ZBody(profileSchema) body: z.output<typeof profileSchema>) { return this.auth.updateProfile(ctx, body); }
  @Patch('preferences') @HttpCode(204) preferences(@Ctx() ctx: AuthContext, @ZBody(preferencesSchema) body: z.output<typeof preferencesSchema>) { return this.auth.updatePreferences(ctx, body); }
}
