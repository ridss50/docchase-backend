import { Injectable } from '@nestjs/common';
import type { ChecklistItem, Page, Template, TemplateDetail } from '@docchase/types';
import type { listQuery, sectionSchema, templateSchema } from '@docchase/validation';
import type { z } from 'zod';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { Params, likePattern, paginate } from '../../database/sql';
import { isExampleKeyOf, isLegacyKey } from '../../storage/storage-keys';

type Section = z.output<typeof sectionSchema>;
const SELECT = `t.id, t.name, t.description, t.instructions, t.default_due_days, t.reminder_offsets, t.is_default, t.archived_at, t.updated_at,
  (SELECT count(*) FROM template_items i WHERE i.template_id = t.id) AS item_count, (SELECT count(*) FROM template_items i WHERE i.template_id = t.id AND i.is_required) AS required_count`;
export const ITEM_COLUMNS = `i.id, i.name, i.category_id, dc.name AS category_name, i.description, i.instructions, i.is_required, i.accepted_formats, i.max_file_size_mb, i.allow_multiple, i.min_files, i.example_filename, i.example_storage_key, i.position, i.section_id`;

/**
 * Example attachments are referenced by storage key in checklist data sent by the browser, so a key is accepted only
 * when it is an example attachment of the caller's own organization. Legacy keys do not show their kind, so they are
 * also refused when a document version or a logo uses them: an example is shown to clients, a document must not be.
 */
export const checkExampleKeys = async (db: DatabaseService, organizationId: string, sections: Section[]): Promise<void> => {
  const keys = sections.flatMap((s) => s.items.map((i) => i.exampleStorageKey)).filter((k): k is string => Boolean(k));
  if (keys.some((k) => !isExampleKeyOf(organizationId, k))) throw AppError.badRequest('Unknown example attachment');
  const legacy = keys.filter(isLegacyKey);
  if (legacy.length && await db.one('SELECT 1 AS x FROM document_versions WHERE storage_key = ANY($1::text[]) UNION ALL SELECT 1 FROM organizations WHERE logo_storage_key = ANY($1::text[]) LIMIT 1', [legacy])) throw AppError.badRequest('Unknown example attachment');
};

@Injectable()
export class TemplatesRepository {
  constructor(private readonly db: DatabaseService) {}

  list(organizationId: string, q: z.output<typeof listQuery>, archived: boolean): Promise<Page<Template>> {
    const p = new Params();
    const where = [`t.organization_id = ${p.add(organizationId)}`, `t.archived_at IS ${archived ? 'NOT' : ''} NULL`];
    if (q.search) where.push(`(t.name ILIKE ${p.add(likePattern(q.search))} OR t.description ILIKE $${p.values.length})`);
    return paginate<Template>(this.db, { select: SELECT, from: 'request_templates t', where, params: p, query: q, sortable: { name: 'lower(t.name)', updatedAt: 't.updated_at' }, defaultSort: 't.is_default DESC, lower(t.name)', tieBreaker: 't.id' });
  }
  async get(organizationId: string, id: string): Promise<TemplateDetail | null> {
    const template = await this.db.one<Template>(`SELECT ${SELECT} FROM request_templates t WHERE t.id = $1 AND t.organization_id = $2`, [id, organizationId]);
    if (!template) return null;
    const sections = await this.db.many<{ id: string; name: string }>('SELECT id, name FROM template_sections WHERE template_id = $1 ORDER BY position', [id]);
    const items = await this.db.many<ChecklistItem & { sectionId: string }>(`SELECT ${ITEM_COLUMNS} FROM template_items i LEFT JOIN document_categories dc ON dc.id = i.category_id WHERE i.template_id = $1 ORDER BY i.position`, [id]);
    return { ...template, sections: sections.map((s) => ({ ...s, items: items.filter((i) => i.sectionId === s.id).map(({ sectionId: _s, ...i }) => i) })) };
  }
  async save(organizationId: string, id: string | null, t: z.output<typeof templateSchema>, userId: string): Promise<string | null> {
    await checkExampleKeys(this.db, organizationId, t.sections);
    const values = [organizationId, t.name, t.description, t.instructions, t.defaultDueDays, t.reminderOffsets];
    const row = id
      ? await this.db.one<{ id: string }>('UPDATE request_templates SET name = $2, description = $3, instructions = $4, default_due_days = $5, reminder_offsets = $6 WHERE organization_id = $1 AND id = $7 RETURNING id', [...values, id])
      : await this.db.one<{ id: string }>('INSERT INTO request_templates (organization_id, name, description, instructions, default_due_days, reminder_offsets, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id', [...values, userId]);
    if (!row) return null;
    // Issued requests hold their own copy of the checklist, so replacing the rows cannot affect them.
    if (id) await this.db.exec('DELETE FROM template_sections WHERE template_id = $1', [id]);
    let position = 0;
    for (const [index, s] of t.sections.entries()) {
      const section = await this.db.get<{ id: string }>('INSERT INTO template_sections (organization_id, template_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id', [organizationId, row.id, s.name, index]);
      for (const i of s.items) {
        await this.db.exec(`INSERT INTO template_items (organization_id, template_id, section_id, category_id, name, description, instructions, is_required, accepted_formats, max_file_size_mb, allow_multiple, min_files, example_storage_key, example_filename, position)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [organizationId, row.id, section.id, i.categoryId, i.name, i.description, i.instructions, i.isRequired, i.acceptedFormats, i.maxFileSizeMb, i.allowMultiple, i.minFiles, i.exampleStorageKey, i.exampleFilename, position++]);
      }
    }
    return row.id;
  }
  setArchived(organizationId: string, id: string, archived: boolean): Promise<number> {
    return this.db.exec('UPDATE request_templates SET archived_at = CASE WHEN $3 THEN now() END WHERE organization_id = $1 AND id = $2', [organizationId, id, archived]);
  }
}
