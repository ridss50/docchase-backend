import { z } from 'zod';
import {
  ALL_PERMISSIONS, CLIENT_STATUSES, DATE_FORMATS, DOCUMENT_STATUSES, DUE_RULES, FILE_FORMATS, FREQUENCIES, MAX_FILE_SIZE_MB, NOTIFICATION_TYPES, PERIOD_RULES,
  PRIORITIES, REJECTION_REASONS, REQUEST_STATUSES, VALIDATION_STATUSES, isValidTimezone,
  type NotificationType, type Permission, type RejectionReason,
} from '@docchase/shared';

const text = (max: number, label = 'This field') => z.string().trim().min(1, `${label} is required`).max(max);
const optionalText = (max: number) => z.string().trim().max(max).optional().default('');
/** Empty form inputs become null so the database stores "unknown" rather than an empty string. */
const nullableText = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
export const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address').max(254));
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date').refine((d) => {
  const parsed = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(d);
}, 'Use a valid date');
export const uuid = z.uuid('Invalid identifier');
const month = z.coerce.number().int().min(1).max(12);
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code');
const timezone = z.string().refine(isValidTimezone, 'Unknown timezone');
export const reminderOffsets = z.array(z.number().int().min(-60).max(120)).max(20);
export const password = z.string().min(10, 'Use at least 10 characters').max(128)
  .refine((v) => /[a-zA-Z]/.test(v) && /\d/.test(v), 'Include at least one letter and one number');

// ---------- auth ----------
export const registerSchema = z.object({ fullName: text(120, 'Your name'), email, password, organizationName: text(160, 'Organization name') });
export const loginSchema = z.object({ email, password: z.string().min(1, 'Password is required').max(128) });
export const forgotPasswordSchema = z.object({ email });
export const resetPasswordSchema = z.object({ token: text(200), password });
export const tokenSchema = z.object({ token: text(200) });
export const changePasswordSchema = z.object({ currentPassword: z.string().min(1, 'Current password is required').max(128), newPassword: password });
export const acceptInvitationSchema = z.object({ token: text(200), fullName: z.string().trim().max(120).optional(), password: z.string().max(128).optional() });
export const profileSchema = z.object({ fullName: text(120, 'Your name'), jobTitle: nullableText(120), phone: nullableText(40) });
export const createOrganizationSchema = z.object({ name: text(160, 'Organization name') });
export const switchOrganizationSchema = z.object({ organizationId: uuid });

// ---------- listing ----------
const list = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(200).optional(),
  sort: z.string().max(40).optional(),
  order: z.enum(['asc', 'desc']).default('asc'),
});
const csv = <T extends string>(values: readonly T[]) => z.string().optional().transform((v, ctx) => {
  const out = (v ?? '').split(',').filter(Boolean);
  const bad = out.find((x) => !(values as readonly string[]).includes(x));
  if (bad) { ctx.addIssue({ code: 'custom', message: `Unknown value "${bad}"` }); return z.NEVER; }
  return out as T[];
});
const flag = z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true'));
const optUuid = uuid.optional();
const optDate = isoDate.optional();
export const listQuery = list;
export const clientListQuery = list.extend({ status: csv(CLIENT_STATUSES), assignedUserId: z.union([uuid, z.literal('none')]).optional(), tagId: optUuid, country: z.string().max(80).optional() });
export const requestListQuery = list.extend({
  status: csv(REQUEST_STATUSES), clientId: optUuid, assignedUserId: optUuid, priority: csv(PRIORITIES), overdue: flag, archived: flag, open: flag, dueFrom: optDate, dueTo: optDate,
  completedFrom: optDate, completedTo: optDate,
});
export const documentListQuery = list.extend({
  view: z.enum(['active', 'archived', 'trash']).default('active'),
  clientId: optUuid, requestId: optUuid, categoryId: optUuid, assignedUserId: optUuid, status: csv(DOCUMENT_STATUSES), validation: csv(VALIDATION_STATUSES),
  extension: csv(FILE_FORMATS), uploadedFrom: optDate, uploadedTo: optDate, financialYear: z.coerce.number().int().min(1990).max(2200).optional(), periodMonth: z.string().regex(/^\d{4}-\d{2}$|^none$/).optional(),
  submittedOnly: flag,
});

