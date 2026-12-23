import { addDays, monthStart } from '@docchase/shared';
import request from 'supertest';
import { AutomationService } from '../../src/jobs/automation.service';
import { DeliveryService } from '../../src/mail/delivery.service';
import { EmailDeliveryError } from '../../src/mail/email-provider';
import { RecurringService } from '../../src/modules/recurring-requests/recurring.service';
import { Harness, isoIn, items, pdf, type Browser } from '../harness';

/**
 * Scheduled automation end to end, with fixed clocks: the runner is called with an explicit `now`, scoped to the
 * organization under test (other test files share the database). Emails go to the harness's stand-in mailer.
 */
const SECRET = 'scheduler-secret-for-integration-tests-0123';
let h: Harness; let off: Harness;
beforeAll(async () => {
  h = await Harness.start({ env: { AUTOMATION_ENABLED: true, AUTOMATION_SCHEDULER_SECRET: SECRET, EMAIL_DELIVERY: 'immediate', AUTOMATION_BATCH_SIZE: 50 } });
  off = await Harness.start({ env: { AUTOMATION_ENABLED: false, AUTOMATION_SCHEDULER_SECRET: SECRET } });
});
afterAll(async () => { await h.stop(); await off.stop(); });

const today = isoIn(0);
const nextFirst = monthStart(addDays(monthStart(today), 32));
const prevMonthOf = (first: string): [string, string] => [monthStart(addDays(first, -1)), addDays(first, -1)];
const run = (org: string, now: Date, dryRun = false) => h.app.get(AutomationService).run({ trigger: 'script', organizationId: org, now, dryRun });
const at = (date: string, time = '10:00') => new Date(`${date}T${time}:00Z`);
const template = async (b: Browser): Promise<string> => (await b.get('/request-templates?search=Monthly')).body.data[0].id;
const schedule = async (b: Browser, clientIds: string[], extra: object = {}): Promise<string> =>
  (await b.post('/recurring-requests', { name: 'Monthly books', templateId: await template(b), clientIds, frequency: 'monthly', generationDay: 1, periodRule: 'previous', dueRule: 'day_of_month', dueValue: 7, startDate: today, timezone: 'UTC', ...extra }).expect(201)).body.id;
const requestsOf = (org: string) => h.db.many<{ id: string; title: string; periodStart: string; periodEnd: string; dueDate: string; clientId: string }>('SELECT id, title, accounting_period_start AS period_start, accounting_period_end AS period_end, due_date, client_id FROM document_requests WHERE organization_id = $1 ORDER BY created_at', [org]);
const runsOf = (id: string) => h.db.many<{ status: string; periodKey: string; error: string | null }>('SELECT status, period_key, error FROM recurrence_runs WHERE recurring_request_id = $1 ORDER BY scheduled_for', [id]);
const sendRequest = async (b: Browser, clientId: string, due: string, extra: object = {}): Promise<string> =>
  (await b.post('/requests', { clientId, title: 'Books', dueDate: due, periodStart: '2026-12-01', periodEnd: '2026-12-31', sections: [{ name: 'S', items: items(2) }], send: true, ...extra }).expect(201)).body.id;
const reminderRows = (id: string) => h.db.many<{ offsetDays: number; status: string; note: string | null; scheduledFor: Date }>(`SELECT offset_days, status, note, scheduled_for FROM scheduled_reminders WHERE request_id = $1 AND audience = 'client' AND kind = 'auto' ORDER BY scheduled_for`, [id]);
const mails = (email: string, subject: RegExp) => h.mailTo(email, subject);

