import { Logger } from '@nestjs/common';
import { AppConfig, parseEnv } from '../../src/config/app-config';
import { EmailDeliveryError, type OutgoingEmail } from '../../src/mail/email-provider';
import { accessibleColor, renderHtml, renderText, type MailContent } from '../../src/mail/email-template';
import { MailerService } from '../../src/mail/mailer.service';
import { DisabledEmailProvider, MailpitEmailProvider, MockEmailProvider, ResendEmailProvider, createEmailProvider, type ResendLike } from '../../src/mail/providers';

beforeAll(() => Logger.overrideLogger(false));
const BASE = { DATABASE_URL: 'postgresql://u:p@localhost:5432/docchase_test', SESSION_SECRET: 'x'.repeat(32) };
const PROD = { ...BASE, NODE_ENV: 'production', STORAGE_PROVIDER: 'local', WEB_URL: 'https://app.example.com', API_URL: 'https://api.example.com' };
const KEY = 're_test_1234567890abcdef';
const RESEND = { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: KEY, MAIL_FROM: 'notifications@mail.example.com' };
const errorOf = (fn: () => unknown): Error => { try { fn(); } catch (e) { return e as Error; } throw new Error('did not throw'); };
const config = (extra: Record<string, string> = {}): AppConfig => new AppConfig(parseEnv({ ...BASE, ...extra }));

describe('email configuration', () => {
  it('defaults to Mailpit in development, a mock in tests and disabled in production', () => {
    expect(parseEnv(BASE).EMAIL_PROVIDER).toBe('mailpit');
    expect(parseEnv({ ...BASE, NODE_ENV: 'test' }).EMAIL_PROVIDER).toBe('mock');
    expect(parseEnv(PROD).EMAIL_PROVIDER).toBe('disabled');
    expect(parseEnv({ ...PROD, ...RESEND }).EMAIL_PROVIDER).toBe('resend');
    expect(parseEnv(BASE).EMAIL_DELIVERY).toBe('immediate');
  });
  it('refuses Mailpit and the mock in production, and local or plain-http links', () => {
    for (const provider of ['mailpit', 'mock']) expect(() => parseEnv({ ...PROD, EMAIL_PROVIDER: provider })).toThrow(/EMAIL_PROVIDER: must be "resend" or "disabled" in production/);
    expect(() => parseEnv({ ...PROD, WEB_URL: 'http://localhost:3000' })).toThrow(/WEB_URL: must be the public https:\/\/ address in production/);
    expect(() => parseEnv({ ...PROD, API_URL: 'http://api.example.com' })).toThrow(/API_URL: must be the public https/);
    expect(() => parseEnv({ ...PROD, WEB_URL: 'https://127.0.0.1' })).toThrow(/WEB_URL/);
  });
  it('requires Resend credentials and a verified-looking sender, without ever repeating a value', () => {
    const secret = 'not-a-resend-key-but-secret';
    const missing = errorOf(() => parseEnv({ ...BASE, EMAIL_PROVIDER: 'resend' })).message;
    expect(missing).toMatch(/RESEND_API_KEY: is required when EMAIL_PROVIDER=resend/);
    expect(missing).toMatch(/MAIL_FROM: must be an address on the domain verified in Resend/);
    const wrong = errorOf(() => parseEnv({ ...BASE, ...RESEND, RESEND_API_KEY: secret })).message;
    expect(wrong).toMatch(/RESEND_API_KEY: is not a Resend API key/);
    expect(wrong).not.toContain(secret);
    expect(() => parseEnv({ ...BASE, RESEND_WEBHOOK_SECRET: 'plain' })).toThrow(/RESEND_WEBHOOK_SECRET: is not a webhook signing secret/);
    expect(() => parseEnv({ ...BASE, CRON_SECRET: 'short' })).toThrow(/CRON_SECRET: must be at least 32 characters/);
  });
  it('validates sender, name and reply-to so they cannot inject headers', () => {
    expect(() => parseEnv({ ...BASE, MAIL_FROM: 'a@b.com\r\nBcc: x@y.com' })).toThrow(/MAIL_FROM must be an email address/);
    expect(() => parseEnv({ ...BASE, MAIL_FROM_NAME: 'Doc"Chase <evil@x.com>' })).toThrow(/MAIL_FROM_NAME must not contain/);
    expect(() => parseEnv({ ...BASE, MAIL_REPLY_TO: 'not an email' })).toThrow(/MAIL_REPLY_TO must be an email address/);
    expect(parseEnv({ ...BASE, MAIL_REPLY_TO: '' }).MAIL_REPLY_TO).toBeUndefined();
    expect(() => parseEnv({ ...BASE, SMTP_HOST: 'smtp.example.com' })).toThrow(/SMTP_HOST must be a loopback host/);
  });
});

