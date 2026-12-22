import { Harness, type Browser } from '../harness';

let h: Harness; let b: Browser; let org: string;
beforeAll(async () => { h = await Harness.start(); ({ b, org } = await h.owner()); });
afterAll(() => h.stop());
const input = { companyName: 'Acme Ltd', contactPerson: 'Ann', email: 'ann@acme.example', tags: ['VIP', 'monthly'], country: 'India', currency: 'inr', notes: 'First note' };

it('creates, reads, updates, archives and restores', async () => {
  const { id } = (await b.post('/clients', input).expect(201)).body;
  expect((await b.get(`/clients/${id}`)).body).toMatchObject({ clientCode: 'CL-1001', companyName: 'Acme Ltd', currency: 'INR', tags: ['monthly', 'VIP'] });
  expect((await b.get(`/clients/${id}/contacts`)).body).toMatchObject([{ email: 'ann@acme.example', isPrimary: true }]);
  expect((await b.get(`/clients/${id}/notes`)).body[0].body).toBe('First note');
  expect((await b.post('/clients', input).expect(409)).body.error.code).toBe('POSSIBLE_DUPLICATE');
  await b.patch(`/clients/${id}`, { ...input, companyName: 'Acme Group', email: 'new@acme.example' }).expect(204);
  expect((await b.get(`/clients/${id}/contacts`)).body[0].email).toBe('new@acme.example');
  await b.post('/clients/bulk/archive', { ids: [id] }).expect(200);
  expect((await b.get('/clients?search=acme')).body.meta.total).toBe(0);
  expect((await b.get('/clients?search=acme&status=archived')).body.meta.total).toBe(1);
  await b.post('/clients/bulk/restore', { ids: [id] }).expect(200);
  await b.get('/clients?sort=password').expect(400);
  await b.get('/clients/not-a-uuid').expect(400);
});
it('previews and imports CSV with mapping, validation and duplicate handling', async () => {
  const csv = 'Firm,Person,Mail,Curr\nBeta Co,Bo,bo@beta.example,USD\nAcme Group,Ann,new@acme.example,USD\n,No Name,bad-email,US\nBeta Co,Bo,bo@beta.example,USD';
  const mapping = { companyName: 'Firm', contactPerson: 'Person', email: 'Mail', currency: 'Curr' };
  const preview = (await b.post('/clients/import/preview', { csv, mapping }).expect(200)).body;
  expect(preview.summary).toEqual({ total: 4, valid: 3, invalid: 1, duplicates: 2 });
  expect(preview.rows[2].errors.join()).toMatch(/Company name.*Email/s);
  expect((await b.post('/clients/import', { csv, mapping, duplicates: 'skip' }).expect(200)).body).toMatchObject({ created: 1, skipped: 2, failed: [{ line: 4 }] });
  expect((await b.post('/clients/import', { csv, mapping, duplicates: 'update' }).expect(200)).body).toMatchObject({ created: 0, updated: 3 });
  const sample = (await b.get('/clients/import/sample').expect(200)).text;
  expect((await b.post('/clients/import/preview', { csv: sample }).expect(200)).body.summary).toMatchObject({ total: 1, invalid: 0 });
});
it('exports safely, filters, sorts and pages', async () => {
  await b.post('/clients', { ...input, companyName: '=HYPERLINK("x")', email: 'f@x.example' }).expect(201);
  expect((await b.get('/clients/export').expect(200)).text).toContain(`"'=HYPERLINK(""x"")"`);
  const page = (await b.get('/clients?pageSize=1&page=2&sort=companyName&order=desc')).body;
  expect(page.data).toHaveLength(1); expect(page.meta).toMatchObject({ page: 2, pageSize: 1, totalPages: page.meta.total });
  expect((await b.get('/clients?page=99')).body.meta.total).toBe(page.meta.total);
  expect((await b.get("/clients?search='; DROP TABLE clients;--").expect(200)).body.meta.total).toBe(0);
  expect((await b.get('/clients?search=100%25')).body.meta.total).toBe(0);
});
it('assigns in bulk, notifies the accountant and manages contacts', async () => {
  const acc = await h.member(b, org, 'accountant');
  const ids = (await b.get('/clients')).body.data.map((c: { id: string }) => c.id);
  await b.post('/clients/bulk/assign', { clientIds: ids, userId: acc.userId }).expect(204);
  expect((await acc.b.get('/clients')).body.meta.total).toBe(ids.length);
  expect((await acc.b.get('/notifications')).body.data[0].type).toBe('member_assigned');
  expect((await acc.b.get('/notifications/unread-count')).body.count).toBe(1);
  await acc.b.post('/notifications/read-all').expect(204);
  expect((await acc.b.get('/notifications/unread-count')).body.count).toBe(0);
  const second = (await b.post(`/clients/${ids[0]}/contacts`, { name: 'Second', email: 'second@x.example' }).expect(201)).body.id;
  await b.patch(`/clients/${ids[0]}/contacts/${second}`, { name: 'Second', email: 'second@x.example', isPrimary: true }).expect(200);
  const contacts = (await b.get(`/clients/${ids[0]}/contacts`)).body;
  expect(contacts.filter((c: { isPrimary: boolean }) => c.isPrimary)).toHaveLength(1);
  await b.delete(`/clients/${ids[0]}/contacts/${second}`).expect(409);
});
