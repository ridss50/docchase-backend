import { Controller, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post, Put, Delete } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ApiTags } from '@nestjs/swagger';
import { DEFAULT_EMAIL_TEMPLATES, EMAIL_TYPES, LINKLESS_EMAIL_TYPES, OPEN_REQUEST_STATUSES, unknownVariables, type EmailType, type EmailVars } from '@docchase/shared';
import type { EmailLog, EmailTemplate, Page } from '@docchase/types';
import { emailLogQuery, emailTemplateSchema } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { ZBody, ZQuery } from '../../common/zod';
import { AppConfig } from '../../config/app-config';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { Params, clientScope, likePattern, paginate } from '../../database/sql';
import { DeliveryService } from '../../mail/delivery.service';
import { EmailDeliveryError } from '../../mail/email-provider';
import { MailerService, renderHtml } from '../../mail/mailer.service';
import { OutboxService, type OutboxPayload } from '../../mail/outbox.service';
import { ClientAccess } from '../clients/client-access';
import { ActivityService } from '../audit-logs/activity.service';

type Content = z.output<typeof emailTemplateSchema>;
const SAMPLE: EmailVars = {
  client_name: 'Asha Patel', accountant_name: 'Your name', request_title: 'December 2026 Monthly Bookkeeping', accounting_period: 'December 2026', due_date: '7 Jan 2027',
  pending_documents: '• Bank Statement\n• Sales Invoices\n• Payroll Report', completion_percentage: '70%', link_expires: '22 Jan 2027', rejection_reason: 'Reason: Missing pages\nPlease include every page of the statement.',
  client_company: 'Patel Traders', member_name: 'Sam Lee',
};
const SAMPLE_EXTRAS = { facts: [{ label: 'Due date', value: '7 Jan 2027' }], notice: 'For your security, this link expires on 22 Jan 2027. Do not forward this email.' };
/** Kinds of message that staff may send again. Account emails (verification, password) are only ever requested by their owner. */
const RETRYABLE_KINDS = new Set(['request', 'invitation', 'staff']);

