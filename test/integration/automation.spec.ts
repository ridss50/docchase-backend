import { RecurringService } from '../../src/modules/recurring-requests/recurring.service';
import { RemindersService } from '../../src/modules/reminders/reminders.service';
import { RequestsService } from '../../src/modules/requests/requests.service';
import { addDays, monthStart } from '@docchase/shared';
import { Harness, isoIn, items, type Browser } from '../harness';

let h: Harness;
beforeAll(async () => { h = await Harness.start(); });
afterAll(() => h.stop());
const today = isoIn(0);
const nextFirst = monthStart(addDays(monthStart(today), 32));
const second = monthStart(addDays(nextFirst, 32));
const third = monthStart(addDays(second, 32));
// Recurring requests are generated once the organization's send hour (reminder hour, 9:00 by default) has passed locally.
const SEND = 'T10:00:00Z';
const schedule = async (b: Browser, clientIds: string[], extra: object = {}) => (await b.post('/recurring-requests', { name: 'Books', templateId: (await b.get('/request-templates?search=Monthly')).body.data[0].id, clientIds, frequency: 'monthly', generationDay: 1, dueRule: 'day_of_month', dueValue: 7, startDate: today === monthStart(today) ? addDays(today, 1) : today, timezone: 'UTC', ...extra }).expect(201)).body.id as string;
const send = async (b: Browser, clientId: string, extra: object = {}): Promise<string> => (await b.post('/requests', { clientId, title: 'Books', dueDate: isoIn(5), sections: [{ name: 'S', items: items(2) }], send: true, ...extra }).expect(201)).body.id;
const reminders = (id: string, status: string) => h.db.many<{ offsetDays: number; note: string }>(`SELECT offset_days, note FROM scheduled_reminders WHERE request_id = $1 AND status = $2 AND audience = 'client' ORDER BY scheduled_for`, [id, status]);

describe('recurring requests', () => {
  it('creates independent requests once, even with concurrent workers', async () => {
    const { b, org } = await h.owner(); const c1 = await h.client(b); const c2 = await h.client(b);
    const id = await schedule(b, [c1.id, c2.id]);
    const service = h.app.get(RecurringService); const at = new Date(`${nextFirst}${SEND}`);
    const results = await Promise.all([1, 2, 3, 4].map(() => service.processDue(at, org)));
    expect(results.reduce((n, r) => n + r.created, 0)).toBe(2);
    await service.processDue(at, org);
    const list = (await b.get('/requests')).body;
    expect(list.meta.total).toBe(2);
    expect(list.data[0]).toMatchObject({ status: 'sent', requiredTotal: 10, periodStart: monthStart(addDays(nextFirst, -1)), dueDate: addDays(nextFirst, 6) });
    // Rewinding the schedule simulates a job that runs twice: the unique key still prevents a second request.
    await h.db.exec('UPDATE recurring_requests SET next_run_on = $2 WHERE id = $1', [id, nextFirst]);
    expect(await service.processDue(at, org)).toEqual({ created: 0, failed: 0 });
    expect((await b.get(`/recurring-requests/${id}/runs`)).body).toHaveLength(2);
    await h.deliver(org);
    expect(h.mailTo(c1.email)).toHaveLength(1);
  });
  it('generates only the latest missed period after downtime, previews, pauses, skips and stops', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b); const id = await schedule(b, [c.id]);
    const service = h.app.get(RecurringService);
    expect((await b.get(`/recurring-requests/${id}/preview`)).body).toHaveLength(5);
    await b.post(`/recurring-requests/${id}/skip`).expect(204);
    await b.post(`/recurring-requests/${id}/pause`).expect(204);
    expect((await service.processDue(new Date(`${addDays(nextFirst, 100)}T00:00:00Z`), org)).created).toBe(0);
    await b.post(`/recurring-requests/${id}/resume`).expect(204);
    // Two periods fell due while nothing ran: the current one is generated, the earlier one is recorded as missed.
    expect((await service.processDue(new Date(`${third}${SEND}`), org)).created).toBe(1);
    expect((await b.get(`/recurring-requests/${id}/runs`)).body.map((r: { status: string }) => r.status)).toEqual(['succeeded', 'missed', 'skipped']);
    await b.post(`/recurring-requests/${id}/stop`).expect(204);
    await b.post(`/recurring-requests/${id}/resume`).expect(409);
  });
  it('records a failure and retries it', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b); const id = await schedule(b, [c.id]);
    await h.db.exec('UPDATE client_contacts SET can_access_portal = false WHERE client_id = $1', [c.id]);
    expect(await h.app.get(RecurringService).processDue(new Date(`${nextFirst}${SEND}`), org)).toEqual({ created: 0, failed: 1 });
    expect((await b.get('/requests')).body.meta.total).toBe(0);
    const run = (await b.get(`/recurring-requests/${id}/runs`)).body[0];
    expect(run).toMatchObject({ status: 'failed', error: 'This client has no contact with portal access' });
    await h.db.exec('UPDATE client_contacts SET can_access_portal = true WHERE client_id = $1', [c.id]);
    expect((await b.post(`/recurring-requests/${id}/runs/${run.id}/retry`).expect(200)).body.outcome).toBe('created');
  });
  it('uses the timezone of the schedule', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b); await schedule(b, [c.id], { timezone: 'Asia/Kolkata' });
    const service = h.app.get(RecurringService); const eve = addDays(nextFirst, -1);
    expect((await service.processDue(new Date(`${eve}T18:00:00Z`), org)).created).toBe(0);
    // 08:30 and 09:30 in Kolkata on the 1st: the send hour (9:00) decides, in the schedule's timezone.
    expect((await service.processDue(new Date(`${nextFirst}T03:00:00Z`), org)).created).toBe(0);
    expect((await service.processDue(new Date(`${nextFirst}T04:00:00Z`), org)).created).toBe(1);
  });
});

