const { execFileSync } = require('node:child_process');
const path = require('node:path');
module.exports = async () => {
  require('./env.js');
  const { assertSafeTestDatabase, assertConnectedToTestDatabase } = require('./db-guard');
  // Checked again from the effective configuration before connecting, and on the open connection before dropping anything.
  const { connectionString } = assertSafeTestDatabase(process.env);
  const { Client } = require('pg');
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await assertConnectedToTestDatabase(client);
    await client.query('DROP SCHEMA IF EXISTS pgboss CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  } finally {
    await client.end();
  }
  execFileSync(process.execPath, [path.resolve(__dirname, '../migrate.mjs'), 'up', '--test'], { stdio: 'pipe', env: { ...process.env, TEST_DATABASE_URL: connectionString } });
};
