import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import { AppConfig, parseEnv, resolveR2 } from '../../src/config/app-config';
import { R2FileStorage } from '../../src/storage/r2-storage.service';
import { StorageUnavailableError, StoredFileMissingError, StoredFileTooLargeError, isTransient, withRetry } from '../../src/storage/storage-errors';
import { FALLBACK_CATEGORY, categorySlug, monthInTimezone, monthOfDate, slugify, storageMonthFor, type RowQuery } from '../../src/storage/document-layout';
import { InvalidStorageKeyError, assertValidKey, brandingKey, directoryOfDocumentKey, documentDirectory, documentVersionKey, exportKey, isDocumentKey, isExampleKeyOf, isLegacyKey, isOldDocumentLayout, keyOrganization, migratedKey, newKey, quarantineKey, type DocumentLocation } from '../../src/storage/storage-keys';
import { createFileStorage } from '../../src/storage/storage.module';
import { LocalFileStorage, collect } from '../../src/storage/storage.service';
import { FAKE_R2_ENV, FakeS3, accessDenied, networkError } from '../fake-s3';

const ORG = randomUUID(); const OTHER = randomUUID(); const CLIENT = randomUUID();
const BASE = { DATABASE_URL: 'postgresql://u:p@localhost:5432/docchase_test', SESSION_SECRET: 'x'.repeat(32) };
const sha = (d: Buffer): string => createHash('sha256').update(d).digest('hex');
const errorOf = (fn: () => unknown): Error => { try { fn(); } catch (e) { return e as Error; } throw new Error('did not throw'); };

beforeAll(() => Logger.overrideLogger(false));
afterAll(() => Logger.overrideLogger(['log', 'warn', 'error']));
let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docchase-storage-')); });
afterEach(() => fs.rm(dir, { recursive: true, force: true }));
const configFor = (extra: Record<string, string> = {}): AppConfig => new AppConfig(parseEnv({ ...BASE, STORAGE_DIR: dir, ...extra }));
const fastRetry = { attempts: 3, baseDelayMs: 1 };
const r2With = (s3: FakeS3): R2FileStorage => new R2FileStorage(configFor(FAKE_R2_ENV), s3, fastRetry);

const DOC = randomUUID();
const docDir = (over: Partial<DocumentLocation> = {}): string => documentDirectory({ organizationId: ORG, clientId: CLIENT, documentId: DOC, period: { year: 2026, month: 12 }, categorySlug: 'bank-statements', ...over });

