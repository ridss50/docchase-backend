import { createHmac, randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppConfig, loadEnv } from '../../src/config/app-config';
import { DeliveryService } from '../../src/mail/delivery.service';
import { EmailEventsService } from '../../src/mail/email-events.service';
import { DisabledEmailProvider, ResendEmailProvider, type ResendLike } from '../../src/mail/providers';
import { Harness, PASSWORD, isoIn, tokenFrom, unique, type Browser } from '../harness';

/**
 * The real delivery pipeline: immediate delivery after commit (no worker), the real mailer and templates, and the real
 * Resend provider class talking to an in-memory stand-in for the Resend SDK. No request ever leaves the machine.
 */
type Reply = Awaited<ReturnType<ResendLike['emails']['send']>>;
interface Call { payload: { to: string[]; subject: string; html: string; text: string; replyTo?: string }; key: string | undefined; reply: Reply }
class FakeResend implements ResendLike {
  readonly calls: Call[] = [];
  readonly failures: Reply[] = [];
  private readonly ids = new Map<string, string>();
  emails = {
    send: async (payload: Record<string, unknown>, options?: { idempotencyKey?: string }): Promise<Reply> => {
      const key = options?.idempotencyKey;
      const failure = this.failures.shift();
      // Like Resend: a key that was accepted before returns the original message instead of sending again.
      const reply: Reply = failure ?? { data: { id: (key && this.ids.get(key)) ?? `re_${randomUUID()}` }, error: null, headers: null };
      if (!failure && key) this.ids.set(key, reply.data!.id);
      this.calls.push({ payload: payload as Call['payload'], key, reply });
      return reply;
    },
  };
  accepted(email: string): Call[] { return this.calls.filter((c) => c.reply.data && c.payload.to[0]!.includes(`<${email}>`)); }
}
const failure = (name: string, statusCode: number): Reply => ({ data: null, error: { name, message: name, statusCode }, headers: null });
const linkIn = (text: string): string => /https?:\/\/\S+?(?:portal\/request\/[\w-]{43}|#token=[\w-]{43})/.exec(text)![0];

const WEBHOOK_SECRET = `whsec_${Buffer.from('docchase-integration-webhook-key').toString('base64')}`;
const CRON_SECRET = 'cron-secret-for-integration-tests-0123456789';
const ENV = { EMAIL_DELIVERY: 'immediate', EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test_integration_key', MAIL_FROM: 'notifications@mail.example.com', MAIL_FROM_NAME: 'DocChase', MAIL_REPLY_TO: 'support@example.com', RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET, CRON_SECRET } as const;

let h: Harness; let off: Harness; let resend: FakeResend;
beforeAll(async () => {
  resend = new FakeResend();
  const config = new AppConfig({ ...loadEnv(), ...ENV });
  h = await Harness.start({ realMailer: true, provider: new ResendEmailProvider(config, resend), env: ENV });
  off = await Harness.start({ realMailer: true, provider: new DisabledEmailProvider(), env: { EMAIL_DELIVERY: 'immediate', EMAIL_PROVIDER: 'disabled', RESEND_WEBHOOK_SECRET: undefined, CRON_SECRET: undefined } });
});
afterAll(async () => { await h.stop(); await off.stop(); });

const sendRequest = async (b: Browser, clientId: string, extra: object = {}): Promise<string> =>
  (await b.post('/requests', { clientId, title: 'November books', dueDate: isoIn(10), periodStart: '2026-11-01', periodEnd: '2026-11-30', sections: [{ name: 'S', items: [{ name: 'Bank statements' }, { name: 'GST returns' }] }], send: true, ...extra }).expect(201)).body.id;
const logOf = async (org: string, type: string, to: string) => (await h.db.many<{ id: string; deliveryStatus: string; status: string; provider: string; providerMessageId: string | null; attemptCount: number; body: string; error: string | null; deliveredAt: Date | null; acceptedAt: Date | null; outboxId: string }>(
  'SELECT id, delivery_status, status, provider, provider_message_id, attempt_count, body, error, delivered_at, accepted_at, outbox_id FROM email_logs WHERE organization_id = $1 AND type = $2 AND to_email = $3 ORDER BY created_at DESC', [org, type, to]))[0]!;
const recipientOf = async (requestId: string): Promise<string> => (await h.db.get<{ id: string }>('SELECT id FROM request_recipients WHERE request_id = $1', [requestId])).id;

describe('immediate transactional email', () => {
  it('sends a document request before the API answers, with a safe, branded message', async () => {
    const { b, org } = await h.owner('Patel & Sons');
    const client = await h.client(b, { contactPerson: '<b>Eve</b> & "Co"' });
    const other = await h.client(b);
    const id = await sendRequest(b, client.id);
    const [call, ...more] = resend.accepted(client.email);
    expect(more).toHaveLength(0);
    expect(resend.accepted(other.email)).toHaveLength(0);
    expect(call!.payload.subject).toBe('Document Request – November 2026');
    expect(call!.payload.replyTo).toBe('support@example.com');
    expect(call!.payload.html).toContain('Upload Documents Securely');
    expect(call!.payload.html).toContain('Due date');
    expect(call!.payload.html).toContain('For your security, this link expires on');
    expect(call!.payload.html).toContain('Powered by DocChase');
    expect(call!.payload.html).not.toContain('<b>Eve</b>');
    expect(call!.payload.html).toContain('&#60;b&#62;Eve&#60;/b&#62;');
    expect(call!.payload.text).toContain('• Bank statements');
    const link = linkIn(call!.payload.text);
    expect(link.startsWith(`${h.app.get(AppConfig).env.WEB_URL}/portal/request/`)).toBe(true);
    const log = await logOf(org, 'document_request', client.email);
    expect(log).toMatchObject({ deliveryStatus: 'accepted', status: 'sent', provider: 'resend', attemptCount: 1, providerMessageId: call!.reply.data!.id });
    expect(call!.key).toBe(`docchase-email/${log.outboxId}`);
    expect(log.body).toContain('[secure link]');
    expect(log.body).not.toContain(tokenFrom(link));
    expect((await h.db.get<{ status: string }>('SELECT status FROM notification_outbox WHERE id = $1', [log.outboxId])).status).toBe('sent');
    const portal = await h.browser().openPortal(link);
    expect((await portal.get('/portal/request').expect(200)).body.request.id).toBe(id);
  });

  it('retries a transient failure with the same idempotency key and the same link, and never sends twice', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    resend.failures.push(failure('internal_server_error', 500));
    await sendRequest(b, client.id);
    const failed = await logOf(org, 'document_request', client.email);
    expect(failed).toMatchObject({ deliveryStatus: 'pending', status: 'failed', attemptCount: 1 });
    expect(failed.error).toMatch(/internal_server_error/);
    expect(await h.app.get(DeliveryService).deliver(failed.outboxId)).toBe('sent');
    const attempts = resend.calls.filter((c) => c.key === `docchase-email/${failed.outboxId}`);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.payload.html).toBe(attempts[0]!.payload.html);
    expect(await logOf(org, 'document_request', client.email)).toMatchObject({ deliveryStatus: 'accepted', attemptCount: 2 });
    // Two deliveries of one message at the same moment: one sends, the other finds nothing to do.
    const id2 = await sendRequest(b, client.id, { send: false });
    await b.post(`/requests/${id2}/send`).expect((res) => { if (res.status >= 300) throw new Error(`send ${res.status}`); });
    const outbox = (await h.db.get<{ id: string }>(`SELECT id FROM notification_outbox WHERE organization_id = $1 AND payload->>'requestId' = $2`, [org, id2])).id;
    const before = resend.calls.length;
    expect((await Promise.all([h.app.get(DeliveryService).deliver(outbox), h.app.get(DeliveryService).deliver(outbox)])).filter((o) => o === 'sent').length).toBeLessThanOrEqual(1);
    expect(resend.calls.length - before).toBeLessThanOrEqual(1);
    expect(await h.app.get(DeliveryService).deliver(outbox)).toBe('ignored');
  });

  it('stops at a permanent failure, revokes its link, and lets authorized staff send it again', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const other = await h.owner();
    resend.failures.push(failure('validation_error', 422));
    await sendRequest(b, client.id);
    const log = await logOf(org, 'document_request', client.email);
    expect(log).toMatchObject({ deliveryStatus: 'failed', attemptCount: 1 });
    expect((await h.db.get<{ n: number }>('SELECT count(*)::int AS n FROM portal_access_tokens WHERE organization_id = $1 AND revoked_at IS NULL', [org])).n).toBe(0);
    expect((await b.get('/notifications')).body.data.map((n: { type: string }) => n.type)).toContain('email_failed');
    const history = (await b.get('/email-logs?deliveryStatus=failed')).body.data;
    expect(history[0]).toMatchObject({ id: log.id, deliveryStatus: 'failed', canRetry: true, provider: 'resend' });
    expect(history[0].error).toMatch(/validation_error/);
    await other.b.post(`/email-logs/${log.id}/retry`).expect(404);
    await b.post(`/email-logs/${log.id}/retry`).expect(202);
    const calls = resend.accepted(client.email);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.key).not.toBe(`docchase-email/${log.outboxId}`);
    expect((await b.post(`/email-logs/${log.id}/retry`).expect(429)).body.error.code).toBe('RETRY_TOO_SOON');
    expect((await b.get('/email-logs?deliveryStatus=accepted')).body.data.map((e: { toEmail: string }) => e.toEmail)).toContain(client.email);
  });

  it('handles registration, password reset, password change and invitations', async () => {
    const email = `${unique('reset')}@test.example`.toLowerCase();
    const b = h.browser();
    await b.post('/auth/register', { fullName: 'Rita Reset', email, password: PASSWORD, organizationName: 'Reset Firm' }).expect(204);
    await b.refresh();
    const verify = resend.accepted(email).find((c) => /Verify/.test(c.payload.subject))!;
    await b.post('/auth/verify-email', { token: tokenFrom(linkIn(verify.payload.text)) }).expect(204);
    await b.post('/auth/verify-email', { token: tokenFrom(linkIn(verify.payload.text)) }).expect(204);
    expect(resend.accepted(email).filter((c) => c.payload.subject === 'Welcome to DocChase')).toHaveLength(1);

    // The answer is the same for unknown addresses, and they get nothing.
    const unknown = `${unique('nobody')}@test.example`.toLowerCase();
    await h.browser().post('/auth/forgot-password', { email: unknown }).expect(202);
    await h.browser().post('/auth/forgot-password', { email }).expect(202);
    expect(resend.accepted(unknown)).toHaveLength(0);
    const reset = resend.accepted(email).find((c) => /Reset your/.test(c.payload.subject))!;
    expect(reset.payload.text).toMatch(/expires on .+\(UTC\)/);
    await h.browser().post('/auth/reset-password', { token: tokenFrom(linkIn(reset.payload.text)), password: 'Another-pass-2026' }).expect(204);
    expect(resend.accepted(email).filter((c) => /password was changed/.test(c.payload.subject))).toHaveLength(1);
    const log = (await h.db.get<{ body: string }>(`SELECT body FROM email_logs WHERE type = 'password_reset' AND to_email = $1`, [email])).body;
    expect(log).not.toContain(tokenFrom(linkIn(reset.payload.text)));

    const { b: owner, org, email: ownerEmail } = await h.owner();
    const invitee = `${unique('member')}@test.example`.toLowerCase();
    await owner.post('/team/invitations', { email: invitee, fullName: 'Ivy Invitee', role: 'accountant' }).expect(201);
    const invite = resend.accepted(invitee)[0]!;
    expect(invite.payload.subject).toMatch(/^Join .* on DocChase$/);
    await h.browser().post('/auth/invitations/accept', { token: tokenFrom(linkIn(invite.payload.text)), password: PASSWORD }).expect(204);
    expect(resend.accepted(ownerEmail).filter((c) => c.payload.subject.startsWith('Ivy Invitee joined'))).toHaveLength(1);
    expect(await logOf(org, 'invitation_accepted', ownerEmail)).toMatchObject({ deliveryStatus: 'accepted' });
  });

  it('sends manual reminders at once, limits them, and never for completed or cancelled requests', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const id = await sendRequest(b, client.id);
    await b.post(`/reminders/${id}/send`).expect(202);
    expect(resend.accepted(client.email).filter((c) => /Pending documents/.test(c.payload.subject))).toHaveLength(1);
    expect((await b.post(`/reminders/${id}/send`).expect(409)).body.error.code).toBe('DUPLICATE_REMINDER');
    await h.db.exec(`UPDATE scheduled_reminders SET created_at = now() - interval '2 minutes' WHERE request_id = $1`, [id]);
    await h.db.exec(`INSERT INTO scheduled_reminders (organization_id, request_id, kind, due_date, scheduled_for, status, processed_at, created_at) SELECT $1, $2, 'manual', now()::date, now(), 'sent', now(), now() - interval '2 minutes' FROM generate_series(1, 4)`, [org, id]);
    expect((await b.post(`/reminders/${id}/send`).expect(429)).body.error.code).toBe('TOO_MANY_REMINDERS');
    await b.post(`/requests/${id}/cancel`, { reason: 'Not needed' }).expect(204);
    expect((await b.post(`/reminders/${id}/send`).expect(409)).body.error.code).toBeDefined();
    expect(resend.accepted(client.email).map((c) => c.payload.subject)).toContain('No longer needed: November books');
    const done = await sendRequest(b, client.id);
    await h.db.exec(`UPDATE document_requests SET status = 'completed', completed_at = now() WHERE id = $1`, [done]);
    await b.post(`/reminders/${done}/send`).expect(409);
  });

  it('notifies the responsible staff once per client submission', async () => {
    const { b, org, email: ownerEmail } = await h.owner(); const client = await h.client(b);
    const id = await sendRequest(b, client.id);
    const portal = await h.browser().openPortal(linkIn(resend.accepted(client.email)[0]!.payload.text));
    const [first] = (await portal.get('/portal/request')).body.sections[0].items as { id: string }[];
    await portal.upload(`/portal/items/${first!.id}/upload`, 'a.csv', Buffer.from('a,b\n1,2')).expect(201);
    await portal.post('/portal/submit').expect((res) => { if (res.status >= 300) throw new Error(`submit ${res.status}`); });
    const staff = resend.accepted(ownerEmail).filter((c) => /submitted documents/.test(c.payload.subject));
    expect(staff).toHaveLength(1);
    expect(staff[0]!.payload.text).toContain(`/requests/${id}`);
    expect(staff[0]!.payload.text).not.toMatch(/portal\/request\//);
    expect(await logOf(org, 'client_submission', ownerEmail)).toMatchObject({ deliveryStatus: 'accepted' });
  });

  it('skips suppressed addresses and limits link resends', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const id = await sendRequest(b, client.id);
    const recipientId = await recipientOf(id);
    expect((await b.post(`/requests/${id}/links/email`, { recipientId }).expect(429)).body.error.code).toBe('RESEND_TOO_SOON');
    await h.db.exec(`UPDATE notification_outbox SET created_at = now() - interval '5 minutes' WHERE organization_id = $1`, [org]);
    await h.db.exec(`INSERT INTO email_suppressions (email, reason) VALUES (lower($1), 'bounced')`, [client.email]);
    const before = resend.accepted(client.email).length;
    await b.post(`/requests/${id}/links/email`, { recipientId }).expect(202);
    expect(resend.accepted(client.email)).toHaveLength(before);
    const log = await logOf(org, 'document_request', client.email);
    expect(log).toMatchObject({ deliveryStatus: 'suppressed', status: 'failed' });
    expect((await b.post(`/email-logs/${log.id}/retry`).expect(409)).body.error.code).toBe('NOT_RETRYABLE');
  });
});

