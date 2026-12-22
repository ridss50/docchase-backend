import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { DirectoryResolver, type RowQuery } from './document-layout';
import type { FileStorage } from './storage.service';
import { documentVersionKey, isDocumentKey, isLegacyKey, isValidKey, keyOrganization, migratedKey, type StorageScope } from './storage-keys';

/** The part of pg's Client the migrations use. */
export interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> }
const rowsOf = (db: Queryable): RowQuery => async (sql, params) => (await db.query(sql, params)).rows;

const hashStream = async (stream: Readable): Promise<{ size: number; sha256: string }> => {
  const hash = createHash('sha256'); let size = 0;
  for await (const chunk of stream) { size += (chunk as Buffer).length; hash.update(chunk as Buffer); }
  return { size, sha256: hash.digest('hex') };
};
/** Downloads an object and hashes it on the fly: constant memory whatever its size. */
const hashObject = async (storage: FileStorage, key: string): Promise<{ size: number; sha256: string }> => hashStream((await storage.open(key)).stream);

interface VersionRow { versionId: string; documentId: string; organizationId: string; clientId: string; versionNumber: number; extension: string; key: string; size: number; sha256: string; mimeType: string; categoryId: string | null; periodStart: string | null; createdAt: Date }
/** Every document version, with what its directory depends on. Dates come back as text so no timezone can shift them. */
async function versionRows(db: Queryable, organizationId?: string): Promise<VersionRow[]> {
  const { rows } = await db.query(
    `SELECT v.id AS version_id, d.id AS document_id, d.organization_id, d.client_id, v.version_number, v.extension, v.storage_key, v.size_bytes, v.sha256, v.mime_type, d.category_id,
            to_char(d.accounting_period_start, 'YYYY-MM-DD') AS period_start, d.created_at
     FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE $1::uuid IS NULL OR d.organization_id = $1 ORDER BY d.created_at, d.id, v.version_number`, [organizationId ?? null]);
  return rows.map((r) => ({
    versionId: String(r.version_id), documentId: String(r.document_id), organizationId: String(r.organization_id), clientId: String(r.client_id), versionNumber: Number(r.version_number),
    extension: String(r.extension), key: String(r.storage_key), size: Number(r.size_bytes), sha256: String(r.sha256).trim(), mimeType: String(r.mime_type),
    categoryId: (r.category_id as string | null) ?? null, periodStart: (r.period_start as string | null) ?? null, createdAt: new Date(r.created_at as string),
  }));
}
const byDocument = (rows: VersionRow[]): Map<string, VersionRow[]> => {
  const docs = new Map<string, VersionRow[]>();
  for (const r of rows) docs.set(r.documentId, [...(docs.get(r.documentId) ?? []), r]);
  return docs;
};
const layoutOf = (v: VersionRow) => ({ organizationId: v.organizationId, clientId: v.clientId, documentId: v.documentId, categoryId: v.categoryId, periodStart: v.periodStart, createdAt: v.createdAt });

// ---------------------------------------------------------------------------------------------------------------
// Local storage -> R2

export type MigrationOutcome = 'migrated' | 'would-migrate' | 'already-in-r2' | 'missing-in-r2' | 'missing-local' | 'mismatch' | 'failed';
export interface MigrationLine { outcome: MigrationOutcome; key: string; target?: string; detail?: string }
export interface MigrationOptions { db: Queryable; target: FileStorage; uploads: string; execute: boolean; limit?: number; organizationId?: string; log?: (line: MigrationLine) => void }

type Table = 'document_versions' | 'organizations' | 'request_items' | 'template_items';
interface Ref { table: Table; organizationId: string; mimeType: string | null; version?: VersionRow }
const COLUMN: Record<Table, string> = { document_versions: 'storage_key', organizations: 'logo_storage_key', request_items: 'example_storage_key', template_items: 'example_storage_key' };

/**
 * Copies objects from local storage (keys of the local layout) to `target`, documents straight into the
 * accounting-period layout, and points the database at the copies. For each object it hashes the local file (and
 * compares it with the database for documents), uploads it to a key derived only from database records, downloads it
 * back to verify size and SHA-256, and only then updates every reference in one transaction. Local files are never
 * deleted. Repeating a run is safe: finished objects are skipped, interrupted ones completed.
 */
