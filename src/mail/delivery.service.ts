import { Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_EMAIL_TEMPLATES, OPEN_REQUEST_STATUSES, calculateProgress, formatDate, formatPeriod, needsReminder, renderTemplate,
  type DateFormat, type EmailType, type EmailVars, type ItemStatus, type RequestStatus,
} from '@docchase/shared';
import { SYSTEM } from '../common/context';
import { hashToken, newToken } from '../common/utils/crypto';
import { AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { TransactionService } from '../database/transaction.service';
import { ActivityService } from '../modules/audit-logs/activity.service';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { FileStorage } from '../storage/storage.service';
import { MailerService, type MailContent } from './mailer.service';
import type { OutboxPayload } from './outbox.service';

interface OutboxRow { id: string; organizationId: string | null; type: EmailType; payload: OutboxPayload; attempts: number }
interface Branding { name: string; brandColor: string; logoStorageKey: string | null; emailSignature: string; ttlDays: number }
interface RequestInfo {
  id: string; title: string; status: RequestStatus; clientId: string; companyName: string; periodStart: string | null; periodEnd: string | null; dueDate: string; remindersPaused: boolean; archivedAt: Date | null;
  contactName: string; contactEmail: string; accountantName: string | null; dateFormat: DateFormat;
}
interface Prepared { to: { name: string; email: string }; vars: EmailVars; link?: string; linkLabel?: string; clientId?: string; requestId?: string }
class Skip extends Error {}
const MAX_ATTEMPTS = 5;
const REMINDER_TYPES = new Set<EmailType>(['upcoming_deadline', 'overdue_reminder']);

const LOAD_REQUEST = `
  SELECT r.id, r.title, r.status, r.client_id, c.company_name, r.accounting_period_start AS period_start, r.accounting_period_end AS period_end, r.due_date, r.reminders_paused, r.archived_at,
    cc.name AS contact_name, cc.email AS contact_email, u.full_name AS accountant_name, os.date_format
  FROM document_requests r JOIN clients c ON c.id = r.client_id
  JOIN request_recipients rr ON rr.request_id = r.id AND rr.id = $2
  JOIN client_contacts cc ON cc.id = rr.contact_id AND cc.archived_at IS NULL AND cc.can_access_portal
  JOIN organization_settings os ON os.organization_id = r.organization_id
  LEFT JOIN users u ON u.id = r.assigned_user_id
  WHERE r.id = $1 AND r.organization_id = $3`;

/** Turns outbox rows into emails. Secure links are created here, at the last moment, and only their hash is stored. */
@Injectable()
export class DeliveryService {
  private readonly logger = new Logger('Delivery');
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly mailer: MailerService, private readonly config: AppConfig,
    private readonly storage: FileStorage, private readonly activity: ActivityService, private readonly notifications: NotificationsService,
  ) {}

  /** Row lock plus status check: two workers can never deliver the same message at the same time. */
  async deliver(outboxId: string): Promise<'sent' | 'failed' | 'skipped' | 'ignored'> {
    return this.tx.run(async () => {
      const row = await this.db.one<OutboxRow>(`SELECT id, organization_id, type, payload, attempts FROM notification_outbox WHERE id = $1 AND status = 'pending' FOR UPDATE SKIP LOCKED`, [outboxId]);
      if (!row) return 'ignored';
      const reminderId = row.payload.kind === 'request' ? row.payload.reminderId : undefined;
      try {
        await this.tx.run(() => this.sendNow(row));
        await this.db.exec(`UPDATE notification_outbox SET status = 'sent', attempts = attempts + 1, last_error = NULL WHERE id = $1`, [row.id]);
        if (reminderId) await this.db.exec(`UPDATE scheduled_reminders SET status = 'sent', processed_at = now() WHERE id = $1`, [reminderId]);
        return 'sent';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof Skip) {
          await this.db.exec(`UPDATE notification_outbox SET status = 'skipped', last_error = $2 WHERE id = $1`, [row.id, message]);
          if (reminderId) await this.db.exec(`UPDATE scheduled_reminders SET status = 'skipped', note = $2, processed_at = now() WHERE id = $1 AND status <> 'sent'`, [reminderId, message]);
          return 'skipped';
        }
        const final = row.attempts + 1 >= MAX_ATTEMPTS;
        this.logger.warn(`Email ${row.type} (${row.id}) attempt ${row.attempts + 1} failed: ${message}`);
        await this.db.exec(
          `UPDATE notification_outbox SET attempts = attempts + 1, last_error = $2, status = $3, next_attempt_at = now() + make_interval(secs => 30 * power(2, attempts)) WHERE id = $1`,
          [row.id, message.slice(0, 500), final ? 'failed' : 'pending']);
        await this.logFailure(row, message, final, reminderId);
        return 'failed';
      }
    });
  }
  /** Picks up retries and anything whose queue message was lost. */
  async deliverPending(limit = 100): Promise<number> {
    const rows = await this.db.many<{ id: string }>(`SELECT id FROM notification_outbox WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1`, [limit]);
    for (const row of rows) await this.deliver(row.id);
    return rows.length;
  }

  async branding(organizationId: string | null): Promise<Branding> {
    const row = organizationId ? await this.db.one<Branding>(
      `SELECT o.name, o.brand_color, o.logo_storage_key, s.email_signature, s.portal_token_ttl_days AS ttl_days FROM organizations o JOIN organization_settings s ON s.organization_id = o.id WHERE o.id = $1`, [organizationId]) : null;
    return row ?? { name: 'DocChase', brandColor: '#4F46E5', logoStorageKey: null, emailSignature: '', ttlDays: 30 };
  }
  async template(organizationId: string | null, type: EmailType): Promise<{ subject: string; body: string }> {
    const custom = organizationId ? await this.db.one<{ subject: string; body: string }>('SELECT subject, body FROM email_templates WHERE organization_id = $1 AND type = $2', [organizationId, type]) : null;
    return custom ?? DEFAULT_EMAIL_TEMPLATES[type];
  }
  async compose(organizationId: string | null, type: EmailType, vars: EmailVars, link?: string, linkLabel?: string, override?: { subject: string; body: string }): Promise<MailContent> {
    const [brand, template] = [await this.branding(organizationId), override ?? (await this.template(organizationId, type))];
    const all: EmailVars = { company_name: brand.name, ...vars, upload_link: link ?? '' };
    return {
      subject: renderTemplate(template.subject, all), body: renderTemplate(template.body, all).replace(/\n{3,}/g, '\n\n').trim(), link, ...(linkLabel ? { linkLabel } : {}),
      brandColor: brand.brandColor, organizationName: brand.name, signature: brand.emailSignature, logo: brand.logoStorageKey ? await this.storage.read(brand.logoStorageKey).catch(() => null) : null,
    };
  }
  async createPortalLink(organizationId: string, requestId: string, recipientId: string): Promise<{ url: string; expiresAt: Date }> {
    const token = newToken();
    const { expiresAt } = await this.db.get<{ expiresAt: Date }>(
      `INSERT INTO portal_access_tokens (organization_id, request_id, recipient_id, token_hash, expires_at)
       SELECT $1, $2, $3, $4, now() + make_interval(days => s.portal_token_ttl_days) FROM organization_settings s WHERE s.organization_id = $1 RETURNING expires_at`,
      [organizationId, requestId, recipientId, hashToken(token)]);
    return { url: `${this.config.env.WEB_URL}/portal/request/${token}`, expiresAt };
  }

  private async sendNow(row: OutboxRow): Promise<void> {
    const p = await this.prepare(row);
    const content = await this.compose(row.organizationId, row.type, p.vars, p.link, p.linkLabel);
    await this.mailer.send(p.to, content);
    // The stored copy never contains a usable link.
    const body = p.link ? content.body.replaceAll(p.link, '[secure link]') : content.body;
    await this.db.exec(
      `INSERT INTO email_logs (organization_id, outbox_id, type, to_email, to_name, subject, body, status, client_id, request_id) VALUES ($1, $2, $3, $4, $5, $6, $7, 'sent', $8, $9)`,
      [row.organizationId, row.id, row.type, p.to.email, p.to.name, content.subject, body, p.clientId ?? null, p.requestId ?? null]);
    if (REMINDER_TYPES.has(row.type) && row.organizationId) {
      await this.activity.log({ organizationId: row.organizationId, actor: SYSTEM, action: 'reminder.sent', entityType: 'request', entityId: p.requestId ?? null, clientId: p.clientId ?? null, requestId: p.requestId ?? null, summary: `Reminder sent to ${p.to.name}`, changes: { subject: content.subject } });
    }
  }

  private async prepare(row: OutboxRow): Promise<Prepared> {
    const web = this.config.env.WEB_URL;
    const { payload } = row;
    if (payload.kind === 'user') {
      const user = await this.db.one<{ email: string; fullName: string; verified: boolean }>('SELECT email, full_name, email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1 AND is_active', [payload.userId]);
      if (!user) throw new Skip('The account is no longer active');
      const token = newToken();
      const reset = row.type === 'password_reset';
      if (!reset && user.verified) throw new Skip('The email address is already verified');
      await this.db.exec(reset
        ? `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')`
        : `INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '3 days')`, [payload.userId, hashToken(token)]);
      return { to: { name: user.fullName, email: user.email }, vars: { client_name: user.fullName }, link: `${web}/${reset ? 'reset-password' : 'verify-email'}#token=${token}`, linkLabel: reset ? 'Choose a new password' : 'Verify email' };
    }
    if (payload.kind === 'invitation') {
      const token = newToken();
      const inv = await this.db.one<{ email: string; fullName: string; inviter: string }>(
        `UPDATE invitations i SET token_hash = $2 FROM users u WHERE i.id = $1 AND u.id = i.invited_by AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
         RETURNING i.email, i.full_name, u.full_name AS inviter`, [payload.invitationId, hashToken(token)]);
      if (!inv) throw new Skip('The invitation is no longer open');
      return { to: { name: inv.fullName, email: inv.email }, vars: { client_name: inv.fullName, accountant_name: inv.inviter }, link: `${web}/accept-invitation#token=${token}`, linkLabel: 'Accept invitation' };
    }
    return this.prepareRequest(row, payload);
  }

  private async prepareRequest(row: OutboxRow, payload: Extract<OutboxPayload, { kind: 'request' }>): Promise<Prepared> {
    const org = row.organizationId!;
    const r = await this.db.one<RequestInfo>(LOAD_REQUEST, [payload.requestId, payload.recipientId, org]);
    if (!r) throw new Skip('The recipient no longer has access');
    if (row.type !== 'request_completion' && !OPEN_REQUEST_STATUSES.includes(r.status) && !(row.type === 'submission_confirmation' && r.status === 'completed')) throw new Skip(`The request is ${r.status}`);
    // Status is rechecked here, immediately before sending, not only when the reminder was queued.
    const items = await this.db.many<{ id: string; name: string; isRequired: boolean; status: ItemStatus; unavailableAt: Date | null }>(
      'SELECT id, name, is_required, status, unavailable_at FROM request_items WHERE request_id = $1 ORDER BY position', [r.id]);
    let pending = items.filter(needsReminder);
    if (REMINDER_TYPES.has(row.type)) {
      if (r.archivedAt) throw new Skip('The request is archived');
      if (!pending.length) throw new Skip('Nothing is missing any more');
      if (payload.reminderId) await this.db.exec('UPDATE scheduled_reminders SET pending_count = $2 WHERE id = $1', [payload.reminderId, pending.length]);
    }
    if (payload.itemIds) {
      pending = items.filter((i) => payload.itemIds!.includes(i.id) && i.status === 'rejected');
      if (!pending.length) throw new Skip('The document was already replaced');
    }
    const lines = row.type === 'document_request' ? items.map((i) => `• ${i.name}${i.isRequired ? '' : ' (optional)'}`) : pending.map((i) => `• ${i.name}`);
    const needsLink = row.type !== 'request_completion';
    const link = needsLink ? (await this.createPortalLink(org, r.id, payload.recipientId)).url : undefined;
    return {
      to: { name: r.contactName, email: r.contactEmail }, clientId: r.clientId, requestId: r.id, ...(link ? { link } : {}),
      vars: {
        client_name: r.contactName, accountant_name: r.accountantName ?? 'Your accounting team', request_title: r.title, accounting_period: formatPeriod(r.periodStart, r.periodEnd), due_date: formatDate(r.dueDate, r.dateFormat),
        pending_documents: lines.join('\n') || 'Nothing. Everything has been received.', completion_percentage: `${calculateProgress(items).submissionPercent}%`,
      },
    };
  }

  private async logFailure(row: OutboxRow, message: string, final: boolean, reminderId: string | undefined): Promise<void> {
    const requestId = row.payload.kind === 'request' ? row.payload.requestId : null;
    const target = row.payload.kind === 'request'
      ? await this.db.one<{ email: string; name: string; clientId: string; title: string; assignedUserId: string | null }>(
        `SELECT cc.email, cc.name, r.client_id, r.title, r.assigned_user_id FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id JOIN document_requests r ON r.id = rr.request_id WHERE rr.id = $1`, [row.payload.recipientId])
      : row.payload.kind === 'user' ? await this.db.one<{ email: string; name: string }>('SELECT email, full_name AS name FROM users WHERE id = $1', [row.payload.userId])
        : await this.db.one<{ email: string; name: string }>('SELECT email, full_name AS name FROM invitations WHERE id = $1', [row.payload.invitationId]);
    const t = target as { email: string; name: string; clientId?: string; title?: string; assignedUserId?: string | null } | null;
    await this.db.exec(
      `INSERT INTO email_logs (organization_id, outbox_id, type, to_email, to_name, subject, body, status, error, client_id, request_id) VALUES ($1, $2, $3, $4, $5, $6, '', 'failed', $7, $8, $9)`,
      [row.organizationId, row.id, row.type, t?.email ?? 'unknown', t?.name ?? null, DEFAULT_EMAIL_TEMPLATES[row.type].subject.replace('{{request_title}}', t?.title ?? ''), message.slice(0, 500), t?.clientId ?? null, requestId]);
    if (!final) return;
    if (reminderId) await this.db.exec(`UPDATE scheduled_reminders SET status = 'failed', note = $2, processed_at = now() WHERE id = $1`, [reminderId, message.slice(0, 300)]);
    if (row.organizationId) await this.notifications.notify({ organizationId: row.organizationId, userIds: t?.assignedUserId ? [t.assignedUserId] : [], type: 'email_failed', title: 'Email could not be delivered', body: `${t?.email ?? 'Unknown recipient'}: ${message.slice(0, 200)}`, link: requestId ? `/requests/${requestId}` : '/email-templates?tab=history', dedupeKey: `email-failed:${row.id}` });
  }
}