describe('storage keys', () => {
  it('builds accounting-period document keys from validated parts only', () => {
    expect(documentVersionKey(docDir(), 1, 'pdf')).toBe(`organizations/${ORG}/clients/${CLIENT}/2026/12/bank-statements/${DOC}/v1.pdf`);
    expect(documentVersionKey(docDir(), 2, 'PDF')).toBe(`organizations/${ORG}/clients/${CLIENT}/2026/12/bank-statements/${DOC}/v2.pdf`);
    expect(documentVersionKey(docDir({ period: { year: 2027, month: 3 } }), 3, 'csv')).toMatch(/\/2027\/03\/bank-statements\/[0-9a-f-]{36}\/v3\.csv$/);
    for (const key of [documentVersionKey(docDir(), 1, 'pdf'), newKey(ORG, { kind: 'example' }), brandingKey(ORG), quarantineKey(ORG, 'png'), exportKey(ORG, randomUUID(), 'documents.zip')]) {
      expect(() => assertValidKey(key)).not.toThrow();
      expect(keyOrganization(key)).toBe(ORG);
      expect(key).not.toContain('docchase-');
    }
    expect(brandingKey(ORG)).toMatch(new RegExp(`^organizations/${ORG}/branding/[0-9a-f-]{36}$`));
    expect(quarantineKey(ORG, 'png')).toMatch(new RegExp(`^organizations/${ORG}/quarantine/[0-9a-f-]{36}\\.png$`));
    expect(newKey(ORG, { kind: 'example' })).not.toBe(newKey(ORG, { kind: 'example' }));
  });
  it('refuses invalid ids, periods, slugs, versions, extensions and names', () => {
    expect(() => docDir({ clientId: 'client/../../x' })).toThrow(InvalidStorageKeyError);
    expect(() => docDir({ documentId: '../x' })).toThrow(InvalidStorageKeyError);
    expect(() => docDir({ period: { year: 2026, month: 13 } })).toThrow(InvalidStorageKeyError);
    expect(() => docDir({ period: { year: 2026, month: 0 } })).toThrow(InvalidStorageKeyError);
    for (const slug of ['..', 'Bank Statements', 'a/b', '-x', 'x-', '', 'a'.repeat(61)]) expect(() => docDir({ categorySlug: slug })).toThrow(InvalidStorageKeyError);
    expect(() => documentVersionKey(docDir(), 0, 'pdf')).toThrow(InvalidStorageKeyError);
    expect(() => documentVersionKey(docDir(), 1, 'exe')).toThrow(InvalidStorageKeyError);
    expect(() => documentVersionKey(`${docDir()}/..`, 1, 'pdf')).toThrow(InvalidStorageKeyError);
    expect(() => exportKey(ORG, randomUUID(), '../x.zip')).toThrow(InvalidStorageKeyError);
    expect(() => newKey('../x', { kind: 'example' })).toThrow(InvalidStorageKeyError);
    for (const bad of ['../etc/passwd', `organizations/${ORG}/../${OTHER}/examples/${randomUUID()}`, `organizations/${ORG}/examples/${randomUUID()}/../../x`, `/organizations/${ORG}/examples/${randomUUID()}`, `organizations/${ORG}/examples/name.pdf`,
      `organizations/${ORG}/exports/${randomUUID()}`, `${ORG}/2026/${randomUUID()}/x`, `${docDir()}/v1.exe`, `${docDir()}/v01.pdf`, `${docDir()}/../v1.pdf`, `docchase-documents/${docDir()}/v1.pdf`, '']) {
      expect(() => assertValidKey(bad)).toThrow(InvalidStorageKeyError);
    }
  });
  it('keeps reading the keys of earlier layouts', () => {
    const firstR2 = `organizations/${ORG}/clients/${CLIENT}/documents/${randomUUID()}`;
    const legacy = `${ORG}/2025/${randomUUID()}`;
    for (const key of [firstR2, legacy]) { expect(() => assertValidKey(key)).not.toThrow(); expect(isOldDocumentLayout(key)).toBe(true); expect(isDocumentKey(key)).toBe(false); }
    expect(isOldDocumentLayout(documentVersionKey(docDir(), 1, 'pdf'))).toBe(false);
    expect(isLegacyKey(legacy)).toBe(true);
  });
  it('finds the directory of an existing version only for the same document', () => {
    const key = documentVersionKey(docDir(), 1, 'pdf');
    expect(directoryOfDocumentKey(key, { organizationId: ORG, clientId: CLIENT, documentId: DOC })).toBe(docDir());
    expect(directoryOfDocumentKey(key, { organizationId: OTHER, clientId: CLIENT, documentId: DOC })).toBeNull();
    expect(directoryOfDocumentKey(key, { organizationId: ORG, clientId: CLIENT, documentId: randomUUID() })).toBeNull();
    expect(directoryOfDocumentKey(`organizations/${ORG}/clients/${CLIENT}/documents/${DOC}`, { organizationId: ORG, clientId: CLIENT, documentId: DOC })).toBeNull();
  });
  it('accepts example keys only of the same organization and of the example kind', () => {
    expect(isExampleKeyOf(ORG, newKey(ORG, { kind: 'example' }))).toBe(true);
    expect(isExampleKeyOf(OTHER, newKey(ORG, { kind: 'example' }))).toBe(false);
    expect(isExampleKeyOf(ORG, documentVersionKey(docDir(), 1, 'pdf'))).toBe(false);
    expect(isExampleKeyOf(ORG, `organizations/${ORG}/clients/${CLIENT}/documents/${randomUUID()}`)).toBe(false);
    expect(isExampleKeyOf(ORG, brandingKey(ORG))).toBe(false);
    expect(isExampleKeyOf(ORG, `${ORG}/2026/${randomUUID()}`)).toBe(true);
    expect(isExampleKeyOf(ORG, `${OTHER}/2026/${randomUUID()}`)).toBe(false);
  });
  it('maps legacy examples and logos to the current layout deterministically', () => {
    const object = randomUUID(); const legacy = `${ORG}/2025/${object}`;
    expect(migratedKey(legacy, { kind: 'example' })).toBe(`organizations/${ORG}/examples/${object}`);
    expect(migratedKey(legacy, { kind: 'branding' })).toBe(`organizations/${ORG}/branding/${object}`);
  });
});

