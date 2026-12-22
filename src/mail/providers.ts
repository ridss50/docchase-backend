import { createTransport, type Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { AppConfig } from '../config/app-config';
import { EmailDeliveryError, EmailProvider, type OutgoingEmail, type SendResult } from './email-provider';

const format = (a: { name: string; email: string }): string => (a.name ? `"${a.name}" <${a.email}>` : a.email);

/** Local development: SMTP to Mailpit on a loopback address. Nothing leaves the machine. */
export class MailpitEmailProvider extends EmailProvider {
  readonly name = 'mailpit';
  private readonly transport: Transporter;
  constructor(config: AppConfig, transport?: Transporter) {
    super();
    const { SMTP_HOST, SMTP_PORT } = config.env;
    // Created lazily by nodemailer: no connection is made until the first message, so startup never needs Mailpit.
    this.transport = transport ?? createTransport({ host: SMTP_HOST, port: SMTP_PORT, secure: false, ignoreTLS: true, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10_000 });
  }
  async send(email: OutgoingEmail): Promise<SendResult> {
    try {
      const info = await this.transport.sendMail({
        from: { name: email.from.name, address: email.from.email }, to: { name: email.to.name, address: email.to.email }, ...(email.replyTo ? { replyTo: email.replyTo } : {}),
        subject: email.subject, text: email.text, html: email.html,
        ...(email.inlineLogo ? { attachments: [{ filename: 'logo', content: email.inlineLogo, cid: 'logo' }] } : {}),
      }) as { messageId?: string };
      return { provider: this.name, messageId: info.messageId ?? null };
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'SMTP_ERROR';
      throw new EmailDeliveryError('transient', code, `Mailpit is not reachable on the configured SMTP port (${code}). Start it with "pnpm services".`);
    }
  }
  override close(): void { this.transport.close(); }
}

/** The part of the Resend SDK used here, so tests can pass a fake. */
export interface ResendLike { emails: { send(payload: Record<string, unknown>, options?: { idempotencyKey?: string }): Promise<{ data: { id: string } | null; error: { name: string; message: string; statusCode: number | null } | null; headers?: Record<string, string> | null }> } }

const PERMANENT = new Set(['validation_error', 'missing_required_field', 'invalid_parameter', 'invalid_from_address', 'invalid_attachment', 'missing_api_key', 'invalid_api_key', 'restricted_api_key', 'invalid_access', 'invalid_region', 'not_found', 'method_not_allowed', 'security_error', 'invalid_idempotency_key', 'monthly_quota_exceeded']);
const CONFIGURATION = new Set(['missing_api_key', 'invalid_api_key', 'restricted_api_key', 'invalid_access', 'invalid_from_address', 'security_error']);
const retryAfter = (headers: Record<string, string> | null | undefined, fallback: number): number => {
  const value = Number(headers?.['retry-after'] ?? headers?.['Retry-After']);
  return Number.isFinite(value) && value > 0 ? Math.min(value * 1000, 6 * 3_600_000) : fallback;
};

/**
 * Production: the Resend HTTPS API through the official SDK. The SDK returns most errors instead of throwing; both
 * paths are handled. Every call is bounded by EMAIL_TIMEOUT_MS. A timed-out request may still have been accepted, so
 * it counts as transient: the retry reuses the idempotency key, and Resend then returns the original result instead of
 * sending again. Open and click tracking are not requested here; they are domain settings in Resend and stay off.
 */
export class ResendEmailProvider extends EmailProvider {
  readonly name = 'resend';
  private readonly client: ResendLike;
  private readonly timeoutMs: number;
  constructor(config: AppConfig, client?: ResendLike) {
    super();
    if (!config.env.RESEND_API_KEY && !client) throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
    this.client = client ?? (new Resend(config.env.RESEND_API_KEY) as unknown as ResendLike);
    this.timeoutMs = config.env.EMAIL_TIMEOUT_MS;
  }

  async send(email: OutgoingEmail): Promise<SendResult> {
    const payload = {
      from: format(email.from), to: [format(email.to)], subject: email.subject, html: email.html, text: email.text,
      ...(email.replyTo ? { replyTo: email.replyTo } : {}),
      ...(email.tags ? { tags: Object.entries(email.tags).map(([name, value]) => ({ name, value: value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256) })) } : {}),
    };
    let timer: NodeJS.Timeout | undefined;
    const request = this.client.emails.send(payload, email.idempotencyKey ? { idempotencyKey: email.idempotencyKey } : undefined);
    // The losing side of the race is still awaited by Promise.race; its late rejection is handled here, never left unobserved.
    request.catch(() => undefined);
    let result: Awaited<typeof request>;
    try {
      result = await Promise.race([request, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new EmailDeliveryError('transient', 'timeout', `Resend did not answer within ${this.timeoutMs / 1000} seconds`)), this.timeoutMs); })]);
    } catch (error) {
      if (error instanceof EmailDeliveryError) throw error;
      throw new EmailDeliveryError('transient', 'network_error', 'Resend could not be reached');
    } finally { clearTimeout(timer); }

    if (result.data?.id) return { provider: this.name, messageId: result.data.id };
    const e = result.error;
    if (!e) throw new EmailDeliveryError('transient', 'empty_response', 'Resend returned no message id');
    const status = e.statusCode ? ` (HTTP ${e.statusCode})` : '';
    // The same key was used with a different payload: an earlier attempt of this message was accepted.
    if (e.name === 'invalid_idempotent_request') return { provider: this.name, messageId: null };
    if (e.name === 'concurrent_idempotent_requests') throw new EmailDeliveryError('transient', e.name, 'Another attempt of this email is still in progress at Resend', 5_000);
    if (e.name === 'rate_limit_exceeded') throw new EmailDeliveryError('rate_limited', e.name, `Resend rate limit reached${status}`, retryAfter(result.headers, 60_000));
    if (e.name === 'daily_quota_exceeded') throw new EmailDeliveryError('rate_limited', e.name, `Resend daily sending quota reached${status}`, retryAfter(result.headers, 3_600_000));
    if (PERMANENT.has(e.name)) throw new EmailDeliveryError('permanent', e.name, `${CONFIGURATION.has(e.name) ? 'Resend rejected the configuration' : 'Resend rejected the email'}: ${e.name}${status}`);
    throw new EmailDeliveryError('transient', e.name || 'provider_error', `Resend could not send the email right now: ${e.name || 'error'}${status}`);
  }
}

/** Tests: keeps messages in memory. Never contacts anything. */
export class MockEmailProvider extends EmailProvider {
  readonly name = 'mock';
  readonly sent: OutgoingEmail[] = [];
  private failures: EmailDeliveryError[] = [];
  failNext(...errors: EmailDeliveryError[]): void { this.failures.push(...errors); }
  async send(email: OutgoingEmail): Promise<SendResult> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.sent.push(email);
    return { provider: this.name, messageId: `mock-${this.sent.length}-${Date.now().toString(36)}` };
  }
}

/** A deliberate "off" switch, for example during a rollout: nothing is sent and history says why. */
export class DisabledEmailProvider extends EmailProvider {
  readonly name = 'disabled';
  async send(): Promise<SendResult> { throw new EmailDeliveryError('disabled', 'disabled', 'Email delivery is turned off (EMAIL_PROVIDER=disabled)'); }
}

export const createEmailProvider = (config: AppConfig): EmailProvider => {
  switch (config.env.EMAIL_PROVIDER) {
    case 'resend': return new ResendEmailProvider(config);
    case 'mock': return new MockEmailProvider();
    case 'disabled': return new DisabledEmailProvider();
    default: return new MailpitEmailProvider(config);
  }
};