// ---------- clients ----------
export const clientSchema = z.object({
  clientCode: z.string().trim().max(40).optional(),
  companyName: text(200, 'Company name'), contactPerson: text(120, 'Contact person'), email,
  phone: nullableText(40), businessType: nullableText(80), industry: nullableText(80), country: nullableText(80),
  currency: currency.default('USD'), address: nullableText(500), taxId: nullableText(60),
  financialYearStartMonth: month.default(1), status: z.enum(['active', 'inactive', 'onboarding']).default('active'),
  assignedUserId: uuid.nullish(), tags: z.array(text(40)).max(20).default([]), notes: z.string().trim().max(5000).optional(),
  allowDuplicate: z.boolean().optional(),
});
export type ClientInput = z.input<typeof clientSchema>;
export const contactSchema = z.object({ name: text(120, 'Name'), email, phone: nullableText(40), title: nullableText(80), isPrimary: z.boolean().default(false), canAccessPortal: z.boolean().default(true) });
export const noteSchema = z.object({ body: text(5000, 'Note') });
const ids = z.array(uuid).min(1, 'Select at least one record').max(500);
export const bulkAssignSchema = z.object({ clientIds: ids, userId: uuid.nullable() });
export const bulkIdsSchema = z.object({ ids });
export const importSchema = z.object({
  csv: z.string().min(1, 'The file is empty').max(5_000_000),
  mapping: z.record(z.string(), z.string()).optional(),
  duplicates: z.enum(['skip', 'update', 'create']).default('skip'),
});

// ---------- templates and requests ----------
export const checklistItemSchema = z.object({
  id: uuid.optional(),
  name: text(200, 'Document name'), categoryId: uuid.nullish(), description: optionalText(1000), instructions: optionalText(2000),
  isRequired: z.boolean().default(true), acceptedFormats: z.array(z.enum(FILE_FORMATS)).min(1, 'Choose at least one format').default([...FILE_FORMATS]),
  maxFileSizeMb: z.coerce.number().int().min(1).max(MAX_FILE_SIZE_MB).default(MAX_FILE_SIZE_MB),
  allowMultiple: z.boolean().default(false), minFiles: z.coerce.number().int().min(1).max(50).default(1),
  expectedPeriodStart: isoDate.nullish(), expectedPeriodEnd: isoDate.nullish(),
  /** Set by the example upload endpoint and carried through when a template is copied. */
  exampleStorageKey: z.string().max(200).nullish(), exampleFilename: z.string().max(255).nullish(),
}).refine((i) => i.allowMultiple || i.minFiles === 1, { message: 'Allow multiple files to require more than one', path: ['minFiles'] });
export const sectionSchema = z.object({ name: text(120, 'Section name'), items: z.array(checklistItemSchema).max(100) });
export type SectionInput = z.input<typeof sectionSchema>;
const uniqueItems = z.array(sectionSchema).max(30);
export const templateSchema = z.object({
  name: text(160, 'Template name'), description: optionalText(1000), instructions: optionalText(4000),
  defaultDueDays: z.coerce.number().int().min(0).max(365).default(7), reminderOffsets: reminderOffsets.default([-3, -1, 0, 2, 5, 10]), sections: uniqueItems,
});
export type TemplateInput = z.input<typeof templateSchema>;

const requestCore = z.object({
  title: text(200, 'Title'), assignedUserId: uuid.nullish(), templateId: uuid.nullish(),
  description: optionalText(2000), instructions: optionalText(4000), internalNotes: optionalText(4000),
  periodStart: isoDate.nullish(), periodEnd: isoDate.nullish(), dueDate: isoDate, priority: z.enum(PRIORITIES).default('normal'),
  reminderOffsets: reminderOffsets.default([-3, -1, 0, 2, 5, 10]), escalationOffset: z.number().int().min(0).max(120).nullish().default(10),
  excludeWeekends: z.boolean().default(false), maxReminders: z.coerce.number().int().min(0).max(50).default(10), sections: uniqueItems,
});
const periodOk = (r: { periodStart?: string | null; periodEnd?: string | null }): boolean =>
  !r.periodStart === !r.periodEnd && (!r.periodStart || !r.periodEnd || r.periodEnd >= r.periodStart);
