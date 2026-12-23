import type { Client } from 'pg';

export class UnsafeTestDatabaseError extends Error {}
export const LOCAL_HOSTS: Set<string>;
export const TEST_DATABASE: 'docchase_test';
export function assertSafeTestDatabase(env?: Record<string, string | undefined>): { connectionString: string; host: string; database: string; port: number };
export function assertConnectedToTestDatabase(client: Pick<Client, 'query'>): Promise<void>;
