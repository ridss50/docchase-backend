import { TransactionService } from '../../src/database/transaction.service';
import { Harness, isoIn, items } from '../harness';

let h: Harness;
beforeAll(async () => { h = await Harness.start(); });
afterAll(() => h.stop());

it('hides every record of another organization', async () => {
  const a = await h.owner('A'); const z = await h.owner('Z');
  const client = await h.client(a.b);
  const req = (await a.b.post('/requests', { clientId: client.id, title: 'T', dueDate: isoIn(5), sections: [{ name: 'S', items: items(1) }], send: true }).expect(201)).body.id;
  const template = (await a.b.get('/request-templates')).body.data[0].id;
  await a.b.upload('/documents', 'a.csv', Buffer.from('a,b\n1,2'), { clientId: client.id }).expect(201);
  const doc = (await a.b.get('/documents')).body.data[0].id;
  for (const path of [`/clients/${client.id}`, `/clients/${client.id}/notes`, `/clients/${client.id}/contacts`, `/requests/${req}`, `/requests/${req}/comments`, `/requests/${req}/download`, `/request-templates/${template}`, `/documents/${doc}`, `/documents/${doc}/file`, `/reminders/${req}/history`, `/activity-logs/timeline?clientId=${client.id}`]) await z.b.get(path).expect(404);
  await z.b.post(`/requests/${req}/cancel`).expect(404);
  await z.b.post(`/reviews/${doc}/approve`).expect(404);
  await z.b.post('/clients/bulk/archive', { ids: [client.id] }).expect(404);
  await z.b.post('/requests', { clientId: client.id, title: 'T', dueDate: isoIn(5), sections: [] }).expect(404);
  await z.b.post('/organizations/switch', { organizationId: a.org }).expect(404);
  for (const path of ['/clients', '/requests', '/documents', '/reviews', '/reminders']) expect((await z.b.get(path).expect(200)).body.meta.total).toBe(0);
  // The outbox is shared, so another test file may already have delivered this owner's own verification email.
  await h.deliver(a.org); await h.deliver(z.org);
  expect((await z.b.get('/email-logs')).body.data.map((e: { toEmail: string }) => e.toEmail)).toEqual([z.email]);
  expect((await z.b.get('/search?q=Company')).body.clients).toEqual([]);
});
it('shows accountants only their assigned clients', async () => {
  const { b, org } = await h.owner();
  const acc = await h.member(b, org, 'accountant');
  const mine = await h.client(b, { assignedUserId: acc.userId }); const other = await h.client(b);
  expect((await acc.b.get('/clients')).body.data.map((c: { id: string }) => c.id)).toEqual([mine.id]);
  await acc.b.get(`/clients/${other.id}`).expect(404);
  await acc.b.post('/requests', { clientId: other.id, title: 'T', dueDate: isoIn(5), sections: [] }).expect(404);
  await acc.b.post('/requests', { clientId: mine.id, title: 'T', dueDate: isoIn(5), sections: [] }).expect(201);
});
describe('database guarantees', () => {
  it('refuses cross-organization links even for direct SQL', async () => {
    const a = await h.owner(); const z = await h.owner();
    const client = await h.client(a.b);
    await expect(h.db.exec(`INSERT INTO document_requests (organization_id, client_id, title, due_date) VALUES ($1, $2, 'x', now())`, [z.org, client.id])).rejects.toMatchObject({ code: '23503' });
    await expect(h.db.exec('INSERT INTO client_assignments (organization_id, client_id, user_id) VALUES ($1, $2, $3)', [a.org, client.id, z.userId])).rejects.toMatchObject({ code: '23503' });
  });
  it('rolls back a failed transaction completely and a failed savepoint partially', async () => {
    const { org } = await h.owner();
    const tx = h.app.get(TransactionService);
    const add = (name: string) => h.db.exec('INSERT INTO tags (organization_id, name) VALUES ($1, $2)', [org, name]);
    const names = async () => (await h.db.many<{ name: string }>('SELECT name FROM tags WHERE organization_id = $1 ORDER BY name', [org])).map((t) => t.name);
    await expect(tx.run(async () => { await add('one'); throw new Error('stop'); })).rejects.toThrow('stop');
    expect(await names()).toEqual([]);
    await tx.run(async () => { await add('kept'); await tx.run(async () => { await add('lost'); throw new Error('inner'); }).catch(() => undefined); });
    expect(await names()).toEqual(['kept']);
  });
  it('uses one connection per transaction and returns it to the pool', async () => {
    const tx = h.app.get(TransactionService);
    const pid = async () => (await h.db.get<{ pid: number }>('SELECT pg_backend_pid() AS pid')).pid;
    await tx.run(async () => { const first = await pid(); for (let i = 0; i < 5; i++) expect(await pid()).toBe(first); });
    for (let i = 0; i < 20; i++) await tx.run(async () => { throw new Error('x'); }).catch(() => undefined);
    expect(h.db.pool.idleCount).toBe(h.db.pool.totalCount);
  });
  it('applied every migration', async () => expect((await h.db.get<{ n: number }>('SELECT count(*) AS n FROM pgmigrations')).n).toBe(5));
  it('blocks duplicates and invalid states', async () => {
    const a = await h.owner(); const client = await h.client(a.b);
    await expect(h.db.exec(`UPDATE clients SET status = 'archived' WHERE id = $1`, [client.id])).rejects.toMatchObject({ code: '23514' });
    await expect(h.db.exec(`INSERT INTO clients (organization_id, client_code, company_name, contact_person, email) SELECT organization_id, client_code, 'x', 'x', 'x@x.x' FROM clients WHERE id = $1`, [client.id])).rejects.toMatchObject({ code: '23505' });
  });
});
