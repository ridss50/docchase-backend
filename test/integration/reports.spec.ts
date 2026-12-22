import { Harness, isoIn, items, pdf, type Browser } from '../harness';
import { REPORTS } from '../../src/modules/reports/reports.queries';

let h: Harness; let b: Browser; let empty: Browser; let clientId: string;
const range = `from=${isoIn(-30)}&to=${isoIn(30)}`;
beforeAll(async () => {
  h = await Harness.start();
  const o = await h.owner('Reports'); b = o.b; empty = (await h.owner('Empty')).b;
  clientId = (await h.client(b, { companyName: '=SUM(A1)' })).id;
  const id = (await b.post('/requests', { clientId, title: 'R', dueDate: isoIn(3), sections: [{ name: 'S', items: items(2) }], send: true }).expect(201)).body.id;
  const list = (await b.get(`/requests/${id}`)).body.sections[0].items;
  const doc = (await b.upload(`/documents/requests/${id}/items/${list[0].id}`, 'a.pdf', await pdf('x'))).body.id;
  await b.post(`/reviews/${doc}/reject`, { reason: 'blurry' }).expect(200);
  await b.post(`/reminders/${id}/send`).expect(202); await h.deliver(o.org);
  await b.post('/requests', { clientId, title: 'Late', dueDate: isoIn(-4), sections: [{ name: 'S', items: items(1) }], send: true }).expect(201);
});
afterAll(() => h.stop());

it.each(Object.keys(REPORTS))('runs %s in every format, with and without data', async (key) => {
  const json = (await b.get(`/reports/${key}?${range}`).expect(200)).body;
  expect(json.rows.length).toBeGreaterThan(0);
  for (const c of json.columns) expect(json.rows[0]).toHaveProperty(c.key);
  expect((await empty.get(`/reports/${key}?${range}`).expect(200)).body.rows).toEqual([]);
  const csv = (await b.get(`/reports/${key}?${range}&format=csv`).expect(200)).text;
  expect(csv).not.toMatch(/(^|,)=SUM/m);
  await b.get(`/reports/${key}?${range}&format=xlsx`).expect(200).expect('content-type', /spreadsheetml/);
  await b.get(`/reports/${key}?${range}&format=pdf`).expect(200).expect('content-type', 'application/pdf');
  await b.get(`/reports/${key}?${range}&clientId=${clientId}&status=completed`).expect(200);
});
it('returns correct numbers', async () => {
  expect((await b.get(`/reports/metrics?${range}`)).body).toMatchObject({ totalCreated: 2, totalCompleted: 0, avgDaysToComplete: null, onTimeRate: null, firstPassApprovalRate: 0, missingDocuments: 3, rejectedDocuments: 1, remindersSent: 1, avgRemindersPerRequest: 0.5 });
  expect((await empty.get(`/reports/metrics?${range}`)).body).toMatchObject({ totalCreated: 0, onTimeRate: null, avgRemindersPerRequest: null });
  const cards = Object.fromEntries((await b.get(`/dashboard?from=${isoIn(-6)}&to=${isoIn(0)}`).expect(200)).body.cards.map((c: { key: string; value: number }) => [c.key, c.value]));
  expect(cards).toMatchObject({ activeClients: 1, activeRequests: 2, pendingDocuments: 3, overdue: 1, awaitingReview: 0, rejected: 1, completed: 0, completionRate: 0 });
  await empty.get(`/dashboard?${range}`).expect(200);
  await b.get(`/dashboard?from=${isoIn(5)}&to=${isoIn(1)}`).expect(400);
});
it('serves the calendar and search', async () => {
  const types = (await b.get(`/calendar?${range}`).expect(200)).body.map((e: { type: string }) => e.type);
  expect(types).toEqual(expect.arrayContaining(['deadline', 'overdue', 'reminder']));
  await b.get(`/calendar?${range}&priority=urgent&status=sent&clientId=${clientId}`).expect(200);
  const found = (await b.get('/search?q=Late').expect(200)).body;
  expect(found.requests[0].title).toBe('Late');
  expect((await b.get('/documents/storage')).body).toMatchObject({ files: 1, versions: 1 });
  expect((await b.get('/reviews?status=rejected')).body.meta.total).toBe(1);
  await b.get('/reports/unknown?' + range).expect(404);
});
