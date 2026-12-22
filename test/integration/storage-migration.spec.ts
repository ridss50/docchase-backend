import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from 'pg';
import sharp from 'sharp';
import { AppConfig, parseEnv } from '../../src/config/app-config';
import { R2FileStorage } from '../../src/storage/r2-storage.service';
import { migrateLocalStorage, type MigrationLine } from '../../src/storage/storage-migration';
import { FAKE_R2_ENV, FakeS3 } from '../fake-s3';
import { Harness, unique } from '../harness';

let h: Harness; let db: Client;
beforeAll(async () => { h = await Harness.start(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
afterAll(async () => { await db.end(); await h.stop(); });

const uploads = (): string => path.join(h.app.get(AppConfig).storageRoot, 'uploads');
const local = (key: string): string => path.join(uploads(), ...key.split('/'));
/** Rewrites an object to the layout used before R2 support: the file moves and every reference follows. */
const toLegacy = async (org: string, key: string): Promise<string> => {
  const legacy = `${org}/2025/${key.split('/').pop()}`;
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
  expect(migratedDoc).toBe(`organizations/${org}/clients/${client.id}/documents/${legacy.good.split('/').pop()}`);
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