describe('reminders', () => {
  it('follows deadline changes and stops on cancellation', async () => {
    const { b } = await h.owner(); const c = await h.client(b); const id = await send(b, c.id);
    expect((await reminders(id, 'scheduled')).map((r) => r.offsetDays)).toEqual([-3, -1, 0, 2, 5, 10]);
    await b.post(`/requests/${id}/extend`, { dueDate: isoIn(20) }).expect(204);
    const [first] = await h.db.many<{ d: string }>(`SELECT scheduled_for::date AS d FROM scheduled_reminders WHERE request_id = $1 AND status = 'scheduled' ORDER BY scheduled_for`, [id]);
    expect(first!.d).toBe(isoIn(17));
    await b.post(`/requests/${id}/cancel`).expect(204);
    expect(await reminders(id, 'scheduled')).toHaveLength(0);
  });
  it('sends one reminder after downtime, respects pause and the limit', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b); const id = await send(b, c.id, { maxReminders: 1 });
    const service = h.app.get(RemindersService);
    const runs = await Promise.all([1, 2, 3].map(() => service.processDue(new Date(`${isoIn(5)}T23:00:00Z`), org)));
    expect(runs.reduce((n, r) => n + r.queued, 0)).toBe(1);
    expect((await reminders(id, 'skipped')).map((r) => r.note)).toEqual(['Replaced by a more recent reminder', 'Replaced by a more recent reminder']);
    await service.processDue(new Date(`${isoIn(7)}T23:00:00Z`), org);
    expect((await reminders(id, 'skipped')).at(-1)!.note).toBe('Reminder limit reached');
    await b.post(`/reminders/${id}/pause`).expect(204);
    await service.processDue(new Date(`${isoIn(10)}T23:00:00Z`), org);
    expect((await reminders(id, 'skipped')).at(-1)!.note).toBe('Reminders are paused');
    expect((await b.get('/reminders')).body.data[0]).toMatchObject({ remindersPaused: true, pendingDocuments: ['Document 1', 'Document 2'] });
  });
  it('rechecks the request at the moment of sending', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b); const id = await send(b, c.id); await h.deliver(org);
    await b.post(`/reminders/${id}/send`).expect(202);
    expect((await b.post(`/reminders/${id}/send`).expect(409)).body.error.code).toBe('DUPLICATE_REMINDER');
    await b.post(`/requests/${id}/cancel`).expect(204);
    await h.deliver(org);
    expect(h.mailTo(c.email, /Pending/)).toHaveLength(0);
    expect(await reminders(id, 'skipped')).toHaveLength(1);
  });
  it('escalates to the accountant and announces overdue requests once', async () => {
    const { b, org } = await h.owner(); const acc = await h.member(b, org, 'accountant'); const c = await h.client(b, { assignedUserId: acc.userId }); await send(b, c.id);
    await b.post('/dev/simulate', { job: 'all', asOf: isoIn(15) }).expect(200);
    await b.post('/dev/simulate', { job: 'all', asOf: isoIn(15) }).expect(200);
    const types = (await acc.b.get('/notifications')).body.data.map((n: { type: string }) => n.type);
    expect(types.filter((t: string) => t === 'reminder_escalation')).toHaveLength(1);
    expect(types.filter((t: string) => t === 'request_overdue')).toHaveLength(1);
  });
  it('retries failed deliveries and reports a permanent failure', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b); await send(b, c.id);
    h.failMail = true;
    try { for (let i = 0; i < 5; i++) await h.deliver(org); } finally { h.failMail = false; }
    // One history row per message, with every attempt counted on it.
    const failed = (await b.get('/email-logs?status=failed')).body.data.filter((e: { type: string }) => e.type === 'document_request');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ deliveryStatus: 'failed', attemptCount: 5, canRetry: true, error: 'SMTP down' });
    expect((await b.get('/notifications')).body.data.map((n: { type: string }) => n.type)).toContain('email_failed');
    // The link of a message that could not be delivered never works.
    expect((await h.db.get<{ n: number }>('SELECT count(*) AS n FROM portal_access_tokens WHERE organization_id = $1 AND revoked_at IS NULL', [org])).n).toBe(0);
  });
});

