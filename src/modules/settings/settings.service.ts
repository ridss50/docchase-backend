import { Injectable } from '@nestjs/common';
import { ALL_PERMISSIONS, ROLE_KEYS, type Permission, type RoleKey } from '@docchase/shared';
import type { OrganizationSettings } from '@docchase/types';
import { actorOf, type AuthContext } from '../../common/context';
import { AppError } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { TransactionService } from '../../database/transaction.service';
import { ActivityService } from '../audit-logs/activity.service';
import { OrganizationsRepository } from '../organizations/organizations.repository';

@Injectable()
export class SettingsService {
  constructor(private readonly db: DatabaseService, private readonly tx: TransactionService, private readonly orgs: OrganizationsRepository, private readonly activity: ActivityService) {}

  async get(ctx: AuthContext): Promise<OrganizationSettings> { return (await this.orgs.settings(ctx.organizationId))!; }
  async update(ctx: AuthContext, input: Record<string, unknown>): Promise<OrganizationSettings> {
    await this.tx.run(async () => {
      await this.orgs.updateSettings(ctx.organizationId, input);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'settings.updated', entityType: 'settings', entityId: ctx.organizationId, summary: 'Updated organization settings', changes: input });
    });
    return this.get(ctx);
  }
  async reminderRules(ctx: AuthContext): Promise<{ clientOffsets: number[]; escalationOffset: number | null }> {
    const rows = await this.db.many<{ audience: string; offsetDays: number }>('SELECT audience, offset_days FROM reminder_rules WHERE organization_id = $1 AND is_active ORDER BY offset_days', [ctx.organizationId]);
    return { clientOffsets: rows.filter((r) => r.audience === 'client').map((r) => r.offsetDays), escalationOffset: rows.find((r) => r.audience === 'accountant')?.offsetDays ?? null };
  }
  async setReminderRules(ctx: AuthContext, input: { clientOffsets: number[]; escalationOffset: number | null }): Promise<void> {
    await this.tx.run(async () => {
      await this.db.exec('DELETE FROM reminder_rules WHERE organization_id = $1', [ctx.organizationId]);
      await this.db.exec(`INSERT INTO reminder_rules (organization_id, offset_days) SELECT $1, x FROM unnest($2::int[]) x`, [ctx.organizationId, [...new Set(input.clientOffsets)]]);
      if (input.escalationOffset !== null) await this.db.exec(`INSERT INTO reminder_rules (organization_id, offset_days, audience) VALUES ($1, $2, 'accountant')`, [ctx.organizationId, input.escalationOffset]);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'settings.reminders_updated', entityType: 'settings', entityId: ctx.organizationId, summary: 'Changed the default reminder schedule', changes: input });
    });
  }
  async rolePermissions(ctx: AuthContext): Promise<Record<RoleKey, Permission[]>> {
    const rows = await this.db.many<{ key: RoleKey; permissions: Permission[] }>(`SELECT r.key, COALESCE(array_agg(rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL), '{}') AS permissions FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id WHERE r.organization_id = $1 GROUP BY r.key`, [ctx.organizationId]);
    return Object.fromEntries(ROLE_KEYS.map((k) => [k, rows.find((r) => r.key === k)?.permissions ?? []])) as unknown as Record<RoleKey, Permission[]>;
  }
  async setRolePermissions(ctx: AuthContext, role: string, permissions: Permission[]): Promise<void> {
    if (role === 'owner') throw AppError.conflict('Owners always keep every permission');
    if (!ROLE_KEYS.includes(role as RoleKey)) throw AppError.notFound('Role');
    await this.tx.run(async () => {
      const r = await this.db.get<{ id: string }>('SELECT id FROM roles WHERE organization_id = $1 AND key = $2 FOR UPDATE', [ctx.organizationId, role]);
      const before = await this.db.many<{ permissionKey: string }>('DELETE FROM role_permissions WHERE role_id = $1 RETURNING permission_key', [r.id]);
      await this.db.exec('INSERT INTO role_permissions (organization_id, role_id, permission_key) SELECT $1, $2, x FROM unnest($3::text[]) x', [ctx.organizationId, r.id, permissions.filter((p) => ALL_PERMISSIONS.includes(p))]);
      const old = before.map((b) => b.permissionKey);
      await this.activity.log({ organizationId: ctx.organizationId, actor: actorOf(ctx), action: 'team.permissions_changed', entityType: 'role', entityId: r.id, summary: `Changed ${role} permissions`, changes: { added: permissions.filter((p) => !old.includes(p)), removed: old.filter((p) => !permissions.includes(p as Permission)) } });
    });
  }
  categories(ctx: AuthContext) { return this.db.many<{ id: string; name: string }>('SELECT id, name FROM document_categories WHERE organization_id = $1 ORDER BY name', [ctx.organizationId]); }
  addCategory(ctx: AuthContext, name: string) { return this.db.get<{ id: string; name: string }>('INSERT INTO document_categories (organization_id, name) VALUES ($1, $2) RETURNING id, name', [ctx.organizationId, name]); }
  tags(ctx: AuthContext) { return this.db.many<{ id: string; name: string }>('SELECT id, name FROM tags WHERE organization_id = $1 ORDER BY name', [ctx.organizationId]); }
}
