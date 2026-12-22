import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/** The docchase-backend folder, from both src/config and dist/config. */
export const PROJECT_DIR = path.resolve(__dirname, '../..');
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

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
  // DocChase only ever talks to a local mail catcher, so a non-loopback host is a configuration error.
  SMTP_HOST: z.enum(['localhost', '127.0.0.1', '::1'], { error: 'SMTP_HOST must be a loopback host (Mailpit)' }).default('localhost'),
  SMTP_PORT: z.coerce.number().int().default(1025),
  MAIL_FROM: z.string().default('no-reply@docchase.local'),
  MAILPIT_URL: z.string().default('http://localhost:8025'),
  STORAGE_DIR: z.string().default('./storage'),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(25).default(25),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  OCR_ENABLED: bool.default(true),
  OCR_TIMEOUT_MS: z.coerce.number().int().default(60_000),
  OCR_MAX_PAGES: z.coerce.number().int().min(1).max(10).default(2),
  ENABLE_DEV_TOOLS: bool.default(false),
});
export type Env = z.output<typeof schema>;

export const loadEnv = (): Env => {
  dotenv.config({ path: path.join(PROJECT_DIR, '.env'), quiet: true });
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration. Check docchase-backend/.env against docchase-backend/.env.example:\n${lines}`);
  }
  return parsed.data;
};

export class AppConfig {
  constructor(readonly env: Env) {}
  get storageRoot(): string { return path.resolve(PROJECT_DIR, this.env.STORAGE_DIR); }
  get devTools(): boolean { return this.env.ENABLE_DEV_TOOLS && this.env.NODE_ENV !== 'production'; }
  get isProduction(): boolean { return this.env.NODE_ENV === 'production'; }
}