describe('bulk, templates and email templates', () => {
  it('creates one independent request per client and retries failures', async () => {
    const { b, org } = await h.owner();
    const clients = []; for (let i = 0; i < 6; i++) clients.push(await h.client(b));
    await h.db.exec('UPDATE client_contacts SET can_access_portal = false WHERE client_id = $1', [clients[0]!.id]);
    const job = (await b.post('/requests/bulk', { clientIds: clients.map((c) => c.id), title: 'Bulk', dueDate: isoIn(9), sections: [{ name: 'S', items: items(3) }] }).expect(202)).body.id;
    const service = h.app.get(RequestsService);
    await Promise.all([service.processBulk(job), service.processBulk(job)]);
    expect((await b.get(`/requests/bulk/${job}`)).body).toMatchObject({ total: 6, succeeded: 5, failed: 1, pending: 0 });
    await h.db.exec('UPDATE client_contacts SET can_access_portal = true WHERE client_id = $1', [clients[0]!.id]);
    await b.post(`/requests/bulk/${job}/retry`).expect(202); await service.processBulk(job);
    expect((await b.get('/requests')).body.meta.total).toBe(6);
    await h.deliver(org);
    const links = clients.map((c) => h.mailTo(c.email)[0]!.content.link);
    expect(new Set(links).size).toBe(6);
    const p = await h.browser().openPortal(links[2]!);
    expect((await p.get('/portal/request')).body.request.submissionPercent).toBe(0);
  });
  it('keeps issued requests unchanged when the template changes', async () => {
    const { b } = await h.owner(); const c = await h.client(b);
    const source = (await b.get('/request-templates?search=Payroll')).body.data[0].id;
    const copy = (await b.post(`/request-templates/${source}/duplicate`).expect(201)).body.id;
    const template = (await b.get(`/request-templates/${copy}`)).body;
    expect(template).toMatchObject({ name: 'Payroll Processing (copy)', isDefault: false });
    const id = await send(b, c.id, { templateId: copy, sections: template.sections });
    await b.put(`/request-templates/${copy}`, { ...template, sections: [{ name: 'Changed', items: [{ name: 'Different' }] }] }).expect(200);
    expect((await b.get(`/requests/${id}`)).body.sections[0].items).toHaveLength(5);
    await b.post(`/request-templates/${copy}/archive`).expect(204);
    expect((await b.get(`/requests/${id}`)).body.sections[0].items).toHaveLength(5);
    const dup = (await b.post(`/requests/${id}/duplicate`).expect(201)).body.id;
    expect((await b.get(`/requests/${dup}`)).body).toMatchObject({ status: 'draft', submissionPercent: 0 });
  });
  it('customizes, validates, previews and resets emails', async () => {
    const { b, org } = await h.owner(); const c = await h.client(b);
    await b.put('/email-templates/document_request', { subject: 'x', body: 'No link' }).expect(400);
    await b.put('/email-templates/document_request', { subject: 'x', body: '{{upload_link}} {{secret}}' }).expect(400);
    await b.put('/email-templates/document_request', { subject: 'Custom {{request_title}}', body: '<b>{{client_name}}</b>\n\n{{upload_link}}' }).expect(204);
    expect((await b.post('/email-templates/document_request/preview', { subject: 's', body: '<script>x</script>\n\n{{upload_link}}' }).expect(200)).body.html).not.toContain('<script>');
    await send(b, c.id); await h.deliver(org);
    expect(h.mailTo(c.email)[0]!.content.subject).toBe('Custom Books');
    await b.delete('/email-templates/document_request').expect(204);
    expect((await b.get('/email-templates')).body.find((t: { type: string }) => t.type === 'document_request').isCustomized).toBe(false);
  });
});
