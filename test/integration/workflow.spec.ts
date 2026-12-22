import { DocumentAnalysisService } from '../../src/modules/documents/analysis.service';
import { Harness, isoIn, items, pdf, type Browser } from '../harness';

let h: Harness;
beforeAll(async () => { h = await Harness.start(); });
afterAll(() => h.stop());
const DUE = isoIn(10);
interface Item { id: string; name: string; status: string; isRequired: boolean; documents: { id: string; status: string; currentVersion: number }[] }
const flat = (r: { sections: { items: Item[] }[] }): Item[] => r.sections.flatMap((s) => s.items);
const send = async (b: Browser, clientId: string, n = 2, extra: object = {}): Promise<string> => (await b.post('/requests', { clientId, title: 'Books', dueDate: DUE, periodStart: '2026-12-01', periodEnd: '2026-12-31', sections: [{ name: 'S', items: items(n) }], send: true, ...extra }).expect(201)).body.id;

describe('mandatory acceptance workflow', () => {
  it('runs from client creation to completion', async () => {
    const { b, org } = await h.owner('Acceptance Firm');
    const acc = await h.member(b, org, 'accountant');
    const client = await h.client(b, { assignedUserId: acc.userId });
    const summary = (await b.get('/request-templates?search=Monthly')).body.data[0];
    const template = (await b.get(`/request-templates/${summary.id}`)).body;
    expect(summary.requiredCount).toBe(10);
    const id = (await acc.b.post('/requests', { clientId: client.id, templateId: template.id, title: 'December 2026 Monthly Bookkeeping', dueDate: DUE, periodStart: '2026-12-01', periodEnd: '2026-12-31', sections: template.sections, send: true }).expect(201)).body.id;
    await h.deliver(org);
    const [invite] = h.mailTo(client.email, /Document Request/);
    expect(invite!.content.body).toContain('Bank Statement');
    expect(invite!.content.link).toMatch(/^http:\/\/localhost:3000\/portal\/request\/[\w-]{43}$/);

    const portal = await h.browser().openPortal(invite!.content.link!);
    expect((await acc.b.get(`/requests/${id}`)).body.status).toBe('viewed');
    const required = flat((await portal.get('/portal/request')).body).filter((i) => i.isRequired);
    for (const item of required.slice(0, 7)) await portal.upload(`/portal/items/${item.id}/upload`, 'file.pdf', await pdf(item.name)).expect(201);
    expect((await acc.b.get(`/requests/${id}`)).body).toMatchObject({ status: 'in_progress', submissionPercent: 70, approvalPercent: 0, missingCount: 3 });
    const range = `from=${isoIn(-1)}&to=${isoIn(1)}`;
    const dash = (await b.get(`/dashboard?${range}`)).body;
    expect(dash.upcomingDeadlines[0]).toMatchObject({ id, submissionPercent: 70 });
    expect(dash.cards.find((c: { key: string }) => c.key === 'pendingDocuments').value).toBe(3);

    // The scheduled reminder three days before the deadline names only the three missing documents.
    const run = (await b.post('/dev/simulate', { job: 'reminders', asOf: isoIn(7) }).expect(200)).body;
    expect(run.reminders.queued).toBe(1);
    await h.deliver(org);
    const [reminder] = h.mailTo(client.email, /Pending documents/);
    expect(reminder!.content.body.match(/^• .+$/gm)).toEqual(required.slice(7).map((i) => `• ${i.name}`));
    await b.post('/dev/simulate', { job: 'reminders', asOf: isoIn(7) }).expect(200);
    await h.deliver(org);
    expect(h.mailTo(client.email, /Pending documents/)).toHaveLength(1);

    for (const item of required.slice(7)) await portal.upload(`/portal/items/${item.id}/upload`, 'file.pdf', await pdf(item.name)).expect(201);
    await portal.post('/portal/submit').expect(204);
    await portal.post('/portal/submit').expect(422);
    const queue = (await acc.b.get('/reviews')).body;
    expect(queue.meta.total).toBe(10);
    const docs: string[] = queue.data.map((d: { id: string }) => d.id);
    for (const doc of docs.slice(0, 9)) await acc.b.post(`/reviews/${doc}/approve`).expect(200);
    const rejected = docs[9]!;
    expect((await acc.b.post(`/reviews/${rejected}/reject`, { reason: 'incorrect_month', instructions: 'We need December.' }).expect(200)).body.requestStatus).toBe('changes_requested');
    await acc.b.post(`/reviews/${docs[0]}/approve`).expect(409);
    await h.deliver(org);
    const [rejection] = h.mailTo(client.email, /Action needed/);
    expect(rejection!.content.body.match(/^• /gm)).toHaveLength(1);

    const item = flat((await portal.get('/portal/request')).body).find((i) => i.status === 'rejected')!;
    expect(item.documents[0]).toMatchObject({ rejectionReason: 'incorrect_month', rejectionInstructions: 'We need December.' });
    await portal.upload(`/portal/items/${item.id}/upload`, 'fixed.pdf', await pdf('Fixed')).expect(201);
    expect((await acc.b.get(`/requests/${id}`)).body.status).toBe('under_review');
    expect((await acc.b.post(`/reviews/${rejected}/approve`).expect(200)).body.requestStatus).toBe('completed');

    const done = (await acc.b.get(`/requests/${id}`)).body;
    expect(done).toMatchObject({ status: 'completed', approvalPercent: 100, missingCount: 0 });
    expect(await h.db.one(`SELECT 1 AS x FROM scheduled_reminders WHERE request_id = $1 AND status = 'scheduled'`, [id])).toBeNull();
    const detail = (await acc.b.get(`/documents/${rejected}`)).body;
    expect(detail.versions).toHaveLength(2);
    await acc.b.get(`/documents/${rejected}/file?version=${detail.versions[1].id}`).expect(200).expect('content-type', 'application/pdf');
    expect((await b.get(`/dashboard?${range}`)).body.cards.find((c: { key: string }) => c.key === 'completed').value).toBe(1);
    expect((await b.get(`/reports/metrics?${range}`)).body).toMatchObject({ totalCreated: 1, totalCompleted: 1, rejectedDocuments: 1, remindersSent: 1, onTimeRate: 100, firstPassApprovalRate: 90 });
    const actions = (await b.get(`/activity-logs/timeline?requestId=${id}&pageSize=200`)).body.data.map((a: { action: string }) => a.action);
    for (const a of ['request.created', 'request.published', 'request.viewed', 'document.uploaded', 'reminder.sent', 'request.submitted', 'document.approved', 'document.rejected', 'document.replaced', 'request.completed']) expect(actions).toContain(a);
    await portal.upload(`/portal/items/${item.id}/upload`, 'late.pdf', await pdf('Late')).expect(409);

    // Nothing the system keeps contains a usable link.
    const raw = invite!.content.link!.split('/').pop()!;
    for (const table of ['email_logs', 'notification_outbox', 'activity_logs', 'portal_access_tokens', 'portal_sessions', 'notifications']) expect(await h.db.one(`SELECT 1 AS x FROM ${table} t WHERE t::text LIKE $1`, [`%${raw}%`])).toBeNull();
    await acc.b.post(`/requests/${id}/reopen`).expect(403);
    await b.post(`/requests/${id}/reopen`, { reason: 'Late invoice' }).expect(204);
  });
});

