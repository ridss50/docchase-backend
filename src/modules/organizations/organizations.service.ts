import { Injectable } from '@nestjs/common';
import type { Organization } from '@docchase/types';
import type { Response } from 'express';
import sharp from 'sharp';
import { actorOf, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { sendFile } from '../../common/utils/http';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { FileStorage } from '../../storage/storage.service';
import { ActivityService } from '../audit-logs/activity.service';
import { OrganizationsRepository } from './organizations.repository';

@Injectable()
export class OrganizationsService {
  constructor(private readonly repo: OrganizationsRepository, private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly storage: FileStorage, private readonly activity: ActivityService) {}

  async current(ctx: AuthContext): Promise<Organization> {
    const org = await this.repo.find(ctx.organizationId);
    if (!org) throw AppError.notFound('Organization');
    return org;
  }
  create(ctx: AuthContext, name: string): Promise<{ id: string }> {
    return this.tx.run(async () => {
      const id = await this.repo.provision(name, ctx.userId);
      await this.db.exec('UPDATE sessions SET organization_id = $2 WHERE id = $1', [ctx.sessionId, id]);
      await this.activity.log({ organizationId: id, actor: actorOf(ctx), action: 'organization.created', entityType: 'organization', entityId: id, summary: `Created ${name}` });
      return { id };
    });
  }
  async switch(ctx: AuthContext, organizationId: string): Promise<void> {
    const n = await this.db.exec(`UPDATE sessions s SET organization_id = m.organization_id FROM organization_members m WHERE s.id = $1 AND m.user_id = s.user_id AND m.organization_id = $2 AND m.status = 'active'`, [ctx.sessionId, organizationId]);
    if (!n) throw AppError.notFound('Organization');
  }
  async update(ctx: AuthContext, input: Record<string, unknown>): Promise<Organization> {
    await this.tx.run(async () => {
      await this.repo.update(ctx.organizationId, input);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'organization.updated', entityType: 'organization', entityId: ctx.organizationId, summary: 'Updated organization details', changes: input });
    });
    return this.current(ctx);
  }
  async checklist(ctx: AuthContext) { return (await this.repo.checklist(ctx.organizationId))!; }
  onboarding(ctx: AuthContext, step: number, completed: boolean): Promise<void> { return this.repo.setOnboarding(ctx.organizationId, step, completed); }

  /** Logos are always re-encoded to PNG, which strips metadata and anything that is not pixels. */
  async setLogo(ctx: AuthContext, data: Buffer | null): Promise<void> {
    const previous = (await this.repo.logoKey(ctx.organizationId))?.key;
    let key: string | null = null;
    if (data) {
      const png = await sharp(data, { limitInputPixels: 50_000_000 }).resize({ width: 480, height: 160, fit: 'inside', withoutEnlargement: true }).png().toBuffer()
        .catch(() => { throw AppError.invalid('Upload a PNG or JPG image', 'UNSUPPORTED_FORMAT'); });
      key = await this.storage.storeBuffer(ctx.organizationId, png, { kind: 'branding' }, { contentType: 'image/png' });
    }
    try { await this.repo.setLogo(ctx.organizationId, key); } catch (e) { if (key) await this.storage.discard(key); throw e; }
    // The old logo goes only after the new one is stored and saved.
    if (previous) await this.storage.discard(previous);
  }
  async sendLogo(organizationId: string, res: Response): Promise<void> {
    const key = (await this.repo.logoKey(organizationId))?.key;
    if (!key) throw AppError.notFound('Logo');
    sendFile(res, { ...(await this.storage.open(key)), mimeType: 'image/png', filename: 'logo.png' }, true);
  }
}
