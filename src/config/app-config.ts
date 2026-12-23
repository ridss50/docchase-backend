import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/** The docchase-backend folder, from both src/config and dist/config. */
export const PROJECT_DIR = path.resolve(__dirname, '../..');
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
/** Hosting dashboards often keep a variable with an empty value; that means "not set". */
const optionalText = z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().trim().optional());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().min(2).default(10),
  API_PORT: z.coerce.number().int().default(4000),
  API_URL: z.url().default('http://localhost:4000'),
  WEB_URL: z.url().default('http://localhost:3000'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(168),
  PORTAL_SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
  PORTAL_TOKEN_TTL_DAYS: z.coerce.number().positive().default(30),
  AUTH_RATE_LIMIT: z.coerce.number().int().positive().default(10),
  // Who delivers email. Unset means Mailpit in development, a mock in tests and "disabled" in production.
  EMAIL_PROVIDER: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['mailpit', 'resend', 'mock', 'disabled'], { error: 'EMAIL_PROVIDER must be "mailpit", "resend", "mock" or "disabled"' }).optional()),
  // "immediate": the API sends right after the change that caused the email commits. "worker": wait for the worker.
  EMAIL_DELIVERY: z.enum(['immediate', 'worker'], { error: 'EMAIL_DELIVERY must be "immediate" or "worker"' }).default('immediate'),
  EMAIL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30_000).default(10_000),
  RESEND_API_KEY: optionalText,
  RESEND_WEBHOOK_SECRET: optionalText,
  MAIL_FROM: z.email({ error: 'MAIL_FROM must be an email address' }).default('no-reply@docchase.local'),
  // Shown as "<organization> via <MAIL_FROM_NAME>". No quotes, angle brackets or line breaks, so it cannot break the header.
  MAIL_FROM_NAME: z.string().trim().min(1).max(64).regex(/^[^"<>\\\r\n\x00-\x1f]+$/, { error: 'MAIL_FROM_NAME must not contain quotes, angle brackets or line breaks' }).default('DocChase'),
  MAIL_REPLY_TO: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.email({ error: 'MAIL_REPLY_TO must be an email address' }).optional()),
  // Mailpit only: DocChase never sends SMTP to a real server, so a non-loopback host is a configuration error.
  SMTP_HOST: z.enum(['localhost', '127.0.0.1', '::1'], { error: 'SMTP_HOST must be a loopback host (Mailpit)' }).default('localhost'),
  SMTP_PORT: z.coerce.number().int().default(1025),
  MAILPIT_URL: z.string().default('http://localhost:8025'),
  // Scheduled automation (recurring requests, reminders, email retries), run by POST /api/v1/internal/automation/run.
  // Off unless explicitly enabled; the endpoint also stays closed until a scheduler secret is set.
  AUTOMATION_ENABLED: bool.default(false),
  AUTOMATION_SCHEDULER_SECRET: optionalText,
  /** Deprecated name of AUTOMATION_SCHEDULER_SECRET, still accepted. */
  CRON_SECRET: optionalText,
  AUTOMATION_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(25),
  AUTOMATION_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  AUTOMATION_MAX_RUNTIME_MS: z.coerce.number().int().min(5_000).max(120_000).default(25_000),
  // Where documents are kept. Unset means local in development and test; production must choose explicitly.
  STORAGE_PROVIDER: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['local', 'r2'], { error: 'STORAGE_PROVIDER must be "local" or "r2"' }).optional()),
  STORAGE_DIR: z.string().default('./storage'),
  R2_ACCOUNT_ID: optionalText,
  R2_ACCESS_KEY_ID: optionalText,
  R2_SECRET_ACCESS_KEY: optionalText,
  R2_BUCKET_NAME: optionalText,
  R2_ENDPOINT: optionalText,
  R2_REGION: optionalText,
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(25).default(25),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  OCR_ENABLED: bool.default(true),
  OCR_TIMEOUT_MS: z.coerce.number().int().default(60_000),
  OCR_MAX_PAGES: z.coerce.number().int().min(1).max(10).default(2),
  ENABLE_DEV_TOOLS: bool.default(false),
}).superRefine((env, ctx) => {
  if (!env.STORAGE_PROVIDER && env.NODE_ENV === 'production') {
    ctx.addIssue({ code: 'custom', path: ['STORAGE_PROVIDER'], message: 'must be set in production: "r2" for Cloudflare R2, or "local" only if STORAGE_DIR is on a persistent disk' });
  }
  if (env.STORAGE_PROVIDER === 'r2') for (const p of r2Problems(env)) ctx.addIssue({ code: 'custom', path: [p.variable], message: p.message });
  for (const p of emailProblems(env)) ctx.addIssue({ code: 'custom', path: [p.variable], message: p.message });
}).transform((env) => ({
  ...env,
  STORAGE_PROVIDER: env.STORAGE_PROVIDER ?? ('local' as const),
  EMAIL_PROVIDER: env.EMAIL_PROVIDER ?? (env.NODE_ENV === 'production' ? 'disabled' as const : env.NODE_ENV === 'test' ? 'mock' as const : 'mailpit' as const),
}));
export type Env = z.output<typeof schema>;
type RawEnv = Pick<Env, 'R2_ACCOUNT_ID' | 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY' | 'R2_BUCKET_NAME' | 'R2_ENDPOINT' | 'R2_REGION'>;

export interface R2Settings { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string; endpoint: string; region: string }
const R2_REQUIRED = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'] as const;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/**
 * Checks the R2 settings without ever repeating a value: messages name the variable only, because they end up in logs.
 * R2_ENDPOINT may be the account URL or, as the Cloudflare dashboard shows it, the account URL followed by the bucket name.
 */