const periodIssue = { message: 'Set both period dates, with the end after the start', path: ['periodEnd'] };
export const requestUpdateSchema = requestCore.refine(periodOk, periodIssue);
export const requestCreateSchema = requestCore.extend({ clientId: uuid, contactIds: z.array(uuid).max(20).optional(), send: z.boolean().default(false) }).refine(periodOk, periodIssue);
export const bulkRequestSchema = requestCore.extend({ clientIds: ids, send: z.boolean().default(true) }).refine(periodOk, periodIssue);
export type RequestCoreInput = z.output<typeof requestCore>;
export type RequestFormInput = z.input<typeof requestCore>;
export const extendDeadlineSchema = z.object({ dueDate: isoDate });
export const reasonSchema = z.object({ reason: optionalText(1000) });
export const linkSchema = z.object({ recipientId: uuid });

// ---------- documents and review ----------
export const renameDocumentSchema = z.object({ displayName: text(200, 'Name') });
export const uploadMetaSchema = z.object({ clientId: uuid, categoryId: uuid.optional(), periodStart: optDate, periodEnd: optDate, displayName: z.string().trim().max(200).optional() });
export const rejectSchema = z.object({ reason: z.enum(Object.keys(REJECTION_REASONS) as [RejectionReason, ...RejectionReason[]]), instructions: optionalText(2000) });
export const commentSchema = z.object({ body: text(4000, 'Comment'), visibility: z.enum(['internal', 'client']).default('client'), documentId: optUuid, requestItemId: optUuid });
export const portalCommentSchema = z.object({ body: text(4000, 'Comment'), requestItemId: optUuid });
export const unavailableSchema = z.object({ reason: text(1000, 'An explanation') });
export const waiveSchema = z.object({ waived: z.boolean() });

// ---------- automation ----------
export const recurringSchema = z.object({
  name: text(160, 'Name'), templateId: uuid, assignedUserId: uuid.nullish(), clientIds: ids, frequency: z.enum(FREQUENCIES),
  generationDay: z.coerce.number().int().min(1).max(31), periodRule: z.enum(PERIOD_RULES).default('previous'), dueRule: z.enum(DUE_RULES).default('day_of_month'),
  dueValue: z.coerce.number().int().min(0).max(365), startDate: isoDate, endDate: isoDate.nullish(), timezone, reminderOffsets: reminderOffsets.default([-3, -1, 0, 2, 5, 10]),
}).superRefine((v, ctx) => {
  if (v.frequency === 'weekly' && v.generationDay > 7) ctx.addIssue({ code: 'custom', path: ['generationDay'], message: 'Choose a weekday from 1 (Monday) to 7 (Sunday)' });
  if (v.dueRule === 'day_of_month' && (v.dueValue < 1 || v.dueValue > 31)) ctx.addIssue({ code: 'custom', path: ['dueValue'], message: 'Choose a day from 1 to 31' });
  if (v.endDate && v.endDate < v.startDate) ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'End date must be after the start date' });
});
export type RecurringInput = z.input<typeof recurringSchema>;
export const recurringRunSchema = z.object({ asOf: optDate });
export const simulateSchema = z.object({ job: z.enum(['reminders', 'recurring', 'deadlines', 'all']), asOf: isoDate });
export const emailTemplateSchema = z.object({ subject: text(300, 'Subject'), body: text(10000, 'Body') });

