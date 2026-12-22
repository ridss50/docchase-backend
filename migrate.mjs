// Thin wrapper around node-pg-migrate so every command reads .env and can target the test database.
// Usage (from docchase-backend): node migrate.mjs up|down|status [--test] [--count N|all]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, '.env'), quiet: true });
const [command = 'up', ...args] = process.argv.slice(2);
const databaseUrl = args.includes('--test') ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL;
const countArg = args[args.indexOf('--count') + 1];
const count = args.includes('--count') ? (countArg === 'all' ? Infinity : Number(countArg)) : command === 'down' ? 1 : Infinity;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env first.');
  process.exit(1);
}
const dir = path.join(here, 'migrations');
try {
  if (command === 'status') {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    const exists = await client.query("SELECT to_regclass('public.pgmigrations') AS t");
    const done = exists.rows[0].t ? (await client.query('SELECT name, run_on FROM pgmigrations ORDER BY id')).rows : [];
    const byName = new Map(done.map((r) => [r.name, r.run_on]));
    for (const file of fs.readdirSync(dir).sort()) {
      const name = file.replace(/\.sql$/, '');
      const on = byName.get(name);
      console.log(`${on ? 'applied' : 'pending'}  ${name}${on ? `  ${on.toISOString()}` : ''}`);
    }
    await client.end();
  } else {
    const ran = await runner({ databaseUrl, dir, direction: command, count, migrationsTable: 'pgmigrations', checkOrder: true, singleTransaction: true, log: () => {} });
    console.log(ran.length ? ran.map((m) => `${command}  ${m.name}`).join('\n') : 'Nothing to migrate.');
  }
} catch (error) {
  console.error(`Migration failed: ${error.message}`);
  if (error.code === 'ECONNREFUSED') console.error('PostgreSQL is not reachable. Run "pnpm services" or start your PostgreSQL service.');
  if (error.code === '3D000') console.error('The database does not exist yet. Run "pnpm db:create".');
  process.exit(1);
}
