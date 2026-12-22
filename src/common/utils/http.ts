import type { Response } from 'express';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream';

/** RFC 6266 header with an ASCII fallback. Control characters and quotes never reach the header. */
export const contentDisposition = (kind: 'attachment' | 'inline', filename: string): string => {
  const clean = filename.replace(/[\r\n\0]/g, '').slice(0, 200) || 'document';
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};
/** Only formats a browser can render without executing anything may be shown inline. */
const INLINE = new Set(['application/pdf', 'image/png', 'image/jpeg']);
export const sendFile = (res: Response, file: { stream: Readable; mimeType: string; size: number; filename: string }, inline: boolean): void => {
  const canInline = inline && INLINE.has(file.mimeType);
  res.setHeader('Content-Type', canInline ? file.mimeType : inline ? 'application/octet-stream' : file.mimeType);
  res.setHeader('Content-Length', String(file.size));
  res.setHeader('Content-Disposition', contentDisposition(canInline ? 'inline' : 'attachment', file.filename));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  pipeline(file.stream, res, () => undefined);
};