function r2Problems(env: RawEnv): { variable: string; message: string }[] {
  const problems: { variable: string; message: string }[] = R2_REQUIRED.filter((k) => !env[k]).map((variable) => ({ variable, message: 'is required when STORAGE_PROVIDER=r2' }));
  if (env.R2_BUCKET_NAME && !BUCKET.test(env.R2_BUCKET_NAME)) problems.push({ variable: 'R2_BUCKET_NAME', message: 'is not a valid bucket name' });
  if (env.R2_ENDPOINT) {
    let url: URL | null = null;
    try { url = new URL(env.R2_ENDPOINT); } catch { /* reported below */ }
    const pathPart = url?.pathname.replace(/\/+$/, '') ?? '';
    if (!url || url.protocol !== 'https:' || url.search || url.username || url.password || (pathPart !== '' && pathPart !== `/${env.R2_BUCKET_NAME}`)) {
      problems.push({ variable: 'R2_ENDPOINT', message: 'must be the S3 API URL of the account, like https://<account id>.r2.cloudflarestorage.com' });
    }
  }
  return problems;
}

type EmailEnv = { NODE_ENV: string; EMAIL_PROVIDER?: string | undefined; RESEND_API_KEY?: string | undefined; RESEND_WEBHOOK_SECRET?: string | undefined; MAIL_FROM: string; WEB_URL: string; API_URL: string; CRON_SECRET?: string | undefined; AUTOMATION_SCHEDULER_SECRET?: string | undefined };
const isLocalHost = (url: string): boolean => { try { const h = new URL(url).hostname; return h === 'localhost' || h === '::1' || h === '[::1]' || h.startsWith('127.') || h.endsWith('.local'); } catch { return true; } };

/** Email settings, checked without ever repeating a value: messages name the variable only, because they end up in logs. */
function emailProblems(env: EmailEnv): { variable: string; message: string }[] {
  const problems: { variable: string; message: string }[] = [];
  const add = (variable: string, message: string): void => { problems.push({ variable, message }); };
  if (env.NODE_ENV === 'production') {
    if (env.EMAIL_PROVIDER === 'mailpit' || env.EMAIL_PROVIDER === 'mock') add('EMAIL_PROVIDER', 'must be "resend" or "disabled" in production');
    // Links in emails are built from these, so production must never point people at this machine.
    for (const variable of ['WEB_URL', 'API_URL'] as const) if (!env[variable].startsWith('https://') || isLocalHost(env[variable])) add(variable, 'must be the public https:// address in production');
  }
  if (env.EMAIL_PROVIDER === 'resend') {
    if (!env.RESEND_API_KEY) add('RESEND_API_KEY', 'is required when EMAIL_PROVIDER=resend');
    else if (!/^re_[A-Za-z0-9_-]{8,}$/.test(env.RESEND_API_KEY)) add('RESEND_API_KEY', 'is not a Resend API key (they start with re_)');
    if (/@(localhost|[^@]*\.local)$/i.test(env.MAIL_FROM)) add('MAIL_FROM', 'must be an address on the domain verified in Resend when EMAIL_PROVIDER=resend');
  }
  if (env.RESEND_WEBHOOK_SECRET && !/^whsec_[A-Za-z0-9+/=]{16,}$/.test(env.RESEND_WEBHOOK_SECRET)) add('RESEND_WEBHOOK_SECRET', 'is not a webhook signing secret (they start with whsec_)');
  for (const variable of ['AUTOMATION_SCHEDULER_SECRET', 'CRON_SECRET'] as const) if (env[variable] && env[variable].length < 32) add(variable, 'must be at least 32 characters');
  return problems;
}

/** Resolves the R2 connection settings, or throws a sanitized error naming what is missing. */
export function resolveR2(env: RawEnv): R2Settings {
  const problems = r2Problems(env);
  if (problems.length) throw new Error(`Cloudflare R2 is not configured:\n${problems.map((p) => `  ${p.variable}: ${p.message}`).join('\n')}`);
  const endpoint = env.R2_ENDPOINT ? new URL(env.R2_ENDPOINT).origin : `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  return { accountId: env.R2_ACCOUNT_ID!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, bucket: env.R2_BUCKET_NAME!, endpoint, region: env.R2_REGION ?? 'auto' };
}

/** Validates a set of variables. Separate from loadEnv so it can be tested without a .env file. */
export const parseEnv = (source: Record<string, string | undefined>): Env => {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration. Check docchase-backend/.env against docchase-backend/.env.example:\n${lines}`);
  }
  return parsed.data;
};

export const loadEnv = (): Env => {
  dotenv.config({ path: path.join(PROJECT_DIR, '.env'), quiet: true });
  return parseEnv(process.env);
};

export class AppConfig {
  constructor(readonly env: Env) {}
  get storageRoot(): string { return path.resolve(PROJECT_DIR, this.env.STORAGE_DIR); }
  /** Uploads wait here, under random names, until they pass inspection. Always local, whatever STORAGE_PROVIDER is. */
  get temporaryDir(): string { return path.join(this.storageRoot, 'temporary'); }
  /** The secret external schedulers must present, or null when the scheduler endpoint is closed. */
  get schedulerSecret(): string | null { return this.env.AUTOMATION_SCHEDULER_SECRET ?? this.env.CRON_SECRET ?? null; }
  get devTools(): boolean { return this.env.ENABLE_DEV_TOOLS && this.env.NODE_ENV !== 'production'; }
  get isProduction(): boolean { return this.env.NODE_ENV === 'production'; }
}
