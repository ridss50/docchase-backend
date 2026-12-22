import { Client } from 'pg';
import { loadEnv } from '../config/app-config';

/** Creates the development and test databases if they do not exist. Never drops anything. */
async function main(): Promise<void> {
  loadEnv();
  for (const url of [process.env.DATABASE_URL, process.env.TEST_DATABASE_URL]) {
    if (!url) continue;
    const target = new URL(url);
    const name = decodeURIComponent(target.pathname.slice(1));
    if (!/^[a-z0-9_]+$/i.test(name)) throw new Error(`Unsupported database name "${name}"`);
    target.pathname = '/postgres';
    const client = new Client({ connectionString: target.toString() });
    await client.connect();
    const exists = (await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount;
    if (!exists) await client.query(`CREATE DATABASE "${name}"`);
    console.log(`${exists ? 'exists ' : 'created'}  ${name}`);
    await client.end();
  }
}
main().catch((e: Error & { code?: string }) => { console.error(e.code === 'ECONNREFUSED' ? 'PostgreSQL is not reachable. Run "pnpm services" or start your PostgreSQL service.' : e.message); process.exit(1); });
