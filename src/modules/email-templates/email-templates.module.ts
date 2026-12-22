import { Controller, Get, HttpCode, Injectable, Module, Param, Post, Put, Delete } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { DEFAULT_EMAIL_TEMPLATES, EMAIL_TYPES, unknownVariables, type EmailType, type EmailVars } from '@docchase/shared';
import type { EmailLog, EmailTemplate, Page } from '@docchase/types';
import { emailLogQuery, emailTemplateSchema } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { ZBody, ZQuery } from '../../common/zod';
import { AppConfig } from '../../config/app-config';
import { DatabaseService } from '../../database/database.service';
import { Params, clientScope, likePattern, paginate } from '../../database/sql';
import { DeliveryService } from '../../mail/delivery.service';
import { MailerService, renderHtml } from '../../mail/mailer.service';
import { ActivityService } from '../audit-logs/activity.service';

type Content = z.output<typeof emailTemplateSchema>;
const SAMPLE: EmailVars = { client_name: 'Asha Patel', accountant_name: 'Your name', request_title: 'December 2026 Monthly Bookkeeping', accounting_period: 'December 2026', due_date: '7 Jan 2027', pending_documents: '• Bank Statement\n• Sales Invoices\n• Payroll Report', completion_percentage: '70%' };

@Injectable()
export class EmailTemplatesService {
  constructor(private readonly db: DatabaseService, private readonly delivery: DeliveryService, private readonly mailer: MailerService, private readonly activity: ActivityService, private readonly config: AppConfig) {}

  async list(ctx: AuthContext): Promise<EmailTemplate[]> {
    const rows = await this.db.many<{ type: EmailType; subject: string; body: string; updatedAt: string }>('SELECT type, subject, body, updated_at FROM email_templates WHERE organization_id = $1', [ctx.organizationId]);
    return (Object.keys(EMAIL_TYPES) as EmailType[]).map((type) => {
      const own = rows.find((r) => r.type === type);
      return { type, label: EMAIL_TYPES[type], ...(own ?? DEFAULT_EMAIL_TEMPLATES[type]), isCustomized: !!own, updatedAt: own?.updatedAt ?? null };
    });
  }
  private assertType(type: string): asserts type is EmailType { if (!(type in EMAIL_TYPES)) throw AppError.notFound('Email template'); }
  private check(type: EmailType, t: Content): void {
    const unknown = unknownVariables(`${t.subject} ${t.body}`);
    if (unknown.length) throw AppError.badRequest(`Unknown variable: {{${unknown[0]}}}`, [{ path: 'body', message: `Unknown variable: {{${unknown[0]}}}` }]);
    if (type !== 'request_completion' && !/\{\{\s*upload_link\s*\}\}/.test(t.body)) throw AppError.badRequest('Keep {{upload_link}} in the body, otherwise the recipient has no way to respond', [{ path: 'body', message: 'Add {{upload_link}}' }]);
  }
  async save(ctx: AuthContext, type: string, t: Content): Promise<void> {
    this.assertType(type); this.check(type, t);
    await this.db.exec('INSERT INTO email_templates (organization_id, type, subject, body, updated_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (organization_id, type) DO UPDATE SET subject = EXCLUDED.subject, body = EXCLUDED.body, updated_by = EXCLUDED.updated_by', [ctx.organizationId, type, t.subject, t.body, ctx.userId]);
    await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'email_template.updated', entityType: 'email_template', summary: `Changed the ${EMAIL_TYPES[type].toLowerCase()} email` });
  }
  async reset(ctx: AuthContext, type: string): Promise<void> { this.assertType(type); await this.db.exec('DELETE FROM email_templates WHERE organization_id = $1 AND type = $2', [ctx.organizationId, type]); }
  private compose(ctx: AuthContext, type: EmailType, t: Content) { return this.delivery.compose(ctx.organizationId, type, { ...SAMPLE, accountant_name: ctx.fullName }, `${this.config.env.WEB_URL}/portal/example`, undefined, t); }
  async preview(ctx: AuthContext, type: string, t: Content) { this.assertType(type); const c = await this.compose(ctx, type, t); return { subject: c.subject, html: renderHtml({ ...c, logo: null }) }; }
  async test(ctx: AuthContext, type: string, t: Content): Promise<{ sentTo: string }> {
    this.assertType(type); this.check(type, t);
    const c = await this.compose(ctx, type, t);
    try { await this.mailer.send({ name: ctx.fullName, email: ctx.email }, { ...c, subject: `[Test] ${c.subject}` }); } catch { throw new AppError(503, 'MAIL_UNAVAILABLE', 'Mailpit is not reachable on the configured SMTP port. Start it with "pnpm services".'); }
    return { sentTo: ctx.email };
  }
  logs(ctx: AuthContext, q: z.output<typeof emailLogQuery>): Promise<Page<EmailLog>> {
    const p = new Params();
    const where = [`e.organization_id = ${p.add(ctx.organizationId)}`, ...clientScope(p, ctx, 'e.client_id')];
    if (q.status.length) where.push(`e.status = ANY(${p.add(q.status)})`);
    if (q.type) where.push(`e.type = ${p.add(q.type)}`);
    if (q.clientId) where.push(`e.client_id = ${p.add(q.clientId)}`);
    if (q.requestId) where.push(`e.request_id = ${p.add(q.requestId)}`);
    if (q.search) where.push(`(e.to_email ILIKE ${p.add(likePattern(q.search))} OR e.subject ILIKE $${p.values.length})`);
    return paginate<EmailLog>(this.db, { select: 'e.id, e.type, e.to_email, e.to_name, e.subject, e.body, e.status, e.error, c.company_name AS client_name, e.request_id, r.title AS request_title, e.created_at', from: 'email_logs e LEFT JOIN clients c ON c.id = e.client_id LEFT JOIN document_requests r ON r.id = e.request_id', where, params: p, query: q, sortable: { createdAt: 'e.created_at', toEmail: 'e.to_email', status: 'e.status' }, defaultSort: 'e.created_at DESC', tieBreaker: 'e.id' });
  }
}
@ApiTags('email-templates')
@Controller('email-templates')
export class EmailTemplatesController {
  constructor(private readonly service: EmailTemplatesService) {}
  @Get() list(@Ctx() ctx: AuthContext) { return this.service.list(ctx); }
  @Put(':type') @Requires('automation.manage') @HttpCode(204) save(@Ctx() ctx: AuthContext, @Param('type') type: string, @ZBody(emailTemplateSchema) body: Content) { return this.service.save(ctx, type, body); }
  @Delete(':type') @Requires('automation.manage') @HttpCode(204) reset(@Ctx() ctx: AuthContext, @Param('type') type: string) { return this.service.reset(ctx, type); }
  @Post(':type/preview') @HttpCode(200) preview(@Ctx() ctx: AuthContext, @Param('type') type: string, @ZBody(emailTemplateSchema) body: Content) { return this.service.preview(ctx, type, body); }
  @Post(':type/test') @Requires('automation.manage') @HttpCode(200) test(@Ctx() ctx: AuthContext, @Param('type') type: string, @ZBody(emailTemplateSchema) body: Content) { return this.service.test(ctx, type, body); }
}
@ApiTags('email-logs')
@Controller('email-logs')
export class EmailLogsController {
  constructor(private readonly service: EmailTemplatesService) {}
  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(emailLogQuery) q: z.output<typeof emailLogQuery>) { return this.service.logs(ctx, q); }
}
@Module({ controllers: [EmailTemplatesController, EmailLogsController], providers: [EmailTemplatesService] })
export class EmailTemplatesModule {}
