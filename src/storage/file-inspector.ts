import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import type { FileFormat } from '@docchase/shared';
import sharp from 'sharp';
import { AppError } from '../common/errors';

export const MIME: Record<FileFormat, string> = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
export interface InspectedFile { extension: FileFormat; mimeType: string; size: number; sha256: string }

/** Hook for a future local malware scanner. Format checks below are NOT malware scanning. */
export abstract class MalwareScanner { abstract scan(filePath: string): Promise<{ status: 'clean' | 'infected' | 'not_configured'; detail?: string }> }
@Injectable()
export class NoMalwareScanner extends MalwareScanner {
  async scan(): Promise<{ status: 'not_configured' }> { return { status: 'not_configured' }; }
}

/** Decides what a file is from its bytes. The extension must agree, but is never trusted on its own. */
export const detectFormat = (data: Buffer): FileFormat | null => {
  if (data.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    // Office files are ZIP packages: their entry names are stored uncompressed in the archive.
    if (!data.includes('[Content_Types].xml')) return null;
    if (data.includes('xl/workbook.xml')) return 'xlsx';
    if (data.includes('word/document.xml')) return 'docx';
    return null;
  }
  if (data.includes(0)) return null;
  const text = data.toString('utf8');
  const invalid = text.length ? (text.match(/\uFFFD/g)?.length ?? 0) / text.length : 1;
  return invalid < 0.05 && /[,;\t]/.test(text) && !/^\s*<(!doctype|html|script|svg|\?xml)/i.test(text) ? 'csv' : null;
};

@Injectable()
export class FileInspector {
  constructor(private readonly scanner: MalwareScanner) {}

  async inspect(filePath: string, originalName: string, rule: { formats: readonly FileFormat[]; maxMb: number }): Promise<InspectedFile> {
    const data = await fs.readFile(filePath);
    if (data.length === 0) throw AppError.invalid('This file is empty', 'EMPTY_FILE');
    if (data.length > rule.maxMb * 1024 * 1024) throw new AppError(413, 'FILE_TOO_LARGE', `This file is larger than the ${rule.maxMb} MB limit`);
    const extension = path.extname(originalName).slice(1).toLowerCase() as FileFormat;
    const accepted = rule.formats.map((f) => f.toUpperCase()).join(', ');
    const same = (a: string, b: string): boolean => a === b || (a.startsWith('jp') && b.startsWith('jp'));
    if (!(extension in MIME) || !rule.formats.some((f) => same(f, extension))) throw new AppError(415, 'UNSUPPORTED_FORMAT', `This format is not accepted here. Use ${accepted}.`);
    const actual = detectFormat(data);
    if (!actual || !same(actual, extension)) throw new AppError(415, 'SIGNATURE_MISMATCH', `The file content does not match its .${extension} extension. Export it again and retry.`);
    if (actual === 'png' || actual === 'jpg') {
      try { await sharp(data, { limitInputPixels: 100_000_000 }).stats(); } catch { throw AppError.invalid('This image is damaged and cannot be opened', 'CORRUPTED_FILE'); }
    }
    if (actual === 'pdf' && !data.subarray(-2048).includes('%%EOF')) throw AppError.invalid('This PDF is incomplete or damaged. Download it again and retry.', 'CORRUPTED_FILE');
    if ((await this.scanner.scan(filePath)).status === 'infected') throw AppError.invalid('This file was blocked by the malware scanner', 'MALWARE');
    return { extension, mimeType: MIME[extension], size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  }
}
/** Browsers send UTF-8 names that multer decodes as latin1. */
export const originalName = (file: Express.Multer.File): string => {
  const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8');
  return path.basename((decoded.includes('\uFFFD') ? file.originalname : decoded).replace(/\\/g, '/')).replace(/[\r\n\0]/g, '').slice(0, 255) || 'document';
};
