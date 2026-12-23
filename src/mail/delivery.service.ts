import { createHmac } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_EMAIL_TEMPLATES, OPEN_REQUEST_STATUSES, REJECTION_REASONS, calculateProgress, formatDate, formatPeriod, needsReminder, renderTemplate,
  type DateFormat, type EmailType, type EmailVars, type ItemStatus, type RejectionReason, type RequestStatus,
} from '@docchase/shared';
import { SYSTEM } from '../common/context';
import { hashToken, newToken } from '../common/utils/crypto';
import { AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { TransactionService } from '../database/transaction.service';
import { ActivityService } from '../modules/audit-logs/activity.service';
import { NotificationsService } from '../modules/notifications/notifications.service';
import { FileStorage } from '../storage/storage.service';
import { EmailDeliveryError, type Address } from './email-provider';
import { EmailEventsService } from './email-events.service';
import type { MailContent } from './email-template';
import { MailerService } from './mailer.service';
import type { OutboxPayload } from './outbox.service';

interface OutboxRow { id: string; organizationId: string | null; type: EmailType; payload: OutboxPayload; attempts: number; createdAt: Date }
interface Branding { name: string; brandColor: string; logoStorageKey: string | null; emailSignature: string; ttlDays: number; contactEmail: string | null; phone: string | null; website: string | null; timezone: string; dateFormat: DateFormat }
interface RequestInfo {
  id: string; title: string; status: RequestStatus; clientId: string; companyName: string; periodStart: string | null; periodEnd: string | null; dueDate: string; archivedAt: Date | null;
  contactName: string; contactEmail: string; accountantName: string | null; dateFormat: DateFormat; timezone: string;
}
interface Prepared { to: Address; vars: EmailVars; link?: string; linkLabel?: string; clientId?: string; requestId?: string; facts?: { label: string; value: string }[]; notice?: string }
type LogStatus = 'pending' | 'accepted' | 'failed' | 'suppressed' | 'cancelled';
type Outcome = 'sent' | 'failed' | 'skipped' | 'ignored';

/** A message that must not be sent, for a reason that will not change by retrying. */
class Skip extends Error { constructor(message: string, readonly status: 'cancelled' | 'suppressed' = 'cancelled') { super(message); } }
const MAX_ATTEMPTS = 5;
/** A transactional email that could not go out for two days is no longer useful, and is never sent late. */
const MAX_AGE_MS = 48 * 3_600_000;
const REMINDER_TYPES = new Set<EmailType>(['upcoming_deadline', 'overdue_reminder']);
const STAFF_MUTE: Partial<Record<EmailType, string>> = { client_submission: 'request_submitted', documents_received: 'request_submitted' };

const LOAD_REQUEST = `
  SELECT r.id, r.title, r.status, r.client_id, c.company_name, r.accounting_period_start AS period_start, r.accounting_period_end AS period_end, r.due_date, r.archived_at,
    cc.name AS contact_name, cc.email AS contact_email, u.full_name AS accountant_name, os.date_format, os.timezone
  FROM document_requests r JOIN clients c ON c.id = r.client_id
  JOIN request_recipients rr ON rr.request_id = r.id AND rr.id = $2
  JOIN client_contacts cc ON cc.id = rr.contact_id AND cc.archived_at IS NULL AND cc.can_access_portal
  JOIN organization_settings os ON os.organization_id = r.organization_id
  LEFT JOIN users u ON u.id = r.assigned_user_id
  WHERE r.id = $1 AND r.organization_id = $3`;

/** A calendar date in a timezone, "YYYY-MM-DD", whatever the server's own timezone is. */
const dateIn = (instant: Date, timezone: string): string => {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant); } catch { return instant.toISOString().slice(0, 10); }
};
const instantIn = (instant: Date, timezone = 'UTC'): string => {
  try { return `${new Intl.DateTimeFormat('en-GB', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(instant)} (${timezone})`; } catch { return `${instant.toISOString().slice(0, 16).replace('T', ' ')} (UTC)`; }
};

/**
 * Turns outbox rows into emails. Secure links are created at delivery time and only their hash is stored. A link's
 * token is derived from the message id with a server secret, so every attempt of one message carries the same link:
 * that keeps the payload identical for the provider's idempotency key, and an attempt that timed out after the provider
 * accepted it still leaves a working link. After a final failure the link is revoked.
 */
