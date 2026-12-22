import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FileStorage } from './storage.service';
import { isLegacyKey, isValidKey, keyOrganization, migratedKey, type StorageScope } from './storage-keys';

type Table = 'document_versions' | 'organizations' | 'request_items' | 'template_items';
interface Ref { table: Table; organizationId: string; clientId: string | null; size: number | null; sha256: string | null; mimeType: string | null }
export type MigrationOutcome = 'migrated' | 'would-migrate' | 'already-in-r2' | 'missing-in-r2' | 'missing-local' | 'mismatch' | 'failed';
export interface MigrationLine { outcome: MigrationOutcome; key: string; target?: string; detail?: string }
/** The part of pg's Client this module uses. */
export interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
export interface MigrationOptions {
  db: Queryable;
  target: FileStorage;
  /** The local uploads directory, STORAGE_DIR/uploads. */
  uploads: string;
  execute: boolean;
  limit?: number;
  organizationId?: string;
  log?: (line: MigrationLine) => void;
}

const COLUMN: Record<Table, string> = { document_versions: 'storage_key', organizations: 'logo_storage_key', request_items: 'example_storage_key', template_items: 'example_storage_key' };

const hashStream = async (stream: Readable): Promise<{ size: number; sha256: string }> => {
  const hash = createHash('sha256'); let size = 0;
  for await (const chunk of stream) { size += (chunk as Buffer).length; hash.update(chunk as Buffer); }
  return { size, sha256: hash.digest('hex') };
};

/** Every stored object the database refers to, grouped by key: one example can be used by many checklist items. */
async function references(db: Queryable, organizationId?: string): Promise<Map<string, Ref[]>> {
  const refs = new Map<string, Ref[]>();
  const add = (key: unknown, ref: Ref): void => { refs.set(String(key), [...(refs.get(String(key)) ?? []), ref]); };
  const org = organizationId ?? null;
  for (const r of (await db.query(`SELECT v.organization_id, d.client_id, v.storage_key AS key, v.size_bytes, v.sha256, v.mime_type FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE $1::uuid IS NULL OR v.organization_id = $1 ORDER BY v.created_at`, [org])).rows) {
    add(r.key, { table: 'document_versions', organizationId: String(r.organization_id), clientId: String(r.client_id), size: Number(r.size_bytes), sha256: String(r.sha256).trim(), mimeType: String(r.mime_type) });
  }
  for (const r of (await db.query(`SELECT id, logo_storage_key AS key FROM organizations WHERE logo_storage_key IS NOT NULL AND ($1::uuid IS NULL OR id = $1)`, [org])).rows) {
    add(r.key, { table: 'organizations', organizationId: String(r.id), clientId: null, size: null, sha256: null, mimeType: 'image/png' });
  }
  for (const table of ['request_items', 'template_items'] as const) {
    for (const r of (await db.query(`SELECT organization_id, example_storage_key AS key FROM ${table} WHERE example_storage_key IS NOT NULL AND ($1::uuid IS NULL OR organization_id = $1)`, [org])).rows) {
      add(r.key, { table, organizationId: String(r.organization_id), clientId: null, size: null, sha256: null, mimeType: null });
    }
  }
  return refs;
}

/**
 * Copies objects from local storage to `target` and points the database at the copies. For each legacy object it
 * hashes the local file (and compares it with the database for documents), uploads it to a key derived from the old
 * one, downloads it back to verify size and SHA-256, and only then updates every reference in one transaction.
 * Local files are never deleted. Repeating a run is safe: finished objects are skipped, interrupted ones completed.
 */
export async function migrateLocalStorage(options: MigrationOptions): Promise<{ checked: number; total: number; counts: Partial<Record<MigrationOutcome, number>> }> {
  const { db, target, uploads, execute } = options;
  const refs = await references(db, options.organizationId);
  const counts: Partial<Record<MigrationOutcome, number>> = {};
  const report = (line: MigrationLine): void => { counts[line.outcome] = (counts[line.outcome] ?? 0) + 1; options.log?.(line); };
  let checked = 0;
  for (const [key, list] of refs) {
    if (checked >= (options.limit ?? Infinity)) break;
    checked++;
    try {
      if (!isValidKey(key)) { report({ outcome: 'failed', key, detail: 'not a valid storage key; left unchanged' }); continue; }
      if (!isLegacyKey(key)) {
        // Already in the current layout: written to R2 directly, or migrated before. Only check the object is there.
        report({ outcome: (await target.exists(key)) ? 'already-in-r2' : 'missing-in-r2', key });
        continue;
      }
      if (list.some((r) => r.organizationId !== keyOrganization(key))) { report({ outcome: 'mismatch', key, detail: 'referenced by another organization; left unchanged' }); continue; }
      const doc = list.find((r) => r.table === 'document_versions');
      const scope: StorageScope = doc ? { kind: 'document', clientId: doc.clientId! } : list.some((r) => r.table === 'organizations') ? { kind: 'branding' } : { kind: 'example' };
      const newKey = migratedKey(key, scope);
      const local = path.join(uploads, ...key.split('/'));
      if (!(await fs.stat(local).catch(() => null))) { report({ outcome: 'missing-local', key }); continue; }
      const file = await hashStream(createReadStream(local));
      if (doc && (doc.size !== file.size || doc.sha256 !== file.sha256)) { report({ outcome: 'mismatch', key, detail: 'local file differs from the database record; left unchanged' }); continue; }
      if (!execute) { report({ outcome: 'would-migrate', key, target: newKey, detail: `${file.size} bytes` }); continue; }

      const existing = await target.stat(newKey);
      if (!(existing && existing.size === file.size && existing.sha256 === file.sha256)) {
        await target.putFile(newKey, local, { sha256: file.sha256, ...((doc?.mimeType ?? list[0]!.mimeType) ? { contentType: (doc?.mimeType ?? list[0]!.mimeType)! } : {}) });
      }
      const copy = await hashStream((await target.open(newKey)).stream);
      if (copy.size !== file.size || copy.sha256 !== file.sha256) { report({ outcome: 'failed', key, target: newKey, detail: 'the copy does not match the local file; database unchanged, run again' }); continue; }
      await db.query('BEGIN');
      try {
        for (const table of new Set(list.map((r) => r.table))) await db.query(`UPDATE ${table} SET ${COLUMN[table]} = $2 WHERE ${COLUMN[table]} = $1`, [key, newKey]);
        await db.query('COMMIT');
      } catch (e) { await db.query('ROLLBACK'); throw e; }
      report({ outcome: 'migrated', key, target: newKey });
    } catch (error) {
      report({ outcome: 'failed', key, detail: `${(error as Error).name}: ${(error as Error).message}` });
    }
  }
  return { checked, total: refs.size, counts };
}
