import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  DEFAULT_CATEGORIES, DEFAULT_ESCALATION_OFFSET, DEFAULT_REMINDER_OFFSETS, DEFAULT_ROLE_PERMISSIONS, DEFAULT_TEMPLATES, FILE_FORMATS, PERMISSIONS, ROLE_KEYS, ROLE_LABELS, type RoleKey,
} from '@docchase/shared';
import type { Organization, OrganizationSettings } from '@docchase/types';
import { DatabaseService, type SqlValue } from '../../database/database.service';

const ORG_COLUMNS = `o.id, o.name, o.business_type, o.company_size, o.contact_email, o.phone, o.website, o.address, o.brand_color, o.logo_storage_key IS NOT NULL AS has_logo, o.onboarding_step, o.onboarding_completed_at`;
const ORG_FIELDS: Record<string, string> = { name: 'name', businessType: 'business_type', companySize: 'company_size', contactEmail: 'contact_email', phone: 'phone', website: 'website', address: 'address', brandColor: 'brand_color' };
const SETTING_FIELDS: Record<string, string> = {
  timezone: 'timezone', dateFormat: 'date_format', currency: 'currency', financialYearStartMonth: 'financial_year_start_month', emailSignature: 'email_signature', portalWelcomeMessage: 'portal_welcome_message', portalTokenTtlDays: 'portal_token_ttl_days',
  defaultMaxFileSizeMb: 'default_max_file_size_mb', reminderHour: 'reminder_hour', excludeWeekends: 'exclude_weekends', maxReminders: 'max_reminders', ocrEnabled: 'ocr_enabled', retentionMonths: 'retention_months',
  automationEnabled: 'automation_enabled', quietHoursStart: 'quiet_hours_start', quietHoursEnd: 'quiet_hours_end', overdueRepeatDays: 'overdue_repeat_days',
};
const SETTING_COLUMNS = Object.values(SETTING_FIELDS).join(', ');

@Injectable()
export class OrganizationsRepository implements OnModuleInit {
  constructor(private readonly db: DatabaseService) {}

  /** Keeps the permission catalogue in step with the code. */
  async onModuleInit(): Promise<void> {
    await this.db.exec('INSERT INTO permissions (key, description) SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (key) DO UPDATE SET description = EXCLUDED.description', [Object.keys(PERMISSIONS), Object.values(PERMISSIONS)]);
  }
  find(id: string): Promise<Organization | null> { return this.db.one<Organization>(`SELECT ${ORG_COLUMNS} FROM organizations o WHERE o.id = $1`, [id]); }
  settings(id: string): Promise<OrganizationSettings | null> { return this.db.one<OrganizationSettings>(`SELECT ${SETTING_COLUMNS} FROM organization_settings WHERE organization_id = $1`, [id]); }
  logoKey(id: string): Promise<{ key: string | null } | null> { return this.db.one('SELECT logo_storage_key AS key FROM organizations WHERE id = $1', [id]); }
  async setLogo(id: string, key: string | null): Promise<void> { await this.db.exec('UPDATE organizations SET logo_storage_key = $2 WHERE id = $1', [id, key]); }

  update(id: string, input: Record<string, unknown>): Promise<void> { return this.patch('organizations', 'id', ORG_FIELDS, id, input); }
  updateSettings(id: string, input: Record<string, unknown>): Promise<void> { return this.patch('organization_settings', 'organization_id', SETTING_FIELDS, id, input); }
  /** Column names come from the allowlists above; values are bound. */
  private async patch(table: 'organizations' | 'organization_settings', key: string, fields: Record<string, string>, id: string, input: Record<string, unknown>): Promise<void> {
    const entries = Object.entries(input).filter(([k, v]) => k in fields && v !== undefined);
    if (!entries.length) return;
    await this.db.exec(`UPDATE ${table} SET ${entries.map(([k], i) => `${fields[k]} = $${i + 2}`).join(', ')} WHERE ${key} = $1`, [id, ...entries.map(([, v]) => v as SqlValue)]);
  }
  async setOnboarding(id: string, step: number, completed: boolean): Promise<void> {
    await this.db.exec('UPDATE organizations SET onboarding_step = $2, onboarding_completed_at = CASE WHEN $3 THEN COALESCE(onboarding_completed_at, now()) ELSE onboarding_completed_at END WHERE id = $1', [id, step, completed]);
  }
  checklist(id: string): Promise<{ hasDetails: boolean; hasBranding: boolean; hasClient: boolean; hasRequest: boolean; hasTeam: boolean } | null> {
    return this.db.one(`SELECT o.business_type IS NOT NULL AS has_details, o.logo_storage_key IS NOT NULL OR lower(o.brand_color) <> '#4f46e5' AS has_branding,
      EXISTS (SELECT 1 FROM clients WHERE organization_id = o.id) AS has_client, EXISTS (SELECT 1 FROM document_requests WHERE organization_id = o.id AND sent_at IS NOT NULL) AS has_request,
      (SELECT count(*) > 1 FROM organization_members WHERE organization_id = o.id) OR EXISTS (SELECT 1 FROM invitations WHERE organization_id = o.id) AS has_team
      FROM organizations o WHERE o.id = $1`, [id]);
  }