@Injectable()
export class DeliveryService {
  private readonly logger = new Logger('Delivery');
  constructor(
    private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly mailer: MailerService, private readonly config: AppConfig,
    private readonly storage: FileStorage, private readonly activity: ActivityService, private readonly notifications: NotificationsService, private readonly events: EmailEventsService,
  ) {}

  /** How long one attempt reserves a message. A message whose process died mid-send can be claimed again after this. */
  private get leaseSeconds(): number { return Math.ceil(this.config.env.EMAIL_TIMEOUT_MS / 1000) + 60; }

  /**
   * One delivery attempt, in four steps so that no database transaction is open while the provider is called:
   *   1. claim the message with a lease (one short statement: a concurrent attempt finds nothing to claim);
   *   2. prepare links and content in a short transaction, committed before sending;
   *   3. call the provider, with no transaction open;
   *   4. record the result in a short transaction.
   * If the process dies between 1 and 4, the lease expires and the message is claimed again; the retry carries the same
   * idempotency key and the same link, so the provider does not send it twice (within its idempotency window).
   */
  async deliver(outboxId: string): Promise<Outcome> {
    const row = await this.db.one<OutboxRow>(
      `UPDATE notification_outbox SET status = 'processing', attempts = attempts + 1, locked_until = now() + make_interval(secs => $2)
       WHERE id = $1 AND (status = 'pending' OR (status = 'processing' AND locked_until < now()))
       RETURNING id, organization_id, type, payload, attempts, created_at`, [outboxId, this.leaseSeconds]);
    if (!row) return 'ignored';
    const reminderId = row.payload.kind === 'request' ? row.payload.reminderId : undefined;
    const attempt = row.attempts;
    let prepared: Prepared | null = null;
    let template = `${row.type}:default`;
    const fail = (error: unknown): Promise<Outcome> => this.tx.run(() => this.handleFailure(row, error, { prepared, template, attempt, reminderId }));
    let ready: { p: Prepared; content: MailContent; custom: boolean };
    try {
      if (Date.now() - new Date(row.createdAt).getTime() > MAX_AGE_MS) throw new Skip('Not sent: it waited more than two days for delivery');
      // Links created here are kept even if the provider then fails, so the next attempt sends the very same message.
      ready = await this.tx.run(async () => {
        const p = await this.prepare(row);
        if (await this.db.one('SELECT 1 AS x FROM email_suppressions WHERE email = lower($1)', [p.to.email])) throw new Skip('Not sent: this address bounced or reported an earlier email as spam', 'suppressed');
        return { p, ...(await this.composeFor(row, p)) };
      });
    } catch (error) { return fail(error); }
    prepared = ready.p;
    template = `${row.type}:${ready.custom ? 'custom' : 'default'}`;
    const { p, content } = ready;
    let result: Awaited<ReturnType<MailerService['send']>>;
    try {
      result = await this.mailer.send(p.to, content, { idempotencyKey: `docchase-email/${row.id}`, tags: { email_type: row.type, message: row.id } });
    } catch (error) { return fail(error); }
    // The stored copy never contains a usable link.
    const body = p.link ? content.body.replaceAll(p.link, '[secure link]') : content.body;
    await this.tx.run(async () => {
      await this.record(row, p, { status: 'accepted', subject: content.subject, body, template, attempt, provider: result.provider, messageId: result.messageId });
      await this.db.exec(`UPDATE notification_outbox SET status = 'sent', attempts = $2, last_error = NULL, locked_until = NULL WHERE id = $1`, [row.id, attempt]);
      if (reminderId) await this.db.exec(`UPDATE scheduled_reminders SET status = 'sent', processed_at = now() WHERE id = $1`, [reminderId]);
      if (REMINDER_TYPES.has(row.type) && row.organizationId) {
        await this.activity.log({ organizationId: row.organizationId, actor: SYSTEM, action: 'reminder.sent', entityType: 'request', entityId: p.requestId ?? null, clientId: p.clientId ?? null, requestId: p.requestId ?? null, summary: `Reminder sent to ${p.to.name}`, changes: { subject: content.subject } });
      }
    });
    // A provider webhook can arrive before this commit; anything that waited for the message id is applied now.
    if (result.messageId) await this.events.applyWaiting().catch((e: Error) => this.logger.warn(`Could not apply waiting email events: ${e.message}`));
    return 'sent';
  }

