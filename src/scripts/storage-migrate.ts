/**
 * Copies documents, example attachments and logos from local storage (STORAGE_DIR/uploads) to Cloudflare R2, and
 * points the database at the copies. Optional and never run automatically.
 *
 *   pnpm storage:migrate                        dry run: reports what would happen, changes nothing
 *   pnpm storage:migrate --execute              copies, verifies and updates the database
 *   options: --storage-dir <path>      where the local files are (default STORAGE_DIR)
 *            --organization <id>       only this organization
 *            --limit <n>               stop after n objects, to try it on a few first
 *
 * Needs DATABASE_URL and the R2_* variables, whatever STORAGE_PROVIDER says. Original local files are never deleted,
 * and running it again is safe. Files that are not on this machine (for example lost from a disk that did not
 * persist) are reported as missing-local and left untouched; this tool cannot recover them.
 */
import path from 'node:path';
import { Client } from 'pg';
import { AppConfig, PROJECT_DIR, loadEnv } from '../config/app-config';
import { R2FileStorage } from '../storage/r2-storage.service';
import { migrateLocalStorage } from '../storage/storage-migration';

const args = process.argv.slice(2);
const option = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

async function main(): Promise<void> {
  const execute = args.includes('--execute');
  const limit = option('--limit') ? Number(option('--limit')) : undefined;
  const organizationId = option('--organization');
  if (limit !== undefined && !(limit > 0)) throw new Error('--limit must be a positive number');
  if (organizationId && !/^[0-9a-f-]{36}$/.test(organizationId)) throw new Error('--organization must be an organization id');

  const config = new AppConfig(loadEnv());
  const target = new R2FileStorage(config);
  const uploads = path.join(path.resolve(PROJECT_DIR, option('--storage-dir') ?? config.env.STORAGE_DIR), 'uploads');
  const db = new Client({ connectionString: config.env.DATABASE_URL });
  await db.connect();
  const url = new URL(config.env.DATABASE_URL);
  console.log(`${execute ? 'EXECUTE' : 'DRY RUN (add --execute to make changes)'}\n  database  ${url.hostname}${url.pathname}\n  local     ${uploads}\n  R2 bucket ${target.bucket}${organizationId ? `\n  only      organization ${organizationId}` : ''}\n`);
  try {
    const result = await migrateLocalStorage({
      db, target, uploads, execute, ...(limit ? { limit } : {}), ...(organizationId ? { organizationId } : {}),
      log: (l) => console.log(`${l.outcome.padEnd(14)} ${l.key}${l.target ? ` -> ${l.target}` : ''}${l.detail ? `  ${l.detail}` : ''}`),
    });
    console.log(`\n${result.checked} of ${result.total} stored objects checked`);
    for (const [outcome, n] of Object.entries(result.counts)) console.log(`  ${outcome.padEnd(14)} ${n}`);
    if (result.counts.failed || result.counts.mismatch) process.exitCode = 1;
  } finally {
    await db.end();
    target.onModuleDestroy();
  }
}
main().catch((e: Error) => { console.error(e.message); process.exit(1); });