describe('recurring document requests', () => {
  it('generates the previous month on the 1st at 9:00 in the organization timezone, once', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    await b.patch('/settings', { timezone: 'Asia/Calcutta', reminderHour: 9 }).expect(200);
    const id = await schedule(b, [c.id], { timezone: 'Asia/Calcutta' });
    // 08:30 in Kolkata: not yet.
    expect((await run(org, at(nextFirst, '03:00'))).recurring.created).toBe(0);
    const summary = await run(org, at(nextFirst, '04:00'));
    expect(summary).toMatchObject({ status: 'succeeded', recurring: { created: 1, failed: 0, missed: 0 } });
    const [req] = await requestsOf(org);
    const [start, end] = prevMonthOf(nextFirst);
    expect(req).toMatchObject({ periodStart: start, periodEnd: end, dueDate: addDays(nextFirst, 6) });
    expect(mails(c.email, /Document Request/)).toHaveLength(1);
    // Repeated and concurrent runs find nothing more to do.
    await Promise.all([run(org, at(nextFirst, '05:00')), run(org, at(nextFirst, '05:00')), h.app.get(RecurringService).runDue(at(nextFirst, '05:00'), { organizationId: org, limit: 10 })]);
    expect(await requestsOf(org)).toHaveLength(1);
    expect(mails(c.email, /Document Request/)).toHaveLength(1);
    expect((await h.db.get<{ next: string }>('SELECT next_run_on::text AS next FROM recurring_requests WHERE id = $1', [id])).next).toBe(monthStart(addDays(nextFirst, 32)));
  });

  it('after downtime sends only the latest period and records older ones as missed', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    const id = await schedule(b, [c.id], { startDate: addDays(today, -200) });
    const prev = (first: string): string => monthStart(addDays(first, -1));
    const old = prev(prev(prev(nextFirst)));
    await h.db.exec('UPDATE recurring_requests SET next_run_on = $2 WHERE id = $1', [id, old]);
    expect((await run(org, at(nextFirst))).recurring).toMatchObject({ created: 1, missed: 3 });
    const runs = await runsOf(id);
    expect(runs.map((r) => r.status)).toEqual(['missed', 'missed', 'missed', 'succeeded']);
    expect(runs[0]!.error).toMatch(/later period was already due/);
    expect(mails(c.email, /Document Request/)).toHaveLength(1);
    expect((await b.get('/notifications')).body.data.map((n: { title: string }) => n.title)).toContain('Monthly books: 3 periods not generated');
    // A missed period can still be created deliberately.
    const missed = (await b.get(`/recurring-requests/${id}/runs`)).body.find((r: { status: string }) => r.status === 'missed');
    expect((await b.post(`/recurring-requests/${id}/runs/${missed.id}/retry`).expect(200)).body.outcome).toBe('created');
  });

  it('never generates a period that fell due more than a week ago', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    const id = await schedule(b, [c.id]);
    expect((await run(org, at(addDays(nextFirst, 10)))).recurring).toMatchObject({ created: 0, missed: 1 });
    expect(await requestsOf(org)).toHaveLength(0);
    expect((await runsOf(id))[0]).toMatchObject({ status: 'missed', error: expect.stringMatching(/^Missed/) });
  });

  it('skips paused schedules, archived clients, organizations with automation off, and survives a timezone change', async () => {
    const { b, org } = await h.owner(); const c1 = await h.client(b); const c2 = await h.client(b);
    const paused = await schedule(b, [c1.id]);
    await b.post(`/recurring-requests/${paused}/pause`).expect(204);
    expect((await run(org, at(nextFirst))).recurring.created).toBe(0);
    await b.post(`/recurring-requests/${paused}/stop`).expect(204);
    const id = await schedule(b, [c1.id, c2.id]);
    await h.db.exec(`UPDATE clients SET status = 'archived', archived_at = now() WHERE id = $1`, [c2.id]);
    await b.patch('/settings', { automationEnabled: false }).expect(200);
    expect((await run(org, at(nextFirst))).recurring.due).toBe(0);
    await b.patch('/settings', { automationEnabled: true }).expect(200);
    expect((await run(org, at(nextFirst))).recurring.created).toBe(1);
    expect((await requestsOf(org)).map((r) => r.clientId)).toEqual([c1.id]);
    // Changing the timezone and replaying the same day cannot create the same period twice.
    await h.db.exec(`UPDATE recurring_requests SET timezone = 'America/New_York', next_run_on = $2 WHERE id = $1`, [id, nextFirst]);
    expect((await run(org, at(nextFirst, '20:00'))).recurring.created).toBe(0);
    expect(await requestsOf(org)).toHaveLength(1);
  });

  it('records a failure for an archived template without stopping other schedules', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    const broken = await schedule(b, [c.id]);
    const fine = await schedule(b, [c.id], { name: 'Other', periodRule: 'current' });
    await h.db.exec(`UPDATE request_templates SET archived_at = now() WHERE id = (SELECT template_id FROM recurring_requests WHERE id = $1)`, [broken]);
    const summary = await run(org, at(nextFirst));
    expect(summary.recurring).toMatchObject({ created: 0, failed: 2 });
    expect((await runsOf(broken))[0]!.status).toBe('failed');
    expect((await runsOf(fine))[0]!.status).toBe('failed');
    await h.db.exec(`UPDATE request_templates SET archived_at = NULL WHERE id = (SELECT template_id FROM recurring_requests WHERE id = $1)`, [broken]);
  });
});