  private async handleFailure(row: OutboxRow, error: unknown, ctx: { prepared: Prepared | null; template: string; attempt: number; reminderId: string | undefined }): Promise<Outcome> {
    const { prepared, template, attempt, reminderId } = ctx;
    const target = prepared ?? (await this.targetOf(row));
    const subject = DEFAULT_EMAIL_TEMPLATES[row.type].subject.replace(/\{\{[^}]*\}\}/g, '').replace(/\s+/g, ' ').replace(/[:–-]\s*$/, '').trim();
    if (error instanceof Skip || (error instanceof EmailDeliveryError && error.kind === 'disabled')) {
      const status: LogStatus = error instanceof Skip ? error.status : 'cancelled';
      await this.db.exec(`UPDATE notification_outbox SET status = 'skipped', attempts = $3, last_error = $2, locked_until = NULL WHERE id = $1`, [row.id, error.message, attempt]);
      if (reminderId) await this.db.exec(`UPDATE scheduled_reminders SET status = 'skipped', note = $2, processed_at = now() WHERE id = $1 AND status <> 'sent'`, [reminderId, error.message]);
      // Skips that only mean "nothing to send any more" stay out of the history; refused and disabled deliveries are shown.
      if (target && (status === 'suppressed' || error instanceof EmailDeliveryError)) await this.record(row, target, { status, subject, body: '', template, attempt, provider: this.mailer.providerName, error: error.message });
      return 'skipped';
    }
    const e = error instanceof EmailDeliveryError ? error : new EmailDeliveryError('transient', 'internal_error', 'The email could not be prepared or sent');
    if (!(error instanceof EmailDeliveryError)) this.logger.error(`Email ${row.type} (${row.id}) failed unexpectedly: ${(error as Error).message}`);
    const final = e.kind === 'permanent' || attempt >= MAX_ATTEMPTS;
    this.logger.warn(`Email ${row.type} (${row.id}) attempt ${attempt} failed${final ? ' for good' : ''}: ${e.message}`);
    const delaySeconds = Math.max(30 * 2 ** (attempt - 1), Math.ceil((e.retryAfterMs ?? 0) / 1000));
    await this.db.exec(`UPDATE notification_outbox SET attempts = $2, last_error = $3, status = $4, locked_until = NULL, next_attempt_at = now() + make_interval(secs => $5) WHERE id = $1`,
      [row.id, attempt, e.message.slice(0, 500), final ? 'failed' : 'pending', delaySeconds]);
    if (target) await this.record(row, target, { status: final ? 'failed' : 'pending', subject, body: '', template, attempt, provider: this.mailer.providerName, error: e.message });
    if (!final) return 'failed';
    await this.revokeLinks(row);
    if (reminderId) await this.db.exec(`UPDATE scheduled_reminders SET status = 'failed', note = $2, processed_at = now() WHERE id = $1`, [reminderId, e.message.slice(0, 300)]);
    if (row.organizationId) {
      const assigned = row.payload.kind === 'request' ? (await this.db.one<{ userId: string | null }>('SELECT assigned_user_id AS user_id FROM document_requests WHERE id = $1', [row.payload.requestId]))?.userId : null;
      await this.notifications.notify({ organizationId: row.organizationId, userIds: assigned ? [assigned] : [], type: 'email_failed', title: 'Email could not be delivered', body: `${target?.to.email ?? 'Unknown recipient'}: ${e.message.slice(0, 200)}`, link: prepared?.requestId ? `/requests/${prepared.requestId}` : '/email-templates?tab=history', dedupeKey: `email-failed:${row.id}` });
    }
    return 'failed';
  }

  /** One history row per message, updated by every attempt and later by provider webhooks. */
  private async record(row: OutboxRow, p: Pick<Prepared, 'to' | 'clientId' | 'requestId'>, r: { status: LogStatus; subject: string; body: string; template: string; attempt: number; provider: string; messageId?: string | null; error?: string }): Promise<void> {
    const legacy = r.status === 'accepted' ? 'sent' : 'failed';
    await this.db.exec(
      `INSERT INTO email_logs (organization_id, outbox_id, type, template, to_email, to_name, subject, body, status, delivery_status, error, client_id, request_id, provider, provider_message_id, attempt_count, last_attempt_at, accepted_at, failed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now(), CASE WHEN $10 = 'accepted' THEN now() END, CASE WHEN $10 IN ('failed', 'suppressed', 'cancelled') THEN now() END)
       ON CONFLICT (outbox_id) WHERE outbox_id IS NOT NULL DO UPDATE SET
         template = EXCLUDED.template, to_email = EXCLUDED.to_email, to_name = EXCLUDED.to_name, status = EXCLUDED.status, delivery_status = EXCLUDED.delivery_status, error = EXCLUDED.error,
         subject = CASE WHEN EXCLUDED.body <> '' THEN EXCLUDED.subject ELSE email_logs.subject END, body = CASE WHEN EXCLUDED.body <> '' THEN EXCLUDED.body ELSE email_logs.body END,
         provider = EXCLUDED.provider, provider_message_id = COALESCE(EXCLUDED.provider_message_id, email_logs.provider_message_id), attempt_count = EXCLUDED.attempt_count,
         last_attempt_at = now(), accepted_at = COALESCE(email_logs.accepted_at, EXCLUDED.accepted_at), failed_at = EXCLUDED.failed_at`,
      [row.organizationId, row.id, row.type, r.template, p.to.email, p.to.name, r.subject.slice(0, 300), r.body, legacy, r.status, r.error?.slice(0, 500) ?? null, p.clientId ?? null, p.requestId ?? null, r.provider, r.messageId ?? null, r.attempt]);
  }

  /**
   * Picks up due retries, messages whose immediate delivery or queue message was lost, and attempts abandoned by a crash
   * (lease expired); optionally for one organization only.
   */
  async deliverPending(limit = 100, organizationId?: string, opts: { minAgeMs?: number; deadline?: number } = {}): Promise<number> {
    // `minAgeMs`: leave messages never attempted to the immediate delivery that is probably still running for them.
    const rows = await this.db.many<{ id: string }>(
      `SELECT id FROM notification_outbox WHERE ((status = 'pending' AND next_attempt_at <= now()) OR (status = 'processing' AND locked_until < now())) AND ($2::uuid IS NULL OR organization_id = $2)
         AND (attempts > 0 OR created_at <= now() - make_interval(secs => $3))
       ORDER BY next_attempt_at LIMIT $1`, [limit, organizationId ?? null, Math.ceil((opts.minAgeMs ?? 0) / 1000)]);
    let done = 0;
    for (const row of rows) {
      if (opts.deadline && Date.now() > opts.deadline) break;
      await this.deliver(row.id);
      done++;
    }
    return done;
  }

  async branding(organizationId: string | null): Promise<Branding> {
    const row = organizationId ? await this.db.one<Branding>(
      `SELECT o.name, o.brand_color, o.logo_storage_key, o.contact_email, o.phone, o.website, s.email_signature, s.portal_token_ttl_days AS ttl_days, s.timezone, s.date_format
       FROM organizations o JOIN organization_settings s ON s.organization_id = o.id WHERE o.id = $1`, [organizationId]) : null;
    return row ?? { name: 'DocChase', brandColor: '#4F46E5', logoStorageKey: null, emailSignature: '', ttlDays: 30, contactEmail: null, phone: null, website: null, timezone: 'UTC', dateFormat: 'DD MMM YYYY' as DateFormat };
  }
  async template(organizationId: string | null, type: EmailType): Promise<{ subject: string; body: string; custom: boolean }> {
    const custom = organizationId ? await this.db.one<{ subject: string; body: string }>('SELECT subject, body FROM email_templates WHERE organization_id = $1 AND type = $2', [organizationId, type]) : null;
    return custom ? { ...custom, custom: true } : { ...DEFAULT_EMAIL_TEMPLATES[type], custom: false };
  }
  /**
   * Content for one email. Facts (such as the due date) are shown as a highlighted block unless the template already
   * mentions them, and the notice (such as when the link expires) is shown next to the button.
   */
  async compose(organizationId: string | null, type: EmailType, vars: EmailVars, link?: string, linkLabel?: string, override?: { subject: string; body: string }, extras: { facts?: Prepared['facts']; notice?: string } = {}): Promise<MailContent> {
    const brand = await this.branding(organizationId);
    const template = override ?? (await this.template(organizationId, type));
    const all: EmailVars = { company_name: brand.name, ...vars, upload_link: link ?? '' };
    const mentions = (name: string): boolean => new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(`${template.subject} ${template.body}`);
    const facts = (extras.facts ?? []).filter((f) => !(f.label === 'Due date' && mentions('due_date')));
    const notice = extras.notice && !mentions('link_expires') ? extras.notice : undefined;
    return {
      subject: renderTemplate(template.subject, all).replace(/\s+/g, ' ').replace(/\s*[–:-]\s*$/, '').trim(),
      body: renderTemplate(template.body, all).replace(/\n{3,}/g, '\n\n').trim(), link, ...(linkLabel ? { linkLabel } : {}),
      brandColor: brand.brandColor, organizationName: brand.name, signature: brand.emailSignature,
      logo: brand.logoStorageKey && this.mailer.providerName === 'mailpit' ? await this.storage.read(brand.logoStorageKey).catch(() => null) : null,
      ...(facts.length ? { facts } : {}), ...(notice ? { notice } : {}),
      contact: { email: brand.contactEmail, phone: brand.phone, website: brand.website },
    };
  }
  private async composeFor(row: OutboxRow, p: Prepared): Promise<{ content: MailContent; custom: boolean }> {
    const template = await this.template(row.organizationId, row.type);
    const content = await this.compose(row.organizationId, row.type, p.vars, p.link, p.linkLabel, template, { ...(p.facts ? { facts: p.facts } : {}), ...(p.notice ? { notice: p.notice } : {}) });
    return { content, custom: template.custom };
  }

  /** A random link, shown once to the staff member who created it. Email links use `linkToken` instead. */
  async createPortalLink(organizationId: string, requestId: string, recipientId: string): Promise<{ url: string; expiresAt: Date }> {
    const token = newToken();
    const { expiresAt } = await this.db.get<{ expiresAt: Date }>(
      `INSERT INTO portal_access_tokens (organization_id, request_id, recipient_id, token_hash, expires_at)
       SELECT $1, $2, $3, $4, now() + make_interval(days => s.portal_token_ttl_days) FROM organization_settings s WHERE s.organization_id = $1 RETURNING expires_at`,
      [organizationId, requestId, recipientId, hashToken(token)]);
    return { url: `${this.config.env.WEB_URL}/portal/request/${token}`, expiresAt };
  }
  /** The token of a link in one message: the same for every attempt of that message, unguessable without the server secret. */
  private linkToken(purpose: 'portal' | 'reset' | 'verify' | 'invite', outboxId: string): string {
    return createHmac('sha256', this.config.env.SESSION_SECRET).update(`docchase:email-link:v1:${purpose}:${outboxId}`).digest('base64url');
  }
  private async revokeLinks(row: OutboxRow): Promise<void> {
    const p = row.payload;
    if (p.kind === 'request') await this.db.exec('UPDATE portal_access_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [hashToken(this.linkToken('portal', row.id))]);
    if (p.kind === 'user') {
      await this.db.exec('UPDATE password_reset_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL', [hashToken(this.linkToken('reset', row.id))]);
      await this.db.exec('UPDATE email_verification_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL', [hashToken(this.linkToken('verify', row.id))]);
    }
  }

  private async prepare(row: OutboxRow): Promise<Prepared> {
    const web = this.config.env.WEB_URL;
    const { payload } = row;
    if (payload.kind === 'user') {
      const user = await this.db.one<{ email: string; fullName: string; verified: boolean }>('SELECT email, full_name, email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1 AND is_active', [payload.userId]);
      if (!user) throw new Skip('The account is no longer active');
      const to = { name: user.fullName, email: user.email };
      if (row.type === 'welcome') return { to, vars: { client_name: user.fullName }, link: `${web}/`, linkLabel: 'Open DocChase' };
      if (row.type === 'password_changed') return { to, vars: { client_name: user.fullName }, link: `${web}/forgot-password`, linkLabel: 'Reset my password' };
      const reset = row.type === 'password_reset';
      if (!reset && user.verified) throw new Skip('The email address is already verified');
      const token = this.linkToken(reset ? 'reset' : 'verify', row.id);
      const table = reset ? 'password_reset_tokens' : 'email_verification_tokens';
      await this.db.exec(`INSERT INTO ${table} (user_id, token_hash, expires_at) VALUES ($1, $2, now() + ${reset ? "interval '1 hour'" : "interval '3 days'"}) ON CONFLICT (token_hash) DO NOTHING`, [payload.userId, hashToken(token)]);
      const { expiresAt } = await this.db.get<{ expiresAt: Date }>(`SELECT expires_at FROM ${table} WHERE token_hash = $1`, [hashToken(token)]);
      return { to, vars: { client_name: user.fullName, link_expires: instantIn(expiresAt) }, link: `${web}/${reset ? 'reset-password' : 'verify-email'}#token=${token}`, linkLabel: reset ? 'Choose a new password' : 'Verify email' };
    }
    if (payload.kind === 'invitation') {
      const token = this.linkToken('invite', row.id);
      const inv = await this.db.one<{ email: string; fullName: string; inviter: string; expiresAt: Date; timezone: string }>(
        `UPDATE invitations i SET token_hash = $2 FROM users u, organization_settings s WHERE i.id = $1 AND u.id = i.invited_by AND s.organization_id = i.organization_id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
         RETURNING i.email, i.full_name, u.full_name AS inviter, i.expires_at, s.timezone`, [payload.invitationId, hashToken(token)]);
      if (!inv) throw new Skip('The invitation is no longer open');
      return { to: { name: inv.fullName, email: inv.email }, vars: { client_name: inv.fullName, accountant_name: inv.inviter, link_expires: instantIn(inv.expiresAt, inv.timezone) }, link: `${web}/accept-invitation#token=${token}`, linkLabel: 'Accept invitation' };
    }
    if (payload.kind === 'staff') return this.prepareStaff(row, payload);
    return this.prepareRequest(row, payload);
  }

  /** Emails to the firm's own team. They respect each member's muted notification types. */
  private async prepareStaff(row: OutboxRow, payload: Extract<OutboxPayload, { kind: 'staff' }>): Promise<Prepared> {
    const org = row.organizationId!;
    const web = this.config.env.WEB_URL;
    const user = await this.db.one<{ email: string; fullName: string; muted: string[] }>(
      `SELECT u.email, u.full_name, COALESCE(up.muted_notifications, '{}') AS muted FROM organization_members m JOIN users u ON u.id = m.user_id
       LEFT JOIN user_preferences up ON up.user_id = m.user_id AND up.organization_id = m.organization_id
       WHERE m.organization_id = $1 AND m.user_id = $2 AND m.status = 'active' AND u.is_active`, [org, payload.userId]);
    if (!user) throw new Skip('The team member is no longer active');
    const mute = STAFF_MUTE[row.type];
    if (mute && user.muted.includes(mute)) throw new Skip('The team member muted these notifications');
    const to = { name: user.fullName, email: user.email };
    if (row.type === 'invitation_accepted') {
      const member = await this.db.one<{ fullName: string }>('SELECT full_name FROM users WHERE id = $1', [payload.memberUserId]);
      if (!member) throw new Skip('The new member no longer exists');
      return { to, vars: { client_name: user.fullName, member_name: member.fullName }, link: `${web}/team`, linkLabel: 'View your team' };
    }
    const r = await this.db.one<{ id: string; title: string; status: RequestStatus; companyName: string; clientId: string }>(
      'SELECT r.id, r.title, r.status, c.company_name, r.client_id FROM document_requests r JOIN clients c ON c.id = r.client_id WHERE r.id = $1 AND r.organization_id = $2', [payload.requestId, org]);
    if (!r) throw new Skip('The request no longer exists');
    if (r.status === 'cancelled') throw new Skip('The request was cancelled');
    const items = await this.db.many<{ name: string; isRequired: boolean; status: ItemStatus; unavailableAt: Date | null }>('SELECT name, is_required, status, unavailable_at FROM request_items WHERE request_id = $1 ORDER BY position', [r.id]);
    const pending = items.filter(needsReminder).map((i) => `• ${i.name}`);
    return {
      to, clientId: r.clientId, requestId: r.id, link: `${web}/requests/${r.id}`, linkLabel: 'Review documents',
      vars: { client_name: user.fullName, client_company: r.companyName, request_title: r.title, pending_documents: pending.join('\n') || 'Nothing. Everything has been received.', completion_percentage: `${calculateProgress(items).submissionPercent}%` },
    };
  }

  private async prepareRequest(row: OutboxRow, payload: Extract<OutboxPayload, { kind: 'request' }>): Promise<Prepared> {
    const org = row.organizationId!;
    const r = await this.db.one<RequestInfo>(LOAD_REQUEST, [payload.requestId, payload.recipientId, org]);
    if (!r) throw new Skip('The recipient no longer has access');
    const allowed = OPEN_REQUEST_STATUSES.includes(r.status) || (row.type === 'request_completion' && r.status === 'completed')
      || (row.type === 'submission_confirmation' && r.status === 'completed') || (row.type === 'request_cancelled' && r.status === 'cancelled');
    if (!allowed || (row.type === 'request_cancelled' && r.status !== 'cancelled')) throw new Skip(`The request is ${r.status}`);
    // Status is rechecked here, immediately before sending, not only when the email was queued.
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
    let rejection: string | undefined;
    if (payload.reviewId) {
      const review = await this.db.one<{ reason: RejectionReason | null; instructions: string }>('SELECT reason, instructions FROM document_reviews WHERE id = $1 AND organization_id = $2', [payload.reviewId, org]);
      if (review?.reason) rejection = `Reason: ${REJECTION_REASONS[review.reason] ?? review.reason}${review.instructions.trim() ? `\n${review.instructions.trim()}` : ''}`;
    }
    const lines = row.type === 'document_request' ? items.map((i) => `• ${i.name}${i.isRequired ? '' : ' (optional)'}`) : pending.map((i) => `• ${i.name}`);
    const dueDate = formatDate(r.dueDate, r.dateFormat);
    const base: Prepared = {
      to: { name: r.contactName, email: r.contactEmail }, clientId: r.clientId, requestId: r.id,
      vars: {
        client_name: r.contactName, accountant_name: r.accountantName ?? 'Your accounting team', request_title: r.title, accounting_period: formatPeriod(r.periodStart, r.periodEnd) || r.title, due_date: dueDate,
        pending_documents: lines.join('\n') || 'Nothing. Everything has been received.', completion_percentage: `${calculateProgress(items).submissionPercent}%`, rejection_reason: rejection ?? '',
      },
    };
    if (row.type === 'request_completion' || row.type === 'request_cancelled') return base;
    const link = await this.portalLink(row, r, payload.recipientId);
    const expires = formatDate(dateIn(link.expiresAt, r.timezone), r.dateFormat);
    return {
      ...base, link: link.url, linkLabel: row.type === 'document_request' ? 'Upload Documents Securely' : 'Open secure portal',
      vars: { ...base.vars, link_expires: expires },
      ...(['document_request', 'upcoming_deadline', 'overdue_reminder'].includes(row.type) ? { facts: [{ label: 'Due date', value: dueDate }] } : {}),
      notice: `For your security, this link expires on ${expires}. Do not forward this email.`,
    };
  }
  private async portalLink(row: OutboxRow, r: RequestInfo, recipientId: string): Promise<{ url: string; expiresAt: Date }> {
    const token = this.linkToken('portal', row.id);
    await this.db.exec(
      `INSERT INTO portal_access_tokens (organization_id, request_id, recipient_id, token_hash, expires_at)
       SELECT $1, $2, $3, $4, now() + make_interval(days => s.portal_token_ttl_days) FROM organization_settings s WHERE s.organization_id = $1 ON CONFLICT (token_hash) DO NOTHING`,
      [row.organizationId, r.id, recipientId, hashToken(token)]);
    const { expiresAt } = await this.db.get<{ expiresAt: Date }>('SELECT expires_at FROM portal_access_tokens WHERE token_hash = $1', [hashToken(token)]);
    return { url: `${this.config.env.WEB_URL}/portal/request/${token}`, expiresAt };
  }

  /** Who a message was for, without creating any link: used to record failures that happened before or while preparing it. */
  private async targetOf(row: OutboxRow): Promise<Pick<Prepared, 'to' | 'clientId' | 'requestId'> | null> {
    const p = row.payload;
    const found = p.kind === 'request'
      ? await this.db.one<{ email: string; name: string; clientId: string; requestId: string }>(`SELECT cc.email, cc.name, r.client_id, r.id AS request_id FROM request_recipients rr JOIN client_contacts cc ON cc.id = rr.contact_id JOIN document_requests r ON r.id = rr.request_id WHERE rr.id = $1`, [p.recipientId])
      : p.kind === 'invitation' ? await this.db.one<{ email: string; name: string }>('SELECT email, full_name AS name FROM invitations WHERE id = $1', [p.invitationId])
        : await this.db.one<{ email: string; name: string }>('SELECT email, full_name AS name FROM users WHERE id = $1', [p.userId]);
    if (!found) return null;
    const f = found as { email: string; name: string; clientId?: string; requestId?: string };
    return { to: { name: f.name, email: f.email }, ...(f.clientId ? { clientId: f.clientId } : {}), ...(f.requestId ? { requestId: f.requestId } : {}) };
  }
}
