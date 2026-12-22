import { Injectable } from '@nestjs/common';
import type { ClientDetail } from '@docchase/types';
import { clientSchema, type importSchema } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { parseCsv, toCsv } from '../../common/utils/csv';
import { TransactionService } from '../../database/transaction.service';
import { ActivityService } from '../audit-logs/activity.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ClientAccess } from './client-access';
import { ClientsRepository } from './clients.repository';

type ClientBody = z.output<typeof clientSchema>;
const IMPORT_FIELDS = {
  companyName: 'Company name', contactPerson: 'Contact person', email: 'Email', phone: 'Phone', businessType: 'Business type', industry: 'Industry', country: 'Country', currency: 'Currency', address: 'Address', taxId: 'Tax ID', clientCode: 'Client ID', tags: 'Tags',
} as const;
type ImportField = keyof typeof IMPORT_FIELDS;
export interface ImportRow { line: number; values: Partial<Record<ImportField, string>>; errors: string[]; duplicateOf: string | null; duplicateId: string | null }
const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z]/g, '');

@Injectable()
export class ClientsService {
  constructor(
    private readonly repo: ClientsRepository, private readonly tx: TransactionService, private readonly access: ClientAccess, private readonly activity: ActivityService, private readonly notifications: NotificationsService,
  ) {}

