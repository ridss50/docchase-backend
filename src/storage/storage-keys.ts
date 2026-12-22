import { randomUUID } from 'node:crypto';
import { FILE_FORMATS, type FileFormat } from '@docchase/shared';

/**
 * Every object key is built here and nowhere else, only from ids taken from authorized database records, validated
 * values and fixed words. No key ever comes from a browser, and every key is checked against these patterns before
 * any storage operation, so a tampered value can neither escape its prefix nor point at another kind of object.
 *
 * Written today:
 *   organizations/{org}/clients/{client}/{YYYY}/{MM}/{categorySlug}/{documentId}/v{n}.{ext}   one document version
 *   organizations/{org}/examples/{objectId}                                                  example attachment
 *   organizations/{org}/branding/{objectId}                                                  organization logo
 * Reserved, with key builders but no writer yet (uploads are quarantined on local disk, exports are streamed):
 *   organizations/{org}/quarantine/{objectId}.{ext}
 *   organizations/{org}/exports/{exportId}/{fileName}
 * Read-only, written by earlier versions and still served from their stored keys:
 *   organizations/{org}/clients/{client}/documents/{objectId}                                first R2 layout
 *   {org}/{YYYY}/{objectId}                                                                  local layout before R2
 *   diagnostics/smoke-test/{runId}/{objectId}                                                 R2 smoke test objects
 *
 * The key stored in the database is the source of truth: keys are never rebuilt from current names or periods to
 * find an existing object.
 */
export type StorageScope = { kind: 'example' } | { kind: 'branding' };

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_ONLY = new RegExp(`^${UUID}$`);
const EXT = `(?:${[...FILE_FORMATS].sort((a, b) => b.length - a.length).join('|')})`;
export const SLUG_MAX = 60;
const SLUG = `[a-z0-9](?:[a-z0-9-]{0,${SLUG_MAX - 2}}[a-z0-9])?`;
const SLUG_ONLY = new RegExp(`^${SLUG}$`);
const EXPORT_NAME = '[a-z0-9][a-z0-9_-]{0,80}\\.(?:zip|csv|xlsx|pdf)';

const DOCUMENT_DIR = new RegExp(`^(organizations/(${UUID})/clients/(${UUID})/(\\d{4})/(0[1-9]|1[0-2])/(${SLUG})/(${UUID}))$`);
const DOCUMENT = new RegExp(`^organizations/(${UUID})/clients/(${UUID})/\\d{4}/(?:0[1-9]|1[0-2])/${SLUG}/(${UUID})/v([1-9]\\d{0,5})\\.(${EXT})$`);
const SCOPED = new RegExp(`^organizations/(${UUID})/(?:clients/${UUID}/documents/${UUID}|(examples)/${UUID}|branding/${UUID}|quarantine/${UUID}\\.${EXT}|exports/${UUID}/${EXPORT_NAME})$`);
const FIRST_R2_DOCUMENT = new RegExp(`^organizations/${UUID}/clients/${UUID}/documents/${UUID}$`);
const LEGACY = new RegExp(`^(${UUID})/\\d{4}/(${UUID})$`);
const DIAGNOSTIC = new RegExp(`^diagnostics/smoke-test/${UUID}/${UUID}$`);

export class InvalidStorageKeyError extends Error {
  constructor() { super('Invalid storage key'); this.name = 'InvalidStorageKeyError'; }
}

export const isValidKey = (key: string): boolean => typeof key === 'string' && (DOCUMENT.test(key) || SCOPED.test(key) || LEGACY.test(key) || DIAGNOSTIC.test(key));
export const assertValidKey = (key: string): void => { if (!isValidKey(key)) throw new InvalidStorageKeyError(); };
/** Local layout before R2 support. */
export const isLegacyKey = (key: string): boolean => LEGACY.test(key);
/** A document version stored in the current accounting-period layout. */
export const isDocumentKey = (key: string): boolean => DOCUMENT.test(key);
/** A document version stored by an earlier layout (first R2 layout or local legacy), still readable. */
export const isOldDocumentLayout = (key: string): boolean => FIRST_R2_DOCUMENT.test(key) || LEGACY.test(key);

const assertId = (id: string): void => { if (typeof id !== 'string' || !UUID_ONLY.test(id)) throw new InvalidStorageKeyError(); };
const assertFormat = (extension: string): FileFormat => {
  const ext = extension.toLowerCase();
  if (!(FILE_FORMATS as readonly string[]).includes(ext)) throw new InvalidStorageKeyError();
  return ext as FileFormat;
};

