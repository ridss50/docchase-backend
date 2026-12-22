import { Readable } from 'node:stream';
import type { S3Sender } from '../src/storage/r2-storage.service';

interface StoredObject { body: Buffer; contentType?: string; metadata?: Record<string, string>; cacheControl?: string }
type Fault = Error | ((command: string) => Error | undefined);

const awsError = (name: string, status: number): Error => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
export const networkError = (): Error => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
export const accessDenied = (): Error => awsError('AccessDenied', 403);

/** An in-memory stand-in for the S3 API that R2 speaks. Faults are injected per call to test retries and outages. */
export class FakeS3 implements S3Sender {
  readonly objects = new Map<string, StoredObject>();
  readonly calls: { command: string; key?: string }[] = [];
  private faults: Fault[] = [];
  private readonly commandFaults = new Map<string, () => Error>();
  destroyed = false;

  /** The next calls fail with these errors, in order. */
  failNext(...faults: Fault[]): void { this.faults.push(...faults); }
  failAlways(fault: () => Error): void { this.faults = Array.from({ length: 1000 }, fault); }
  /** Every call of one command fails, the others work, until heal(). */
  failCommand(command: string, fault: () => Error): void { this.commandFaults.set(command, fault); }
  heal(): void { this.faults = []; this.commandFaults.clear(); }
  destroy(): void { this.destroyed = true; }

  async send(command: unknown): Promise<unknown> {
    const name = (command as object).constructor.name.replace(/Command$/, '');
    const input = (command as { input: { Bucket: string; Key?: string; Body?: unknown; ContentType?: string; Metadata?: Record<string, string>; CacheControl?: string; ContentLength?: number } }).input;
    this.calls.push({ command: name, key: input.Key });
    const fault = this.faults.shift();
    const error = this.commandFaults.get(name)?.() ?? (typeof fault === 'function' ? fault(name) : fault);
    if (error) {
      if (input.Body instanceof Readable) input.Body.resume();
      throw error;
    }
    const key = input.Key!;
    switch (name) {
      case 'PutObject': {
        const body = Buffer.isBuffer(input.Body) ? input.Body : Buffer.concat(await (input.Body as Readable).toArray());
        if (input.ContentLength !== undefined && input.ContentLength !== body.length) throw new Error('ContentLength mismatch');
        this.objects.set(key, { body, contentType: input.ContentType, metadata: input.Metadata, cacheControl: input.CacheControl });
        return {};
      }
      case 'GetObject': {
        const o = this.objects.get(key);
        if (!o) throw awsError('NoSuchKey', 404);
        return { Body: Readable.from([o.body]), ContentLength: o.body.length, ContentType: o.contentType };
      }
      case 'HeadObject': {
        const o = this.objects.get(key);
        if (!o) throw awsError('NotFound', 404);
        return { ContentLength: o.body.length, ContentType: o.contentType, Metadata: o.metadata ?? {} };
      }
      case 'DeleteObject': this.objects.delete(key); return {};
      case 'CopyObject': {
        const source = decodeURIComponent((input as unknown as { CopySource: string }).CopySource.split('/').slice(1).join('/'));
        const o = this.objects.get(source);
        if (!o) throw awsError('NoSuchKey', 404);
        this.objects.set(key, { ...o, body: Buffer.from(o.body) });
        return {};
      }
      default: throw new Error(`FakeS3 does not support ${name}`);
    }
  }
}

/** Settings that pass R2 validation without being real. */
export const FAKE_R2_ENV = { STORAGE_PROVIDER: 'r2', R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', R2_ACCESS_KEY_ID: 'test-access-key-id', R2_SECRET_ACCESS_KEY: 'test-secret-access-key-value', R2_BUCKET_NAME: 'docchase-test', R2_REGION: 'auto' } as const;