  async get(ctx: AuthContext, id: string): Promise<ClientDetail> {
    await this.access.assertClient(ctx, id);
    return (await this.repo.detail(ctx.organizationId, id))!;
  }
  async create(ctx: AuthContext, input: ClientBody): Promise<{ id: string }> {
    if (!input.allowDuplicate) await this.assertUnique(ctx, input, null);
    if (input.assignedUserId) await this.access.assertMember(ctx, input.assignedUserId);
    return this.tx.run(async () => {
      const code = input.clientCode || (await this.repo.nextCode(ctx.organizationId));
      const id = await this.repo.insert(ctx.organizationId, code, input, ctx.userId);
      await this.repo.saveContact(ctx.organizationId, id, null, { name: input.contactPerson, email: input.email, phone: input.phone, title: null, isPrimary: true, canAccessPortal: true });
      await this.repo.setTags(ctx.organizationId, id, input.tags);
      // A member who only sees assigned clients would otherwise lose sight of the client they just created.
      const assignee = input.assignedUserId ?? ctx.scopeUserId;
      if (assignee) await this.repo.assign(ctx.organizationId, [id], assignee, ctx.userId);
      if (input.notes) await this.repo.addNote(ctx.organizationId, id, ctx.userId, input.notes);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'client.created', entityType: 'client', entityId: id, clientId: id, summary: `Added client ${input.companyName}` });
      if (assignee && assignee !== ctx.userId) await this.notifyAssigned(ctx, assignee, input.companyName, id);
      return { id };
    });
  }
  async update(ctx: AuthContext, id: string, input: ClientBody): Promise<void> {
    const before = await this.get(ctx, id);
    if (before.status === 'archived') throw AppError.conflict('Restore this client before editing it');
    if (!input.allowDuplicate && (before.email !== input.email || before.companyName !== input.companyName)) await this.assertUnique(ctx, input, id);
    const assignee = input.assignedUserId === undefined ? before.assignedUserId : input.assignedUserId;
    const reassigned = assignee !== before.assignedUserId;
    if (reassigned && !ctx.permissions.has('clients.assign')) throw AppError.forbidden('You cannot reassign clients');
    if (reassigned && assignee) await this.access.assertMember(ctx, assignee);
    await this.tx.run(async () => {
      await this.repo.update(ctx.organizationId, id, input.clientCode || null, input);
      await this.repo.setTags(ctx.organizationId, id, input.tags);
      const contacts = await this.repo.contacts(id);
      const primary = contacts.find((c) => c.isPrimary);
      const { id: primaryId, ...contact } = primary ?? { id: null, title: null, isPrimary: true, canAccessPortal: true };
      await this.repo.saveContact(ctx.organizationId, id, primaryId, { ...contact, name: input.contactPerson, email: input.email, phone: input.phone });
      if (reassigned) {
        await this.repo.assign(ctx.organizationId, [id], assignee, ctx.userId);
        if (assignee && assignee !== ctx.userId) await this.notifyAssigned(ctx, assignee, input.companyName, id);
      }
      const changes = Object.fromEntries((['companyName', 'contactPerson', 'email', 'phone', 'status', 'country', 'currency'] as const).filter((k) => before[k] !== input[k]).map((k) => [k, { from: before[k], to: input[k] }]));
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'client.updated', entityType: 'client', entityId: id, clientId: id, summary: `Updated ${input.companyName}`, changes });
    });
  }
  private notifyAssigned(ctx: AuthContext, userId: string, name: string, clientId: string): Promise<void> {
    return this.notifications.notify({ organizationId: ctx.organizationId, userIds: [userId], type: 'member_assigned', title: `${name} was assigned to you`, link: `/clients/${clientId}` });
  }
  private async assertUnique(ctx: AuthContext, input: ClientBody, id: string | null): Promise<void> {
    const [match] = await this.repo.findDuplicates(ctx.organizationId, [input.email], [input.companyName], id);
    if (match) throw AppError.conflict(`${match.companyName} (${match.clientCode}) already uses this name or email`, 'POSSIBLE_DUPLICATE');
  }
  async bulkAssign(ctx: AuthContext, clientIds: string[], userId: string | null): Promise<void> {
    await this.access.assertClients(ctx, clientIds);
    if (userId) await this.access.assertMember(ctx, userId);
    await this.tx.run(async () => {
      await this.repo.assign(ctx.organizationId, clientIds, userId, ctx.userId);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'client.assigned', entityType: 'client', entityId: clientIds.length === 1 ? clientIds[0]! : null, clientId: clientIds.length === 1 ? clientIds[0]! : null, summary: `Reassigned ${clientIds.length} client${clientIds.length === 1 ? '' : 's'}`, changes: { userId, clientIds } });
      if (userId && userId !== ctx.userId) await this.notifications.notify({ organizationId: ctx.organizationId, userIds: [userId], type: 'member_assigned', title: `${clientIds.length} client${clientIds.length === 1 ? '' : 's'} assigned to you`, link: '/clients' });
    });
  }
  async setArchived(ctx: AuthContext, ids: string[], archived: boolean): Promise<{ updated: number }> {
    await this.access.assertClients(ctx, ids);
    return this.tx.run(async () => {
      const updated = await this.repo.setArchived(ctx.organizationId, ids, archived);
      for (const id of ids) await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: archived ? 'client.archived' : 'client.restored', entityType: 'client', entityId: id, clientId: id, summary: archived ? 'Archived client' : 'Restored client' });
      return { updated };
    });
  }

  // ----- contacts and notes -----
  async contacts(ctx: AuthContext, clientId: string) { await this.access.assertClient(ctx, clientId); return this.repo.contacts(clientId); }
  async saveContact(ctx: AuthContext, clientId: string, id: string | null, input: Parameters<ClientsRepository['saveContact']>[3]): Promise<{ id: string }> {
    await this.access.assertClient(ctx, clientId);
    const existing = (await this.repo.contacts(clientId)).find((c) => c.id === id);
    if (existing?.isPrimary && !input.isPrimary) throw AppError.conflict('Make another contact primary instead');
    return this.tx.run(async () => {
      const saved = await this.repo.saveContact(ctx.organizationId, clientId, id, input);
      if (!saved) throw AppError.notFound('Contact');
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: id ? 'contact.updated' : 'contact.created', entityType: 'contact', entityId: saved, clientId, summary: `${id ? 'Updated' : 'Added'} contact ${input.name}` });
      return { id: saved };
    });
  }
  async archiveContact(ctx: AuthContext, clientId: string, id: string): Promise<void> {
    await this.access.assertClient(ctx, clientId);
    await this.tx.run(async () => {
      if (!(await this.repo.archiveContact(clientId, id))) throw AppError.conflict('The primary contact cannot be removed. Make another contact primary first.');
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'contact.removed', entityType: 'contact', entityId: id, clientId, summary: 'Removed a contact and revoked their links' });
    });
  }
  async notes(ctx: AuthContext, clientId: string) { await this.access.assertClient(ctx, clientId); return this.repo.notes(clientId); }
  async addNote(ctx: AuthContext, clientId: string, body: string) { await this.access.assertClient(ctx, clientId); return this.repo.addNote(ctx.organizationId, clientId, ctx.userId, body); }
  async updateNote(ctx: AuthContext, clientId: string, id: string, body: string | null): Promise<void> {
    await this.access.assertClient(ctx, clientId);
    if (!(await this.repo.updateNote(clientId, id, ctx.userId, body))) throw AppError.forbidden('Only the author can change a note');
  }

  // ----- CSV -----
  sampleCsv(): string {
    return toCsv([Object.values(IMPORT_FIELDS), ['Northwind Trading Ltd', 'Asha Patel', 'asha@northwind.example', '+1 555 0100', 'Limited company', 'Wholesale', 'United States', 'USD', '12 Harbour Street', '', '', 'monthly; priority']]);
  }
  async exportCsv(ctx: AuthContext, q: Parameters<ClientsRepository['list']>[1]): Promise<string> {
    const rows: (string | number | null)[][] = [['Client ID', 'Company name', 'Contact person', 'Email', 'Phone', 'Business type', 'Industry', 'Country', 'Currency', 'Status', 'Assigned accountant', 'Tags', 'Open requests', 'Missing documents']];
    for (let page = 1; ; page++) {
      const { data, meta } = await this.repo.list(ctx, { ...q, page, pageSize: 200 });
      for (const c of data) rows.push([c.clientCode, c.companyName, c.contactPerson, c.email, c.phone, c.businessType, c.industry, c.country, c.currency, c.status, c.assignedUserName, c.tags.join('; '), c.openRequests, c.missingDocuments]);
      if (page >= meta.totalPages) return toCsv(rows);
    }
  }
  /** Parses and validates without writing anything. The import itself runs the same code, so a preview is always accurate. */
  async previewImport(ctx: AuthContext, input: Pick<z.output<typeof importSchema>, 'csv' | 'mapping'>): Promise<{ headers: string[]; mapping: Partial<Record<ImportField, string>>; rows: ImportRow[]; summary: { total: number; valid: number; invalid: number; duplicates: number } }> {
    const [headers, ...lines] = parseCsv(input.csv);
    if (!headers || !lines.length) throw AppError.badRequest('The file needs a header row and at least one client');
    if (lines.length > 2000) throw AppError.badRequest('Import up to 2,000 clients at a time');
    const mapping: Partial<Record<ImportField, string>> = {};
    for (const [field, label] of Object.entries(IMPORT_FIELDS) as [ImportField, string][]) {
      const chosen = input.mapping ? input.mapping[field] : headers.find((h) => [normalize(label), normalize(field)].includes(normalize(h)));
      if (chosen && headers.includes(chosen)) mapping[field] = chosen;
    }
    const rows: ImportRow[] = lines.map((cells, i) => {
      const values = Object.fromEntries(Object.entries(mapping).map(([f, h]) => [f, (cells[headers.indexOf(h)] ?? '').trim()])) as ImportRow['values'];
      const parsed = this.toClient(values);
      return { line: i + 2, values, errors: parsed.success ? [] : [...new Set(parsed.error.issues.map((e) => `${IMPORT_FIELDS[e.path[0] as ImportField] ?? String(e.path[0])}: ${e.message}`))], duplicateOf: null, duplicateId: null };
    });
    const emails = rows.map((r) => (r.values.email ?? '').toLowerCase());
    const names = rows.map((r) => (r.values.companyName ?? '').toLowerCase());
    const existing = await this.repo.findDuplicates(ctx.organizationId, emails, names);
    const seen = new Map<string, number>();
    rows.forEach((r, i) => {
      const match = existing.find((e) => e.email === emails[i] || e.companyName.toLowerCase() === names[i]);
      const earlier = seen.get(emails[i]!) ?? seen.get(names[i]!);
      if (match) { r.duplicateOf = `${match.companyName} (${match.clientCode})`; r.duplicateId = match.id; } else if (earlier) r.duplicateOf = `Line ${earlier} of this file`;
      else { if (emails[i]) seen.set(emails[i]!, r.line); if (names[i]) seen.set(names[i]!, r.line); }
    });
    const invalid = rows.filter((r) => r.errors.length).length;
    return { headers, mapping, rows, summary: { total: rows.length, valid: rows.length - invalid, invalid, duplicates: rows.filter((r) => r.duplicateOf && !r.errors.length).length } };
  }
  private toClient(v: ImportRow['values']) {
    return clientSchema.safeParse({ ...v, contactPerson: v.contactPerson || v.companyName, currency: v.currency || 'USD', clientCode: v.clientCode || undefined, tags: (v.tags ?? '').split(/[;|]/).map((t) => t.trim()).filter(Boolean), allowDuplicate: true });
  }
  async importClients(ctx: AuthContext, input: z.output<typeof importSchema>): Promise<{ created: number; updated: number; skipped: number; failed: { line: number; error: string }[] }> {
    const { rows } = await this.previewImport(ctx, input);
    const result = { created: 0, updated: 0, skipped: 0, failed: [] as { line: number; error: string }[] };
    for (const row of rows) {
      const parsed = this.toClient(row.values);
      if (!parsed.success) { result.failed.push({ line: row.line, error: row.errors.join('; ') }); continue; }
      if (row.duplicateOf && (input.duplicates === 'skip' || (input.duplicates === 'update' && !row.duplicateId))) { result.skipped++; continue; }
      try {
        // Each row commits on its own, so one bad line does not undo the rest.
        if (row.duplicateId && input.duplicates === 'update') { await this.update(ctx, row.duplicateId, parsed.data); result.updated++; } else { await this.create(ctx, parsed.data); result.created++; }
      } catch (e) {
        result.failed.push({ line: row.line, error: (e as { code?: string }).code === '23505' ? 'The client ID is already used' : (e as Error).message });
      }
    }
    return result;
  }
}