const content = (over: Partial<MailContent> = {}): MailContent => ({
  subject: 'Document Request – November 2026', organizationName: 'Patel & <Sons> "Accounting"', brandColor: '#4F46E5',
  body: 'Hello <script>alert(1)</script> Asha,\n\nPlease upload:\n\n• Bank statements\n• GST returns <img src=x onerror=alert(1)>\n\nhttps://app.example.com/portal/request/abc\n\nThank you',
  link: 'https://app.example.com/portal/request/abc', linkLabel: 'Upload Documents Securely', facts: [{ label: 'Due date', value: '7 Dec 2026' }], notice: 'For your security, this link expires on 22 Dec 2026.',
  contact: { email: 'hello@patel.example', phone: '+1 555 0100', website: null }, support: 'support@stackholic.com', ...over,
});

describe('email templates', () => {
  it('escapes every dynamic value and builds the checklist, facts, button and notice', () => {
    const html = renderHtml(content());
    expect(html).not.toMatch(/<script|<img src=x|onerror=alert\(1\)>/);
    expect(html).toContain('&#60;script&#62;');
    expect(html).toContain('Patel &#38; &#60;Sons&#62; &#34;Accounting&#34;');
    expect(html).toContain('href="https://app.example.com/portal/request/abc"');
    expect(html).toContain('Upload Documents Securely');
    expect(html.indexOf('Due date')).toBeLessThan(html.indexOf('Upload Documents Securely'));
    expect(html.indexOf('Upload Documents Securely')).toBeLessThan(html.indexOf('For your security'));
    expect(html).toContain('Bank statements');
    expect(html).toContain('Powered by DocChase');
    expect(html).toContain('max-width:600px');
    expect(html).not.toMatch(/https?:\/\/[^"']*r2\.cloudflarestorage/);
  });
  it('drops links that are not plain http(s) and falls back to the organization name without a logo', () => {
    const html = renderHtml(content({ link: 'javascript:alert(1)', body: 'Hi\n\njavascript:alert(1)' }));
    expect(html).not.toContain('javascript:');
    expect(renderHtml(content({ logo: null }))).not.toContain('cid:logo');
    expect(renderHtml(content({ logo: Buffer.from('png') }))).toContain('cid:logo');
  });
  it('produces a plain-text version with the same content', () => {
    const text = renderText(content());
    expect(text).toContain('• Bank statements');
    expect(text).toContain('Due date: 7 Dec 2026\n\nUpload Documents Securely: https://app.example.com/portal/request/abc\n\nFor your security');
    expect(text).toContain('Questions about DocChase? Contact support@stackholic.com');
    expect(text).toMatch(/Powered by DocChase$/);
  });
  it('keeps button text readable', () => {
    expect(accessibleColor('#4F46E5')).toBe('#4F46E5');
    expect(accessibleColor('#FDE68A')).toBe('#4F46E5');
    expect(accessibleColor('red; background:url(x)')).toBe('#4F46E5');
  });
});

describe('mailer', () => {
  it('sends from the configured address with the organization as display name and strips header injection', async () => {
    const provider = new MockEmailProvider();
    const mailer = new MailerService(provider, config({ MAIL_FROM: 'notifications@mail.example.com', MAIL_REPLY_TO: 'support@example.com' }));
    const result = await mailer.send({ name: 'Asha\r\nBcc: evil@x.com', email: 'asha@client.example' }, content({ subject: 'Hi\r\nBcc: evil@x.com', logo: Buffer.from('png') }), { idempotencyKey: 'k1' });
    const sent = provider.sent[0]!;
    expect(result.provider).toBe('mock');
    expect(sent.from).toEqual({ name: 'Patel & Sons Accounting via DocChase', email: 'notifications@mail.example.com' });
    expect(sent.replyTo).toBe('support@example.com');
    expect(sent.subject).toBe('Hi Bcc: evil@x.com');
    expect(sent.to.name).not.toMatch(/[\r\n]/);
    expect(sent.inlineLogo).toBeNull();
    expect(sent.idempotencyKey).toBe('k1');
    expect(sent.text).toContain('https://app.example.com/portal/request/abc');
  });
  it('refuses an invalid recipient as a permanent failure', async () => {
    const mailer = new MailerService(new MockEmailProvider(), config());
    await expect(mailer.send({ name: 'x', email: 'a@b.com>, c@d.com' }, content())).rejects.toMatchObject({ kind: 'permanent', code: 'invalid_recipient' });
  });
});

const email: OutgoingEmail = { from: { name: 'Firm via DocChase', email: 'n@mail.example.com' }, to: { name: 'Asha', email: 'asha@client.example' }, subject: 'S', html: '<p>h</p>', text: 't', idempotencyKey: 'docchase-email/1', tags: { email_type: 'document_request', message: 'a b' } };
type Reply = Awaited<ReturnType<ResendLike['emails']['send']>>;
const resendWith = (reply: () => Promise<Reply>, extra: Record<string, string> = {}) => {
  const calls: { payload: Record<string, unknown>; options?: { idempotencyKey?: string } }[] = [];
  const client: ResendLike = { emails: { send: (payload, options) => { calls.push({ payload, ...(options ? { options } : {}) }); return reply(); } } };
  return { provider: new ResendEmailProvider(config({ ...RESEND, ...extra }), client), calls };
};
const fail = (name: string, statusCode: number, headers: Record<string, string> | null = null) => async (): Promise<Reply> => ({ data: null, error: { name, message: name, statusCode }, headers });

describe('Resend provider (mocked SDK)', () => {
  it('returns the message id and sends the idempotency key, text, reply-to and safe tags', async () => {
    const { provider, calls } = resendWith(async () => ({ data: { id: 'msg_123' }, error: null, headers: null }));
    expect(await provider.send({ ...email, replyTo: 'support@example.com' })).toEqual({ provider: 'resend', messageId: 'msg_123' });
    expect(calls[0]!.options).toEqual({ idempotencyKey: 'docchase-email/1' });
    expect(calls[0]!.payload).toMatchObject({ from: '"Firm via DocChase" <n@mail.example.com>', to: ['"Asha" <asha@client.example>'], text: 't', html: '<p>h</p>', replyTo: 'support@example.com', tags: [{ name: 'email_type', value: 'document_request' }, { name: 'message', value: 'a_b' }] });
  });
  it('classifies returned errors', async () => {
    const cases: [string, number, string][] = [['validation_error', 422, 'permanent'], ['invalid_api_key', 403, 'permanent'], ['missing_api_key', 401, 'permanent'], ['invalid_from_address', 422, 'permanent'],
      ['rate_limit_exceeded', 429, 'rate_limited'], ['daily_quota_exceeded', 429, 'rate_limited'], ['internal_server_error', 500, 'transient'], ['application_error', 500, 'transient'], ['concurrent_idempotent_requests', 409, 'transient']];
    for (const [name, status, kind] of cases) await expect(resendWith(fail(name, status)).provider.send(email)).rejects.toMatchObject({ kind, code: name });
    await expect(resendWith(fail('invalid_api_key', 403)).provider.send(email)).rejects.toThrow(/rejected the configuration/);
  });
  it('respects retry guidance on rate limits', async () => {
    await expect(resendWith(fail('rate_limit_exceeded', 429, { 'retry-after': '7' })).provider.send(email)).rejects.toMatchObject({ retryAfterMs: 7000 });
    await expect(resendWith(fail('rate_limit_exceeded', 429)).provider.send(email)).rejects.toMatchObject({ retryAfterMs: 60_000 });
  });
  it('treats a reused idempotency key as already accepted', async () => {
    expect(await resendWith(fail('invalid_idempotent_request', 409)).provider.send(email)).toEqual({ provider: 'resend', messageId: null });
  });
  it('treats network failures and timeouts as transient, and never leaks the key', async () => {
    const network = await resendWith(async () => { throw new TypeError(`fetch failed for ${KEY}`); }).provider.send(email).catch((e: EmailDeliveryError) => e);
    expect(network).toMatchObject({ kind: 'transient', code: 'network_error' });
    expect((network as Error).message).not.toContain(KEY);
    const slow = resendWith(() => new Promise<Reply>((resolve) => setTimeout(() => resolve({ data: { id: 'late' }, error: null, headers: null }), 1500)), { EMAIL_TIMEOUT_MS: '1000' });
    await expect(slow.provider.send(email)).rejects.toMatchObject({ kind: 'transient', code: 'timeout' });
  });
});

describe('other providers', () => {
  it('Mailpit returns the SMTP message id and reports an unreachable server as transient', async () => {
    const ok = { sendMail: async () => ({ messageId: '<abc@mailpit>' }), close: () => undefined };
    expect(await new MailpitEmailProvider(config(), ok as never).send(email)).toEqual({ provider: 'mailpit', messageId: '<abc@mailpit>' });
    const down = { sendMail: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); }, close: () => undefined };
    await expect(new MailpitEmailProvider(config(), down as never).send(email)).rejects.toMatchObject({ kind: 'transient', code: 'ECONNREFUSED' });
  });
  it('disabled never sends, the mock records, and the factory follows EMAIL_PROVIDER', async () => {
    await expect(new DisabledEmailProvider().send()).rejects.toMatchObject({ kind: 'disabled' });
    expect(createEmailProvider(config()).name).toBe('mailpit');
    expect(createEmailProvider(config({ EMAIL_PROVIDER: 'mock' })).name).toBe('mock');
    expect(createEmailProvider(config({ EMAIL_PROVIDER: 'disabled' })).name).toBe('disabled');
    expect(createEmailProvider(config(RESEND)).name).toBe('resend');
  });
});