describe('document layout', () => {
  const cat = (name: string, created = '2026-01-01T00:00:00Z', id = randomUUID()) => ({ id, name, created });
  it('makes readable, safe category slugs', () => {
    const cases: [string, string][] = [['Bank Statements', 'bank-statements'], ['GST Returns', 'gst-returns'], ['Purchase Invoices', 'purchase-invoices'], ['Other Documents', 'other-documents'],
      ['  Café & Co. / Receipts!! ', 'cafe-and-co-receipts'], ['../../etc/passwd', 'etc-passwd'], ['Q1   2026 -- VAT', 'q1-2026-vat'], ['ÉTATS FINANCIERS', 'etats-financiers']];
    for (const [name, slug] of cases) expect(slugify(name)).toBe(slug);
    expect(slugify('x'.repeat(100))).toHaveLength(60);
    expect(slugify(`${'a'.repeat(59)} b`)).toBe('a'.repeat(59));
    const chinese = cat('收据');
    expect(categorySlug(chinese.id, [chinese])).toBe(`category-${chinese.id.slice(0, 8)}`);
  });
  it('keeps duplicate slugs apart, the oldest category keeping the plain slug', () => {
    const older = cat('GST Returns', '2026-01-01T00:00:00Z'); const newer = cat('GST-Returns', '2026-02-01T00:00:00Z');
    expect(categorySlug(older.id, [newer, older])).toBe('gst-returns');
    expect(categorySlug(newer.id, [newer, older])).toBe(`gst-returns-${newer.id.slice(0, 8)}`);
    expect(categorySlug(randomUUID(), [older])).toBe(FALLBACK_CATEGORY);
  });
  it('uses the start month of the accounting period, zero-padded', async () => {
    const none: RowQuery = async () => { throw new Error('no query expected'); };
    const january2027 = new Date('2027-01-15T10:00:00Z');
    expect(await storageMonthFor(none, ORG, '2026-12-01', january2027)).toEqual({ year: 2026, month: 12 });
    expect(await storageMonthFor(none, ORG, '2026-03-01', january2027)).toEqual({ year: 2026, month: 3 });
    expect(await storageMonthFor(none, ORG, '2026-10-01', january2027)).toEqual({ year: 2026, month: 10 });
    expect(await storageMonthFor(none, ORG, '2025-04-01', january2027)).toEqual({ year: 2025, month: 4 });
    expect(documentVersionKey(docDir({ period: monthOfDate('2026-03-01') }), 1, 'pdf')).toContain('/2026/03/');
  });
  it('falls back to the upload month in the organization timezone, then UTC, never the server timezone', async () => {
    const zone = (tz: string | null): RowQuery => async () => (tz === null ? [] : [{ tz }]);
    const newYearsEveUtc = new Date('2026-12-31T20:00:00Z');
    expect(await storageMonthFor(zone('Asia/Kolkata'), ORG, null, newYearsEveUtc)).toEqual({ year: 2027, month: 1 });
    expect(await storageMonthFor(zone('America/New_York'), ORG, null, newYearsEveUtc)).toEqual({ year: 2026, month: 12 });
    expect(await storageMonthFor(zone('Not/AZone'), ORG, null, newYearsEveUtc)).toEqual({ year: 2026, month: 12 });
    expect(await storageMonthFor(zone(null), ORG, null, new Date('2027-01-01T00:30:00Z'))).toEqual({ year: 2027, month: 1 });
    expect(monthInTimezone(new Date('2026-06-30T23:30:00Z'), 'Pacific/Kiritimati')).toEqual({ year: 2026, month: 7 });
  });
});

