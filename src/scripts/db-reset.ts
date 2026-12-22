import { Client } from 'pg';
import { loadEnv } from '../config/app-config';

/** Empties one DocChase development or test database. Refuses to touch any other database name. */
async function main(): Promise<void> {
  const env = loadEnv();
  const name = new URL(env.DATABASE_URL).pathname.slice(1);
  if (env.NODE_ENV === 'production' || !/^docchase_(dev|test|e2e)$/.test(name)) throw new Error(`Refusing to reset "${name}". Only docchase_dev, docchase_test and docchase_e2e can be reset.`);
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  await client.query('DROP SCHEMA IF EXISTS pgboss CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await client.end();
  console.log(`Emptied ${name}`);
}
main().catch((e: Error) => { console.error(e.message); process.exit(1); });
