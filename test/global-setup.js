const { execFileSync } = require('node:child_process');
const path = require('node:path');
module.exports = async () => {
  require('./env.js');
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('DROP SCHEMA IF EXISTS pgboss CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await client.end();
  execFileSync(process.execPath, [path.resolve(__dirname, '../migrate.mjs'), 'up', '--test'], { stdio: 'pipe' });
};
