import { Controller, Get, Injectable, Module, Param, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { REJECTION_REASONS, formatDate, type DateFormat } from '@docchase/shared';
import type { Report, ReportColumn, ReportMetrics } from '@docchase/types';
import { reportQuery } from '@docchase/validation';
import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { neutralizeFormula, toCsv } from '../../common/utils/csv';
import { contentDisposition } from '../../common/utils/http';
import { ZQuery } from '../../common/zod';
import { DatabaseService, type SqlValue } from '../../database/database.service';
import { METRICS, REPORTS } from './reports.queries';

type Q = z.output<typeof reportQuery>;
type Cell = string | number | null;
const readable = (s: string): string => { const t = s.replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };

@Injectable()
export class ReportsService {
  constructor(private readonly db: DatabaseService) {}
  private params(ctx: AuthContext, q: Q): SqlValue[] { return [ctx.organizationId, ctx.scopeUserId, ctx.timezone, q.from, q.to, q.clientId, q.assignedUserId, q.categoryId, q.status]; }
  /** Postgres rejects bound parameters that a statement never mentions, so unused ones get a harmless reference. */
  private pad(sql: string): string { return sql.replace(/\bWITH vis AS \(/, `WITH _params AS (SELECT $1::uuid, $2::uuid, $3::text, $4::date, $5::date, $6::uuid, $7::uuid, $8::uuid, $9::text[]), vis AS (`); }

  async dateFormat(ctx: AuthContext): Promise<DateFormat> { return (await this.db.get<{ dateFormat: DateFormat }>('SELECT date_format FROM organization_settings WHERE organization_id = $1', [ctx.organizationId])).dateFormat; }
  metrics(ctx: AuthContext, q: Q): Promise<ReportMetrics> { return this.db.get<ReportMetrics>(this.pad(METRICS), this.params(ctx, q)); }
  async run(ctx: AuthContext, key: string, q: Q): Promise<Report> {
    const def = REPORTS[key];
    if (!def) throw AppError.notFound('Report');
    const rows = await this.db.many<Record<string, Cell>>(this.pad(def.sql), this.params(ctx, q));
    for (const r of rows) {
      for (const k of ['status', 'currentStatus']) if (typeof r[k] === 'string') r[k] = readable(r[k]);
      if (typeof r.reason === 'string') r.reason = REJECTION_REASONS[r.reason as keyof typeof REJECTION_REASONS] ?? r.reason;
    }
    return { key, title: def.title, formula: def.formula, columns: def.columns, rows };
  }
  private format(c: ReportColumn, v: Cell | undefined, dates: DateFormat): string {
    if (v === null || v === undefined) return '—';
    if (c.type === 'percent') return `${v}%`;
    if (c.type === 'date') return formatDate(String(v), dates);
    if (c.type === 'bytes') return `${(Number(v) / 1024 / 1024).toFixed(2)} MB`;
    return String(v);
  }
  csv(r: Report): string { return toCsv([r.columns.map((c) => c.label), ...r.rows.map((row) => r.columns.map((c) => row[c.key]))]); }
  async xlsx(r: Report, range: string): Promise<Buffer> {
    const { default: ExcelJS } = await import('exceljs');
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet(r.title.slice(0, 31), { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = r.columns.map((c) => ({ header: c.label, key: c.key, width: Math.max(12, c.label.length + 4, ...r.rows.slice(0, 200).map((x) => Math.min(50, String(x[c.key] ?? '').length + 2))) }));
    sheet.getRow(1).font = { bold: true };
    for (const row of r.rows) sheet.addRow(Object.fromEntries(r.columns.map((c) => { const v = row[c.key] ?? null; return [c.key, typeof v === 'string' ? neutralizeFormula(v) : v]; })));
    const info = book.addWorksheet('About');
    info.addRows([['Report', r.title], ['Period', range], ['How it is calculated', r.formula]]);
    return Buffer.from(await book.xlsx.writeBuffer());
  }
  pdf(r: Report, range: string, organization: string, dates: DateFormat): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36, bufferPages: true, info: { Title: r.title } });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
      // The built-in fonts only cover Latin-1; other characters would print as garbage.
      const safe = (s: string): string => s.replace(/[–—]/g, '-').replace(/÷/g, '/').replace(/−/g, '-').replace(/[^\x20-\xff]/g, '?');
      const width = doc.page.width - 72;
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#111827').text(safe(r.title)).font('Helvetica').fontSize(9).fillColor('#64748B').text(safe(`${organization}   ${range}   ${r.rows.length} rows`)).moveDown(0.3).text(safe(r.formula), { width }).moveDown();
      const weight = r.columns.map((c) => (c.type === 'text' ? 2 : 1));
      const unit = width / weight.reduce((a, b) => a + b, 0);
      const line = (cells: string[], bold: boolean): void => {
        if (doc.y > doc.page.height - 60) doc.addPage();
        const y = doc.y; let x = 36;
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor('#111827');
        cells.forEach((cell, i) => { const w = weight[i]! * unit; doc.text(safe(cell), x, y, { width: w - 8, height: 12, ellipsis: true, lineBreak: false, align: r.columns[i]!.type === 'text' ? 'left' : 'right' }); x += w; });
        doc.moveTo(36, y + 15).lineTo(36 + width, y + 15).strokeColor('#E5E7EB').lineWidth(0.5).stroke();
        doc.x = 36; doc.y = y + 20;
      };
      line(r.columns.map((c) => c.label), true);
      if (!r.rows.length) doc.font('Helvetica').fontSize(10).text('No results for these filters.');
      for (const row of r.rows) line(r.columns.map((c) => this.format(c, row[c.key], dates)), false);
      doc.end();
    });
  }
}
@ApiTags('reports')
@Controller('reports')
@Requires('reports.view')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}
  @Get() list() { return Object.entries(REPORTS).map(([key, r]) => ({ key, title: r.title, formula: r.formula })); }
  @Get('metrics') metrics(@Ctx() ctx: AuthContext, @ZQuery(reportQuery) q: Q) { return this.reports.metrics(ctx, q); }
  @Get(':key') async run(@Ctx() ctx: AuthContext, @Param('key') key: string, @ZQuery(reportQuery) q: Q, @Res({ passthrough: true }) res: Response): Promise<Report | undefined> {
    const report = await this.reports.run(ctx, key, q);
    if (q.format === 'json') return report;
    const dates = await this.reports.dateFormat(ctx);
    const range = `${formatDate(q.from, dates)} to ${formatDate(q.to, dates)}`;
    const [type, body] = q.format === 'csv' ? ['text/csv; charset=utf-8', this.reports.csv(report)] : q.format === 'xlsx' ? ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', await this.reports.xlsx(report, range)] : ['application/pdf', await this.reports.pdf(report, range, ctx.organizationName, dates)];
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Disposition', contentDisposition('attachment', `${key}_${q.from}_${q.to}.${q.format}`));
    res.end(body);
    return undefined;
  }
}
@Module({ controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
