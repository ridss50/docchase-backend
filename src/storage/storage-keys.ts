import { randomUUID } from 'node:crypto';

/**
 * Object keys are generated here and nowhere else. They contain only server-generated ids, never names, emails or
 * filenames, and every key is checked against these patterns before any storage operation, so a tampered value can
 * neither escape its prefix nor point at another kind of object.
 *
 *   organizations/{organizationId}/clients/{clientId}/documents/{objectId}   one document version (each version is a new object)
 *   organizations/{organizationId}/examples/{objectId}                       example attachment on a checklist item
 *   organizations/{organizationId}/branding/{objectId}                       organization logo
 *   {organizationId}/{year}/{objectId}                                       legacy local key, read-only, written before R2 support
 *   diagnostics/smoke-test/{runId}/{objectId}                                 objects of the optional R2 smoke test
 *
 * Uploads are quarantined on the local temporary disk until they pass inspection, and exports are streamed, so
 * neither needs a prefix in permanent storage.
 */
export type StorageScope = { kind: 'document'; clientId: string } | { kind: 'example' } | { kind: 'branding' };

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_ONLY = new RegExp(`^${UUID}$`);
const CURRENT = new RegExp(`^organizations/(${UUID})/(?:clients/${UUID}/documents|(examples)|branding)/${UUID}$`);
const LEGACY = new RegExp(`^(${UUID})/\\d{4}/(${UUID})$`);
const DIAGNOSTIC = new RegExp(`^diagnostics/smoke-test/${UUID}/${UUID}$`);

export class InvalidStorageKeyError extends Error {
  constructor() { super('Invalid storage key'); this.name = 'InvalidStorageKeyError'; }
}

export const isValidKey = (key: string): boolean => CURRENT.test(key) || LEGACY.test(key) || DIAGNOSTIC.test(key);
export const assertValidKey = (key: string): void => { if (typeof key !== 'string' || !isValidKey(key)) throw new InvalidStorageKeyError(); };
export const isLegacyKey = (key: string): boolean => LEGACY.test(key);

const assertId = (id: string): void => { if (!UUID_ONLY.test(id)) throw new InvalidStorageKeyError(); };
const scopePath = (organizationId: string, scope: StorageScope): string => {
  assertId(organizationId);
  if (scope.kind === 'document') { assertId(scope.clientId); return `organizations/${organizationId}/clients/${scope.clientId}/documents`; }
  return `organizations/${organizationId}/${scope.kind === 'example' ? 'examples' : 'branding'}`;
};

/** A new, never-used key. Each upload and each document version gets its own object, so nothing is overwritten. */
export const newKey = (organizationId: string, scope: StorageScope): string => `${scopePath(organizationId, scope)}/${randomUUID()}`;

/** The organization a key belongs to, or null when the key is not valid. */
export const keyOrganization = (key: string): string | null => CURRENT.exec(key)?.[1] ?? LEGACY.exec(key)?.[1] ?? null;

/**
 * Example attachments are referenced by key from client-side checklist data, so a key sent by a browser is accepted
 * only when it is an example of the caller's own organization. Legacy keys cannot tell their kind, so callers must
 * also make sure a legacy key is not a document or logo (see assertExampleKeys).
 */
export const isExampleKeyOf = (organizationId: string, key: string): boolean => {
  const current = CURRENT.exec(key);
  if (current) return current[1] === organizationId && current[2] === 'examples';
  return LEGACY.exec(key)?.[1] === organizationId;
};

/** The key a legacy object gets in the current layout. Deterministic, so an interrupted migration can be repeated safely. */
export const migratedKey = (legacyKey: string, scope: StorageScope): string => {
  const match = LEGACY.exec(legacyKey);
  if (!match) throw new InvalidStorageKeyError();
  return `${scopePath(match[1]!, scope)}/${match[2]}`;
};

export const diagnosticKey = (runId: string): string => { assertId(runId); return `diagnostics/smoke-test/${runId}/${randomUUID()}`; };