describe('portal security', () => {
  it('rejects expired, revoked, cancelled and unknown links', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const id = await send(b, client.id);
    const recipientId = (await b.get(`/requests/${id}`)).body.recipients[0].id;
    const link = async () => (await b.post(`/requests/${id}/links`, { recipientId }).expect(201)).body.url as string;
    const exchange = async (url: string) => (await h.browser().post('/portal/exchange', { token: url.split('/').pop() })).body.error?.code;
    const expired = await link();
    await h.db.exec(`UPDATE portal_access_tokens SET expires_at = now() - interval '1 minute' WHERE request_id = $1`, [id]);
    expect(await exchange(expired)).toBe('LINK_EXPIRED');
    const answer = (await h.browser().post('/portal/request-link', { token: expired.split('/').pop() }).expect(202)).body;
    expect((await h.browser().post('/portal/request-link', { token: 'x'.repeat(43) }).expect(202)).body).toEqual(answer);
    expect((await b.get('/notifications')).body.data[0].type).toBe('link_requested');
    const active = await link(); const session = await h.browser().openPortal(active);
    await b.post(`/requests/${id}/links/revoke`).expect(200);
    expect(await exchange(active)).toBe('LINK_REVOKED');
    await session.get('/portal/request').expect(401);
    const again = await link(); const live = await h.browser().openPortal(again);
    const item = flat((await live.get('/portal/request')).body)[0]!;
    await b.post(`/requests/${id}/cancel`, { reason: 'Not needed' }).expect(204);
    expect(await exchange(again)).toBe('REQUEST_CANCELLED');
    await live.upload(`/portal/items/${item.id}/upload`, 'a.pdf', await pdf('x')).expect(401);
    expect(await exchange('http://x/nope')).toBe('LINK_INVALID');
    await h.deliver(org);
    // Only the cancellation notice: it carries no link, and nothing else goes out for a cancelled request.
    expect(h.mailTo(client.email).map((m) => [m.content.subject, m.content.link])).toEqual([['No longer needed: Books', undefined]]);
  });
  it('keeps clients apart and hides internal data', async () => {
    const { b, org } = await h.owner(); const one = await h.client(b); const two = await h.client(b);
    const r1 = await send(b, one.id, 1, { internalNotes: 'SECRET-NOTE' }); const r2 = await send(b, two.id, 1);
    await b.post(`/requests/${r1}/comments`, { body: 'SECRET-COMMENT', visibility: 'internal' }).expect(201);
    await b.post(`/requests/${r1}/comments`, { body: 'Hello client', visibility: 'client' }).expect(201);
    await h.deliver(org);
    const p1 = await h.browser().openPortal(h.mailTo(one.email)[0]!.content.link!); const p2 = await h.browser().openPortal(h.mailTo(two.email)[0]!.content.link!);
    const view = (await p1.get('/portal/request')).body;
    expect(JSON.stringify(view)).not.toMatch(/SECRET|storageKey|organizationId/i);
    expect(view.comments).toHaveLength(1);
    const other = flat((await p2.get('/portal/request')).body)[0]!;
    await p2.upload(`/portal/items/${other.id}/upload`, 'a.pdf', await pdf('two')).expect(201);
    const doc = flat((await p2.get('/portal/request')).body)[0]!.documents[0]!.id;
    await p1.get(`/portal/documents/${doc}/file`).expect(404);
    await p1.delete(`/portal/documents/${doc}`).expect(404);
    await p1.upload(`/portal/items/${other.id}/upload`, 'a.pdf', await pdf('one')).expect(404);
    await p1.get('/clients').expect(401); await p1.get(`/requests/${r2}`).expect(401);
    await p2.delete(`/portal/documents/${doc}`).expect(204);
    expect((await b.get(`/requests/${r2}`)).body.submissionPercent).toBe(0);
  });
  it('blocks drafts', async () => {
    const { b } = await h.owner(); const client = await h.client(b);
    const id = (await b.post('/requests', { clientId: client.id, title: 'Draft', dueDate: DUE, sections: [{ name: 'S', items: [] }] }).expect(201)).body.id;
    const recipientId = (await b.get(`/requests/${id}`)).body.recipients[0].id;
    await b.post(`/requests/${id}/links`, { recipientId }).expect(409);
    expect((await b.post(`/requests/${id}/send`).expect(422)).body.error.code).toBe('EMPTY_REQUEST');
    expect((await b.get(`/requests/${id}`)).body.status).toBe('draft');
  });
});