describe('automatic reminders', () => {
  it('sends upcoming and overdue reminders for missing documents only, once each', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    const due = isoIn(10);
    const id = await sendRequest(b, c.id, due);
    expect((await reminderRows(id)).map((r) => r.offsetDays)).toEqual([-3, -1, 0, 2, 5, 10]);
    const first = await run(org, at(addDays(due, -3)));
    expect(first.reminders).toMatchObject({ queued: 1, skipped: 0 });
    const [upcoming] = mails(c.email, /Pending documents/);
    expect(upcoming!.content.body).toContain('Document 1');
    await run(org, at(addDays(due, -3), '11:00'));
    expect(mails(c.email, /Pending documents/)).toHaveLength(1);
    // One document is in: the overdue reminder lists only what is still missing.
    const item = (await b.get(`/requests/${id}`)).body.sections[0].items[0];
    await b.upload(`/documents/requests/${id}/items/${item.id}`, 'a.pdf', await pdf('one')).expect(201);
    await run(org, at(addDays(due, 2)));
    const [overdue] = mails(c.email, /Overdue/);
    expect(overdue!.content.body).toContain('Document 2');
    expect(overdue!.content.body).not.toContain('Document 1');
    const rows = await reminderRows(id);
    expect(rows.filter((r) => r.status === 'sent').map((r) => r.offsetDays)).toEqual([-3, 2]);
    expect(rows.filter((r) => r.status === 'skipped').map((r) => r.note)).toEqual(['Replaced by a more recent reminder', 'Replaced by a more recent reminder']);
  });

  it('does not chase documents waiting for review, and chases a rejected one', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    const due = isoIn(10);
    const id = await sendRequest(b, c.id, due);
    const list = (await b.get(`/requests/${id}`)).body.sections[0].items as { id: string }[];
    const docs: string[] = [];
    for (const [i, it] of list.entries()) docs.push((await b.upload(`/documents/requests/${id}/items/${it.id}`, `d${i}.pdf`, await pdf(`doc ${i}`)).expect(201)).body.id);
    await run(org, at(addDays(due, -3)));
    expect((await reminderRows(id))[0]).toMatchObject({ status: 'skipped', note: 'Nothing is missing' });
    await b.post(`/reviews/${docs[1]}/reject`, { reason: 'blurry' }).expect(200);
    await run(org, at(addDays(due, -1)));
    const [mail] = mails(c.email, /Pending documents/);
    expect(mail!.content.body).toContain('Document 2');
    expect(mail!.content.body).not.toContain('Document 1');
  });

  it('skips cancelled requests, archived clients, stale reminders and respects quiet hours', async () => {
    const { b, org } = await h.owner(); const c1 = await h.client(b); const c2 = await h.client(b); const c3 = await h.client(b);
    const due = isoIn(10);
    const cancelled = await sendRequest(b, c1.id, due);
    await b.post(`/requests/${cancelled}/cancel`, { reason: 'x' }).expect(204);
    expect((await reminderRows(cancelled)).filter((r) => r.status === 'scheduled')).toHaveLength(0);
    const archived = await sendRequest(b, c2.id, due);
    await h.db.exec(`UPDATE clients SET status = 'archived', archived_at = now() WHERE id = $1`, [c2.id]);
    const quiet = await sendRequest(b, c3.id, due);
    await b.patch('/settings', { quietHoursStart: 8, quietHoursEnd: 12 }).expect(200);
    const during = await run(org, at(addDays(due, -3)));
    expect(during.reminders.due).toBe(0);
    expect((await reminderRows(quiet))[0]!.status).toBe('scheduled');
    const after = await run(org, at(addDays(due, -3), '13:00'));
    expect(after.reminders.reasons).toMatchObject({ 'Client is archived': 1 });
    expect((await reminderRows(archived))[0]).toMatchObject({ status: 'skipped', note: 'Client is archived' });
    expect(mails(c3.email, /Pending documents/)).toHaveLength(1);
    // Two days of downtime: the -1 reminder is now too old to send.
    await b.patch('/settings', { quietHoursStart: null, quietHoursEnd: null }).expect(200);
    await h.db.exec(`UPDATE scheduled_reminders SET status = 'cancelled' WHERE request_id = $1 AND offset_days <> -1`, [quiet]);
    await run(org, at(addDays(due, 1), '12:00'));
    expect((await reminderRows(quiet)).find((r) => r.offsetDays === -1)).toMatchObject({ status: 'skipped', note: expect.stringMatching(/^Missed/) });
    expect(mails(c3.email, /Pending documents/)).toHaveLength(1);
  });

  it('retries temporary email failures, stops on permanent ones, and skips suppressed addresses', async () => {
    const { b, org } = await h.owner(); const c1 = await h.client(b); const c2 = await h.client(b); const c3 = await h.client(b);
    const due = isoIn(10);
    const [r1, r2, r3] = [await sendRequest(b, c1.id, due), await sendRequest(b, c2.id, due), await sendRequest(b, c3.id, due)];
    await h.db.exec(`UPDATE scheduled_reminders SET status = 'cancelled' WHERE request_id = ANY($1::uuid[]) AND offset_days <> -3`, [[r1, r2, r3]]);
    await h.db.exec(`INSERT INTO email_suppressions (email, reason) VALUES (lower($1), 'bounced')`, [c3.email]);
    h.failMail = true;
    h.failWith = undefined;
    await run(org, at(addDays(due, -3)));
    h.failMail = false;
    const outbox = () => h.db.many<{ status: string; attempts: number; recipient: string }>(`SELECT o.status, o.attempts, o.payload->>'requestId' AS recipient FROM notification_outbox o WHERE o.organization_id = $1 AND o.type = 'upcoming_deadline' ORDER BY o.created_at`, [org]);
    expect((await outbox()).filter((o) => o.status === 'pending')).toHaveLength(2);
    expect((await reminderRows(r3))[0]).toMatchObject({ status: 'skipped', note: expect.stringMatching(/bounced or reported/) });
    // The next run retries once the backoff has passed.
    await h.db.exec(`UPDATE notification_outbox SET next_attempt_at = now() WHERE organization_id = $1 AND status = 'pending'`, [org]);
    h.failMail = true; h.failWith = new EmailDeliveryError('permanent', 'validation_error', 'Resend rejected the email: validation_error');
    await h.db.exec(`UPDATE notification_outbox SET next_attempt_at = now() + interval '1 hour' WHERE organization_id = $1 AND status = 'pending' AND payload->>'requestId' = $2`, [org, r2]);
    await run(org, new Date());
    h.failMail = false; h.failWith = undefined;
    expect((await reminderRows(r1))[0]!.status).toBe('failed');
    await h.db.exec(`UPDATE notification_outbox SET next_attempt_at = now() WHERE organization_id = $1 AND status = 'pending'`, [org]);
    await run(org, new Date());
    expect((await reminderRows(r2))[0]!.status).toBe('sent');
    expect(mails(c2.email, /Pending documents/)).toHaveLength(1);
    expect(mails(c3.email, /Pending documents/)).toHaveLength(0);
  });

  it('repeats overdue reminders at the configured interval, within the maximum', async () => {
    const { b } = await h.owner(); const c = await h.client(b);
    await b.patch('/settings', { overdueRepeatDays: 7, maxReminders: 8 }).expect(200);
    const id = await sendRequest(b, c.id, isoIn(10), { reminderOffsets: [-3, 0, 3], maxReminders: 5 });
    expect((await reminderRows(id)).map((r) => r.offsetDays)).toEqual([-3, 0, 3, 10, 17]);
  });
});

