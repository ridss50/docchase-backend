import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { Injectable, Logger } from '@nestjs/common';
import { FILE_FORMATS, type FileFormat, type ItemStatus } from '@docchase/shared';
import type { DocumentDetail } from '@docchase/types';
import archiver from 'archiver';
import type { Response } from 'express';
import { actorOf, type Actor, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { contentDisposition } from '../../common/utils/http';
import { AppConfig } from '../../config/app-config';
import { DatabaseService, type SqlValue } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { JobsService, QUEUES } from '../../jobs/jobs.service';
import { FileInspector, originalName, type InspectedFile } from '../../storage/file-inspector';
import { categorySlugFor, storageMonthFor, type RowQuery } from '../../storage/document-layout';
import { StoredFileMissingError } from '../../storage/storage-errors';
import { directoryOfDocumentKey, documentDirectory, documentVersionKey } from '../../storage/storage-keys';
import { FileStorage, type OpenedFile } from '../../storage/storage.service';
import { ActivityService } from '../audit-logs/activity.service';
import { ClientAccess } from '../clients/client-access';
import { NotificationsService } from '../notifications/notifications.service';
import { RequestStateService } from '../requests/request-state.service';
import { DocumentsRepository } from './documents.repository';

interface ItemRow { id: string; requestId: string; name: string; categoryId: string | null; acceptedFormats: FileFormat[]; maxFileSizeMb: number; allowMultiple: boolean; status: ItemStatus; clientId: string; periodStart: string | null; periodEnd: string | null }
interface ExistingDoc { id: string; status: string; currentVersion: number; sha256: string; storageKey: string; categoryId: string | null; periodStart: string | null; createdAt: Date }
const safeName = (s: string): string => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 120) || 'file';

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger('Documents');
  constructor(
    private readonly repo: DocumentsRepository, private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly storage: FileStorage, private readonly inspector: FileInspector, private readonly state: RequestStateService,
    private readonly jobs: JobsService, private readonly activity: ActivityService, private readonly notifications: NotificationsService, private readonly access: ClientAccess, private readonly config: AppConfig,
  ) {}

  private readonly rows: RowQuery = (sql, params) => this.db.many(sql, params as SqlValue[]);

  /**
   * The key of a new version. A document keeps one directory for all its versions: when its current version already
   * uses the accounting-period layout, the new one goes next to it, so renaming a category or editing a request never
   * splits a document. Otherwise the directory comes from the document's own accounting period and category.
   */
  private async versionKey(organizationId: string, doc: { id: string; clientId: string; categoryId: string | null; periodStart: string | null; uploadedAt: Date; previousKey?: string | null }, version: number, extension: string): Promise<string> {
    const directory = (doc.previousKey ? directoryOfDocumentKey(doc.previousKey, { organizationId, clientId: doc.clientId, documentId: doc.id }) : null)
      ?? documentDirectory({
        organizationId, clientId: doc.clientId, documentId: doc.id,
        period: await storageMonthFor(this.rows, organizationId, doc.periodStart, doc.uploadedAt),
        categorySlug: await categorySlugFor(this.rows, organizationId, doc.categoryId),
      });
    return documentVersionKey(directory, version, extension);
  }

  /**
   * Inspects the upload while it is still in the local temporary directory, so nothing unchecked reaches permanent
   * storage, then runs `save` in a transaction. `save` settles the document and version number under the request lock
   * and calls `put` with the final key, so the version in the key is the one committed and two concurrent uploads can
   * never claim the same key. If anything fails after the upload, the object is removed again, so there is never a
   * record without a file or a file without a record. The temporary file is removed in every case.
   */
  private async withUpload<T>(file: Express.Multer.File, rule: { formats: readonly FileFormat[]; maxMb: number }, save: (upload: { name: string; info: InspectedFile; put: (key: string) => Promise<void> }) => Promise<T>): Promise<T> {
    const uploaded: string[] = [];
    try {
      const name = originalName(file);
      const info = await this.inspector.inspect(file.path, name, { ...rule, maxMb: Math.min(rule.maxMb, this.config.env.MAX_UPLOAD_MB) });
      return await this.tx.run(() => save({
        name, info,
        put: async (key) => {
          if (await this.db.one('SELECT 1 AS x FROM document_versions WHERE storage_key = $1', [key])) throw AppError.conflict('This document version already exists. Try the upload again.', 'VERSION_EXISTS');
          // Only an object left behind by an earlier failed attempt can be here: no record uses it, and the lock keeps other uploads out.
          if (await this.storage.exists(key)) await this.storage.remove(key);
          await this.storage.putFile(key, file.path, { sha256: info.sha256, contentType: info.mimeType });
          uploaded.push(key);
        },
      }));
    } catch (e) {
      for (const key of uploaded) await this.storage.discard(key);
      throw e;
    } finally { await fs.rm(file.path, { force: true }); }
  }

  /** Upload against a checklist item. Used by the client portal and by staff uploading on a client's behalf. */
  async uploadToItem(organizationId: string, requestId: string, itemId: string, file: Express.Multer.File, actor: Actor, replaceDocumentId?: string): Promise<{ id: string }> {
    const item = await this.db.one<ItemRow>(
      `SELECT i.id, i.request_id, i.name, i.category_id, i.accepted_formats, i.max_file_size_mb, i.allow_multiple, i.status, r.client_id, COALESCE(i.expected_period_start, r.accounting_period_start) AS period_start, COALESCE(i.expected_period_end, r.accounting_period_end) AS period_end
       FROM request_items i JOIN document_requests r ON r.id = i.request_id WHERE i.id = $1 AND i.request_id = $2 AND i.organization_id = $3`, [itemId, requestId, organizationId]).catch(() => null);
    if (!item) { await fs.rm(file.path, { force: true }); throw AppError.notFound('Checklist item'); }
    return this.withUpload(file, { formats: item.acceptedFormats, maxMb: item.maxFileSizeMb }, async ({ name, info, put }) => {
      const request = await this.state.lock(requestId);
      if (request.status === 'draft' || request.status === 'cancelled' || request.status === 'completed') throw AppError.conflict(`This request is ${request.status} and no longer accepts uploads`, 'REQUEST_CLOSED');
      if (item.status === 'not_applicable') throw AppError.conflict('This document is not needed any more', 'ITEM_WAIVED');
      const docs = await this.db.many<ExistingDoc>(
        `SELECT d.id, d.status, d.current_version, d.category_id, d.accounting_period_start AS period_start, d.created_at, v.sha256, v.storage_key FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version_number = d.current_version WHERE d.request_item_id = $1 AND d.deleted_at IS NULL ORDER BY d.created_at`, [itemId]);
      const target = this.chooseTarget(docs, item.allowMultiple, replaceDocumentId);
      if (docs.some((d) => d.sha256 === info.sha256)) throw AppError.conflict(target?.status === 'rejected' ? 'This is the same file that was rejected. Upload a corrected version.' : 'This exact file was already uploaded here', 'DUPLICATE_FILE');
      const byStaff = actor.type === 'user';
      // A replacement for a rejected file goes straight back to the reviewer; first uploads wait for "Submit for review".
      const status = byStaff || target?.status === 'rejected' ? 'under_review' : 'uploaded';
      // The document id is chosen here, before the row exists, because the object key contains it.
      const id = target?.id ?? randomUUID();
      const version = (target?.currentVersion ?? 0) + 1;
      // A replacement keeps the document's original accounting period and category, whatever the request says now.
      const key = await this.versionKey(organizationId, target
        ? { id, clientId: item.clientId, categoryId: target.categoryId, periodStart: target.periodStart, uploadedAt: new Date(target.createdAt), previousKey: target.storageKey }
        : { id, clientId: item.clientId, categoryId: item.categoryId, periodStart: item.periodStart, uploadedAt: new Date() }, version, info.extension);
      await put(key);
      if (target) {
        await this.db.exec(`UPDATE documents SET current_version = current_version + 1, status = $2, submitted_at = CASE WHEN $2 = 'under_review' THEN now() END, display_name = $3 WHERE id = $1`, [target.id, status, item.allowMultiple ? name : item.name]);
      } else {
        await this.db.exec(
          `INSERT INTO documents (id, organization_id, client_id, request_id, request_item_id, category_id, display_name, status, accounting_period_start, accounting_period_end, submitted_at) VALUES ($10, $1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $7 = 'under_review' THEN now() END)`,
          [organizationId, item.clientId, requestId, itemId, item.categoryId, item.allowMultiple ? name : item.name, status, item.periodStart, item.periodEnd, id]);
      }
      await this.addVersion(organizationId, id, version, key, name, info, actor);
      await this.db.exec('UPDATE request_items SET unavailable_at = NULL, unavailable_reason = NULL WHERE id = $1', [itemId]);
      await this.activity.log({ organizationId, actor, action: version > 1 ? 'document.replaced' : 'document.uploaded', entityType: 'document', entityId: id, clientId: item.clientId, requestId, summary: `${version > 1 ? `Uploaded version ${version} of` : 'Uploaded'} ${item.name}`, changes: { filename: name, version } });
      await this.state.apply(requestId, 'client_upload', actor);
      if (!byStaff) await this.notifications.notify({ organizationId, userIds: [request.assignedUserId], type: 'document_uploaded', title: `${request.companyName} uploaded ${item.name}`, body: request.title, link: status === 'under_review' ? `/review/${id}` : `/requests/${requestId}` });
      return { id };
    });
  }
  private chooseTarget(docs: ExistingDoc[], allowMultiple: boolean, replaceId: string | undefined): ExistingDoc | undefined {
    const target = replaceId ? docs.find((d) => d.id === replaceId) : (docs.find((d) => d.status === 'rejected') ?? (allowMultiple ? undefined : docs[0]));
    if (replaceId && !target) throw AppError.notFound('Document');
    if (target?.status === 'approved') throw AppError.conflict('This document is already approved and cannot be replaced', 'ALREADY_APPROVED');
    return target;
  }
  private async addVersion(organizationId: string, documentId: string, version: number, key: string, name: string, info: InspectedFile, actor: Actor): Promise<void> {
    const { id } = await this.db.get<{ id: string }>(
      `INSERT INTO document_versions (organization_id, document_id, version_number, original_filename, storage_key, extension, mime_type, size_bytes, sha256, uploaded_by_user_id, uploaded_by_contact_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [organizationId, documentId, version, name, key, info.extension, info.mimeType, info.size, info.sha256, actor.type === 'user' ? actor.userId : null, actor.type === 'client' ? actor.contactId : null]);
    await this.db.exec(`INSERT INTO document_validations (organization_id, document_id, version_id, check_key, kind, status, message) VALUES ($1, $2, $3, 'file', 'deterministic', 'passed', $4)`, [organizationId, documentId, id, `Valid ${info.extension.toUpperCase()} file, ${(info.size / 1024 / 1024).toFixed(2)} MB`]);
    const duplicate = await this.db.one<{ name: string; same: boolean }>(
      `SELECT d.display_name AS name, d.client_id = (SELECT client_id FROM documents WHERE id = $2) AS same FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.organization_id = $1 AND v.sha256 = $3 AND v.document_id <> $2 AND d.deleted_at IS NULL ORDER BY same DESC LIMIT 1`, [organizationId, documentId, info.sha256]);
    if (duplicate) await this.db.exec(`INSERT INTO document_validations (organization_id, document_id, version_id, check_key, kind, status, message) VALUES ($1, $2, $3, 'duplicate', 'deterministic', 'warning', $4)`, [organizationId, documentId, id, duplicate.same ? `The same file was already uploaded as "${duplicate.name}"` : 'The same file was already uploaded for a different client']);
    await this.jobs.send(QUEUES.analysis, { versionId: id });
  }

  /** A document that staff add directly to a client's folder, outside any request. */
  async uploadLoose(ctx: AuthContext, input: { clientId: string; categoryId?: string | undefined; periodStart?: string | undefined; periodEnd?: string | undefined; displayName?: string | undefined }, file: Express.Multer.File): Promise<{ id: string }> {
    try { await this.access.assertClient(ctx, input.clientId); } catch (e) { await fs.rm(file.path, { force: true }); throw e; }
    return this.withUpload(file, { formats: FILE_FORMATS, maxMb: 25 }, async ({ name, info, put }) => {
      const id = randomUUID();
      const key = await this.versionKey(ctx.organizationId, { id, clientId: input.clientId, categoryId: input.categoryId ?? null, periodStart: input.periodStart ?? null, uploadedAt: new Date() }, 1, info.extension);
      await put(key);
      await this.db.exec(`INSERT INTO documents (id, organization_id, client_id, category_id, display_name, status, accounting_period_start, accounting_period_end, submitted_at) VALUES ($7, $1, $2, $3, $4, 'approved', $5, $6, now())`,
        [ctx.organizationId, input.clientId, input.categoryId, input.displayName || name, input.periodStart, input.periodEnd, id]);
      await this.addVersion(ctx.organizationId, id, 1, key, name, info, actorOf(ctx));
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'document.uploaded', entityType: 'document', entityId: id, clientId: input.clientId, summary: `Added ${input.displayName || name}` });
      return { id };
    });
  }
  async get(ctx: AuthContext, id: string): Promise<DocumentDetail> {
    await this.access.assertDocument(ctx, id);
    return (await this.repo.detail(ctx.organizationId, id))!;
  }
  async rename(ctx: AuthContext, id: string, displayName: string): Promise<void> {
    const d = await this.access.assertDocument(ctx, id);
    await this.db.exec('UPDATE documents SET display_name = $2 WHERE id = $1', [id, displayName]);
    await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'document.renamed', entityType: 'document', entityId: id, clientId: d.clientId, requestId: d.requestId, summary: `Renamed a document to ${displayName}` });
  }
  async setArchived(ctx: AuthContext, ids: string[], archived: boolean): Promise<void> {
    for (const id of ids) await this.access.assertDocument(ctx, id);
    await this.db.exec('UPDATE documents SET archived_at = CASE WHEN $2 THEN now() END WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL', [ids, archived]);
  }
  /** Trash keeps the file and all versions. The checklist item becomes outstanding again until the document is restored. */
  async setTrashed(ctx: AuthContext, id: string, trashed: boolean): Promise<void> {
    const d = await this.access.assertDocument(ctx, id);
    await this.tx.run(async () => {
      if (d.requestId) {
        const r = await this.state.lock(d.requestId);
        if (r.status === 'completed') throw AppError.conflict('This document belongs to a completed request. Reopen the request first.');
        if (!trashed) {
          const occupied = await this.db.one('SELECT 1 AS x FROM documents d JOIN request_items i ON i.id = d.request_item_id WHERE d.request_item_id = $1 AND d.deleted_at IS NULL AND NOT i.allow_multiple', [d.requestItemId]);
          if (occupied) throw AppError.conflict('Another document has taken its place in the request');
        }
      }
      await this.db.exec('UPDATE documents SET deleted_at = CASE WHEN $2 THEN now() END WHERE id = $1', [id, trashed]);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: trashed ? 'document.trashed' : 'document.restored', entityType: 'document', entityId: id, clientId: d.clientId, requestId: d.requestId, summary: trashed ? 'Moved a document to trash' : 'Restored a document' });
      if (d.requestId) await this.state.apply(d.requestId, 'staff_change', actorOf(ctx));
    });
  }
  async open(organizationId: string, documentId: string, versionId: string | null, action: 'preview' | 'download', who: { userId?: string; contactId?: string }, ip: string | undefined) {
    const f = await this.repo.file(organizationId, documentId, versionId);
    if (!f) throw AppError.notFound('File');
    // A missing object is a 404; storage that cannot be reached is a 503, so a client knows to retry.
    const opened = await this.storage.open(f.storageKey);
    // An unread R2 stream holds a connection, so it is closed if the access log cannot be written.
    try { await this.repo.logAccess(organizationId, [documentId], action, who, ip, f.versionId); } catch (e) { opened.stream.destroy(); throw e; }
    return { ...opened, filename: f.filename, mimeType: f.mimeType };
  }

  async zipRequest(ctx: AuthContext, requestId: string, res: Response): Promise<void> {
    const r = await this.access.assertRequest(ctx, requestId);
    await this.zip(ctx, await this.repo.filesForZip(ctx, { requestId }), `${safeName(r.title)}.zip`, res);
  }
  async zipDocuments(ctx: AuthContext, ids: string[], res: Response): Promise<void> { await this.zip(ctx, await this.repo.filesForZip(ctx, { ids }), 'documents.zip', res); }
  /**
   * Streams a ZIP built one file at a time, so memory use and open storage connections stay at one file whatever the
   * archive size. The first file is opened before any byte is sent, so storage that is down still gives a clean 503.
   * Files missing from storage are skipped and listed in MISSING FILES.txt instead of breaking the whole download.
   */
  private async zip(ctx: AuthContext, files: Awaited<ReturnType<DocumentsRepository['filesForZip']>>, name: string, res: Response): Promise<void> {
    if (!files.length) throw AppError.notFound('Documents');
    const used = new Set<string>();
    const entries = files.map((f) => {
      const folder = [f.clientName, f.financialYear ? `FY ${f.financialYear}` : 'No period', f.month ?? '', f.category ?? 'Uncategorized'].filter(Boolean).map(safeName).join('/');
      const base = safeName(f.displayName.replace(new RegExp(`\\.${f.extension}$`, 'i'), ''));
      let entry = `${folder}/${base}.${f.extension}`;
      for (let n = 2; used.has(entry.toLowerCase()); n++) entry = `${folder}/${base} (${n}).${f.extension}`;
      used.add(entry.toLowerCase());
      return { file: f, entry };
    });
    const missing: string[] = [];
    const openEntry = async (key: string, entry: string): Promise<OpenedFile | null> => {
      try { return await this.storage.open(key); } catch (e) { if (e instanceof StoredFileMissingError) { missing.push(entry); return null; } throw e; }
    };
    let index = 0;
    let first: OpenedFile | null = null;
    while (!first && index < entries.length) { const { file, entry } = entries[index++]!; first = await openEntry(file.storageKey, entry); if (first) index--; }
    if (!first) throw AppError.notFound('Stored files');

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', contentDisposition('attachment', name));
    res.setHeader('Cache-Control', 'private, no-store');
    const archive = archiver('zip', { zlib: { level: 1 } });
    let broken = false;
    archive.on('error', () => { broken = true; res.destroy(); });
    res.on('close', () => { if (!res.writableFinished) { broken = true; archive.abort(); } });
    archive.pipe(res);
    /** Resolves when archiver has consumed the current entry, or the download has failed or been cancelled. */
    const consumed = (): Promise<void> => new Promise((resolve) => {
      const done = (): void => { archive.off('entry', done); archive.off('error', done); res.off('close', done); resolve(); };
      archive.on('entry', done); archive.on('error', done); res.on('close', done);
    });
    const included: string[] = [];
    try {
      for (let opened: OpenedFile | null = first; index < entries.length && !broken; opened = null) {
        const { file, entry } = entries[index++]!;
        opened ??= await openEntry(file.storageKey, entry);
        if (!opened) continue;
        const wait = consumed();
        archive.append(opened.stream, { name: entry });
        await wait;
        included.push(file.documentId);
      }
    } catch (e) {
      // Headers are already sent, so the only honest signal left is a broken download.
      this.logger.warn(`ZIP download stopped: ${(e as Error).name}`);
      broken = true; archive.abort(); res.destroy();
      return;
    }
    if (broken) return;
    if (missing.length) archive.append(`These files could not be found in storage and are not included:\r\n\r\n${missing.join('\r\n')}\r\n`, { name: 'MISSING FILES.txt' });
    await archive.finalize();
    if (included.length) await this.repo.logAccess(ctx.organizationId, included, 'zip', { userId: ctx.userId }, undefined);
  }
}
