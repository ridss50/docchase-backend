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
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { JobsService, QUEUES } from '../../jobs/jobs.service';
import { FileInspector, originalName, type InspectedFile } from '../../storage/file-inspector';
import { StoredFileMissingError } from '../../storage/storage-errors';
import { FileStorage, type OpenedFile } from '../../storage/storage.service';
import { ActivityService } from '../audit-logs/activity.service';
import { ClientAccess } from '../clients/client-access';
import { NotificationsService } from '../notifications/notifications.service';
import { RequestStateService } from '../requests/request-state.service';
import { DocumentsRepository } from './documents.repository';

interface ItemRow { id: string; requestId: string; name: string; categoryId: string | null; acceptedFormats: FileFormat[]; maxFileSizeMb: number; allowMultiple: boolean; status: ItemStatus; clientId: string; periodStart: string | null; periodEnd: string | null }
interface ExistingDoc { id: string; status: string; currentVersion: number; sha256: string }
const safeName = (s: string): string => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 120) || 'file';

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger('Documents');
  constructor(
    private readonly repo: DocumentsRepository, private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly storage: FileStorage, private readonly inspector: FileInspector, private readonly state: RequestStateService,
    private readonly jobs: JobsService, private readonly activity: ActivityService, private readonly notifications: NotificationsService, private readonly access: ClientAccess, private readonly config: AppConfig,
  ) {}

  /**
   * Inspects the upload while it is still in the local temporary directory, copies it to permanent storage under a new
   * key, then runs `save` in a transaction. No transaction is held open during the upload. If saving fails, the new
   * object is removed again, so a failed upload never leaves a record without a file or a file without a record.
   * The temporary file is removed in every case.
   */
  private async withStoredFile<T>(organizationId: string, clientId: string, file: Express.Multer.File, rule: { formats: readonly FileFormat[]; maxMb: number }, save: (stored: { key: string; name: string; info: InspectedFile }) => Promise<T>): Promise<T> {
    try {
      const name = originalName(file);
      const info = await this.inspector.inspect(file.path, name, { ...rule, maxMb: Math.min(rule.maxMb, this.config.env.MAX_UPLOAD_MB) });
      const key = await this.storage.store(organizationId, file.path, { kind: 'document', clientId }, { sha256: info.sha256, contentType: info.mimeType });
      try { return await this.tx.run(() => save({ key, name, info })); } catch (e) { await this.storage.discard(key); throw e; }
    } finally { await fs.rm(file.path, { force: true }); }
  }

  /** Upload against a checklist item. Used by the client portal and by staff uploading on a client's behalf. */
  async uploadToItem(organizationId: string, requestId: string, itemId: string, file: Express.Multer.File, actor: Actor, replaceDocumentId?: string): Promise<{ id: string }> {
    const item = await this.db.one<ItemRow>(
      `SELECT i.id, i.request_id, i.name, i.category_id, i.accepted_formats, i.max_file_size_mb, i.allow_multiple, i.status, r.client_id, COALESCE(i.expected_period_start, r.accounting_period_start) AS period_start, COALESCE(i.expected_period_end, r.accounting_period_end) AS period_end
       FROM request_items i JOIN document_requests r ON r.id = i.request_id WHERE i.id = $1 AND i.request_id = $2 AND i.organization_id = $3`, [itemId, requestId, organizationId]).catch(() => null);
    if (!item) { await fs.rm(file.path, { force: true }); throw AppError.notFound('Checklist item'); }
    return this.withStoredFile(organizationId, item.clientId, file, { formats: item.acceptedFormats, maxMb: item.maxFileSizeMb }, async ({ key, name, info }) => {
      const request = await this.state.lock(requestId);
      if (request.status === 'draft' || request.status === 'cancelled' || request.status === 'completed') throw AppError.conflict(`This request is ${request.status} and no longer accepts uploads`, 'REQUEST_CLOSED');
      if (item.status === 'not_applicable') throw AppError.conflict('This document is not needed any more', 'ITEM_WAIVED');
      const docs = await this.db.many<ExistingDoc>(
        `SELECT d.id, d.status, d.current_version, v.sha256 FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version_number = d.current_version WHERE d.request_item_id = $1 AND d.deleted_at IS NULL ORDER BY d.created_at`, [itemId]);
      const target = this.chooseTarget(docs, item.allowMultiple, replaceDocumentId);
      if (docs.some((d) => d.sha256 === info.sha256)) throw AppError.conflict(target?.status === 'rejected' ? 'This is the same file that was rejected. Upload a corrected version.' : 'This exact file was already uploaded here', 'DUPLICATE_FILE');
      const byStaff = actor.type === 'user';
      // A replacement for a rejected file goes straight back to the reviewer; first uploads wait for "Submit for review".
      const status = byStaff || target?.status === 'rejected' ? 'under_review' : 'uploaded';
      const id = target
        ? (await this.db.get<{ id: string }>(`UPDATE documents SET current_version = current_version + 1, status = $2, submitted_at = CASE WHEN $2 = 'under_review' THEN now() END, display_name = $3 WHERE id = $1 RETURNING id`, [target.id, status, item.allowMultiple ? name : item.name])).id
        : (await this.db.get<{ id: string }>(
          `INSERT INTO documents (organization_id, client_id, request_id, request_item_id, category_id, display_name, status, accounting_period_start, accounting_period_end, submitted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $7 = 'under_review' THEN now() END) RETURNING id`,
          [organizationId, item.clientId, requestId, itemId, item.categoryId, item.allowMultiple ? name : item.name, status, item.periodStart, item.periodEnd])).id;
      const version = (target?.currentVersion ?? 0) + 1;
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
    return this.withStoredFile(ctx.organizationId, input.clientId, file, { formats: FILE_FORMATS, maxMb: 25 }, async ({ key, name, info }) => {
      const { id } = await this.db.get<{ id: string }>(`INSERT INTO documents (organization_id, client_id, category_id, display_name, status, accounting_period_start, accounting_period_end, submitted_at) VALUES ($1, $2, $3, $4, 'approved', $5, $6, now()) RETURNING id`,
        [ctx.organizationId, input.clientId, input.categoryId, input.displayName || name, input.periodStart, input.periodEnd]);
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