export interface StorageMonth { year: number; month: number }
export interface DocumentLocation { organizationId: string; clientId: string; period: StorageMonth; categorySlug: string; documentId: string }

/** organizations/{org}/clients/{client}/{YYYY}/{MM}/{categorySlug}/{documentId}: shared by every version of a document. */
export function documentDirectory(location: DocumentLocation): string {
  const { organizationId, clientId, period, categorySlug, documentId } = location;
  [organizationId, clientId, documentId].forEach(assertId);
  if (!Number.isInteger(period.year) || period.year < 1000 || period.year > 9999 || !Number.isInteger(period.month) || period.month < 1 || period.month > 12) throw new InvalidStorageKeyError();
  if (!SLUG_ONLY.test(categorySlug)) throw new InvalidStorageKeyError();
  return `organizations/${organizationId}/clients/${clientId}/${period.year}/${String(period.month).padStart(2, '0')}/${categorySlug}/${documentId}`;
}

/** {directory}/v{n}.{ext}. The extension comes from the validated file type, so versions may differ in format. */
export function documentVersionKey(directory: string, versionNumber: number, extension: string): string {
  if (!DOCUMENT_DIR.test(directory) || !Number.isInteger(versionNumber) || versionNumber < 1 || versionNumber > 999_999) throw new InvalidStorageKeyError();
  return `${directory}/v${versionNumber}.${assertFormat(extension)}`;
}

/**
 * The directory of an existing version in the current layout, provided it belongs to this organization, client
 * and document. New versions go next to it, so a document keeps one directory even if its category is renamed.
 */
export function directoryOfDocumentKey(key: string, expected: { organizationId: string; clientId: string; documentId: string }): string | null {
  const m = DOCUMENT.exec(key);
  if (!m || m[1] !== expected.organizationId || m[2] !== expected.clientId || m[3] !== expected.documentId) return null;
  return key.slice(0, key.lastIndexOf('/'));
}

const scopedKey = (organizationId: string, folder: string, name: string): string => { assertId(organizationId); return `organizations/${organizationId}/${folder}/${name}`; };
/** A new key for an example attachment or a logo. Each upload gets its own object, so nothing is overwritten. */
export const newKey = (organizationId: string, scope: StorageScope): string => scopedKey(organizationId, scope.kind === 'example' ? 'examples' : 'branding', randomUUID());
export const brandingKey = (organizationId: string): string => newKey(organizationId, { kind: 'branding' });
export const quarantineKey = (organizationId: string, extension: string): string => scopedKey(organizationId, 'quarantine', `${randomUUID()}.${assertFormat(extension)}`);
export function exportKey(organizationId: string, exportId: string, fileName: string): string {
  assertId(exportId);
  if (!new RegExp(`^${EXPORT_NAME}$`).test(fileName)) throw new InvalidStorageKeyError();
  return scopedKey(organizationId, `exports/${exportId}`, fileName);
}

/** The organization a key belongs to, or null when the key is not valid. */
export const keyOrganization = (key: string): string | null => DOCUMENT.exec(key)?.[1] ?? SCOPED.exec(key)?.[1] ?? LEGACY.exec(key)?.[1] ?? null;

/**
 * Example attachments are referenced by key from checklist data sent by the browser, so a key is accepted only when
 * it is an example of the caller's own organization. Legacy keys cannot tell their kind, so callers must also make
 * sure a legacy key is not a document or logo (see checkExampleKeys).
 */
export const isExampleKeyOf = (organizationId: string, key: string): boolean => {
  const scoped = SCOPED.exec(key);
  if (scoped) return scoped[1] === organizationId && scoped[2] === 'examples';
  return LEGACY.exec(key)?.[1] === organizationId;
};

/** Where a legacy local example or logo goes in R2. Deterministic, so an interrupted migration can be repeated safely. */
export const migratedKey = (legacyKey: string, scope: StorageScope): string => {
  const m = LEGACY.exec(legacyKey);
  if (!m) throw new InvalidStorageKeyError();
  return scopedKey(m[1]!, scope.kind === 'example' ? 'examples' : 'branding', m[2]!);
};

export const diagnosticKey = (runId: string): string => { assertId(runId); return `diagnostics/smoke-test/${runId}/${randomUUID()}`; };