describe('files', () => {
  it('validates content, size and duplicates, and flags the wrong month', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const id = await send(b, client.id, 0, { sections: [{ name: 'S', items: [{ name: 'Bank Statement', acceptedFormats: ['pdf'], maxFileSizeMb: 1 }, { name: 'Invoices', allowMultiple: true, minFiles: 2 }] }] });
    await h.deliver(org);
    const p = await h.browser().openPortal(h.mailTo(client.email)[0]!.content.link!);
    const [bank, invoices] = flat((await p.get('/portal/request')).body) as [Item, Item];
    const up = (item: Item, name: string, data: Buffer) => p.upload(`/portal/items/${item.id}/upload`, name, data);
    const code = async (t: ReturnType<typeof up>) => (await t).body.error?.code;
    expect(await code(up(bank, 'a.pdf', Buffer.from('MZ not a pdf, at all')))).toBe('SIGNATURE_MISMATCH');
    expect(await code(up(bank, 'a.csv', Buffer.from('a,b')))).toBe('UNSUPPORTED_FORMAT');
    expect(await code(up(bank, 'a.pdf', Buffer.alloc(0)))).toBe('EMPTY_FILE');
    expect(await code(up(bank, 'a.pdf', Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(1024 * 1024 + 10)])))).toBe('FILE_TOO_LARGE');
    expect(await code(up(bank, 'a.pdf', Buffer.from('%PDF-1.4 truncated')))).toBe('CORRUPTED_FILE');
    const november = await pdf('Bank Statement  Period: November 2026');
    await up(bank, '../../evil name.pdf', november).expect(201);
    expect(await code(up(bank, 'again.pdf', november))).toBe('DUPLICATE_FILE');
    const same = Buffer.from('n,v\n1,2');
    await up(invoices, 'one.csv', same).expect(201);
    expect((await b.get(`/requests/${id}`)).body).toMatchObject({ submittedCount: 1 });
    await up(invoices, 'two.csv', Buffer.from('n,v\n3,4')).expect(201);
    expect((await b.get(`/requests/${id}`)).body).toMatchObject({ submittedCount: 2 });
    const doc = (await b.get('/documents?search=Bank')).body.data[0];
    expect(doc.originalFilename).toBe('evil name.pdf');
    await h.app.get(DocumentAnalysisService).analyze(doc.versionId);
    const analyzed = (await b.get(`/documents/${doc.id}`)).body;
    expect(analyzed.validationStatus).toBe('warning');
    expect(analyzed.versions[0].validations.map((v: { message: string }) => v.message)).toContain('The uploaded document appears to belong to November 2026. December 2026 was requested.');
    expect(analyzed.status).toBe('uploaded');
    const zip = await b.get(`/requests/${id}/download`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)).on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect((zip.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    expect((zip.body as Buffer).includes('FY 2026/2026-12/')).toBe(true);
  });
  it('requires a session to download and lets staff trash and restore', async () => {
    const { b } = await h.owner(); const client = await h.client(b); const id = await send(b, client.id, 1);
    const item = flat((await b.get(`/requests/${id}`)).body)[0]!;
    const doc = (await b.upload(`/documents/requests/${id}/items/${item.id}`, 'a.pdf', await pdf('x')).expect(201)).body.id;
    await h.browser().get(`/documents/${doc}/file`).expect(401);
    const res = await b.get(`/documents/${doc}/file?download=true`).expect(200);
    expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' });
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    await b.delete(`/documents/${doc}`).expect(204);
    expect((await b.get(`/requests/${id}`)).body.missingCount).toBe(1);
    expect((await b.get('/documents?view=trash')).body.meta.total).toBe(1);
    await b.post(`/documents/${doc}/restore`).expect(204);
    expect((await b.get(`/requests/${id}`)).body.missingCount).toBe(0);
    const folder = (await b.get(`/documents/folders?clientId=${client.id}`)).body;
    expect(folder).toMatchObject([{ key: '2026', label: 'FY 2026', documents: 1 }]);
    expect((await b.get(`/documents/folders?clientId=${client.id}&financialYear=2026`)).body[0]).toMatchObject({ key: '2026-12', label: 'December 2026' });
  });
  it('waives only by decision of the accountant', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const id = await send(b, client.id, 2); await h.deliver(org);
    const p = await h.browser().openPortal(h.mailTo(client.email)[0]!.content.link!);
    const [first, second] = flat((await p.get('/portal/request')).body) as [Item, Item];
    await p.post(`/portal/items/${first.id}/unavailable`, { reason: 'We have no loan' }).expect(204);
    expect((await b.get(`/requests/${id}`)).body.missingCount).toBe(2);
    await b.post(`/requests/${id}/complete`).expect(409);
    await b.post(`/requests/${id}/items/${first.id}/waive`, { waived: true }).expect(204);
    expect((await b.get(`/requests/${id}`)).body).toMatchObject({ requiredTotal: 1, missingCount: 1, status: 'in_progress' });
    await b.post(`/requests/${id}/items/${second.id}/waive`, { waived: true }).expect(204);
    expect((await b.get(`/requests/${id}`)).body.status).toBe('completed');
  });
  it('keeps documents when an issued request is edited', async () => {
    const { b } = await h.owner(); const client = await h.client(b); const id = await send(b, client.id, 2);
    const before = (await b.get(`/requests/${id}`)).body; const item = flat(before)[0]!;
    await b.upload(`/documents/requests/${id}/items/${item.id}`, 'a.pdf', await pdf('x')).expect(201);
    const body = { ...before, sections: [{ name: 'New', items: [...before.sections[0].items, { name: 'Extra' }].reverse() }] };
    await b.put(`/requests/${id}`, body).expect(204);
    const after = flat((await b.get(`/requests/${id}`)).body);
    expect(after.map((i) => i.name)).toEqual(['Extra', 'Document 2', 'Document 1']);
    expect(after[2]!.documents).toHaveLength(1);
    await b.put(`/requests/${id}`, { ...body, sections: [{ name: 'New', items: [{ name: 'Only' }] }] }).expect(409);
    expect(flat((await b.get(`/requests/${id}`)).body)).toHaveLength(3);
  });
});
