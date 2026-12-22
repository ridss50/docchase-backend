import { constants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { StoredFileMissingError, StoredFileTooLargeError, describeError } from './storage-errors';
import { assertValidKey, newKey, type StorageScope } from './storage-keys';

export type StorageProvider = 'local' | 'r2';
export interface PutOptions { sha256?: string; contentType?: string }
export interface StoredObjectInfo { size: number; sha256: string | null; contentType: string | null }
export interface OpenedFile { stream: Readable; size: number }

const HOUR = 3_600_000;
/** Temporary uploads older than this can only be left over from a crash: a request never takes that long. */
export const TEMPORARY_MAX_AGE_MS = 24 * HOUR;

/** Collects a stream into memory, refusing to hold more than `maxBytes`. */
export async function collect(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += (chunk as Buffer).length;
    if (total > maxBytes) { stream.destroy(); throw new StoredFileTooLargeError(); }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Everything the application needs from permanent file storage. Two implementations exist: LocalFileStorage for
 * development and tests, and R2FileStorage (Cloudflare R2) for production. Uploads always arrive in the local
 * temporary directory first and only reach permanent storage after inspection, whichever implementation is active.
 */
export abstract class FileStorage implements OnModuleInit, OnModuleDestroy {
  abstract readonly provider: StorageProvider;
  protected readonly logger = new Logger('Storage');
  private sweeper: NodeJS.Timeout | undefined;
  protected constructor(protected readonly config: AppConfig) {}

  /** Copies a local file to `key` without changing the file. Large files are streamed, never held in memory. */
  abstract putFile(key: string, sourcePath: string, options?: PutOptions): Promise<void>;
  abstract putBuffer(key: string, data: Buffer, options?: PutOptions): Promise<void>;
  /** A stream of the object. Throws StoredFileMissingError when it does not exist. */
  abstract open(key: string): Promise<OpenedFile>;
  /** Size and checksum of the object, or null when it does not exist. */
  abstract stat(key: string): Promise<StoredObjectInfo | null>;
  /** Deletes the object. Deleting a missing object is not an error. */
  abstract remove(key: string): Promise<void>;
  /** Copies an object inside storage without passing its bytes through this server. The source stays. */
  abstract copy(sourceKey: string, targetKey: string): Promise<void>;

  /** The largest object read() holds in memory unless told otherwise: the upload limit plus a margin. */
  protected get defaultMaxRead(): number { return (this.config.env.MAX_UPLOAD_MB + 1) * 1024 * 1024; }

  /** Reads a whole object into memory. Only for bounded files, such as one upload or a logo. */
  async read(key: string, maxBytes = this.defaultMaxRead): Promise<Buffer> {
    const { stream, size } = await this.open(key);
    if (size > maxBytes) { stream.destroy(); throw new StoredFileTooLargeError(); }
    return collect(stream, maxBytes);
  }
  async exists(key: string): Promise<boolean> { return (await this.stat(key)) !== null; }

  /** Copies an inspected temporary file into permanent storage under a new key and returns the key. */
  async store(organizationId: string, temporaryPath: string, scope: StorageScope, options?: PutOptions): Promise<string> {
    const key = newKey(organizationId, scope);
    await this.putFile(key, temporaryPath, options);
    return key;
  }
  async storeBuffer(organizationId: string, data: Buffer, scope: StorageScope, options?: PutOptions): Promise<string> {
    const key = newKey(organizationId, scope);
    await this.putBuffer(key, data, options);
    return key;
  }
  /**
   * Compensating cleanup after a failed save, or removal of a replaced object. Never throws: the original error
   * matters more, and an object left behind is only wasted space, never a broken record.
   */
  async discard(key: string): Promise<void> {
    try { await this.remove(key); } catch (error) { this.logger.warn(`Could not remove unreferenced object ${key}: ${describeError(error)}`); }
  }

  async onModuleInit(): Promise<void> {
    await fs.mkdir(this.config.temporaryDir, { recursive: true });
    // The worker also sweeps on its schedule, but production may run the API alone, so the API sweeps too.
    await this.cleanTemporary(TEMPORARY_MAX_AGE_MS).catch(() => 0);
    this.sweeper = setInterval(() => void this.cleanTemporary(TEMPORARY_MAX_AGE_MS).catch(() => 0), HOUR);
    this.sweeper.unref();
  }
  onModuleDestroy(): void { clearInterval(this.sweeper); }

  /** Removes temporary uploads left behind by a crash. Requests remove their own files when they finish. */
  async cleanTemporary(olderThanMs: number): Promise<number> {
    let removed = 0;
    const names = await fs.readdir(this.config.temporaryDir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith('.upload')) continue;
      const file = path.join(this.config.temporaryDir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > olderThanMs) { await fs.rm(file, { force: true }); removed++; }
    }
    return removed;
  }
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Files under STORAGE_DIR/uploads. For development and tests, or a server whose disk survives restarts. */
@Injectable()
export class LocalFileStorage extends FileStorage {
  readonly provider = 'local';
  private readonly uploads: string;
  constructor(config: AppConfig) {
    super(config);
    this.uploads = path.join(config.storageRoot, 'uploads');
  }
  override async onModuleInit(): Promise<void> {
    await fs.mkdir(this.uploads, { recursive: true });
    await super.onModuleInit();
  }
  /** Keys are re-checked on every use and resolved inside the uploads directory, so a tampered key cannot leave it. */
  private resolve(key: string): string {
    assertValidKey(key);
    const target = path.resolve(this.uploads, ...key.split('/'));
    if (!target.startsWith(this.uploads + path.sep)) throw new Error('Invalid storage key');
    return target;
  }
  async putFile(key: string, sourcePath: string): Promise<void> {
    const target = this.resolve(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(sourcePath, target, constants.COPYFILE_EXCL);
  }
  async putBuffer(key: string, data: Buffer): Promise<void> {
    const target = this.resolve(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data, { flag: 'wx' });
  }
  async open(key: string): Promise<OpenedFile> {
    const target = this.resolve(key);
    const stat = await fs.stat(target).catch((e: unknown) => { if (missing(e)) throw new StoredFileMissingError(); throw e; });
    return { stream: createReadStream(target), size: stat.size };
  }
  async stat(key: string): Promise<StoredObjectInfo | null> {
    const stat = await fs.stat(this.resolve(key)).catch((e: unknown) => { if (missing(e)) return null; throw e; });
    return stat ? { size: stat.size, sha256: null, contentType: null } : null;
  }
  async remove(key: string): Promise<void> { await fs.rm(this.resolve(key), { force: true }); }
  async copy(sourceKey: string, targetKey: string): Promise<void> {
    const source = this.resolve(sourceKey); const target = this.resolve(targetKey);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target, constants.COPYFILE_EXCL).catch((e: unknown) => { if (missing(e)) throw new StoredFileMissingError(); throw e; });
  }
}
