import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import {
  DEFAULT_EMAIL_TEMPLATES, REJECTION_REASONS, addDays, dateInTimezone, formatDate, formatPeriod, monthEnd, monthStart, nextRunOn, occurrenceFor, renderTemplate, zonedToUtc,
  type DocumentStatus, type ItemStatus, type RejectionReason, type RequestStatus,
} from '@docchase/shared';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { AppModule } from '../app.module';
import { AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';
import { TransactionService } from '../database/transaction.service';
import { DeliveryService } from '../mail/delivery.service';
import { OutboxService } from '../mail/outbox.service';
import { hashPassword } from '../modules/auth/auth.service';
import { OrganizationsRepository } from '../modules/organizations/organizations.repository';
import { RemindersService } from '../modules/reminders/reminders.service';
import { MIME } from '../storage/file-inspector';
import { categorySlugFor } from '../storage/document-layout';
import { documentDirectory, documentVersionKey } from '../storage/storage-keys';
import { FileStorage } from '../storage/storage.service';
import type { SqlValue } from '../database/database.service';

/** Development-only credentials for synthetic data. */
const DEMO_PASSWORD = 'Demo-2026-local';
const FIRMS = [
  { name: 'Northstar Accounting', domain: 'northstar.example', color: '#4F46E5', timezone: 'America/New_York', currency: 'USD', country: 'United States', people: [['Maya Torres', 'owner', 'Managing Partner'], ['Daniel Reid', 'admin', 'Practice Manager'], ['Priya Nair', 'accountant', 'Senior Accountant'], ['Tom Becker', 'accountant', 'Accountant'], ['Lena Okafor', 'accountant', 'Bookkeeper']] },
  { name: 'Harbor & Finch CPAs', domain: 'harborfinch.example', color: '#0F766E', timezone: 'Europe/London', currency: 'GBP', country: 'United Kingdom', people: [['James Finch', 'owner', 'Founder'], ['Sofia Marin', 'admin', 'Operations Lead'], ['Ruth Adeyemi', 'accountant', 'Tax Accountant'], ['Oliver Shaw', 'accountant', 'Accountant'], ['Grace Lin', 'accountant', 'Bookkeeper']] },
] as const;
const COMPANIES = [
  'Alder Coffee Roasters', 'Bluefin Logistics', 'Cedar & Pine Interiors', 'Delta Print Works', 'Evergreen Dental', 'Foxglove Florists', 'Granite Peak Builders', 'Hazelwood Bakery', 'Ironbridge Fitness', 'Juniper Software', 'Kestrel Marine', 'Lakeside Veterinary', 'Marlow Architects', 'Nimbus Cloud Services', 'Oakfield Farms', 'Pinnacle Roofing', 'Quill & Co Publishing', 'Redwood Cycles', 'Silverline Transport', 'Tamarind Kitchen', 'Umber Ceramics', 'Vantage Recruitment', 'Willow Tree Nursery', 'Xenon Lighting', 'Yarrow Skincare',
  'Ashdown Engineering', 'Birchwood Legal', 'Cobalt Security', 'Dovetail Joinery', 'Ember Restaurants', 'Fairway Golf Supplies', 'Gable End Estates', 'Highmoor Textiles', 'Inkwell Studios', 'Jasper Travel', 'Kingfisher Books', 'Larkspur Events', 'Meridian Optics', 'Nettle & Thyme', 'Orchard Media', 'Pebble Beach Surf', 'Quarry Lane Garage', 'Rosewood Catering', 'Saltmarsh Brewery', 'Thistle Pharmacy', 'Upland Outdoors', 'Verdant Landscapes', 'Westgate Motors', 'Yellowhammer Toys', 'Zephyr Audio',
];
const PEOPLE = ['Hannah Cole', 'Marcus Webb', 'Ines Duarte', 'Peter Novak', 'Aisha Khan', 'George Lund', 'Nora Quinn', 'Samuel Osei', 'Clara Voss', 'Ravi Menon', 'Beth Harlow', 'Diego Ramos', 'Emma Frost', 'Liam Doyle', 'Yuki Tanaka', 'Paula Stein', 'Omar Haddad', 'Freya Holm', 'Victor Hale', 'Tessa Boyd', 'Noah Pike', 'Irene Costa', 'Jonas Weil', 'Mei Chen', 'Kofi Mensah'];
const INDUSTRIES = ['Retail', 'Construction', 'Hospitality', 'Healthcare', 'Technology', 'Manufacturing', 'Transport', 'Professional services'];

let state = 20261;
/** Seeded generator: the same script always produces the same records, relative to today. */
const rand = (): number => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));
const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;