describe('the scheduler endpoint', () => {
  const call = (server: Harness, auth?: string, body: object = {}) => {
    const t = request(server.server).post('/api/v1/internal/automation/run');
    if (auth) t.set('Authorization', auth);
    return t.send(body);
  };
  it('requires the secret in the Authorization header and fails closed', async () => {
    await call(h).expect(401);
    await call(h, 'Bearer wrong').expect(401);
    await call(h, SECRET).expect(401);
    await request(h.server).post(`/api/v1/internal/automation/run?secret=${SECRET}`).expect(401);
    expect((await call(off, `Bearer ${SECRET}`).expect(503)).body.error.code).toBe('AUTOMATION_DISABLED');
    expect((await call(off, `Bearer ${SECRET}`, { dryRun: true }).expect(200)).body.status).toBe('dry_run');
  });
  it('runs once at a time, records the run and recovers from an abandoned lease', async () => {
    const lease = (until: string) => h.db.exec(`INSERT INTO automation_leases (name, holder, lease_until) VALUES ('automation', gen_random_uuid(), now() + $1::interval) ON CONFLICT (name) DO UPDATE SET lease_until = EXCLUDED.lease_until, holder = EXCLUDED.holder`, [until]);
    // Another run holds the lease: this call does nothing.
    await lease('5 minutes');
    expect((await call(h, `Bearer ${SECRET}`).expect(200)).body).toMatchObject({ status: 'skipped', reason: 'Another automation run is in progress', runId: null });
    // That run crashed: once its lease expires, the next call takes over and closes the abandoned run.
    await lease('-1 minute');
    const crashed = (await h.db.get<{ id: string }>(`INSERT INTO automation_runs (trigger, started_at) VALUES ('scheduler', now() - interval '1 hour') RETURNING id`)).id;
    const done = (await call(h, `Bearer ${SECRET}`).expect(200)).body;
    expect(done).toMatchObject({ trigger: 'scheduler', runId: expect.any(String) });
    expect(JSON.stringify(done)).not.toMatch(/@|portal\/request|Bearer/);
    expect((await h.db.get<{ status: string }>('SELECT status FROM automation_runs WHERE id = $1', [done.runId])).status).toMatch(/succeeded|partial/);
    expect((await h.db.get<{ status: string; error: string }>('SELECT status, error FROM automation_runs WHERE id = $1', [crashed]))).toMatchObject({ status: 'failed', error: 'Interrupted before it finished' });
  });
});

