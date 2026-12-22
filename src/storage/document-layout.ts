import { SLUG_MAX, directoryOfDocumentKey, documentDirectory, type StorageMonth } from './storage-keys';

/** Runs a query and returns rows. Adapts DatabaseService (`db.many`) and pg's Client alike. Column aliases are single lowercase words. */
export type RowQuery = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

export const FALLBACK_CATEGORY = 'other-documents';

/**
 * A readable, path-safe slug: lowercase ASCII letters, digits and single hyphens, at most 60 characters.
 * Accents are dropped, "&" becomes "and", anything else becomes a hyphen. Dots and slashes cannot survive, so a slug
 * can never form a path segment such as "..".
 */
export function slugify(name: string): string {
  const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.slice(0, SLUG_MAX).replace(/-+$/, '');
}

interface CategoryRow { id: string; name: string; created: string | Date }
/**
 * The slug of one category among all categories of its organization. A name with no usable letters gets
 * "category-{first 8 characters of its id}". When two names give the same slug (such as "GST Returns" and
 * "GST-Returns"), the oldest category keeps it and the others get their id prefix appended, so folders never merge.
 */
export function categorySlug(categoryId: string, categories: CategoryRow[]): string {
  const base = (c: CategoryRow): string => slugify(c.name) || `category-${c.id.slice(0, 8)}`;
  const target = categories.find((c) => c.id === categoryId);
  if (!target) return FALLBACK_CATEGORY;
  const slug = base(target);
  const owner = categories.filter((c) => base(c) === slug).sort((a, b) => new Date(a.created).getTime() - new Date(b.created).getTime() || a.id.localeCompare(b.id))[0]!;
  if (owner.id === target.id) return slug;
  const suffix = `-${target.id.slice(0, 8)}`;
  return `${slug.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
}

/** The category slug for a document, or "other-documents" when it has none or the category is not this organization's. */
export async function categorySlugFor(query: RowQuery, organizationId: string, categoryId: string | null | undefined): Promise<string> {
  if (!categoryId) return FALLBACK_CATEGORY;
  const rows = await query('SELECT id, name, created_at AS created FROM document_categories WHERE organization_id = $1', [organizationId]) as unknown as CategoryRow[];
  return categorySlug(categoryId, rows);
}

/** Year and month of a calendar date "YYYY-MM-DD". */
export const monthOfDate = (date: string): StorageMonth => {
  const m = /^(\d{4})-(\d{2})-\d{2}/.exec(date);
  if (!m) throw new Error('Invalid accounting period date');
  return { year: Number(m[1]), month: Number(m[2]) };
};

/** Year and month of an instant in a timezone. An unknown timezone falls back to UTC, never to the server's own. */
export function monthInTimezone(instant: Date, timezone: string | null | undefined): StorageMonth {
  const format = (tz: string): StorageMonth => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit' }).formatToParts(instant);
    return { year: Number(parts.find((p) => p.type === 'year')!.value), month: Number(parts.find((p) => p.type === 'month')!.value) };
  };
  try { return format(timezone || 'UTC'); } catch { return format('UTC'); }
}

/**
 * The storage month of a document:
 *   1. the month in which its accounting period starts: the same month the document is filed under in the folder
 *      view and in ZIP downloads. A monthly period gives its own month; a quarter, a year or a custom period is
 *      filed under its first month (October-December 2026 -> 2026/10, April 2025-March 2026 -> 2025/04);
 *   2. without a period, the month of `uploadedAt` in the organization's timezone, or UTC when that is unknown.
 */
export async function storageMonthFor(query: RowQuery, organizationId: string, periodStart: string | null | undefined, uploadedAt: Date): Promise<StorageMonth> {
  if (periodStart) return monthOfDate(periodStart);
  const [row] = await query('SELECT timezone AS tz FROM organization_settings WHERE organization_id = $1', [organizationId]);
  return monthInTimezone(uploadedAt, row?.tz as string | undefined);
}

export interface DocumentForLayout { organizationId: string; clientId: string; documentId: string; categoryId: string | null; periodStart: string | null; createdAt: Date }

/**
 * Directories for many documents at once, for migrations: categories and timezones are loaded once per organization.
 * A document that already has a version in the accounting-period layout keeps that directory.
 */
export class DirectoryResolver {
  private readonly categories = new Map<string, CategoryRow[]>();
  private readonly zones = new Map<string, string | null>();
  constructor(private readonly query: RowQuery) {}

  async directoryFor(doc: DocumentForLayout, siblingKeys: string[]): Promise<string> {
    for (const key of siblingKeys) {
      const existing = directoryOfDocumentKey(key, doc);
      if (existing) return existing;
    }
    if (!this.categories.has(doc.organizationId)) this.categories.set(doc.organizationId, await this.query('SELECT id, name, created_at AS created FROM document_categories WHERE organization_id = $1', [doc.organizationId]) as unknown as CategoryRow[]);
    if (!doc.periodStart && !this.zones.has(doc.organizationId)) this.zones.set(doc.organizationId, ((await this.query('SELECT timezone AS tz FROM organization_settings WHERE organization_id = $1', [doc.organizationId]))[0]?.tz as string | undefined) ?? null);
    return documentDirectory({
      organizationId: doc.organizationId, clientId: doc.clientId, documentId: doc.documentId,
      categorySlug: doc.categoryId ? categorySlug(doc.categoryId, this.categories.get(doc.organizationId)!) : FALLBACK_CATEGORY,
      period: doc.periodStart ? monthOfDate(doc.periodStart) : monthInTimezone(doc.createdAt, this.zones.get(doc.organizationId)),
    });
  }
}
