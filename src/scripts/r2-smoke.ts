/**
 * Optional check against the real Cloudflare R2 bucket: pnpm storage:smoke
 *
 * Writes two small harmless objects under diagnostics/smoke-test/<run id>/, reads them back in every supported way,
 * verifies their SHA-256, checks missing-object handling, then deletes exactly those objects. It never lists, reads or
 * deletes anything else, and touches no database. Needs the R2_* variables, whatever STORAGE_PROVIDER says.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppConfig, loadEnv, resolveR2 } from '../config/app-config';
import { R2FileStorage } from '../storage/r2-storage.service';
import { StoredFileMissingError } from '../storage/storage-errors';
import { diagnosticKey } from '../storage/storage-keys';
import { collect } from '../storage/storage.service';

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

async function main(): Promise<void> {
  const config = new AppConfig(loadEnv());
  const r2 = resolveR2(config.env);
  const storage = new R2FileStorage(config);
  const run = randomUUID();
  const [bufferKey, fileKey, absentKey] = [diagnosticKey(run), diagnosticKey(run), diagnosticKey(run)];
  const temp = path.join(os.tmpdir(), `docchase-smoke-${run}.txt`);
  const data = Buffer.from(`DocChase R2 smoke test ${run} ${new Date().toISOString()}\n`.repeat(200));
  const results: [string, boolean][] = [];
  const step = async (name: string, check: () => Promise<boolean>): Promise<void> => {
    let ok = false;
    try { ok = await check(); } catch (e) { console.log(`  error: ${(e as Error).name}: ${(e as Error).message}`); }
    results.push([name, ok]);
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  };

  console.log(`R2 smoke test\n  endpoint ${new URL(r2.endpoint).host}\n  bucket   ${r2.bucket}\n  prefix   diagnostics/smoke-test/${run}/\n`);
  try {
    await step('credentials and bucket are accepted', () => storage.checkAccess());
    await step('upload from memory', async () => { await storage.putBuffer(bufferKey, data, { sha256: sha(data), contentType: 'text/plain' }); return true; });
    await step('metadata: size and SHA-256', async () => { const s = await storage.stat(bufferKey); return s?.size === data.length && s.sha256 === sha(data); });
    await step('download as a stream', async () => { const o = await storage.open(bufferKey); return o.size === data.length && sha(await collect(o.stream, data.length)) === sha(data); });
    await step('download into memory', async () => sha(await storage.read(bufferKey)) === sha(data));
    await step('upload a file as a stream', async () => { await fs.writeFile(temp, data); await storage.putFile(fileKey, temp, { sha256: sha(data) }); return sha(await storage.read(fileKey)) === sha(data); });
    await step('missing object reads as not found', async () => (await storage.stat(absentKey)) === null && await storage.open(absentKey).then(() => false, (e: unknown) => e instanceof StoredFileMissingError));
    await step('delete', async () => { await storage.remove(bufferKey); await storage.remove(fileKey); return !(await storage.exists(bufferKey)) && !(await storage.exists(fileKey)); });
  } finally {
    for (const key of [bufferKey, fileKey]) await storage.remove(key).catch(() => console.log(`Could not delete ${key}; remove it in the Cloudflare dashboard`));
    await fs.rm(temp, { force: true });
    storage.onModuleDestroy();
  }
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nAll ${results.length} checks passed`);
  process.exitCode = failed ? 1 : 0;
}
main().catch((e: Error) => { console.error(e.message); process.exit(1); });
