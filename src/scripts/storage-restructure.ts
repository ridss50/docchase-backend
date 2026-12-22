/**
 * Moves document versions stored under an earlier layout (organizations/{org}/clients/{client}/documents/{id}) to the
 * accounting-period layout, inside the configured storage (Cloudflare R2 in production). Optional, never automatic.
 *
 *   pnpm storage:restructure                                 dry run: reports what would happen, changes nothing
 *   pnpm storage:restructure --execute                       copies, verifies, then updates the database
 *   pnpm storage:restructure --rollback <report.jsonl>       dry run of pointing the database back at the originals
 *   pnpm storage:restructure --rollback <report.jsonl> --execute
 *   options: --organization <id>        only this organization
 *            --limit <n>                stop after n documents
 *            --report <path>            where to write the report (default storage-reports/restructure-<time>.jsonl)
 *            --confirm-database <host>  required with --execute when the database is not on this machine
 *
 * Originals are never deleted, so a rollback is only a database change. Copies left by a rollback can be deleted by hand.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { AppConfig, PROJECT_DIR, loadEnv } from '../config/app-config';
import { createFileStorage } from '../storage/storage.module';
import { restructureDocuments, rollbackRestructure, type RestructureLine } from '../storage/storage-migration';

const args = process.argv.slice(2);
const option = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

async function main(): Promise<void> {
  const execute = args.includes('--execute');
  const rollback = option('--rollback');
  const organizationId = option('--organization');
  const limit = option('--limit') ? Number(option('--limit')) : undefined;
  if (limit !== undefined && !(limit > 0)) throw new Error('--limit must be a positive number');
  if (organizationId && !/^[0-9a-f-]{36}$/.test(organizationId)) throw new Error('--organization must be an organization id');

  const config = new AppConfig(loadEnv());
  const url = new URL(config.env.DATABASE_URL);
  // A deliberate second step before changing a database on another machine, such as production.
  if (execute && !LOCAL_HOSTS.has(url.hostname) && option('--confirm-database') !== url.hostname) {
    throw new Error(`Refusing to change ${url.hostname} without --confirm-database ${url.hostname}. Back up the database first (for Neon, create a branch).`);
  }
  const storage = createFileStorage(config);
  const db = new Client({ connectionString: config.env.DATABASE_URL });
  await db.connect();
  console.log(`${rollback ? 'ROLLBACK ' : ''}${execute ? 'EXECUTE' : 'DRY RUN (add --execute to make changes)'}\n  database ${url.hostname}${url.pathname}\n  storage  ${storage.provider}${organizationId ? `\n  only     organization ${organizationId}` : ''}\n`);
  try {
    if (rollback) {
      const entries = fs.readFileSync(path.resolve(rollback), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RestructureLine);
      const counts = await rollbackRestructure({ db, entries, execute, log: (l) => console.log(`${l.rollback.padEnd(16)} ${l.versionId}  ${l.to} -> ${l.from}`) });
      console.log('\nSummary'); for (const [k, n] of Object.entries(counts)) console.log(`  ${k.padEnd(16)} ${n}`);
      return;
    }
    const reportPath = path.resolve(PROJECT_DIR, option('--report') ?? `storage-reports/restructure-${new Date().toISOString().replace(/[:.]/g, '-')}${execute ? '' : '-dry-run'}.jsonl`);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    const report = fs.openSync(reportPath, 'a');
    const result = await restructureDocuments({
      db, storage, execute, ...(organizationId ? { organizationId } : {}), ...(limit ? { limit } : {}),
      log: (l) => { fs.writeSync(report, `${JSON.stringify({ at: new Date().toISOString(), ...l })}\n`); console.log(`${l.outcome.padEnd(14)} ${l.from} -> ${l.to}${l.detail ? `  ${l.detail}` : ''}`); },
    });
    fs.closeSync(report);
    console.log(`\n${result.documents} documents needed restructuring`);
    for (const [k, n] of Object.entries(result.counts)) console.log(`  ${k.padEnd(14)} ${n}`);
    console.log(`\nReport: ${reportPath}${execute && result.counts.moved ? `\nTo undo: pnpm storage:restructure --rollback "${reportPath}" --execute` : ''}`);
    if (result.counts.failed || result.counts.collision || result.counts.changed) process.exitCode = 1;
  } finally {
    await db.end();
    storage.onModuleDestroy();
  }
}
main().catch((e: Error) => { console.error(e.message); process.exit(1); });