const makePdf = (title: string, company: string, period: string, ref: string): Promise<Buffer> => new Promise((resolve) => {
  const doc = new PDFDocument({ size: 'A4', margin: 50 }); const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks)));
  doc.fontSize(20).fillColor('#111827').text(title).moveDown(0.3).fontSize(11).fillColor('#64748B').text(company).text(`Statement period: ${period}`).text(`Reference ${ref}`).moveDown();
  doc.fillColor('#111827').fontSize(10);
  let balance = 12_000 + Number.parseInt(ref.slice(0, 3), 36);
  for (let i = 1; i <= 18; i++) { const amount = ((i * 7919 + balance) % 1900) - 700; balance += amount; const y = doc.y; doc.text(`Entry ${i}`, 50, y).text(`Transaction ${ref.slice(0, 4)}-${i}`, 130, y).text(amount.toFixed(2), 330, y, { width: 80, align: 'right' }).text(balance.toFixed(2), 440, y, { width: 90, align: 'right' }); doc.moveDown(0.5); }
  doc.moveDown().fontSize(8).fillColor('#94A3B8').text('Synthetic sample generated by DocChase. Not a real financial document.', 50);
  doc.end();
});
const makeImage = (title: string, company: string, period: string, ref: string): Promise<Buffer> => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200"><rect width="900" height="1200" fill="#fff"/><g font-family="Arial" fill="#111"><text x="60" y="110" font-size="44">${title.replace(/&/g, '&amp;')}</text><text x="60" y="170" font-size="26">${company.replace(/&/g, '&amp;')}</text><text x="60" y="220" font-size="26">${period}</text>${Array.from({ length: 12 }, (_, i) => `<text x="60" y="${320 + i * 55}" font-size="26">Item ${i + 1}</text><text x="620" y="${320 + i * 55}" font-size="26">${((i * 37 + ref.charCodeAt(1)) % 240) + 9}.50</text>`).join('')}<text x="60" y="1130" font-size="20">Synthetic sample ${ref}</text></g></svg>`)).png().toBuffer();
const makeXlsx = async (title: string, period: string, ref: string): Promise<Buffer> => {
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet(title.slice(0, 31));
  sheet.addRow([title, period, ref]); sheet.addRow(['Line', 'Description', 'Amount']);
  for (let i = 1; i <= 15; i++) sheet.addRow([i, `Synthetic entry ${i}`, (i * 131) % 900]);
  return Buffer.from(await book.xlsx.writeBuffer());
};