describe('Resend webhooks', () => {
  const sign = (id: string, timestamp: number, body: string, secret = WEBHOOK_SECRET): string =>
    `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
  const post = (event: object, opts: { id?: string; timestamp?: number; secret?: string; server?: Harness } = {}) => {
    const body = JSON.stringify(event); const id = opts.id ?? `msg_${randomUUID()}`; const ts = opts.timestamp ?? Math.floor(Date.now() / 1000);
    return request((opts.server ?? h).server).post('/api/v1/webhooks/resend').set('Content-Type', 'application/json').set('svix-id', id).set('svix-timestamp', String(ts)).set('svix-signature', sign(id, ts, body, opts.secret)).send(body);
  };
  const event = (type: string, emailId: string, data: object = {}, at = new Date()) => ({ type, created_at: at.toISOString(), data: { email_id: emailId, to: ['x@example.com'], subject: 's', created_at: at.toISOString(), ...data } });
  const sent = async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const id = await sendRequest(b, client.id);
    const log = await logOf(org, 'document_request', client.email);
    return { b, org, client, id, log, messageId: log.providerMessageId! };
  };

  it('accepts only correctly signed, fresh requests', async () => {
    const body = JSON.stringify(event('email.delivered', 're_x'));
    await request(h.server).post('/api/v1/webhooks/resend').set('Content-Type', 'application/json').send(body).expect(400);
    await post(event('email.delivered', 're_x'), { secret: `whsec_${Buffer.from('another-secret-another-secret!!').toString('base64')}` }).expect(401);
    await post(event('email.delivered', 're_x'), { timestamp: Math.floor(Date.now() / 1000) - 3600 }).expect(401);
    const id = `msg_${randomUUID()}`; const ts = Math.floor(Date.now() / 1000);
    await request(h.server).post('/api/v1/webhooks/resend').set('Content-Type', 'application/json').set('svix-id', id).set('svix-timestamp', String(ts)).set('svix-signature', sign(id, ts, body)).send(body.replace('re_x', 're_y')).expect(401);
    await post(event('email.delivered', 're_x'), { server: off }).expect(404);
  });

  it('records delivery once, in any order, and only after acceptance', async () => {
    const { log, messageId } = await sent();
    expect(log.deliveredAt).toBeNull();
    const id = `msg_${randomUUID()}`;
    expect((await post(event('email.delivered', messageId), { id }).expect(200)).body.result).toBe('applied');
    expect((await post(event('email.delivered', messageId), { id }).expect(200)).body.result).toBe('duplicate');
    await post(event('email.sent', messageId, {}, new Date(Date.now() - 60_000))).expect(200);
    const after = (await h.db.get<{ deliveryStatus: string; deliveredAt: Date | null; acceptedAt: Date | null }>('SELECT delivery_status, delivered_at, accepted_at FROM email_logs WHERE id = $1', [log.id]));
    expect(after.deliveryStatus).toBe('delivered');
    expect(after.deliveredAt).not.toBeNull();
    expect(after.acceptedAt).not.toBeNull();
    await post(event('email.opened', messageId)).expect(200);
    expect((await h.db.get<{ deliveryStatus: string }>('SELECT delivery_status FROM email_logs WHERE id = $1', [log.id])).deliveryStatus).toBe('delivered');
  });

  it('keeps events that arrive before the send is recorded, and applies them later', async () => {
    const { log } = await sent();
    const future = `re_${randomUUID()}`;
    expect((await post(event('email.delivered', future)).expect(200)).body.result).toBe('waiting');
    await h.db.exec('UPDATE email_logs SET provider_message_id = $2 WHERE id = $1', [log.id, future]);
    expect(await h.app.get(EmailEventsService).applyWaiting()).toBeGreaterThanOrEqual(1);
    expect((await h.db.get<{ deliveryStatus: string }>('SELECT delivery_status FROM email_logs WHERE id = $1', [log.id])).deliveryStatus).toBe('delivered');
  });

  it('suppresses permanently bounced and complaining addresses, but not temporary bounces', async () => {
    const soft = await sent();
    await post(event('email.bounced', soft.messageId, { bounce: { type: 'Transient', subType: 'MailboxFull', message: 'Mailbox full' } })).expect(200);
    expect((await h.db.get<{ deliveryStatus: string }>('SELECT delivery_status FROM email_logs WHERE id = $1', [soft.log.id])).deliveryStatus).toBe('delayed');
    expect(await h.db.one('SELECT 1 AS x FROM email_suppressions WHERE email = lower($1)', [soft.client.email])).toBeNull();

    const hard = await sent();
    await post(event('email.bounced', hard.messageId, { bounce: { type: 'Permanent', subType: 'General', message: '550 5.1.1 user unknown' } })).expect(200);
    const row = await h.db.get<{ deliveryStatus: string; status: string; error: string }>('SELECT delivery_status, status, error FROM email_logs WHERE id = $1', [hard.log.id]);
    expect(row).toMatchObject({ deliveryStatus: 'bounced', status: 'failed' });
    expect(row.error).toMatch(/user unknown/);
    expect(await h.db.one('SELECT 1 AS x FROM email_suppressions WHERE email = lower($1)', [hard.client.email])).not.toBeNull();
    expect((await hard.b.get('/notifications')).body.data.map((n: { title: string }) => n.title)).toContain('An email bounced');
    const before = resend.accepted(hard.client.email).length;
    await h.db.exec(`UPDATE notification_outbox SET created_at = now() - interval '5 minutes' WHERE organization_id = $1`, [hard.org]);
    await hard.b.post(`/requests/${hard.id}/links/email`, { recipientId: await recipientOf(hard.id) }).expect(202);
    expect(resend.accepted(hard.client.email)).toHaveLength(before);

    const spam = await sent();
    await post(event('email.complained', spam.messageId)).expect(200);
    expect((await h.db.get<{ reason: string }>('SELECT reason FROM email_suppressions WHERE email = lower($1)', [spam.client.email])).reason).toBe('complained');
  });
});

describe('without a provider or a scheduler', () => {
  it('records emails as not sent while delivery is disabled', async () => {
    const { b, org } = await off.owner(); const client = await off.client(b);
    await b.post('/requests', { clientId: client.id, title: 'T', dueDate: isoIn(5), sections: [{ name: 'S', items: [{ name: 'A' }] }], send: true }).expect(201);
    const log = await off.db.get<{ deliveryStatus: string; error: string }>(`SELECT delivery_status, error FROM email_logs WHERE organization_id = $1 AND type = 'document_request'`, [org]);
    expect(log).toMatchObject({ deliveryStatus: 'cancelled' });
    expect(log.error).toMatch(/turned off/);
    expect((await off.db.get<{ status: string }>(`SELECT status FROM notification_outbox WHERE organization_id = $1 AND type = 'document_request'`, [org])).status).toBe('skipped');
  });
  it('runs scheduled work only for a caller with the scheduler secret, and only when automation is on', async () => {
    await request(off.server).post('/api/v1/internal/scheduler/tick').set('Authorization', `Bearer ${CRON_SECRET}`).expect(404);
    await request(h.server).post('/api/v1/internal/scheduler/tick').expect(401);
    await request(h.server).post('/api/v1/internal/scheduler/tick').set('Authorization', 'Bearer wrong').expect(401);
    // The old route still reaches the automation runner: closed while automation is off, but a dry run is allowed.
    expect((await request(h.server).post('/api/v1/internal/scheduler/tick').set('Authorization', `Bearer ${CRON_SECRET}`).expect(503)).body.error.code).toBe('AUTOMATION_DISABLED');
    const res = await request(h.server).post('/api/v1/internal/scheduler/tick').set('Authorization', `Bearer ${CRON_SECRET}`).send({ dryRun: true }).expect(200);
    expect(res.body).toMatchObject({ status: 'dry_run', runId: null });
    expect(res.body).toHaveProperty('reminders');
  });
});