export async function migrateLocalStorage(options: MigrationOptions): Promise<{ checked: number; total: number; counts: Partial<Record<MigrationOutcome, number>> }> {
  const { db, target, uploads, execute } = options;
  const org = options.organizationId ?? null;
  const versions = await versionRows(db, options.organizationId);
  const siblings = byDocument(versions);
  const resolver = new DirectoryResolver(rowsOf(db));
  const refs = new Map<string, Ref[]>();
  const add = (key: string, ref: Ref): void => { refs.set(key, [...(refs.get(key) ?? []), ref]); };
  for (const v of versions) add(v.key, { table: 'document_versions', organizationId: v.organizationId, mimeType: v.mimeType, version: v });
  for (const r of (await db.query(`SELECT id, logo_storage_key AS key FROM organizations WHERE logo_storage_key IS NOT NULL AND ($1::uuid IS NULL OR id = $1)`, [org])).rows) add(String(r.key), { table: 'organizations', organizationId: String(r.id), mimeType: 'image/png' });
  for (const table of ['request_items', 'template_items'] as const) {
    for (const r of (await db.query(`SELECT organization_id, example_storage_key AS key FROM ${table} WHERE example_storage_key IS NOT NULL AND ($1::uuid IS NULL OR organization_id = $1)`, [org])).rows) add(String(r.key), { table, organizationId: String(r.organization_id), mimeType: null });
  }

  const counts: Partial<Record<MigrationOutcome, number>> = {};
  const report = (line: MigrationLine): void => { counts[line.outcome] = (counts[line.outcome] ?? 0) + 1; options.log?.(line); };
  let checked = 0;
  for (const [key, list] of refs) {
    if (checked >= (options.limit ?? Infinity)) break;
    checked++;
    try {
      if (!isValidKey(key)) { report({ outcome: 'failed', key, detail: 'not a valid storage key; left unchanged' }); continue; }
      if (!isLegacyKey(key)) { report({ outcome: (await target.exists(key)) ? 'already-in-r2' : 'missing-in-r2', key }); continue; }
      if (list.some((r) => r.organizationId !== keyOrganization(key))) { report({ outcome: 'mismatch', key, detail: 'referenced by another organization; left unchanged' }); continue; }
      const doc = list.find((r) => r.table === 'document_versions')?.version;
      const scope: StorageScope = list.some((r) => r.table === 'organizations') ? { kind: 'branding' } : { kind: 'example' };
      const newKey = doc
        ? documentVersionKey(await resolver.directoryFor(layoutOf(doc), siblings.get(doc.documentId)!.map((s) => s.key)), doc.versionNumber, doc.extension)
        : migratedKey(key, scope);
      const local = path.join(uploads, ...key.split('/'));
      if (!(await fs.stat(local).catch(() => null))) { report({ outcome: 'missing-local', key }); continue; }
      const file = await hashStream(createReadStream(local));
      if (doc && (doc.size !== file.size || doc.sha256 !== file.sha256)) { report({ outcome: 'mismatch', key, detail: 'local file differs from the database record; left unchanged' }); continue; }
      if (!execute) { report({ outcome: 'would-migrate', key, target: newKey, detail: `${file.size} bytes` }); continue; }

      const existing = await target.stat(newKey);
      if (!(existing && existing.size === file.size && existing.sha256 === file.sha256)) {
        const contentType = doc?.mimeType ?? list[0]!.mimeType;
        await target.putFile(newKey, local, { sha256: file.sha256, ...(contentType ? { contentType } : {}) });
      }
      const copy = await hashObject(target, newKey);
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

// ---------------------------------------------------------------------------------------------------------------
// R2 -> R2: earlier document layouts -> accounting-period layout

export type RestructureOutcome = 'moved' | 'would-move' | 'missing-source' | 'collision' | 'changed' | 'failed';
export interface RestructureLine { outcome: RestructureOutcome; organizationId: string; documentId: string; versionId: string; from: string; to: string; detail?: string }
export interface RestructureOptions { db: Queryable; storage: FileStorage; execute: boolean; organizationId?: string; limit?: number; log?: (line: RestructureLine) => void }

/**
 * Copies document versions stored under an earlier layout to their key in the accounting-period layout, inside the
 * same storage (a server-side copy for R2), and points the database at the copies. Per document: every version that
 * needs moving is copied and verified (size and SHA-256 against the database) first; then all its references change
 * in one transaction, and only if no one changed them meanwhile. Originals are never deleted, so `rollbackRestructure`
 * can restore the old keys at any time. Reruns are safe: verified copies are reused, finished documents are skipped.
 */
export async function restructureDocuments(options: RestructureOptions): Promise<{ documents: number; counts: Partial<Record<RestructureOutcome, number>> }> {
  const { db, storage, execute } = options;
  const docs = byDocument(await versionRows(db, options.organizationId));
  const resolver = new DirectoryResolver(rowsOf(db));
  const counts: Partial<Record<RestructureOutcome, number>> = {};
  const report = (line: RestructureLine): void => { counts[line.outcome] = (counts[line.outcome] ?? 0) + 1; options.log?.(line); };
  let documents = 0;
  for (const versions of docs.values()) {
    const todo = versions.filter((v) => !isDocumentKey(v.key));
    if (!todo.length) continue;
    if (documents >= (options.limit ?? Infinity)) break;
    documents++;
    const directory = await resolver.directoryFor(layoutOf(versions[0]!), versions.map((v) => v.key));
    const ready: { version: VersionRow; to: string }[] = [];
    let blocked = false;
    for (const v of todo) {
      const to = documentVersionKey(directory, v.versionNumber, v.extension);
      const line = (outcome: RestructureOutcome, detail?: string): RestructureLine => ({ outcome, organizationId: v.organizationId, documentId: v.documentId, versionId: v.versionId, from: v.key, to, ...(detail ? { detail } : {}) });
      try {
        const taken = await db.query('SELECT 1 FROM document_versions WHERE storage_key = $1 AND id <> $2', [to, v.versionId]);
        if (taken.rows.length) { report(line('collision', 'another record already uses the target key')); blocked = true; continue; }
        if (!(await storage.exists(v.key))) { report(line('missing-source')); blocked = true; continue; }
        const existing = await storage.stat(to);
        const matches = async (): Promise<boolean> => { const h = await hashObject(storage, to); return h.size === v.size && h.sha256 === v.sha256; };
        if (existing && !(existing.size === v.size && await matches())) { report(line('collision', 'a different object already exists at the target key; left unchanged')); blocked = true; continue; }
        if (!execute) { report(line('would-move', `${v.size} bytes`)); continue; }
        if (!existing) {
          await storage.copy(v.key, to);
          if (!(await matches())) { await storage.remove(to); report(line('failed', 'the copy does not match the database checksum; removed it, run again')); blocked = true; continue; }
        }
        ready.push({ version: v, to });
      } catch (error) {
        report(line('failed', `${(error as Error).name}: ${(error as Error).message}`)); blocked = true;
      }
    }
    if (!execute || blocked || !ready.length) continue;
    // All versions of the document switch together, and only if their keys are still the ones that were copied.
    await db.query('BEGIN');
    try {
      let changed = false;
      for (const { version, to } of ready) {
        const r = await db.query('UPDATE document_versions SET storage_key = $3 WHERE id = $1 AND storage_key = $2', [version.versionId, version.key, to]);
        if (r.rowCount !== 1) { changed = true; break; }
      }
      await db.query(changed ? 'ROLLBACK' : 'COMMIT');
      for (const { version: v, to } of ready) report({ outcome: changed ? 'changed' : 'moved', organizationId: v.organizationId, documentId: v.documentId, versionId: v.versionId, from: v.key, to, ...(changed ? { detail: 'the document changed during the run; left unchanged, run again' } : {}) });
    } catch (error) {
      await db.query('ROLLBACK');
      for (const { version: v, to } of ready) report({ outcome: 'failed', organizationId: v.organizationId, documentId: v.documentId, versionId: v.versionId, from: v.key, to, detail: `${(error as Error).name}: ${(error as Error).message}` });
    }
  }
  return { documents, counts };
}

export type RollbackOutcome = 'rolled-back' | 'would-roll-back' | 'skipped';
/**
 * Points the database back at the original objects of a restructuring run, using the lines it reported as moved.
 * Nothing in storage changes: originals were kept, and the copies stay until removed by hand. A version whose key
 * changed after the run (for example re-migrated) is skipped.
 */
export async function rollbackRestructure(options: { db: Queryable; entries: RestructureLine[]; execute: boolean; log?: (line: RestructureLine & { rollback: RollbackOutcome }) => void }): Promise<Partial<Record<RollbackOutcome, number>>> {
  const counts: Partial<Record<RollbackOutcome, number>> = {};
  for (const entry of options.entries.filter((e) => e.outcome === 'moved')) {
    let outcome: RollbackOutcome;
    if (!isValidKey(entry.from) || !isValidKey(entry.to)) outcome = 'skipped';
    else if (!options.execute) outcome = (await options.db.query('SELECT 1 FROM document_versions WHERE id = $1 AND storage_key = $2', [entry.versionId, entry.to])).rows.length ? 'would-roll-back' : 'skipped';
    else outcome = (await options.db.query('UPDATE document_versions SET storage_key = $3 WHERE id = $1 AND storage_key = $2', [entry.versionId, entry.to, entry.from])).rowCount === 1 ? 'rolled-back' : 'skipped';
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    options.log?.({ ...entry, rollback: outcome });
  }
  return counts;
}
