import path from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { formatPeriod, type FileFormat, type ValidationStatus } from '@docchase/shared';
import sharp from 'sharp';
import { AppConfig } from '../../config/app-config';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { FileStorage } from '../../storage/storage.service';
import { comparePeriods, detectPeriods, detectType, overallStatus } from './document-text';

interface Check { key: string; kind: 'deterministic' | 'heuristic'; status: Exclude<ValidationStatus, 'pending'>; message: string }
interface VersionRow { id: string; organizationId: string; documentId: string; storageKey: string; extension: FileFormat; originalFilename: string; itemName: string | null; expectedStart: string | null; expectedEnd: string | null; ocrEnabled: boolean }
interface Extraction { text: string; pageCount?: number; method: string; problem?: Check }
const MAX_PDF_PAGES = 20;
const MAX_TEXT = 50_000;
const withTimeout = <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms); })]).finally(() => clearTimeout(timer));
};

/** Runs only in the background worker. Its findings are advice: it never changes a document's review status. */
@Injectable()
export class DocumentAnalysisService {
  private readonly logger = new Logger('Analysis');
  constructor(private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly storage: FileStorage, private readonly config: AppConfig) {}

  async analyze(versionId: string): Promise<void> {
    const v = await this.db.one<VersionRow>(
      `SELECT v.id, v.organization_id, v.document_id, v.storage_key, v.extension, v.original_filename, i.name AS item_name, COALESCE(i.expected_period_start, d.accounting_period_start) AS expected_start, COALESCE(i.expected_period_end, d.accounting_period_end) AS expected_end, s.ocr_enabled
       FROM document_versions v JOIN documents d ON d.id = v.document_id JOIN organization_settings s ON s.organization_id = v.organization_id LEFT JOIN request_items i ON i.id = d.request_item_id WHERE v.id = $1`, [versionId]);
    if (!v) return;
    const checks: Check[] = [];
    let extraction: Extraction = { text: '', method: 'none' };
    try {
      extraction = await this.extract(v, await this.storage.read(v.storageKey));
    } catch (e) {
      this.logger.warn(`Version ${v.id}: ${(e as Error).message}`);
      checks.push({ key: 'readable', kind: 'heuristic', status: 'manual_review', message: 'The document could not be analyzed automatically. Check it by eye.' });
    }
    if (extraction.problem) checks.push(extraction.problem);
    const text = extraction.text.slice(0, MAX_TEXT);
    const readable = text.replace(/\s/g, '').length >= 20;
    if (!readable && !checks.length && extraction.method !== 'unsupported') checks.push({ key: 'readable', kind: 'heuristic', status: 'manual_review', message: extraction.method === 'ocr' ? 'Little or no text could be read. The document may be blurry or blank.' : 'No text was found. This looks like a scan, so check it by eye.' });
    const source = readable ? text : v.originalFilename.replace(/[_-]/g, ' ');
    const periods = detectPeriods(source);
    const type = detectType(source);
    if (v.expectedStart && v.expectedEnd && periods.length) checks.push(comparePeriods(periods, v.expectedStart, v.expectedEnd));
    if (type && v.itemName && detectType(v.itemName) && detectType(v.itemName) !== type) checks.push({ key: 'type', kind: 'heuristic', status: 'warning', message: `This looks like a ${type.toLowerCase()}. ${v.itemName} was requested.` });
    await this.tx.run(async () => {
      for (const c of checks) {
        await this.db.exec(`INSERT INTO document_validations (organization_id, document_id, version_id, check_key, kind, status, message) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (version_id, check_key) DO UPDATE SET status = EXCLUDED.status, message = EXCLUDED.message`, [v.organizationId, v.documentId, v.id, c.key, c.kind, c.status, c.message]);
      }
      const all = await this.db.many<{ status: Exclude<ValidationStatus, 'pending'> }>('SELECT status FROM document_validations WHERE version_id = $1', [v.id]);
      await this.db.exec('UPDATE document_versions SET validation_status = $2, extracted = $3 WHERE id = $1', [v.id, overallStatus(all.map((a) => a.status)), { textPreview: text.replace(/\s+/g, ' ').trim().slice(0, 600), pageCount: extraction.pageCount, detectedType: type, detectedPeriods: periods.slice(0, 5).map((m) => formatPeriod(`${m}-01`, `${m}-31`.replace(/-31$/, `-${new Date(Number(m.slice(0, 4)), Number(m.slice(5)), 0).getDate()}`))), method: extraction.method }]);
    });
  }

