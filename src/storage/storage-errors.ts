import { AppError } from '../common/errors';

/** The database points at an object that storage does not have. Shown as a normal 404, like any missing record. */
export class StoredFileMissingError extends AppError {
  constructor() { super(404, 'NOT_FOUND', 'Stored file not found'); this.name = 'StoredFileMissingError'; }
}
/** Storage could not be reached or refused the request after retries. Says nothing about the cause, which is logged instead. */
export class StorageUnavailableError extends AppError {
  constructor() { super(503, 'STORAGE_UNAVAILABLE', 'Document storage is temporarily unavailable. Try again in a minute.'); this.name = 'StorageUnavailableError'; }
}
/** A file in storage is larger than the caller agreed to hold in memory. */
export class StoredFileTooLargeError extends AppError {
  constructor() { super(413, 'FILE_TOO_LARGE', 'The stored file is too large to process'); this.name = 'StoredFileTooLargeError'; }
}

export interface RetryOptions { attempts: number; baseDelayMs: number; sleep?: (ms: number) => Promise<void> }
export const DEFAULT_RETRY: RetryOptions = { attempts: 3, baseDelayMs: 250 };

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET']);
const TRANSIENT_NAMES = new Set(['TimeoutError', 'RequestTimeout', 'RequestTimeoutException', 'NetworkingError', 'InternalError', 'SlowDown', 'ServiceUnavailable']);

/** Network failures, timeouts, 5xx, 408 and 429 are worth another attempt; anything the server rejected on purpose is not. */
export const isTransient = (error: unknown): boolean => {
  if (error instanceof AppError) return false;
  const e = error as { name?: string; code?: string; $retryable?: unknown; $metadata?: { httpStatusCode?: number } };
  const status = e?.$metadata?.httpStatusCode;
  if (typeof status === 'number') return status >= 500 || status === 408 || status === 429;
  return Boolean(e?.$retryable) || TRANSIENT_NAMES.has(e?.name ?? '') || TRANSIENT_CODES.has(e?.code ?? '');
};

/** Runs `work` up to `attempts` times with exponential backoff and jitter. Each attempt must be safe to repeat. */
export async function withRetry<T>(work: (attempt: number) => Promise<T>, options: RetryOptions = DEFAULT_RETRY, onRetry?: (error: unknown, attempt: number) => void): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await work(attempt);
    } catch (error) {
      if (attempt >= options.attempts || !isTransient(error)) throw error;
      onRetry?.(error, attempt);
      await sleep(options.baseDelayMs * 3 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
    }
  }
}

/** What may be logged about a storage error: its type and status, never request contents, URLs or credentials. */
export const describeError = (error: unknown): string => {
  const e = error as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } };
  return [e?.name ?? 'Error', e?.code && e.code !== e.name ? e.code : null, e?.$metadata?.httpStatusCode ? `HTTP ${e.$metadata.httpStatusCode}` : null].filter(Boolean).join(' ');
};