async function main(): Promise<void> {
  process.env.DOCCHASE_ROLE = 'seed';
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['warn', 'error'], abortOnError: false });
  const config = app.get(AppConfig);
  const name = new URL(config.env.DATABASE_URL).pathname.slice(1);
  if (config.isProduction || !/^docchase_(dev|test|e2e)$/.test(name)) throw new Error(`Refusing to seed "${name}". Demo data only goes into docchase_dev, docchase_test or docchase_e2e.`);
  const db = app.get(DatabaseService); const tx = app.get(TransactionService); const storage = app.get(FileStorage); const orgs = app.get(OrganizationsRepository); const reminders = app.get(RemindersService);
  /** Stores a seeded version where a real upload would go: the accounting-period layout. */
  const storeVersion = async (org: string, clientId: string, documentId: string, periodStart: string, categoryId: string | null, version: number, ext: keyof typeof MIME, data: Buffer): Promise<string> => {
    const categorySlug = await categorySlugFor((sql, p) => db.many(sql, p as SqlValue[]), org, categoryId);
    const key = documentVersionKey(documentDirectory({ organizationId: org, clientId, documentId, categorySlug, period: { year: Number(periodStart.slice(0, 4)), month: Number(periodStart.slice(5, 7)) } }), version, ext);
    await storage.putBuffer(key, data, { sha256: createHash('sha256').update(data).digest('hex'), contentType: MIME[ext] });
    return key;
  };
  if (await db.one('SELECT 1 AS x FROM users WHERE email = $1', [`owner@${FIRMS[0].domain}`])) throw new Error('Demo data already exists. Run "pnpm db:reset" to empty the database and seed it again.');
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const now = new Date();
  const totals = { clients: 0, requests: 0, items: 0, documents: 0 };
  const invite: { org: string; requestId: string }[] = [];

  for (const [firmIndex, firm] of FIRMS.entries()) {
    await tx.run(async () => {
      const today = dateInTimezone(now, firm.timezone);
      const at = (date: string, hour = int(8, 17)): Date => { const d = new Date(zonedToUtc(date, hour, firm.timezone).getTime() + int(0, 59) * 60_000); return d > now ? new Date(now.getTime() - int(5, 90) * 60_000) : d; };
      const users: { id: string; name: string }[] = [];
      const counts: Record<string, number> = {};
      for (const [fullName, role, title] of firm.people) {
        counts[role] = (counts[role] ?? 0) + 1;
        const email = `${role}${counts[role] > 1 ? counts[role] : ''}@${firm.domain}`;
        const u = await db.get<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, job_title, email_verified_at, created_at) VALUES ($1, $2, $3, $4, now(), $5) RETURNING id`, [email, passwordHash, fullName, title, at(addDays(today, -240))]);
        users.push({ id: u.id, name: fullName });
      }
      const org = await orgs.provision(firm.name, users[0]!.id);
      await db.exec(`UPDATE organizations SET brand_color = $2, business_type = 'CPA firm', company_size = '2-10', contact_email = $3, phone = '+1 555 0142', website = $4, address = '18 Example Street', onboarding_step = 8, onboarding_completed_at = now(), created_at = $5 WHERE id = $1`, [org, firm.color, `hello@${firm.domain}`, `https://${firm.domain}`, at(addDays(today, -240))]);
      await db.exec(`UPDATE organization_settings SET timezone = $2, currency = $3, email_signature = $4, portal_welcome_message = 'Upload what you have today. You can come back and add the rest at any time.' WHERE organization_id = $1`, [org, firm.timezone, firm.currency, `${firm.name}\nhello@${firm.domain}`]);
      for (const [i, [, role]] of firm.people.entries()) if (i > 0) await orgs.addMember(org, users[i]!.id, role);
      const accountants = users.slice(2);
      const log = (o: { actor: 'user' | 'client' | 'system'; user?: string; contact?: string; name: string; action: string; type: string; entity: string; client: string; request?: string; summary: string; on: Date }): Promise<number> =>
        db.exec('INSERT INTO activity_logs (organization_id, actor_type, actor_user_id, actor_contact_id, actor_name, action, entity_type, entity_id, client_id, request_id, summary, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)', [org, o.actor, o.user, o.contact, o.name, o.action, o.type, o.entity, o.client, o.request, o.summary, o.on]);
      const notify = (user: string, type: string, title: string, body: string, link: string, on: Date): Promise<number> => db.exec('INSERT INTO notifications (organization_id, user_id, type, title, body, link, created_at, read_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [org, user, type, title, body, link, on, now.getTime() - on.getTime() > 4 * 86_400_000 ? on : null]);
      const mail = (type: 'document_request' | 'upcoming_deadline' | 'overdue_reminder' | 'document_rejection' | 'request_completion', to: { email: string; name: string }, client: string, request: string, vars: Record<string, string>, on: Date): Promise<number> => {
        const t = DEFAULT_EMAIL_TEMPLATES[type]; const v = { client_name: to.name, company_name: firm.name, upload_link: '[secure link]', completion_percentage: '0%', ...vars };
        return db.exec(`INSERT INTO email_logs (organization_id, type, to_email, to_name, subject, body, status, client_id, request_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'sent', $7, $8, $9)`, [org, type, to.email, to.name, renderTemplate(t.subject, v), renderTemplate(t.body, v), client, request, on]);
      };

      // ----- clients -----
      const clients: { id: string; name: string; contactId: string; contact: string; email: string; owner: { id: string; name: string } }[] = [];
      for (let i = 0; i < 25; i++) {
        const company = COMPANIES[firmIndex * 25 + i]!; const contact = PEOPLE[(i + firmIndex * 7) % PEOPLE.length]!;
        const email = i === 0 ? `demo.client@${firm.domain}` : `${contact.toLowerCase().replace(' ', '.')}@${company.toLowerCase().replace(/[^a-z]+/g, '')}.example`;
        const owner = accountants[i % accountants.length]!; const created = at(addDays(today, -int(20, 230)));
        const c = await db.get<{ id: string }>(`INSERT INTO clients (organization_id, client_code, company_name, contact_person, email, phone, business_type, industry, country, currency, address, tax_id, financial_year_start_month, status, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`,
          [org, `CL-${1001 + i}`, company, contact, email, `+1 555 0${200 + i}`, pick(['Limited company', 'Corporation', 'LLC', 'Partnership']), pick(INDUSTRIES), firm.country, firm.currency, `${int(1, 90)} Sample Road`, `DEMO-${10_000 + i}`, firmIndex ? 4 : 1, i === 23 ? 'inactive' : i > 20 ? 'onboarding' : 'active', users[1]!.id, created]);
        const cc = await db.get<{ id: string }>('INSERT INTO client_contacts (organization_id, client_id, name, email, is_primary) VALUES ($1, $2, $3, $4, true) RETURNING id', [org, c.id, contact, email]);
        await db.exec('INSERT INTO client_assignments (organization_id, client_id, user_id, assigned_by) VALUES ($1, $2, $3, $4)', [org, c.id, owner.id, users[1]!.id]);
        if (i % 6 === 0) await db.exec(`INSERT INTO client_notes (organization_id, client_id, author_id, body, created_at) VALUES ($1, $2, $3, 'Prefers a short call before month-end. Sends statements in batches.', $4)`, [org, c.id, owner.id, created]);
        await log({ actor: 'user', user: users[1]!.id, name: users[1]!.name, action: 'client.created', type: 'client', entity: c.id, client: c.id, summary: `Added client ${company}`, on: created });
        clients.push({ id: c.id, name: company, contactId: cc.id, contact, email, owner });
      }
      await db.exec(`INSERT INTO tags (organization_id, name) SELECT $1, unnest(ARRAY['Monthly', 'Priority', 'VAT', 'New'])`, [org]);
      await db.exec(`INSERT INTO client_tags (organization_id, client_id, tag_id) SELECT c.organization_id, c.id, t.id FROM clients c JOIN tags t ON t.organization_id = c.organization_id WHERE c.organization_id = $1 AND (t.name = 'Monthly' AND right(c.client_code, 1)::int % 2 = 0 OR t.name = 'Priority' AND right(c.client_code, 1) = '3' OR t.name = 'VAT' AND right(c.client_code, 1) = '6' OR t.name = 'New' AND c.status = 'onboarding')`, [org]);
      totals.clients += clients.length;

      // ----- requests: 24 completed, 8 overdue, 14 in flight, 4 drafts per firm -----
      const templates = await db.many<{ id: string; name: string; description: string; dueDays: number }>(`SELECT id, name, description, default_due_days AS due_days FROM request_templates WHERE organization_id = $1 AND name IN ('Monthly Bookkeeping', 'Quarterly Accounting', 'VAT/GST Documentation', 'Payroll Processing')`, [org]);
      const byName = (n: string) => templates.find((t) => t.name === n)!;
      const lastMonth = monthStart(addDays(monthStart(today), -1));
      const flight: RequestStatus[] = ['sent', 'viewed', 'in_progress', 'in_progress', 'in_progress', 'submitted', 'submitted', 'under_review', 'under_review', 'changes_requested', 'in_progress', 'under_review', 'viewed', 'submitted'];
      for (let n = 0; n < 50; n++) {
        const client = clients[n % 25]!; const template = n % 5 === 3 ? pick(templates) : byName('Monthly Bookkeeping');
        const kind = n < 24 ? 'completed' : n < 32 ? 'overdue' : n < 46 ? 'flight' : 'draft';
        const status: RequestStatus = kind === 'completed' ? 'completed' : kind === 'draft' ? 'draft' : kind === 'overdue' ? (['sent', 'in_progress', 'changes_requested', 'in_progress'] as const)[n % 4]! : flight[n - 32]!;
        const sentOn = kind === 'completed' ? addDays(today, -int(12, 165)) : kind === 'overdue' ? addDays(today, -int(12, 24)) : addDays(today, -int(1, 5));
        const dueDate = kind === 'overdue' ? addDays(today, -int(1, 9)) : addDays(sentOn, Math.max(kind === 'completed' ? 7 : 8, Math.min(template.dueDays, 14)));
        let periodStart = kind === 'completed' ? monthStart(addDays(monthStart(sentOn), -1)) : lastMonth;
        let periodEnd = monthEnd(periodStart);
        if (template.name.startsWith('Quarterly')) { const q = Math.floor((Number(periodStart.slice(5, 7)) - 1) / 3) * 3 + 1; periodStart = `${periodStart.slice(0, 5)}${String(q).padStart(2, '0')}-01`; periodEnd = monthEnd(addDays(periodStart, 70)); }
        const period = formatPeriod(periodStart, periodEnd); const sentAt = at(sentOn); const created = new Date(sentAt.getTime() - 20 * 60_000);
        const days = int(3, 11); const completedAt = kind === 'completed' ? at(addDays(sentOn, days + 1), 16) : null; const reviewer = client.owner;
        const title = `${period} ${template.name}`;
        const opened = !['draft', 'sent'].includes(status); const hasUploads = opened && status !== 'viewed'; const submitted = ['submitted', 'under_review', 'changes_requested', 'completed'].includes(status);
        const uploadDay = (i: number): Date => at(kind === 'completed' ? addDays(sentOn, 1 + (i % Math.max(1, days - 1))) : addDays(sentOn, Math.min(1 + (i % 4), 4)));
        const submittedAt = submitted ? (completedAt ? at(addDays(sentOn, days), 9) : new Date(now.getTime() - int(2, 30) * 3_600_000)) : null;
        const r = await db.get<{ id: string }>(
          `INSERT INTO document_requests (organization_id, client_id, assigned_user_id, template_id, title, description, instructions, accounting_period_start, accounting_period_end, due_date, priority, status, sent_at, viewed_at, first_upload_at, submitted_at, completed_at, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING id`,
          [org, client.id, client.owner.id, template.id, title, template.description, 'Please make sure every page is included and readable.', periodStart, periodEnd, dueDate, pick(['normal', 'normal', 'normal', 'high', 'low', 'urgent']), status, kind === 'draft' ? null : sentAt, opened ? new Date(Math.min(now.getTime(), sentAt.getTime() + 5 * 3_600_000)) : null, hasUploads ? uploadDay(0) : null, submittedAt, completedAt, client.owner.id, created, completedAt ?? submittedAt ?? created]);
        await db.exec(`INSERT INTO request_sections (organization_id, request_id, name, position) SELECT organization_id, $1, name, position FROM template_sections WHERE template_id = $2`, [r.id, template.id]);
        await db.exec('INSERT INTO request_recipients (organization_id, request_id, client_id, contact_id) VALUES ($1, $2, $3, $4)', [org, r.id, client.id, client.contactId]);
        const items = await db.many<{ name: string; categoryId: string; isRequired: boolean; allowMultiple: boolean; formats: string[]; position: number; sectionId: string; description: string }>(
          `SELECT i.name, i.category_id, i.is_required, i.allow_multiple, i.accepted_formats AS formats, i.position, i.description, rs.id AS section_id FROM template_items i JOIN template_sections ts ON ts.id = i.section_id JOIN request_sections rs ON rs.request_id = $2 AND rs.position = ts.position WHERE i.template_id = $1 ORDER BY i.position`, [template.id, r.id]);
        const required = items.filter((i) => i.isRequired).length;
        const received = status === 'completed' ? items.length : !hasUploads ? 0 : submitted ? Math.max(2, required - int(0, 3)) : int(2, Math.max(2, required - 3));
        const pending: string[] = []; let requiredSeen = 0; let rejectedItem = '';
        if (kind !== 'draft') {
          await log({ actor: 'user', user: client.owner.id, name: client.owner.name, action: 'request.published', type: 'request', entity: r.id, client: client.id, request: r.id, summary: `Sent ${title}`, on: sentAt });
          await mail('document_request', { email: client.email, name: client.contact }, client.id, r.id, { accountant_name: client.owner.name, request_title: title, accounting_period: period, due_date: formatDate(dueDate), pending_documents: items.map((i) => `• ${i.name}`).join('\n') }, sentAt);
        }
        for (const [i, item] of items.entries()) {
          const here = item.isRequired ? requiredSeen++ < received : status === 'completed' && i % 2 === 0;
          let doc: DocumentStatus | null = here ? 'uploaded' : null;
          if (doc && status === 'completed') doc = 'approved'; else if (doc && submitted) doc = status === 'submitted' ? 'under_review' : i < received / 2 ? 'approved' : 'under_review';
          if (doc && status === 'changes_requested' && i === received - 1) doc = 'rejected';
          const itemStatus: ItemStatus = doc ?? 'pending';
          const row = await db.get<{ id: string }>('INSERT INTO request_items (organization_id, request_id, section_id, category_id, name, description, is_required, accepted_formats, allow_multiple, expected_period_start, expected_period_end, position, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id', [org, r.id, item.sectionId, item.categoryId, item.name, item.description, item.isRequired, item.formats, item.allowMultiple, periodStart, periodEnd, item.position, itemStatus, created]);
          totals.items++;
          if (!doc) { if (item.isRequired) pending.push(item.name); continue; }
          if (doc === 'rejected') { rejectedItem = item.name; pending.push(item.name); }
          const wrongMonth = doc === 'under_review' && i % 7 === 0; const replaced = status === 'completed' && (n + i) % 11 === 0;
          const uploadedAt = uploadDay(i); const versions = replaced ? 2 : 1;
          const d = await db.get<{ id: string }>('INSERT INTO documents (organization_id, client_id, request_id, request_item_id, category_id, display_name, status, current_version, accounting_period_start, accounting_period_end, submitted_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12) RETURNING id', [org, client.id, r.id, row.id, item.categoryId, item.name, doc, versions, periodStart, periodEnd, doc === 'uploaded' ? null : submittedAt, uploadedAt]);
          totals.documents++;
          for (let v = 1; v <= versions; v++) {
            const ref = Math.floor(rand() * 36 ** 8).toString(36).padStart(8, '0'); const wrong = wrongMonth || (replaced && v === 1);
            const shown = wrong ? formatPeriod(monthStart(addDays(periodStart, -1)), addDays(periodStart, -1)) : period;
            const ext = /Receipts/.test(item.name) ? 'png' : /Payroll|Aging|Register|Log|Timesheets/.test(item.name) ? 'xlsx' : 'pdf';
            const data = ext === 'png' ? await makeImage(item.name, client.name, shown, ref) : ext === 'xlsx' ? await makeXlsx(item.name, shown, ref) : await makePdf(item.name, client.name, shown, ref);
            const versionAt = v === 1 ? uploadedAt : new Date(uploadedAt.getTime() + 20 * 3_600_000);
            const warning = `The uploaded document appears to belong to ${shown}. ${period} was requested.`;
            const ver = await db.get<{ id: string }>('INSERT INTO document_versions (organization_id, document_id, version_number, original_filename, storage_key, extension, mime_type, size_bytes, sha256, uploaded_by_contact_id, validation_status, extracted, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id',
              [org, d.id, v, `${item.name.replace(/[^A-Za-z]+/g, '-').toLowerCase()}-${periodStart.slice(0, 7)}.${ext}`, await storeVersion(org, client.id, d.id, periodStart, item.categoryId, v, ext, data), ext, MIME[ext], data.length, createHash('sha256').update(data).digest('hex'), client.contactId, wrong ? 'warning' : 'passed', { textPreview: `${item.name} ${client.name} ${shown}`, detectedPeriods: [shown], method: 'text' }, versionAt]);
            await db.exec(`INSERT INTO document_validations (organization_id, document_id, version_id, check_key, kind, status, message) VALUES ($1, $2, $3, 'file', 'deterministic', 'passed', $4), ($1, $2, $3, 'period', 'heuristic', $5, $6)`, [org, d.id, ver.id, `Valid ${ext.toUpperCase()} file`, wrong ? 'warning' : 'passed', wrong ? warning : `The document mentions ${period}, as requested`]);
            const decision = v < versions || doc === 'rejected' ? 'rejected' : doc === 'approved' ? 'approved' : null;
            const reason: RejectionReason | null = decision === 'rejected' ? (wrong ? 'incorrect_month' : pick(['missing_pages', 'blurry', 'incomplete'] as const)) : null;
            const reviewedAt = v < versions ? new Date(versionAt.getTime() + 9 * 3_600_000) : completedAt ?? new Date(Math.min(now.getTime(), (submittedAt ?? versionAt).getTime() + int(1, 5) * 3_600_000));
            await log({ actor: 'client', contact: client.contactId, name: client.contact, action: v > 1 ? 'document.replaced' : 'document.uploaded', type: 'document', entity: d.id, client: client.id, request: r.id, summary: `${v > 1 ? 'Uploaded version 2 of' : 'Uploaded'} ${item.name}`, on: versionAt });
            if (decision) {
              await db.exec('INSERT INTO document_reviews (organization_id, document_id, version_id, reviewer_id, decision, reason, instructions, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [org, d.id, ver.id, reviewer.id, decision, reason, reason ? `Please send the ${period} document with every page.` : '', reviewedAt]);
              await log({ actor: 'user', user: reviewer.id, name: reviewer.name, action: `document.${decision}`, type: 'document', entity: d.id, client: client.id, request: r.id, summary: `${decision === 'approved' ? 'Approved' : 'Rejected'} ${item.name}${reason ? `: ${REJECTION_REASONS[reason]}` : ''}`, on: reviewedAt });
              if (reason) await mail('document_rejection', { email: client.email, name: client.contact }, client.id, r.id, { accountant_name: reviewer.name, request_title: title, pending_documents: `• ${item.name}` }, reviewedAt);
            }
          }
        }
        if (submittedAt) {
          await log({ actor: 'client', contact: client.contactId, name: client.contact, action: 'request.submitted', type: 'request', entity: r.id, client: client.id, request: r.id, summary: `Submitted ${received} documents for review`, on: submittedAt });
          await notify(client.owner.id, 'request_submitted', `${client.name} submitted ${received} documents`, title, `/requests/${r.id}`, submittedAt);
        }
        if (completedAt) { await log({ actor: 'user', user: reviewer.id, name: reviewer.name, action: 'request.completed', type: 'request', entity: r.id, client: client.id, request: r.id, summary: `Completed ${title}`, on: completedAt }); await mail('request_completion', { email: client.email, name: client.contact }, client.id, r.id, { accountant_name: reviewer.name, request_title: title }, completedAt); }
        if (kind !== 'draft') {
          const end = completedAt ?? now;
          for (const offset of [-3, -1, 0, 2, 5]) {
            const when = zonedToUtc(addDays(dueDate, offset), 9, firm.timezone);
            if (when >= end || when <= sentAt || (!completedAt && !pending.length)) continue;
            await db.exec(`INSERT INTO scheduled_reminders (organization_id, request_id, offset_days, due_date, scheduled_for, status, pending_count, processed_at, created_at) VALUES ($1, $2, $3, $4, $5, 'sent', $6, $5, $7)`, [org, r.id, offset, dueDate, when, pending.length || int(1, 4), sentAt]);
            await mail(offset > 0 ? 'overdue_reminder' : 'upcoming_deadline', { email: client.email, name: client.contact }, client.id, r.id, { accountant_name: client.owner.name, request_title: title, due_date: formatDate(dueDate), pending_documents: (pending.length ? pending : ['Bank Statement']).map((p) => `• ${p}`).join('\n') }, when);
            await log({ actor: 'system', name: 'DocChase', action: 'reminder.sent', type: 'request', entity: r.id, client: client.id, request: r.id, summary: `Reminder sent to ${client.contact}`, on: when });
          }
          if (!completedAt) await reminders.reschedule(r.id, now);
          if (kind === 'overdue') { await notify(client.owner.id, 'request_overdue', `${client.name} is overdue`, title, `/requests/${r.id}`, at(addDays(dueDate, 1), 9)); await db.exec('UPDATE notifications SET dedupe_key = $2 WHERE link = $1 AND type = \'request_overdue\'', [`/requests/${r.id}`, `overdue:${r.id}:${dueDate}`]); }
          if (n % 6 === 1 && opened) await db.exec(`INSERT INTO document_comments (organization_id, request_id, visibility, author_contact_id, author_name, body, created_at) VALUES ($1, $2, 'client', $3, $4, 'The bank only releases the statement after the 5th. I will upload it then.', $5)`, [org, r.id, client.contactId, client.contact, uploadDay(1)]);
          if (rejectedItem) await db.exec(`INSERT INTO document_comments (organization_id, request_id, visibility, author_user_id, author_name, body) VALUES ($1, $2, 'internal', $3, $4, $5)`, [org, r.id, reviewer.id, reviewer.name, `${rejectedItem} has been wrong two months in a row. Call them if it happens again.`]);
        }
        // The demo client of each firm receives a real email with a working link.
        if (n === 25) invite.push({ org, requestId: r.id });
        totals.requests++;
      }

      // ----- recurring schedules -----
      for (const [i, [label, templateName, frequency]] of ([['Monthly bookkeeping, group A', 'Monthly Bookkeeping', 'monthly'], ['Payroll inputs', 'Payroll Processing', 'monthly'], ['Quarterly review', 'Quarterly Accounting', 'quarterly']] as const).entries()) {
        const rule = { frequency, generationDay: i === 1 ? 25 : 1, startDate: monthStart(addDays(monthStart(today), -65)), periodRule: i === 1 ? 'current' as const : 'previous' as const, dueRule: i === 1 ? 'days_after' as const : 'day_of_month' as const, dueValue: i === 1 ? 4 : 7 };
        const s = await db.get<{ id: string }>('INSERT INTO recurring_requests (organization_id, name, template_id, assigned_user_id, frequency, generation_day, period_rule, due_rule, due_value, start_date, timezone, status, next_run_on, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id', [org, label, byName(templateName).id, accountants[i]!.id, rule.frequency, rule.generationDay, rule.periodRule, rule.dueRule, rule.dueValue, rule.startDate, firm.timezone, i === 2 ? 'paused' : 'active', nextRunOn(rule, addDays(today, 1)), users[1]!.id]);
        const members = clients.filter((c, k) => c.owner.id === accountants[i]!.id && k < 20).slice(0, 5);
        await db.exec('INSERT INTO recurring_request_clients (organization_id, recurring_request_id, client_id) SELECT $1, $2, unnest($3::uuid[])', [org, s.id, members.map((c) => c.id)]);
        if (i === 0) {
          const o = occurrenceFor(rule, monthStart(today));
          for (const c of members) {
            const existing = await db.one<{ id: string }>('SELECT id FROM document_requests WHERE client_id = $1 AND template_id = $2 AND accounting_period_start = $3 AND recurring_request_id IS NULL LIMIT 1', [c.id, byName(templateName).id, o.periodStart]);
            if (existing) await db.exec('UPDATE document_requests SET recurring_request_id = $2 WHERE id = $1', [existing.id, s.id]);
            await db.exec(`INSERT INTO recurrence_runs (organization_id, recurring_request_id, client_id, period_key, scheduled_for, status, request_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [org, s.id, c.id, o.periodKey, o.runOn, existing ? 'succeeded' : 'skipped', existing?.id, at(o.runOn, 1)]);
          }
        }
      }
      await db.exec(`INSERT INTO invitations (organization_id, email, full_name, role_id, invited_by, expires_at) SELECT $1, $2, 'Jamie Park', id, $3, now() + interval '6 days' FROM roles WHERE organization_id = $1 AND key = 'accountant'`, [org, `jamie.park@${firm.domain}`, users[0]!.id]);
    });
    console.log(`Seeded ${firm.name}`);
  }

  for (const i of invite) await tx.run(() => app.get(OutboxService).enqueueForRequest(i.org, i.requestId, 'document_request', `demo:${randomUUID()}`));
  await app.get(DeliveryService).deliverPending();
  const unsent = await db.get<{ n: number }>(`SELECT count(*) AS n FROM notification_outbox WHERE status = 'pending'`);
  await db.exec('ANALYZE');
  console.log(`\n${totals.clients} clients, ${totals.requests} requests, ${totals.items} checklist items, ${totals.documents} documents\n`);
  console.log(`Development-only sign-ins, all with the password  ${DEMO_PASSWORD}`);
  for (const f of FIRMS) console.log(`  ${f.name.padEnd(22)} owner@${f.domain}   admin@${f.domain}   accountant@${f.domain}`);
  console.log(unsent.n ? '\nMailpit was not reachable. The demo portal emails will be sent when the worker runs.' : `\nDemo client portal: open the "Documents needed" emails at ${config.env.MAILPIT_URL}`);
  await app.close();
  process.exit(0);
}
main().catch((e: Error) => { console.error(e.message.startsWith('Demo') || e.message.startsWith('Refusing') ? e.message : e); process.exit(1); });