describe('storage configuration', () => {
  it('defaults to local storage in development and test', () => {
    expect(parseEnv(BASE).STORAGE_PROVIDER).toBe('local');
    expect(parseEnv({ ...BASE, NODE_ENV: 'test', STORAGE_PROVIDER: '' }).STORAGE_PROVIDER).toBe('local');
    expect(createFileStorage(configFor())).toBeInstanceOf(LocalFileStorage);
  });
  it('never falls back to local storage silently in production', () => {
    expect(() => parseEnv({ ...BASE, NODE_ENV: 'production' })).toThrow(/STORAGE_PROVIDER: must be set in production/);
    expect(parseEnv({ ...BASE, NODE_ENV: 'production', WEB_URL: 'https://app.example.com', API_URL: 'https://api.example.com', ...FAKE_R2_ENV }).STORAGE_PROVIDER).toBe('r2');
  });
  it('names every missing R2 variable without repeating any value', () => {
    const secret = 'super-secret-value-that-must-not-leak';
    const message = errorOf(() => parseEnv({ ...BASE, STORAGE_PROVIDER: 'r2', R2_SECRET_ACCESS_KEY: secret, R2_BUCKET_NAME: 'docchase-documents' })).message;
    expect(message).toMatch(/R2_ACCOUNT_ID: is required when STORAGE_PROVIDER=r2/);
    expect(message).toMatch(/R2_ACCESS_KEY_ID: is required/);
    expect(message).not.toMatch(/R2_SECRET_ACCESS_KEY/);
    expect(message).not.toContain(secret);
    expect(() => parseEnv({ ...BASE, ...FAKE_R2_ENV, R2_ACCESS_KEY_ID: '   ' })).toThrow(/R2_ACCESS_KEY_ID: is required/);
    expect(() => parseEnv({ ...BASE, STORAGE_PROVIDER: 's3' })).toThrow(/STORAGE_PROVIDER must be "local" or "r2"/);
  });
  it('accepts the endpoint as the dashboard shows it and rejects anything else', () => {
    const account = FAKE_R2_ENV.R2_ACCOUNT_ID;
    expect(resolveR2({ ...FAKE_R2_ENV, R2_ENDPOINT: undefined }).endpoint).toBe(`https://${account}.r2.cloudflarestorage.com`);
    expect(resolveR2({ ...FAKE_R2_ENV, R2_ENDPOINT: `https://${account}.r2.cloudflarestorage.com/docchase-test` }).endpoint).toBe(`https://${account}.r2.cloudflarestorage.com`);
    for (const bad of ['http://example.com', `https://${account}.r2.cloudflarestorage.com/other-bucket`, 'not a url', `https://key:secret@${account}.r2.cloudflarestorage.com`]) {
      const message = errorOf(() => parseEnv({ ...BASE, ...FAKE_R2_ENV, R2_ENDPOINT: bad })).message;
      expect(message).toMatch(/R2_ENDPOINT: must be the S3 API URL/);
      expect(message).not.toContain('secret@');
    }
    expect(resolveR2({ ...FAKE_R2_ENV, R2_REGION: undefined }).region).toBe('auto');
  });
});

