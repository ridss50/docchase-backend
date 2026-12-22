import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { AppConfig, parseEnv } from '../../src/config/app-config';
import { R2FileStorage } from '../../src/storage/r2-storage.service';
import { FileStorage } from '../../src/storage/storage.service';
import { FAKE_R2_ENV, FakeS3, networkError } from '../fake-s3';
import { Harness, isoIn, items, pdf, unique, type Browser } from '../harness';

/** Collects a binary response body, so tests can compare bytes. */
const bytes = (t: ReturnType<Browser['get']>) => t.buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)).on('end', () => cb(null, Buffer.concat(c))); });
const csv = (text: string): Buffer => Buffer.from(`name,value\n${text},1\n`);

/**
 * The same document workflows against both implementations: local files, and R2 code backed by an in-memory S3 API.
 * The real R2 service is never contacted by automated tests; see `pnpm storage:smoke` for that.
 */
describe.each(['local', 'r2'] as const)('document storage (%s)', (provider) => {
  let h: Harness; let storage: FileStorage; let s3: FakeS3 | undefined;
  beforeAll(async () => {
    if (provider === 'r2') {
      s3 = new FakeS3();
      const r2 = new R2FileStorage(new AppConfig(parseEnv({ ...process.env, ...FAKE_R2_ENV })), s3, { attempts: 3, baseDelayMs: 1 });
      h = await Harness.start({ storage: r2 });
    } else {
      h = await Harness.start();
    }
    storage = h.app.get(FileStorage);
    expect(storage.provider).toBe(provider);
  });
  afterAll(() => h.stop());

  /** Every object stored for one organization. */
  const keysOf = async (org: string): Promise<string[]> => {
    if (s3) return [...s3.objects.keys()].filter((k) => k.startsWith(`organizations/${org}/`)).sort();
    const root = path.join(h.app.get(AppConfig).storageRoot, 'uploads');
    const entries = await fs.readdir(path.join(root, 'organizations', org), { recursive: true, withFileTypes: true }).catch(() => []);
    return entries.filter((e) => e.isFile()).map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();
  };
  const keyOf = async (documentId: string, version = 1): Promise<string> => (await h.db.get<{ key: string }>('SELECT storage_key AS key FROM document_versions WHERE document_id = $1 AND version_number = $2', [documentId, version])).key;
  /** Temporary files are shared with other test files running in parallel, so only files that appear and stay count. */
  const watchTemporary = async () => {
    const dir = h.app.get(AppConfig).temporaryDir;
    const before = new Set(await fs.readdir(dir));
    return async (): Promise<void> => {
      const appeared = (await fs.readdir(dir)).filter((n) => !before.has(n));
      if (!appeared.length) return;
      await new Promise((r) => setTimeout(r, 3000));
      expect((await fs.readdir(dir)).filter((n) => appeared.includes(n))).toEqual([]);
    };
  };
  const request = async (b: Browser, clientId: string): Promise<{ id: string; itemId: string }> => {
    const id = (await b.post('/requests', { clientId, title: 'Books', dueDate: isoIn(10), periodStart: '2026-12-01', periodEnd: '2026-12-31', sections: [{ name: 'S', items: items(1) }], send: true }).expect(201)).body.id;
    return { id, itemId: (await b.get(`/requests/${id}`)).body.sections[0].items[0].id };
  };

  it('uploads, previews and downloads, and keeps every version as its own object', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const r = await request(b, client.id);
    const v1 = await pdf('First version'); const v2 = await pdf('Second version');
    const doc = (await b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, 'Jane Doe statement.pdf', v1).expect(201)).body.id;
    expect((await b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, 'Jane Doe statement fixed.pdf', v2).expect(201)).body.id).toBe(doc);

    const detail = (await b.get(`/documents/${doc}`)).body;
    expect(detail.versions.map((v: { versionNumber: number }) => v.versionNumber).sort()).toEqual([1, 2]);
    expect(JSON.stringify(detail)).not.toContain('organizations/');
    const [k1, k2] = [await keyOf(doc, 1), await keyOf(doc, 2)];
    expect(k1).not.toBe(k2);
    expect([k1, k2]).toEqual([1, 2].map((n) => `organizations/${org}/clients/${client.id}/2026/12/other-documents/${doc}/v${n}.pdf`));
    expect(await keysOf(org)).toEqual([k1, k2].sort());

    const preview = await bytes(b.get(`/documents/${doc}/file`)).expect(200);
    expect(preview.body).toEqual(v2);
    expect(preview.headers).toMatchObject({ 'content-type': 'application/pdf', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-length': String(v2.length) });
    expect(preview.headers['content-disposition']).toMatch(/^inline; filename="Jane Doe statement fixed.pdf"/);
    const v1Id = detail.versions.find((v: { versionNumber: number }) => v.versionNumber === 1).id;
    const old = await bytes(b.get(`/documents/${doc}/file?version=${v1Id}&download=true`)).expect(200);
    expect(old.body).toEqual(v1);
    expect(old.headers['content-disposition']).toMatch(/^attachment; filename="Jane Doe statement.pdf"/);
    if (s3) expect(s3.objects.get(k1)).toMatchObject({ contentType: 'application/pdf', cacheControl: 'private, no-store' });
  });

  it('accepts client portal uploads into the client folder', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const r = await request(b, client.id);
    await h.deliver(org);
    const portal = await h.browser().openPortal(h.mailTo(client.email, /Documents needed/)[0]!.content.link!);
    const data = await pdf('From the portal');
    await portal.upload(`/portal/items/${r.itemId}/upload`, 'scan.pdf', data).expect(201);
    const doc = (await b.get(`/requests/${r.id}`)).body.sections[0].items[0].documents[0].id;
    expect(await keyOf(doc)).toBe(`organizations/${org}/clients/${client.id}/2026/12/other-documents/${doc}/v1.pdf`);
    expect((await bytes(b.get(`/documents/${doc}/file`)).expect(200)).body).toEqual(data);
  });

  it('keeps every organization out of the files of another', async () => {
    const a = await h.owner(); const z = await h.owner(); const client = await h.client(a.b);
    const doc = (await a.b.upload('/documents', 'private.csv', csv('secret'), { clientId: client.id }).expect(201)).body.id;
    await z.b.get(`/documents/${doc}/file`).expect(404);
    await z.b.get(`/documents/${doc}/file?download=true`).expect(404);
    await z.b.post('/documents/zip', { ids: [doc] }).expect(404);
    await z.b.upload('/documents', 'x.csv', csv('x'), { clientId: client.id }).expect(404);
    await h.browser().get(`/documents/${doc}/file`).expect(401);
    expect(await keysOf(z.org)).toEqual([]);
  });

  it('stores nothing for invalid or oversized uploads and removes their temporary files', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const check = await watchTemporary();
    const up = (name: string, data: Buffer) => b.upload('/documents', name, data, { clientId: client.id });
    expect((await up('a.pdf', Buffer.from('MZ this is not a pdf'))).body.error.code).toBe('SIGNATURE_MISMATCH');
    expect((await up('a.exe', Buffer.from('MZ'))).body.error.code).toBe('UNSUPPORTED_FORMAT');
    expect((await up('a.pdf', Buffer.from('%PDF-1.4 truncated'))).body.error.code).toBe('CORRUPTED_FILE');
    const oversized = await up('big.pdf', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(26 * 1024 * 1024)])).catch((e: { response?: { status: number } }) => e.response);
    expect(oversized?.status).toBe(413);
    expect(await keysOf(org)).toEqual([]);
    await check();
  });

  it('rejects a duplicate before storing anything', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const r = await request(b, client.id);
    const data = await pdf('Only once');
    await b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, 'a.pdf', data).expect(201);
    const before = await keysOf(org);
    const puts = s3?.calls.filter((c) => c.command === 'PutObject').length ?? 0;
    expect((await b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, 'b.pdf', data).expect(409)).body.error.code).toBe('DUPLICATE_FILE');
    expect(await keysOf(org)).toEqual(before);
    if (s3) expect(s3.calls.filter((c) => c.command === 'PutObject').length).toBe(puts);
  });

  it('removes the stored object again when the database refuses the record after the upload', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const other = await h.owner();
    const foreign = (await other.b.get('/settings/categories').expect(200)).body[0].id as string;
    const deletes = s3?.calls.filter((c) => c.command === 'DeleteObject').length ?? 0;
    // The key is made (another organization's category is never used for it), the file is stored, then the insert fails.
    const res = await b.upload('/documents', 'a.csv', csv('refused'), { clientId: client.id, categoryId: foreign });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await keysOf(org)).toEqual([]);
    expect(await keysOf(other.org)).toEqual([]);
    if (s3) expect(s3.calls.filter((c) => c.command === 'DeleteObject').length).toBe(deletes + 1);
  });

  it('answers 404 for a missing object and leaves it out of ZIP downloads', async () => {
    const { b } = await h.owner(); const client = await h.client(b);
    const keep = (await b.upload('/documents', 'kept.csv', csv('kept'), { clientId: client.id }).expect(201)).body.id;
    const lost = (await b.upload('/documents', 'lost.csv', csv('lost'), { clientId: client.id }).expect(201)).body.id;
    await storage.remove(await keyOf(lost));
    expect((await b.get(`/documents/${lost}/file`).expect(404)).body.error.message).toBe('Stored file not found');
    const zip = await bytes(b.post('/documents/zip', { ids: [keep, lost] })).expect(200);
    const body = zip.body as Buffer;
    expect(body.subarray(0, 2).toString()).toBe('PK');
    expect(zip.headers['cache-control']).toBe('private, no-store');
    expect(body.includes('kept.csv')).toBe(true);
    expect(body.includes('MISSING FILES.txt')).toBe(true);
    await b.post('/documents/zip', { ids: [lost] }).expect(404);
  });

  it('streams a ZIP of many files', async () => {
    const { b } = await h.owner(); const client = await h.client(b);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await b.upload('/documents', `file-${i}.csv`, csv(`row ${i} ${unique('x')}`), { clientId: client.id }).expect(201)).body.id);
    const zip = await bytes(b.post('/documents/zip', { ids })).expect(200);
    for (let i = 0; i < 12; i++) expect((zip.body as Buffer).includes(`file-${i}.csv`)).toBe(true);
    expect((zip.body as Buffer).includes('MISSING FILES.txt')).toBe(false);
  });

  it('keeps example attachments and logos in their own scope', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const other = await h.owner();
    const example = (await b.upload('/uploads/examples', 'example.csv', csv('example')).expect(201)).body;
    expect(example.exampleStorageKey).toMatch(new RegExp(`^organizations/${org}/examples/[0-9a-f-]{36}$`));
    const doc = (await b.upload('/documents', 'private.csv', csv('private'), { clientId: client.id }).expect(201)).body.id;
    const template = (key: string) => ({ name: unique('Template'), sections: [{ name: 'S', items: [{ name: 'Item', exampleStorageKey: key, exampleFilename: 'example.csv' }] }] });
    await b.post('/request-templates', template(example.exampleStorageKey)).expect(201);
    // A document is not an example, even in the same organization, and another organization's example is unknown.
    await b.post('/request-templates', template(await keyOf(doc))).expect(400);
    await other.b.post('/request-templates', template(example.exampleStorageKey)).expect(400);
    await b.post('/request-templates', template('../../etc/passwd')).expect(400);
    // Legacy keys do not show their kind, so one used by a document is refused too.
    const legacy = `${org}/2025/${crypto.randomUUID()}`;
    await h.db.exec('UPDATE document_versions SET storage_key = $2 WHERE document_id = $1', [doc, legacy]);
    await b.post('/request-templates', template(legacy)).expect(400);
    await b.post('/request-templates', template(`${org}/2025/${crypto.randomUUID()}`)).expect(201);

    const png = (color: string) => sharp({ create: { width: 40, height: 20, channels: 3, background: color } }).png().toBuffer();
    await b.upload('/organizations/current/logo', 'logo.png', await png('#ff0000')).expect(204);
    const first = (await h.db.get<{ key: string }>('SELECT logo_storage_key AS key FROM organizations WHERE id = $1', [org])).key;
    expect(first).toMatch(new RegExp(`^organizations/${org}/branding/`));
    await b.upload('/organizations/current/logo', 'logo.png', await png('#00ff00')).expect(204);
    const second = (await h.db.get<{ key: string }>('SELECT logo_storage_key AS key FROM organizations WHERE id = $1', [org])).key;
    expect(second).not.toBe(first);
    expect(await storage.exists(first)).toBe(false);
    expect(await storage.exists(second)).toBe(true);
    expect((await b.get('/organizations/current/logo').expect(200)).headers['content-type']).toBe('image/png');
  });

  const category = async (b: Browser, name: string): Promise<string> => (await b.post('/settings/categories', { name }).expect(201)).body.id;
  const itemRequest = async (b: Browser, clientId: string, sectionItems: object[], period = { periodStart: '2026-12-01', periodEnd: '2026-12-31' }) => {
    const id = (await b.post('/requests', { clientId, title: 'Books', dueDate: isoIn(10), ...period, sections: [{ name: 'S', items: sectionItems }], send: true }).expect(201)).body.id;
    return { id, items: (await b.get(`/requests/${id}`)).body.sections[0].items as { id: string }[] };
  };

  it('files documents by accounting period, category and version', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const bank = await category(b, unique('Bank Statements'));
    const r = await itemRequest(b, client.id, [{ name: 'Bank Statement', categoryId: bank }, { name: 'Card Statement', categoryId: bank }, { name: 'Quarterly GST', expectedPeriodStart: '2026-10-01', expectedPeriodEnd: '2026-12-31' }]);
    const [statement, card, quarterly] = r.items as [{ id: string }, { id: string }, { id: string }];
    const bankSlug = (await h.db.get<{ name: string }>('SELECT name FROM document_categories WHERE id = $1', [bank])).name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const base = `organizations/${org}/clients/${client.id}`;

    // The December period decides the folder, whenever the upload happens.
    const doc = (await b.upload(`/documents/requests/${r.id}/items/${statement.id}`, 'december.pdf', await pdf('December statement')).expect(201)).body.id;
    expect(await keyOf(doc, 1)).toBe(`${base}/2026/12/${bankSlug}/${doc}/v1.pdf`);
    // A replacement keeps the document directory and may change format.
    await b.upload(`/documents/requests/${r.id}/items/${statement.id}`, 'december.csv', csv('replacement')).expect(201);
    expect(await keyOf(doc, 2)).toBe(`${base}/2026/12/${bankSlug}/${doc}/v2.csv`);
    // Renaming the category changes nothing for this document, which keeps its directory, but new documents use the new name.
    await h.db.exec('UPDATE document_categories SET name = $2 WHERE id = $1', [bank, unique('Bank & Card Statements')]);
    await b.upload(`/documents/requests/${r.id}/items/${statement.id}`, 'december-final.pdf', await pdf('Final')).expect(201);
    expect(await keyOf(doc, 3)).toBe(`${base}/2026/12/${bankSlug}/${doc}/v3.pdf`);
    const renamed = (await h.db.get<{ name: string }>('SELECT name FROM document_categories WHERE id = $1', [bank])).name.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-');
    const cardDoc = (await b.upload(`/documents/requests/${r.id}/items/${card.id}`, 'card.pdf', await pdf('Card')).expect(201)).body.id;
    expect(await keyOf(cardDoc)).toBe(`${base}/2026/12/${renamed}/${cardDoc}/v1.pdf`);
    // A quarter is filed under its first month; no category gives other-documents.
    const gst = (await b.upload(`/documents/requests/${r.id}/items/${quarterly.id}`, 'gst.pdf', await pdf('GST Q4')).expect(201)).body.id;
    expect(await keyOf(gst)).toBe(`${base}/2026/10/other-documents/${gst}/v1.pdf`);
    // Every version stays downloadable, with its original filename.
    const versions = (await b.get(`/documents/${doc}`)).body.versions as { id: string; versionNumber: number }[];
    const v2 = versions.find((v) => v.versionNumber === 2)!.id;
    const old = await bytes(b.get(`/documents/${doc}/file?version=${v2}&download=true`)).expect(200);
    expect(old.body).toEqual(csv('replacement'));
    expect(old.headers['content-disposition']).toMatch(/filename="december.csv"/);
  });

  it('uses custom category slugs and falls back to the upload month in the organization timezone', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b);
    const odd = await category(b, `  Café & Co. / Receipts!! ${unique('x')}`);
    const dated = (await b.upload('/documents', 'march.csv', csv('march'), { clientId: client.id, categoryId: odd, periodStart: '2026-03-01', periodEnd: '2026-03-31' }).expect(201)).body.id;
    expect(await keyOf(dated)).toMatch(new RegExp(`^organizations/${org}/clients/${client.id}/2026/03/cafe-and-co-receipts-x-[a-z0-9-]+/${dated}/v1\\.csv$`));
    await h.db.exec(`UPDATE organization_settings SET timezone = 'Pacific/Kiritimati' WHERE organization_id = $1`, [org]);
    const undated = (await b.upload('/documents', 'loose.csv', csv('loose'), { clientId: client.id }).expect(201)).body.id;
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Pacific/Kiritimati', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
    const ym = `${parts.find((p) => p.type === 'year')!.value}/${parts.find((p) => p.type === 'month')!.value}`;
    expect(await keyOf(undated)).toBe(`organizations/${org}/clients/${client.id}/${ym}/other-documents/${undated}/v1.csv`);
  });

  it('turns concurrent replacements into distinct versions without overwriting', async () => {
    const { b } = await h.owner(); const client = await h.client(b); const r = await request(b, client.id);
    const doc = (await b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, 'a.pdf', await pdf('v1')).expect(201)).body.id;
    const [x, y] = [await pdf('concurrent x'), await pdf('concurrent y')];
    const results = await Promise.all([x, y].map((data, i) => b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, `c${i}.pdf`, data)));
    expect(results.map((res) => res.status)).toEqual([201, 201]);
    const rows = await h.db.many<{ n: number; key: string }>('SELECT version_number AS n, storage_key AS key FROM document_versions WHERE document_id = $1 ORDER BY version_number', [doc]);
    expect(rows.map((row) => row.n)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.key.split('/').pop())).toEqual(['v1.pdf', 'v2.pdf', 'v3.pdf']);
    const stored = await Promise.all(rows.slice(1).map((row) => storage.read(row.key)));
    expect(stored.map((s) => s.equals(x) || s.equals(y))).toEqual([true, true]);
    expect(stored[0]!.equals(stored[1]!)).toBe(false);
  });

  it('keeps serving documents stored under earlier layouts, and continues their versions in the new layout', async () => {
    const { b, org } = await h.owner(); const client = await h.client(b); const r = await request(b, client.id);
    const v1 = await pdf('Stored before the restructuring');
    const doc = (await b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, 'old.pdf', v1).expect(201)).body.id;
    const firstR2 = `organizations/${org}/clients/${client.id}/documents/${crypto.randomUUID()}`;
    await storage.copy(await keyOf(doc), firstR2);
    await h.db.exec('UPDATE document_versions SET storage_key = $2 WHERE document_id = $1', [doc, firstR2]);
    const loose = (await b.upload('/documents', 'legacy.csv', csv('legacy'), { clientId: client.id }).expect(201)).body.id;
    const legacy = `${org}/2025/${crypto.randomUUID()}`;
    await storage.copy(await keyOf(loose), legacy);
    await h.db.exec('UPDATE document_versions SET storage_key = $2 WHERE document_id = $1', [loose, legacy]);

    expect((await bytes(b.get(`/documents/${doc}/file`)).expect(200)).body).toEqual(v1);
    expect((await bytes(b.get(`/documents/${doc}/file?download=true`)).expect(200)).headers['content-disposition']).toMatch(/^attachment; filename="old.pdf"/);
    expect((await bytes(b.get(`/documents/${loose}/file`)).expect(200)).body).toEqual(csv('legacy'));
    const zip = await bytes(b.post('/documents/zip', { ids: [doc, loose] })).expect(200);
    expect((zip.body as Buffer).includes('MISSING FILES.txt')).toBe(false);

    // The request moves to another period; the replacement still follows the document's own period.
    await h.db.exec(`UPDATE document_requests SET accounting_period_start = '2027-02-01', accounting_period_end = '2027-02-28' WHERE id = $1`, [r.id]);
    const v2 = await pdf('Replacement after the restructuring');
    await b.upload(`/documents/requests/${r.id}/items/${r.itemId}`, 'new.pdf', v2).expect(201);
    expect(await keyOf(doc, 2)).toBe(`organizations/${org}/clients/${client.id}/2026/12/other-documents/${doc}/v2.pdf`);
    expect(await keyOf(doc, 1)).toBe(firstR2);
    const v1Id = ((await b.get(`/documents/${doc}`)).body.versions as { id: string; versionNumber: number }[]).find((v) => v.versionNumber === 1)!.id;
    expect((await bytes(b.get(`/documents/${doc}/file?version=${v1Id}`)).expect(200)).body).toEqual(v1);
    expect(await storage.exists(firstR2)).toBe(true);
  });

  if (provider === 'r2') {
    it('answers 503 while R2 is unreachable, saves nothing, and recovers', async () => {
      const { b } = await h.owner(); const client = await h.client(b);
      const doc = (await b.upload('/documents', 'a.csv', csv('a'), { clientId: client.id }).expect(201)).body.id;
      const count = async (): Promise<number> => (await h.db.get<{ n: number }>('SELECT count(*)::int AS n FROM documents WHERE client_id = $1', [client.id])).n;
      s3!.failAlways(networkError);
      try {
        expect((await b.get(`/documents/${doc}/file`).expect(503)).body.error.code).toBe('STORAGE_UNAVAILABLE');
        await b.post('/documents/zip', { ids: [doc] }).expect(503);
        expect((await b.upload('/documents', 'b.csv', csv('b'), { clientId: client.id }).expect(503)).body.error.code).toBe('STORAGE_UNAVAILABLE');
        expect(await count()).toBe(1);
      } finally { s3!.heal(); }
      // One transient failure is absorbed by the retry.
      s3!.failNext(networkError());
      await b.get(`/documents/${doc}/file`).expect(200);
      await b.upload('/documents', 'b.csv', csv('b'), { clientId: client.id }).expect(201);
      expect(await count()).toBe(2);
    });
  }
});