  private async extract(v: VersionRow, data: Buffer): Promise<Extraction> {
    const ocr = this.config.env.OCR_ENABLED && v.ocrEnabled;
    switch (v.extension) {
      case 'pdf': return this.pdf(data, ocr);
      case 'jpg': case 'jpeg': case 'png': {
        const { width, height } = await sharp(data).metadata();
        const problem: Check | undefined = Math.min(width, height) < 500 ? { key: 'resolution', kind: 'heuristic', status: 'warning', message: `The image is small (${width} × ${height}) and may be hard to read` } : undefined;
        return { ...(ocr ? { text: await this.recognize([data]), method: 'ocr' } : { text: '', method: 'image' }), ...(problem ? { problem } : {}) };
      }
      case 'csv': return { text: data.toString('utf8', 0, MAX_TEXT), method: 'text' };
      case 'xlsx': return this.xlsx(data);
      default: return { text: '', method: 'unsupported' };
    }
  }
  private async xlsx(data: Buffer): Promise<Extraction> {
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    try { await withTimeout(book.xlsx.load(data as unknown as ArrayBuffer), 20_000, 'Reading the spreadsheet'); } catch { return { text: '', method: 'text', problem: { key: 'readable', kind: 'deterministic', status: 'failed', message: 'This spreadsheet is damaged and cannot be opened' } }; }
    let text = '';
    book.eachSheet((s) => { text += `${s.name}\n`; s.eachRow((row) => { if (text.length < MAX_TEXT) text += `${(row.values as unknown[]).slice(1).map((c) => (c instanceof Date ? c.toISOString().slice(0, 10) : String(c ?? ''))).join(' ')}\n`; }); });
    return { text, method: 'text' };
  }
  private async pdf(data: Buffer, ocr: boolean): Promise<Extraction> {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
    const url = (dir: string): string => `${path.join(root, dir).replace(/\\/g, '/')}/`;
    const task = pdfjs.getDocument({ data: new Uint8Array(data), useSystemFonts: false, disableFontFace: true, verbosity: 0, standardFontDataUrl: url('standard_fonts'), cMapUrl: url('cmaps'), cMapPacked: true });
    try {
      const doc = await withTimeout(task.promise, 20_000, 'Opening the PDF').catch((e: Error) => e);
      if (doc instanceof Error) {
        return doc.name === 'PasswordException'
          ? { text: '', method: 'text', problem: { key: 'readable', kind: 'deterministic', status: 'manual_review', message: 'This PDF is password protected. Ask the client for an unlocked copy.' } }
          : { text: '', method: 'text', problem: { key: 'readable', kind: 'deterministic', status: 'failed', message: 'This PDF is damaged and cannot be opened' } };
      }
      let text = '';
      for (let n = 1; n <= Math.min(doc.numPages, MAX_PDF_PAGES) && text.length < MAX_TEXT; n++) {
        const content = await withTimeout(doc.getPage(n).then((p) => p.getTextContent()), 10_000, 'Reading a page');
        text += `${content.items.map((i) => ('str' in i ? i.str : '')).join(' ')}\n`;
      }
      if (text.replace(/\s/g, '').length >= 20 || !ocr) return { text, pageCount: doc.numPages, method: 'text' };
      const { createCanvas } = await import('@napi-rs/canvas');
      const images: Buffer[] = [];
      for (let n = 1; n <= Math.min(doc.numPages, this.config.env.OCR_MAX_PAGES); n++) {
        const page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(2, 2400 / Math.max(base.width, base.height)) });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await withTimeout(page.render({ canvas: canvas as never, canvasContext: canvas.getContext('2d') as never, viewport }).promise, 20_000, 'Rendering a page');
        images.push(canvas.toBuffer('image/png'));
      }
      return { text: await this.recognize(images), pageCount: doc.numPages, method: 'ocr' };
    } finally { await task.destroy(); }
  }
  /** Uses the language data bundled in node_modules, so no download happens at runtime. */
  private async recognize(images: Buffer[]): Promise<string> {
    const { createWorker } = await import('tesseract.js');
    const langPath = path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');
    let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
    const run = async (): Promise<string> => {
      worker = await createWorker('eng', 1, { langPath, gzip: true, cacheMethod: 'none', errorHandler: () => undefined });
      let text = '';
      for (const image of images) text += `${(await worker.recognize(await sharp(image).resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).png().toBuffer())).data.text}\n`;
      return text;
    };
    try { return await withTimeout(run(), this.config.env.OCR_TIMEOUT_MS, 'Text recognition'); } finally { await worker?.terminate(); }
  }
}
