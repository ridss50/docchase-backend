import { Injectable } from '@nestjs/common';
import type { TemplateDetail } from '@docchase/types';
import { templateSchema } from '@docchase/validation';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { ActivityService } from '../audit-logs/activity.service';
import { TemplatesRepository } from './templates.repository';

@Injectable()
export class TemplatesService {
  constructor(private readonly repo: TemplatesRepository, private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly activity: ActivityService) {}

  async get(organizationId: string, id: string): Promise<TemplateDetail> {
    const t = await this.repo.get(organizationId, id);
    if (!t) throw AppError.notFound('Template');
    return t;
  }
  save(ctx: AuthContext, id: string | null, input: z.output<typeof templateSchema>): Promise<{ id: string }> {
    return this.tx.run(async () => {
      const saved = await this.repo.save(ctx.organizationId, id, input, ctx.userId);
      if (!saved) throw AppError.notFound('Template');
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: id ? 'template.updated' : 'template.created', entityType: 'template', entityId: saved, summary: `${id ? 'Updated' : 'Created'} template ${input.name}` });
      return { id: saved };
    });
  }
  async duplicate(ctx: AuthContext, id: string): Promise<{ id: string }> {
    const source = await this.get(ctx.organizationId, id);
    return this.save(ctx, null, templateSchema.parse({ ...source, name: `${source.name} (copy)`.slice(0, 160), sections: source.sections.map((s) => ({ name: s.name, items: s.items.map(({ id: _id, ...i }) => i) })) }));
  }
  async setArchived(ctx: AuthContext, id: string, archived: boolean): Promise<void> {
    if (archived) {
      const used = await this.db.one<{ name: string }>(`SELECT name FROM recurring_requests WHERE template_id = $1 AND organization_id = $2 AND status <> 'stopped' LIMIT 1`, [id, ctx.organizationId]);
      if (used) throw AppError.conflict(`The recurring request "${used.name}" still uses this template. Stop it first.`);
    }
    if (!(await this.repo.setArchived(ctx.organizationId, id, archived))) throw AppError.notFound('Template');
    await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: archived ? 'template.archived' : 'template.restored', entityType: 'template', entityId: id, summary: archived ? 'Archived a template' : 'Restored a template' });
  }
}