  /** Creates an organization with its roles, categories, reminder rules and starter templates. Must run in a transaction. */
  async provision(name: string, ownerId: string): Promise<string> {
    const { id } = await this.db.get<{ id: string }>('INSERT INTO organizations (name, created_by) VALUES ($1, $2) RETURNING id', [name, ownerId]);
    await this.db.exec('INSERT INTO organization_settings (organization_id) VALUES ($1)', [id]);
    for (const role of ROLE_KEYS) {
      const r = await this.db.get<{ id: string }>('INSERT INTO roles (organization_id, key, name) VALUES ($1, $2, $3) RETURNING id', [id, role, ROLE_LABELS[role]]);
      await this.db.exec('INSERT INTO role_permissions (organization_id, role_id, permission_key) SELECT $1, $2, unnest($3::text[])', [id, r.id, DEFAULT_ROLE_PERMISSIONS[role]]);
    }
    await this.addMember(id, ownerId, 'owner');
    await this.db.exec('INSERT INTO document_categories (organization_id, name) SELECT $1, unnest($2::text[])', [id, [...DEFAULT_CATEGORIES]]);
    await this.db.exec(`INSERT INTO reminder_rules (organization_id, offset_days) SELECT $1, unnest($2::int[])`, [id, DEFAULT_REMINDER_OFFSETS]);
    await this.db.exec(`INSERT INTO reminder_rules (organization_id, offset_days, audience) VALUES ($1, $2, 'accountant')`, [id, DEFAULT_ESCALATION_OFFSET]);
    for (const t of DEFAULT_TEMPLATES) {
      const template = await this.db.get<{ id: string }>('INSERT INTO request_templates (organization_id, name, description, default_due_days, is_default, created_by) VALUES ($1, $2, $3, $4, true, $5) RETURNING id', [id, t.name, t.description, t.dueDays, ownerId]);
      let position = 0;
      for (const [sectionPosition, s] of t.sections.entries()) {
        const section = await this.db.get<{ id: string }>('INSERT INTO template_sections (organization_id, template_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id', [id, template.id, s.name, sectionPosition]);
        const rows = s.items.map((i) => ({ name: i.name, category: i.category, description: i.description ?? '', required: i.required ?? true, multiple: i.multiple ?? false, formats: i.formats ?? [...FILE_FORMATS], position: position++ }));
        await this.db.exec(`INSERT INTO template_items (organization_id, template_id, section_id, category_id, name, description, is_required, allow_multiple, accepted_formats, position)
          SELECT $1, $2, $3, c.id, x.name, x.description, x.required, x.multiple, x.formats, x.position
          FROM jsonb_to_recordset($4::jsonb) AS x(name text, category text, description text, required boolean, multiple boolean, formats text[], position int)
          LEFT JOIN document_categories c ON c.organization_id = $1 AND c.name = x.category`, [id, template.id, section.id, JSON.stringify(rows)]);
      }
    }
    return id;
  }
  async addMember(organizationId: string, userId: string, role: RoleKey): Promise<void> {
    await this.db.exec(`INSERT INTO organization_members (organization_id, user_id, role_id) SELECT $1, $2, r.id FROM roles r WHERE r.organization_id = $1 AND r.key = $3
      ON CONFLICT (organization_id, user_id) DO UPDATE SET role_id = EXCLUDED.role_id, status = 'active'`, [organizationId, userId, role]);
  }
}
