import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { AppError } from '../common/errors';
import { AppConfig, resolveR2 } from '../config/app-config';
import { DEFAULT_RETRY, StorageUnavailableError, StoredFileMissingError, describeError, withRetry, type RetryOptions } from './storage-errors';
import { assertValidKey } from './storage-keys';
import { FileStorage, collect, type OpenedFile, type PutOptions, type StoredObjectInfo } from './storage.service';

/** The part of S3Client this class uses, so tests can pass an in-memory fake. */
export interface S3Sender { send(command: unknown): Promise<unknown>; destroy?(): void }
interface GetOutput { Body?: unknown; ContentLength?: number }
interface HeadOutput { ContentLength?: number; ContentType?: string; Metadata?: Record<string, string> }

/** A missing object. A missing bucket is a configuration problem instead, and is reported as unavailable storage. */
const isMissing = (error: unknown): boolean => {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || (e?.$metadata?.httpStatusCode === 404 && e?.name !== 'NoSuchBucket');
};
/** Errors that mean the credentials or bucket are wrong. Retrying cannot help, and the log should say so plainly. */
const MISCONFIGURED = new Set(['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'NoSuchBucket', 'Unauthorized', 'InvalidBucketName']);

/**
 * Cloudflare R2 through its S3-compatible API. The bucket stays private: every read and write goes through the API,
 * after the API's own authentication and tenant checks, and no URL to an object ever leaves the server.
 */
export class R2FileStorage extends FileStorage {
  readonly provider = 'r2';
  readonly bucket: string;
  private readonly client: S3Sender;

  constructor(config: AppConfig, client?: S3Sender, private readonly retry: RetryOptions = DEFAULT_RETRY) {
    super(config);
    const r2 = resolveR2(config.env);
    this.bucket = r2.bucket;
    this.client = client ?? new S3Client({
      region: r2.region,
      endpoint: r2.endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey },
      // Retries happen in this class, which can recreate a file stream for every attempt; the SDK cannot.
      maxAttempts: 1,
      // R2 does not need the SDK's default extra checksums; DocChase verifies SHA-256 itself.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      // requestTimeout is the longest a socket may sit idle, so slow but progressing transfers are not cut off.
      requestHandler: { connectionTimeout: 10_000, requestTimeout: 60_000, httpsAgent: { keepAlive: true, maxSockets: 32 } },
    });
  }

  override async onModuleInit(): Promise<void> {
    await super.onModuleInit();
    // Reported in the background so a slow network never delays startup or the platform's health check.
    void this.checkAccess();
  }
  override onModuleDestroy(): void {
    super.onModuleDestroy();
    this.client.destroy?.();
  }

  /** Asks for an object that cannot exist: "not found" proves the endpoint, credentials and bucket are right. */
  async checkAccess(): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: 'diagnostics/startup-check' }));
      this.logger.log(`Cloudflare R2 storage ready (bucket ${this.bucket})`);
      return true;
    } catch (error) {
      if (isMissing(error)) { this.logger.log(`Cloudflare R2 storage ready (bucket ${this.bucket})`); return true; }
      this.logger.error(`Cloudflare R2 storage is not reachable: ${describeError(error)}. Check the R2_* variables and the token's access to bucket ${this.bucket}.`);
      return false;
    }
  }

  /** One storage operation with bounded retries. Missing objects and deliberate rejections are never retried. */
  private async call<T>(operation: string, key: string, work: () => Promise<T>): Promise<T> {
    try {
      return await withRetry(work, this.retry, (error, attempt) => this.logger.warn(`R2 ${operation} attempt ${attempt} failed, retrying: ${describeError(error)}`));
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isMissing(error)) throw new StoredFileMissingError();
      const name = (error as { name?: string }).name ?? '';
      this.logger.error(`R2 ${operation} failed for ${key}: ${describeError(error)}${MISCONFIGURED.has(name) ? ' (check the R2 credentials and bucket name)' : ''}`);
      throw new StorageUnavailableError();
    }
  }

  async putFile(key: string, sourcePath: string, options: PutOptions = {}): Promise<void> {
    assertValidKey(key);
    const { size } = await fs.stat(sourcePath);
    await this.call('upload', key, async () => {
      // A fresh stream per attempt: a stream that was partly sent cannot be rewound.
      const body = createReadStream(sourcePath);
      try { await this.client.send(this.putCommand(key, body, size, options)); } finally { body.destroy(); }
    });
  }
  async putBuffer(key: string, data: Buffer, options: PutOptions = {}): Promise<void> {
    assertValidKey(key);
    await this.call('upload', key, () => this.client.send(this.putCommand(key, data, data.length, options)));
  }
  private putCommand(key: string, body: Readable | Buffer, size: number, options: PutOptions): PutObjectCommand {
    return new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentLength: size,
      ContentType: options.contentType ?? 'application/octet-stream',
      CacheControl: 'private, no-store',
      ...(options.sha256 ? { Metadata: { sha256: options.sha256 } } : {}),
    });
  }

  async open(key: string): Promise<OpenedFile> {
    assertValidKey(key);
    const out = await this.call('download', key, () => this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key })) as Promise<GetOutput>);
    if (!out.Body) throw new StorageUnavailableError();
    return { stream: out.Body as Readable, size: Number(out.ContentLength ?? 0) };
  }
  /** Retries the whole read, because a transfer that breaks halfway can simply be fetched again. */
  override async read(key: string, maxBytes = this.defaultMaxRead): Promise<Buffer> {
    assertValidKey(key);
    return this.call('download', key, async () => {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key })) as GetOutput;
      const stream = out.Body as Readable | undefined;
      if (!stream) throw new StorageUnavailableError();
      return collect(stream, maxBytes);
    });
  }
  async stat(key: string): Promise<StoredObjectInfo | null> {
    assertValidKey(key);
    try {
      const out = await this.call('stat', key, async () => {
        try { return await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key })) as HeadOutput; } catch (error) { if (isMissing(error)) return null; throw error; }
      });
      return out ? { size: Number(out.ContentLength ?? 0), sha256: out.Metadata?.sha256 ?? null, contentType: out.ContentType ?? null } : null;
    } catch (error) {
      if (error instanceof StoredFileMissingError) return null;
      throw error;
    }
  }
  async remove(key: string): Promise<void> {
    assertValidKey(key);
    await this.call('delete', key, () => this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })));
  }
  /** Server-side copy inside the bucket: no bytes pass through this server. Metadata, including the SHA-256, is kept. */
  async copy(sourceKey: string, targetKey: string): Promise<void> {
    assertValidKey(sourceKey); assertValidKey(targetKey);
    const source = `${this.bucket}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`;
    await this.call('copy', targetKey, () => this.client.send(new CopyObjectCommand({ Bucket: this.bucket, Key: targetKey, CopySource: source, MetadataDirective: 'COPY' })));
  }
}