describe('dry runs, history and recovery', () => {
  it('previews without sending, creating or advancing anything', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    const id = await schedule(b, [c.id]);
    const req = await sendRequest(b, c.id, isoIn(10));
    const snapshot = async () => JSON.stringify({ requests: await requestsOf(org), reminders: await reminderRows(req), schedule: await h.db.get('SELECT next_run_on::text AS n FROM recurring_requests WHERE id = $1', [id]), outbox: await h.db.many('SELECT id, status FROM notification_outbox WHERE organization_id = $1 ORDER BY id', [org]), sent: h.sent.length });
    const before = await snapshot();
    const preview = await run(org, at(nextFirst), true);
    expect(preview.status).toBe('dry_run');
    expect(preview.recurring.items).toEqual([expect.objectContaining({ scheduleId: id, action: 'generate', clients: 1, created: 1 })]);
    expect(preview.reminders.items?.length).toBeGreaterThan(0);
    expect(await snapshot()).toBe(before);
    const api = (await b.get('/automation/preview').expect(200)).body;
    expect(api.status).toBe('dry_run');
  });

  it('shows organization-scoped status and history', async () => {
    const a = await h.owner(); const z = await h.owner(); const c = await a.b.post('/clients', { companyName: 'History Co', contactPerson: 'Hana', email: `hana-${Date.now()}@test.example` }).expect(201);
    const due = isoIn(10);
    const id = await sendRequest(a.b, c.body.id, due);
    await run(a.org, at(addDays(due, -3)));
    const status = (await a.b.get('/automation/status').expect(200)).body;
    expect(status).toMatchObject({ server: { enabled: true, schedulerConfigured: true }, organization: { enabled: true }, active: true });
    const history = (await a.b.get(`/automation/history?type=reminder&requestId=${id}`).expect(200)).body;
    const sent = history.data.find((e: { status: string }) => e.status === 'succeeded');
    expect(sent).toMatchObject({ type: 'reminder', clientName: 'History Co', offsetDays: -3, attempts: 1 });
    expect(sent.emailLogIds).toHaveLength(1);
    expect((await a.b.get('/automation/history?status=pending').expect(200)).body.data.every((e: { status: string }) => e.status === 'pending')).toBe(true);
    expect((await z.b.get(`/automation/history?requestId=${id}`).expect(200)).body.meta.total).toBe(0);
    await a.b.get('/automation/history?status=nope').expect(400);
    await a.b.patch('/settings', { quietHoursStart: 8 }).expect(400);
    await a.b.patch('/settings', { quietHoursStart: 8, quietHoursEnd: 8 }).expect(400);
    const acc = await h.member(a.b, a.org, 'accountant');
    await acc.b.get('/automation/preview').expect(403);
    await acc.b.patch('/settings', { automationEnabled: false }).expect(403);
    expect((await acc.b.get('/automation/history').expect(200)).body.meta.total).toBe(0);
  });

  it('resends an email whose process died mid-delivery, and never one in progress', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    await sendRequest(b, c.id, isoIn(10));
    const before = mails(c.email, /Document Request/).length;
    const outbox = (await h.db.get<{ id: string }>(`INSERT INTO notification_outbox (organization_id, type, dedupe_key, payload, status, attempts, locked_until)
      SELECT $1, 'document_request', 'crash-test:' || gen_random_uuid(), jsonb_build_object('kind', 'request', 'requestId', r.id, 'recipientId', rr.id), 'processing', 1, now() + interval '5 minutes'
      FROM document_requests r JOIN request_recipients rr ON rr.request_id = r.id WHERE r.organization_id = $1 LIMIT 1 RETURNING id`, [org])).id;
    expect(await h.app.get(DeliveryService).deliver(outbox)).toBe('ignored');
    await h.db.exec(`UPDATE notification_outbox SET locked_until = now() - interval '1 second' WHERE id = $1`, [outbox]);
    await h.app.get(DeliveryService).deliverPending(10, org);
    expect((await h.db.get<{ status: string; attempts: number }>('SELECT status, attempts FROM notification_outbox WHERE id = $1', [outbox]))).toEqual({ status: 'sent', attempts: 2 });
    expect(mails(c.email, /Document Request/)).toHaveLength(before + 1);
  });
});
