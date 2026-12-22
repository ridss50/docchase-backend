import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import { AppConfig, parseEnv, resolveR2 } from '../../src/config/app-config';
import { R2FileStorage } from '../../src/storage/r2-storage.service';
import { StorageUnavailableError, StoredFileMissingError, StoredFileTooLargeError, isTransient, withRetry } from '../../src/storage/storage-errors';
import { InvalidStorageKeyError, assertValidKey, isExampleKeyOf, isLegacyKey, keyOrganization, migratedKey, newKey } from '../../src/storage/storage-keys';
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

describe('storage keys', () => {
  it('builds tenant-scoped keys from server-generated ids only', () => {
    const doc = newKey(ORG, { kind: 'document', clientId: CLIENT });
    expect(doc).toMatch(new RegExp(`^organizations/${ORG}/clients/${CLIENT}/documents/[0-9a-f-]{36}$`));
    expect(newKey(ORG, { kind: 'example' })).toMatch(new RegExp(`^organizations/${ORG}/examples/`));
    expect(newKey(ORG, { kind: 'branding' })).toMatch(new RegExp(`^organizations/${ORG}/branding/`));
    expect(newKey(ORG, { kind: 'example' })).not.toBe(newKey(ORG, { kind: 'example' }));
    expect(keyOrganization(doc)).toBe(ORG);
  });
  it('refuses traversal, foreign shapes and user-supplied ids', () => {
    for (const bad of ['../etc/passwd', `organizations/${ORG}/../${OTHER}/examples/${randomUUID()}`, `organizations/${ORG}/examples/${randomUUID()}/../../x`, `/organizations/${ORG}/examples/${randomUUID()}`, `organizations/${ORG}/examples/name.pdf`, `organizations/${ORG}/exports/${randomUUID()}`, `${ORG}/2026/${randomUUID()}/x`, '']) {
      expect(() => assertValidKey(bad)).toThrow(InvalidStorageKeyError);
    }
    expect(() => newKey('../x', { kind: 'example' })).toThrow(InvalidStorageKeyError);
    expect(() => newKey(ORG, { kind: 'document', clientId: 'client/../../x' })).toThrow(InvalidStorageKeyError);
  });
  it('accepts example keys only of the same organization and of the example kind', () => {
    expect(isExampleKeyOf(ORG, newKey(ORG, { kind: 'example' }))).toBe(true);
    expect(isExampleKeyOf(OTHER, newKey(ORG, { kind: 'example' }))).toBe(false);
    expect(isExampleKeyOf(ORG, newKey(ORG, { kind: 'document', clientId: CLIENT }))).toBe(false);
    expect(isExampleKeyOf(ORG, newKey(ORG, { kind: 'branding' }))).toBe(false);
    expect(isExampleKeyOf(ORG, `${ORG}/2026/${randomUUID()}`)).toBe(true);
    expect(isExampleKeyOf(ORG, `${OTHER}/2026/${randomUUID()}`)).toBe(false);
  });
  it('maps legacy keys to the current layout deterministically', () => {
    const object = randomUUID(); const legacy = `${ORG}/2025/${object}`;
    expect(isLegacyKey(legacy)).toBe(true);
    const target = migratedKey(legacy, { kind: 'document', clientId: CLIENT });
    expect(target).toBe(`organizations/${ORG}/clients/${CLIENT}/documents/${object}`);
    expect(migratedKey(legacy, { kind: 'document', clientId: CLIENT })).toBe(target);
    expect(() => assertValidKey(target)).not.toThrow();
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
    expect(parseEnv({ ...BASE, NODE_ENV: 'production', ...FAKE_R2_ENV }).STORAGE_PROVIDER).toBe('r2');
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
    const key = await storage.storeBuffer(ORG, data, { kind: 'document', clientId: CLIENT }, { sha256: sha(data), contentType: 'text/csv' });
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
    const key = await storage.store(ORG, file, { kind: 'document', clientId: CLIENT });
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