describe('bounded retries', () => {
  it('retries transient failures and stops after the limit', async () => {
    let calls = 0;
    await expect(withRetry(async () => { calls++; if (calls < 3) throw networkError(); return 'ok'; }, fastRetry)).resolves.toBe('ok');
    calls = 0;
    await expect(withRetry(async () => { calls++; throw networkError(); }, fastRetry)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(calls).toBe(3);
  });
  it('does not retry deliberate rejections', async () => {
    let calls = 0;
    await expect(withRetry(async () => { calls++; throw accessDenied(); }, fastRetry)).rejects.toThrow('AccessDenied');
    expect(calls).toBe(1);
    expect(isTransient(Object.assign(new Error(), { $metadata: { httpStatusCode: 503 } }))).toBe(true);
    expect(isTransient(Object.assign(new Error(), { $metadata: { httpStatusCode: 429 } }))).toBe(true);
    expect(isTransient(Object.assign(new Error(), { $metadata: { httpStatusCode: 404 } }))).toBe(false);
    expect(isTransient(new StoredFileMissingError())).toBe(false);
  });
});

describe('R2 storage (mocked S3 API)', () => {
  it('stores, describes, streams, reads and deletes an object', async () => {
    const s3 = new FakeS3(); const storage = r2With(s3);
    const data = Buffer.from('hello r2');
    const key = await storage.storeBuffer(ORG, data, { kind: 'example' }, { sha256: sha(data), contentType: 'text/csv' });
    expect(s3.objects.get(key)).toMatchObject({ contentType: 'text/csv', cacheControl: 'private, no-store', metadata: { sha256: sha(data) } });
    expect(await storage.stat(key)).toEqual({ size: data.length, sha256: sha(data), contentType: 'text/csv' });
    const opened = await storage.open(key);
    expect(opened.size).toBe(data.length);
    expect(await collect(opened.stream, 1024)).toEqual(data);
    expect(await storage.read(key)).toEqual(data);
    await storage.remove(key);
    expect(await storage.exists(key)).toBe(false);
  });
  it('streams a file upload and recreates the stream when retrying', async () => {
    const s3 = new FakeS3(); const storage = r2With(s3);
    const file = path.join(dir, 'upload.bin'); const data = Buffer.alloc(300_000, 7);
    await fs.writeFile(file, data);
    s3.failNext(networkError());
    const key = await storage.store(ORG, file, { kind: 'example' });
    expect(s3.calls.filter((c) => c.command === 'PutObject')).toHaveLength(2);
    expect(s3.objects.get(key)!.body).toEqual(data);
    expect(await fs.readFile(file)).toEqual(data);
  });
  it('reports a missing object as not found, without retrying', async () => {
    const s3 = new FakeS3(); const storage = r2With(s3);
    const key = newKey(ORG, { kind: 'example' });
    await expect(storage.open(key)).rejects.toBeInstanceOf(StoredFileMissingError);
    await expect(storage.read(key)).rejects.toBeInstanceOf(StoredFileMissingError);
    expect(await storage.stat(key)).toBeNull();
    expect(s3.calls.filter((c) => c.command === 'GetObject')).toHaveLength(2);
  });
  it('turns connection failures into a 503 after bounded retries', async () => {
    const s3 = new FakeS3(); const storage = r2With(s3);
    s3.failAlways(networkError);
    const key = newKey(ORG, { kind: 'example' });
    await expect(storage.open(key)).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(s3.calls).toHaveLength(3);
    await expect(storage.putBuffer(key, Buffer.from('x'))).rejects.toMatchObject({ status: 503, code: 'STORAGE_UNAVAILABLE' });
    await expect(storage.stat(key)).rejects.toBeInstanceOf(StorageUnavailableError);
  });
  it('does not retry bad credentials, and discard never throws', async () => {
    const s3 = new FakeS3(); const storage = r2With(s3);
    s3.failAlways(accessDenied);
    const key = newKey(ORG, { kind: 'example' });
    await expect(storage.remove(key)).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(s3.calls).toHaveLength(1);
    await expect(storage.discard(key)).resolves.toBeUndefined();
    expect(await storage.checkAccess()).toBe(false);
    s3.heal();
    expect(await storage.checkAccess()).toBe(true);
  });
  it('refuses to buffer more than the limit, and refuses invalid keys before any request', async () => {
    const s3 = new FakeS3(); const storage = r2With(s3);
    const key = await storage.storeBuffer(ORG, Buffer.alloc(2048), { kind: 'example' });
    await expect(storage.read(key, 1024)).rejects.toBeInstanceOf(StoredFileTooLargeError);
    const before = s3.calls.length;
    await expect(storage.open(`organizations/${ORG}/../x`)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    expect(s3.calls.length).toBe(before);
  });
  it('closes the client on shutdown', () => {
    const s3 = new FakeS3();
    r2With(s3).onModuleDestroy();
    expect(s3.destroyed).toBe(true);
  });
});

describe('local storage', () => {
  it('stores copies without consuming the source, and never overwrites', async () => {
    const storage = new LocalFileStorage(configFor()); await storage.onModuleInit();
    const file = path.join(dir, 'a.upload'); await fs.writeFile(file, 'abc');
    const key = await storage.store(ORG, file, { kind: 'example' });
    expect(await fs.readFile(file, 'utf8')).toBe('abc');
    expect((await storage.read(key)).toString()).toBe('abc');
    expect(await storage.stat(key)).toMatchObject({ size: 3 });
    await expect(storage.putFile(key, file)).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(storage.putBuffer(key, Buffer.from('x'))).rejects.toMatchObject({ code: 'EEXIST' });
    await storage.remove(key);
    await expect(storage.open(key)).rejects.toBeInstanceOf(StoredFileMissingError);
    expect(await storage.stat(key)).toBeNull();
    storage.onModuleDestroy();
  });
  it('still reads legacy keys written before this change', async () => {
    const storage = new LocalFileStorage(configFor());
    const legacy = `${ORG}/2025/${randomUUID()}`;
    await fs.mkdir(path.join(dir, 'uploads', ORG, '2025'), { recursive: true });
    await fs.writeFile(path.join(dir, 'uploads', ...legacy.split('/')), 'old');
    expect((await storage.read(legacy)).toString()).toBe('old');
  });
  it('cleans only old temporary uploads', async () => {
    const storage = new LocalFileStorage(configFor()); await storage.onModuleInit();
    const temp = path.join(dir, 'temporary');
    await fs.writeFile(path.join(temp, 'old.upload'), 'x'); await fs.writeFile(path.join(temp, 'new.upload'), 'x'); await fs.writeFile(path.join(temp, 'keep.txt'), 'x');
    const old = new Date(Date.now() - 2 * 86_400_000);
    await fs.utimes(path.join(temp, 'old.upload'), old, old);
    expect(await storage.cleanTemporary(86_400_000)).toBe(1);
    expect((await fs.readdir(temp)).sort()).toEqual(['keep.txt', 'new.upload']);
    storage.onModuleDestroy();
  });
});
