import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from 'pg';
import sharp from 'sharp';
import { AppConfig, parseEnv } from '../../src/config/app-config';
import { R2FileStorage } from '../../src/storage/r2-storage.service';
import { migrateLocalStorage, restructureDocuments, rollbackRestructure, type MigrationLine, type RestructureLine } from '../../src/storage/storage-migration';
import { FileStorage } from '../../src/storage/storage.service';
import { FAKE_R2_ENV, FakeS3, networkError } from '../fake-s3';
import { Harness, isoIn, pdf, unique } from '../harness';

let h: Harness; let db: Client;
beforeAll(async () => { h = await Harness.start(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
afterAll(async () => { await db.end(); await h.stop(); });

const uploads = (): string => path.join(h.app.get(AppConfig).storageRoot, 'uploads');
const local = (key: string): string => path.join(uploads(), ...key.split('/'));
/** Rewrites an object to the layout used before R2 support: the file moves and every reference follows. */
const toLegacy = async (org: string, key: string): Promise<string> => {
  const legacy = `${org}/2025/${crypto.randomUUID()}`;
  await fs.mkdir(path.dirname(local(legacy)), { recursive: true });
  await fs.rename(local(key), local(legacy));
  for (const [table, column] of [['document_versions', 'storage_key'], ['organizations', 'logo_storage_key'], ['template_items', 'example_storage_key'], ['request_items', 'example_storage_key']]) {
    await h.db.exec(`UPDATE ${table} SET ${column} = $2 WHERE ${column} = $1`, [key, legacy]);
  }
  return legacy;
};
const docKey = async (id: string): Promise<string> => (await h.db.get<{ key: string }>('SELECT storage_key AS key FROM document_versions WHERE document_id = $1', [id])).key;

it('migrates legacy local objects to R2 safely and repeatably', async () => {
  const { b, org } = await h.owner(); const client = await h.client(b);
  const upload = async (name: string) => (await b.upload('/documents', name, Buffer.from(`name,value\n${unique(name)},1\n`), { clientId: client.id }).expect(201)).body.id as string;
  const [good, lost, corrupt] = [await upload('good.csv'), await upload('lost.csv'), await upload('corrupt.csv')];
  await b.upload('/organizations/current/logo', 'logo.png', await sharp({ create: { width: 40, height: 20, channels: 3, background: '#123456' } }).png().toBuffer()).expect(204);
  const example = (await b.upload('/uploads/examples', 'example.csv', Buffer.from('a,b\n1,2\n')).expect(201)).body;
  await b.post('/request-templates', { name: unique('T'), sections: [{ name: 'S', items: [{ name: 'One', ...example }, { name: 'Two', ...example }] }] }).expect(201);
  const logoKey = (await h.db.get<{ key: string }>('SELECT logo_storage_key AS key FROM organizations WHERE id = $1', [org])).key;

  const legacy = {
    good: await toLegacy(org, await docKey(good)), lost: await toLegacy(org, await docKey(lost)), corrupt: await toLegacy(org, await docKey(corrupt)),
    logo: await toLegacy(org, logoKey), example: await toLegacy(org, example.exampleStorageKey),
  };
  await fs.rm(local(legacy.lost));
  await fs.appendFile(local(legacy.corrupt), 'tampered');

  const s3 = new FakeS3();
  const target = new R2FileStorage(new AppConfig(parseEnv({ ...process.env, ...FAKE_R2_ENV })), s3, { attempts: 3, baseDelayMs: 1 });
  const run = async (execute: boolean) => {
    const lines: MigrationLine[] = [];
    const result = await migrateLocalStorage({ db, target, uploads: uploads(), execute, organizationId: org, log: (l) => lines.push(l) });
    return { ...result, outcome: (key: string) => lines.find((l) => l.key === key)?.outcome };
  };

  const dry = await run(false);
  expect(dry.counts).toEqual({ 'would-migrate': 3, 'missing-local': 1, mismatch: 1 });
  expect(s3.calls).toEqual([]);
  expect(await docKey(good)).toBe(legacy.good);

  const first = await run(true);
  expect(first.counts).toEqual({ migrated: 3, 'missing-local': 1, mismatch: 1 });
  expect([first.outcome(legacy.lost), first.outcome(legacy.corrupt)]).toEqual(['missing-local', 'mismatch']);
  const migratedDoc = await docKey(good);
  // An undated, uncategorized document: the month of its upload in the organization timezone, and other-documents.
  const { ym } = await h.db.get<{ ym: string }>(`SELECT to_char(d.created_at AT TIME ZONE s.timezone, 'YYYY/MM') AS ym FROM documents d JOIN organization_settings s ON s.organization_id = d.organization_id WHERE d.id = $1`, [good]);
  expect(migratedDoc).toBe(`organizations/${org}/clients/${client.id}/${ym}/other-documents/${good}/v1.csv`);
  expect(s3.objects.get(migratedDoc)!.body).toEqual(await fs.readFile(local(legacy.good)));
  expect(s3.objects.get(migratedDoc)!.contentType).toBe('text/csv');
  expect((await h.db.get<{ key: string }>('SELECT logo_storage_key AS key FROM organizations WHERE id = $1', [org])).key).toMatch(new RegExp(`^organizations/${org}/branding/`));
  const examples = await h.db.many<{ key: string }>('SELECT example_storage_key AS key FROM template_items WHERE organization_id = $1 AND example_storage_key IS NOT NULL', [org]);
  expect(examples).toHaveLength(2);
  for (const e of examples) expect(e.key).toBe(`organizations/${org}/examples/${legacy.example.split('/').pop()}`);
  // Originals stay where they were, and records that could not be migrated keep pointing at them.
  for (const key of [legacy.good, legacy.logo, legacy.example, legacy.corrupt]) await expect(fs.stat(local(key))).resolves.toBeTruthy();
  expect(await docKey(lost)).toBe(legacy.lost);
  expect(await docKey(corrupt)).toBe(legacy.corrupt);

  const puts = s3.calls.filter((c) => c.command === 'PutObject').length;
  const again = await run(true);
  expect(again.counts).toEqual({ 'already-in-r2': 3, 'missing-local': 1, mismatch: 1 });
  expect(s3.calls.filter((c) => c.command === 'PutObject').length).toBe(puts);

  // An interrupted run: the object reached R2 but the database was not updated. The rerun finishes without re-uploading.
  await h.db.exec('UPDATE document_versions SET storage_key = $2 WHERE storage_key = $1', [migratedDoc, legacy.good]);
  const resumed = await run(true);
  expect(resumed.outcome(legacy.good)).toBe('migrated');
  expect(await docKey(good)).toBe(migratedDoc);
  expect(s3.calls.filter((c) => c.command === 'PutObject').length).toBe(puts);

  // An object that disappeared from R2 is reported, not hidden.
  s3.objects.delete(migratedDoc);
  expect((await run(false)).outcome(migratedDoc)).toBe('missing-in-r2');
});

it('restructures documents of the first R2 layout safely, repeatably and reversibly', async () => {
  const { b, org } = await h.owner(); const client = await h.client(b);
  const bankName = unique('Bank Statements');
  const bank = (await b.post('/settings/categories', { name: bankName }).expect(201)).body.id;
  const id = (await b.post('/requests', { clientId: client.id, title: 'Books', dueDate: isoIn(10), periodStart: '2026-12-01', periodEnd: '2026-12-31', sections: [{ name: 'S', items: [{ name: 'Bank', categoryId: bank }, { name: 'B' }, { name: 'C' }, { name: 'D' }] }], send: true }).expect(201)).body.id;
  const items = (await b.get(`/requests/${id}`)).body.sections[0].items as { id: string }[];
  const up = async (i: number, text: string) => (await b.upload(`/documents/requests/${id}/items/${items[i]!.id}`, 'file.pdf', await pdf(text)).expect(201)).body.id as string;
  const [A, B, C, D] = [await up(0, 'A1'), await up(1, 'B'), await up(2, 'C'), await up(3, 'D')];
  await up(0, 'A2');

  // Put every version in R2 under the first R2 layout, as production stores them today.
  const s3 = new FakeS3();
  const r2 = new R2FileStorage(new AppConfig(parseEnv({ ...process.env, ...FAKE_R2_ENV })), s3, { attempts: 3, baseDelayMs: 1 });
  const local = h.app.get(FileStorage);
  const old = new Map<string, string>();
  for (const v of await h.db.many<{ id: string; key: string; sha: string; doc: string; n: number }>('SELECT v.id, v.storage_key AS key, v.sha256 AS sha, v.document_id AS doc, v.version_number AS n FROM document_versions v WHERE v.organization_id = $1', [org])) {
    const key = `organizations/${org}/clients/${client.id}/documents/${crypto.randomUUID()}`;
    await r2.putBuffer(key, await local.read(v.key), { sha256: v.sha.trim() });
    await h.db.exec('UPDATE document_versions SET storage_key = $2 WHERE id = $1', [v.id, key]);
    old.set(`${v.doc}/v${v.n}`, key);
  }
  const keys = async (doc: string) => (await h.db.many<{ key: string }>('SELECT storage_key AS key FROM document_versions WHERE document_id = $1 ORDER BY version_number', [doc])).map((r) => r.key);
  const base = `organizations/${org}/clients/${client.id}/2026/12`;
  const bankSlug = bankName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  let lines: RestructureLine[] = [];
  const run = (execute: boolean, storage: FileStorage = r2) => { lines = []; return restructureDocuments({ db, storage, execute, organizationId: org, log: (l) => lines.push(l) }); };
  const copies = () => s3.calls.filter((c) => c.command === 'CopyObject').length;

  const dry = await run(false);
  expect(dry).toEqual({ documents: 4, counts: { 'would-move': 5 } });
  expect(lines.find((l) => l.from === old.get(`${A}/v2`))!.to).toBe(`${base}/${bankSlug}/${A}/v2.pdf`);
  expect(copies()).toBe(0);
  expect(await keys(A)).toEqual([old.get(`${A}/v1`), old.get(`${A}/v2`)]);

  // A different object already sits where C would go, and copying fails for now.
  await r2.putBuffer(`${base}/other-documents/${C}/v1.pdf`, Buffer.from('%PDF-1.4 someone else'));
  s3.failCommand('CopyObject', networkError);
  expect((await run(true)).counts).toEqual({ collision: 1, failed: 4 });
  expect(await keys(A)).toEqual([old.get(`${A}/v1`), old.get(`${A}/v2`)]);
  s3.heal();

  // While D is being copied, a replacement changes its record: D is left alone.
  const changed = `organizations/${org}/clients/${client.id}/documents/${crypto.randomUUID()}`;
  const racing = Object.assign(Object.create(r2) as R2FileStorage, {
    copy: async (from: string, to: string) => { await r2.copy(from, to); if (from === old.get(`${D}/v1`)) await h.db.exec('UPDATE document_versions SET storage_key = $2 WHERE storage_key = $1', [from, changed]); },
  });
  const second = await run(true, racing);
  expect(second.counts).toEqual({ moved: 3, collision: 1, changed: 1 });
  const moved = lines.filter((l) => l.outcome === 'moved');
  expect(await keys(A)).toEqual([`${base}/${bankSlug}/${A}/v1.pdf`, `${base}/${bankSlug}/${A}/v2.pdf`]);
  expect(await keys(B)).toEqual([`${base}/other-documents/${B}/v1.pdf`]);
  expect(await keys(C)).toEqual([old.get(`${C}/v1`)]);
  expect(await keys(D)).toEqual([changed]);
  for (const v of ['v1', 'v2']) expect(s3.objects.get(`${base}/${bankSlug}/${A}/${v}.pdf`)!.body).toEqual(s3.objects.get(old.get(`${A}/${v}`)!)!.body);
  for (const key of old.values()) expect(s3.objects.has(key)).toBe(true);

  const before = copies();
  expect((await run(true)).counts).toEqual({ collision: 1, 'missing-source': 1 });
  expect(copies()).toBe(before);

  expect(await rollbackRestructure({ db, entries: moved, execute: false })).toEqual({ 'would-roll-back': 3 });
  expect(await keys(A)).toEqual([`${base}/${bankSlug}/${A}/v1.pdf`, `${base}/${bankSlug}/${A}/v2.pdf`]);
  expect(await rollbackRestructure({ db, entries: moved, execute: true })).toEqual({ 'rolled-back': 3 });
  expect(await keys(A)).toEqual([old.get(`${A}/v1`), old.get(`${A}/v2`)]);
  expect(await keys(B)).toEqual([old.get(`${B}/v1`)]);
  expect(await rollbackRestructure({ db, entries: moved, execute: true })).toEqual({ skipped: 3 });
});