// ---------- team and settings ----------
export const inviteSchema = z.object({ email, fullName: text(120, 'Name'), role: z.enum(['owner', 'admin', 'accountant']) });
export const memberUpdateSchema = z.object({ role: z.enum(['owner', 'admin', 'accountant']).optional(), status: z.enum(['active', 'inactive']).optional() });
export const reassignSchema = z.object({ toUserId: uuid.nullable() });
export const rolePermissionsSchema = z.object({ permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])) });
export const organizationSchema = z.object({
  name: text(160, 'Organization name'), businessType: nullableText(80), companySize: nullableText(20), contactEmail: z.union([email, z.literal('')]).nullish().transform((v) => v || null),
  phone: nullableText(40), website: z.union([z.url({ protocol: /^https?$/, error: 'Enter a full URL starting with https://' }), z.literal('')]).nullish().transform((v) => v || null), address: nullableText(500),
  brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex color such as #4F46E5'),
}).partial();
export const settingsSchema = z.object({
  timezone, dateFormat: z.enum(DATE_FORMATS), currency, financialYearStartMonth: month,
  emailSignature: z.string().trim().max(1000), portalWelcomeMessage: z.string().trim().max(1000), portalTokenTtlDays: z.coerce.number().int().min(1).max(180),
  defaultMaxFileSizeMb: z.coerce.number().int().min(1).max(MAX_FILE_SIZE_MB), reminderHour: z.coerce.number().int().min(0).max(23), excludeWeekends: z.boolean(),
  maxReminders: z.coerce.number().int().min(0).max(50), ocrEnabled: z.boolean(), retentionMonths: z.coerce.number().int().min(12).max(240).nullable(),
  automationEnabled: z.boolean(), quietHoursStart: z.coerce.number().int().min(0).max(23).nullable(), quietHoursEnd: z.coerce.number().int().min(0).max(23).nullable(),
  overdueRepeatDays: z.coerce.number().int().min(1).max(30).nullable(),
}).partial().refine((s) => (s.quietHoursStart === undefined) === (s.quietHoursEnd === undefined) && (s.quietHoursStart === null) === (s.quietHoursEnd === null), { message: 'Set both quiet hours, or clear both', path: ['quietHoursEnd'] })
  .refine((s) => s.quietHoursStart === undefined || s.quietHoursStart === null || s.quietHoursStart !== s.quietHoursEnd, { message: 'Quiet hours must start and end at different hours', path: ['quietHoursEnd'] });
export const reminderRulesSchema = z.object({ clientOffsets: reminderOffsets, escalationOffset: z.number().int().min(0).max(120).nullable() });
export const onboardingSchema = z.object({ step: z.number().int().min(1).max(8), completed: z.boolean().optional() });
export const preferencesSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']), mutedNotifications: z.array(z.enum(Object.keys(NOTIFICATION_TYPES) as [NotificationType, ...NotificationType[]])),
}).partial();

// ---------- insight ----------
export const rangeQuery = z.object({ from: isoDate, to: isoDate }).refine((r) => r.from <= r.to, { message: 'The start date must be before the end date', path: ['to'] });
export const calendarQuery = z.object({ from: isoDate, to: isoDate, clientId: optUuid, assignedUserId: optUuid, status: csv(REQUEST_STATUSES), priority: csv(PRIORITIES) });
export const reportQuery = z.object({
  from: isoDate, to: isoDate, clientId: optUuid, assignedUserId: optUuid, categoryId: optUuid, status: csv(REQUEST_STATUSES), format: z.enum(['json', 'csv', 'xlsx', 'pdf']).default('json'),
}).refine((r) => r.from <= r.to, { message: 'The start date must be before the end date', path: ['to'] });
export const activityQuery = list.extend({ clientId: optUuid, requestId: optUuid, userId: optUuid, entityType: z.string().max(40).optional(), from: optDate, to: optDate });
export const emailLogQuery = list.extend({ status: csv(['sent', 'failed'] as const), deliveryStatus: csv(['pending', 'processing', 'accepted', 'delayed', 'delivered', 'failed', 'bounced', 'complained', 'suppressed', 'cancelled'] as const), type: z.string().max(40).optional(), clientId: optUuid, requestId: optUuid });