@Injectable()
export class EmailTemplatesService {
  constructor(
    private readonly db: DatabaseService, private readonly delivery: DeliveryService, private readonly mailer: MailerService, private readonly activity: ActivityService, private readonly config: AppConfig,
    private readonly outbox: OutboxService, private readonly access: ClientAccess, private readonly tx: TransactionService,
  ) {}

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
    if (!LINKLESS_EMAIL_TYPES.includes(type) && !/\{\{\s*upload_link\s*\}\}/.test(t.body)) throw AppError.badRequest('Keep {{upload_link}} in the body, otherwise the recipient has no way to respond', [{ path: 'body', message: 'Add {{upload_link}}' }]);
  }
  async save(ctx: AuthContext, type: string, t: Content): Promise<void> {
    this.assertType(type); this.check(type, t);
    await this.db.exec('INSERT INTO email_templates (organization_id, type, subject, body, updated_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (organization_id, type) DO UPDATE SET subject = EXCLUDED.subject, body = EXCLUDED.body, updated_by = EXCLUDED.updated_by', [ctx.organizationId, type, t.subject, t.body, ctx.userId]);
    await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'email_template.updated', entityType: 'email_template', summary: `Changed the ${EMAIL_TYPES[type].toLowerCase()} email` });
  }
  async reset(ctx: AuthContext, type: string): Promise<void> { this.assertType(type); await this.db.exec('DELETE FROM email_templates WHERE organization_id = $1 AND type = $2', [ctx.organizationId, type]); }
  private compose(ctx: AuthContext, type: EmailType, t: Content) {
    const link = LINKLESS_EMAIL_TYPES.includes(type) ? undefined : `${this.config.env.WEB_URL}/portal/example`;
    return this.delivery.compose(ctx.organizationId, type, { ...SAMPLE, accountant_name: ctx.fullName }, link, type === 'document_request' ? 'Upload Documents Securely' : undefined, t, link ? SAMPLE_EXTRAS : {});
  }
  async preview(ctx: AuthContext, type: string, t: Content) { this.assertType(type); const c = await this.compose(ctx, type, t); return { subject: c.subject, html: renderHtml({ ...c, logo: null }) }; }
  async test(ctx: AuthContext, type: string, t: Content): Promise<{ sentTo: string }> {
    this.assertType(type); this.check(type, t);
    const c = await this.compose(ctx, type, t);
    // Only ever to the signed-in member's own address.
    try { await this.mailer.send({ name: ctx.fullName, email: ctx.email }, { ...c, subject: `[Test] ${c.subject}` }); } catch (e) { throw new AppError(503, 'MAIL_UNAVAILABLE', e instanceof EmailDeliveryError ? e.message : 'The email could not be sent. Try again in a minute.'); }
    return { sentTo: ctx.email };
  }
  logs(ctx: AuthContext, q: z.output<typeof emailLogQuery>): Promise<Page<EmailLog>> {
    const p = new Params();
    const where = [`e.organization_id = ${p.add(ctx.organizationId)}`, ...clientScope(p, ctx, 'e.client_id')];
    if (q.status.length) where.push(`e.status = ANY(${p.add(q.status)})`);
    if (q.deliveryStatus.length) where.push(`e.delivery_status = ANY(${p.add(q.deliveryStatus)})`);
    if (q.type) where.push(`e.type = ${p.add(q.type)}`);
    if (q.clientId) where.push(`e.client_id = ${p.add(q.clientId)}`);
    if (q.requestId) where.push(`e.request_id = ${p.add(q.requestId)}`);
    if (q.search) where.push(`(e.to_email ILIKE ${p.add(likePattern(q.search))} OR e.subject ILIKE $${p.values.length})`);
    return paginate<EmailLog>(this.db, { select: `e.id, e.type, e.to_email, e.to_name, e.subject, e.body, e.status, e.delivery_status, e.provider, e.attempt_count, e.last_attempt_at, e.accepted_at, e.delivered_at, e.failed_at, e.error,
        c.company_name AS client_name, e.request_id, r.title AS request_title, e.created_at, (e.delivery_status IN ('failed', 'cancelled') AND COALESCE(o.payload->>'kind', '') IN ('request', 'invitation', 'staff')) AS can_retry`,
      from: 'email_logs e LEFT JOIN clients c ON c.id = e.client_id LEFT JOIN document_requests r ON r.id = e.request_id LEFT JOIN notification_outbox o ON o.id = e.outbox_id', where, params: p, query: q, sortable: { createdAt: 'e.created_at', toEmail: 'e.to_email', status: 'e.status', deliveryStatus: 'e.delivery_status' }, defaultSort: 'e.created_at DESC', tieBreaker: 'e.id' });
  }
  /**
   * Sends a failed or cancelled email again as a new message (with a new idempotency key), after the same checks as the
   * original: the member must see the client, the request must still be open, and the address must not be suppressed.
   * Recipient, sender and content always come from the database, never from the request.
   */
  async retry(ctx: AuthContext, id: string): Promise<{ queued: true }> {
    const p = new Params();
    const log = await this.db.one<{ id: string; outboxId: string | null; deliveryStatus: string; toEmail: string; type: EmailType; payload: OutboxPayload | null }>(
      `SELECT e.id, e.outbox_id, e.delivery_status, e.to_email, o.type, o.payload FROM email_logs e LEFT JOIN notification_outbox o ON o.id = e.outbox_id
       WHERE e.id = ${p.add(id)} AND e.organization_id = ${p.add(ctx.organizationId)} ${clientScope(p, ctx, 'e.client_id').map((c) => `AND ${c}`).join(' ')}`, p.values);
    if (!log) throw AppError.notFound('Email');
    if (!['failed', 'cancelled'].includes(log.deliveryStatus)) throw AppError.conflict(log.deliveryStatus === 'suppressed' || log.deliveryStatus === 'bounced' || log.deliveryStatus === 'complained' ? 'This address cannot receive email from DocChase any more' : 'Only failed emails can be sent again', 'NOT_RETRYABLE');
    if (!log.payload || !RETRYABLE_KINDS.has(log.payload.kind)) throw AppError.conflict('This email cannot be sent again from here', 'NOT_RETRYABLE');
    if (this.config.env.EMAIL_PROVIDER === 'disabled') throw new AppError(503, 'MAIL_DISABLED', 'Email delivery is turned off');
    if (await this.db.one('SELECT 1 AS x FROM email_suppressions WHERE email = lower($1)', [log.toEmail])) throw AppError.conflict('This address bounced or reported an earlier email as spam, so it is not emailed any more', 'SUPPRESSED');
    if (log.payload.kind === 'request') {
      const r = await this.access.assertRequest(ctx, log.payload.requestId);
      if (!OPEN_REQUEST_STATUSES.includes(r.status) && !['request_completion', 'request_cancelled', 'submission_confirmation'].includes(log.type)) throw AppError.conflict(`This request is ${r.status}, so the email is no longer needed`, 'REQUEST_CLOSED');
    }
    const recent = await this.db.one(`SELECT 1 AS x FROM notification_outbox WHERE dedupe_key LIKE $1 AND created_at > now() - interval '5 minutes'`, [`retry:${log.id}:%`]);
    if (recent) throw new AppError(429, 'RETRY_TOO_SOON', 'This email was sent again less than five minutes ago');
    const { reminderId: _r, ...payload } = log.payload as OutboxPayload & { reminderId?: string };
    await this.tx.run(async () => {
      await this.outbox.enqueue(ctx.organizationId, log.type, `retry:${log.id}:${randomUUID()}`, payload as OutboxPayload);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'email.retried', entityType: 'email', entityId: log.id, summary: `Sent a ${EMAIL_TYPES[log.type].toLowerCase()} email again to ${log.toEmail}` });
    });
    return { queued: true };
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
  @Post(':id/retry') @Requires('requests.manage', 'automation.manage') @HttpCode(202) retry(@Ctx() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.service.retry(ctx, id); }
}
@Module({ controllers: [EmailTemplatesController, EmailLogsController], providers: [EmailTemplatesService] })
export class EmailTemplatesModule {}
