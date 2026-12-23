/**
 * Safety guard for the integration tests, which DROP and recreate the schema of their database. It decides from the
 * configuration alone, before any connection is made, and again on the open connection before anything destructive:
 *
 *   - TEST_DATABASE_URL must be a postgres:// or postgresql:// URL with an explicit host and database name;
 *   - the host must be exactly localhost, 127.0.0.1 or ::1, and the database exactly docchase_test;
 *   - the effective settings the pg driver will use are checked too, because pg lets query parameters (?host=,
 *     ?dbname=) and environment variables (PGHOST, PGDATABASE, ...) change where a URL really connects;
 *   - only harmless query parameters are allowed, a host list ("a,b") is refused, and NODE_ENV=production is refused.
 *
 * Error messages name the problem, never the URL, password or remote host name.
 */
const { Client } = require('pg');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const TEST_DATABASE = 'docchase_test';
const ALLOWED_PARAMS = new Set(['sslmode', 'connect_timeout', 'application_name']);

class UnsafeTestDatabaseError extends Error {
  constructor(reason) {
    super(`Refusing to run integration tests: ${reason}. TEST_DATABASE_URL must point at a local database, for example postgresql://postgres:postgres@localhost:5432/docchase_test`);
    this.name = 'UnsafeTestDatabaseError';
  }
}

const stripBrackets = (host) => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

/**
 * Validates TEST_DATABASE_URL and NODE_ENV from `env` (default: process.env), plus the pg driver's effective settings,
 * and returns the connection string to use.
 * Throws UnsafeTestDatabaseError when anything is missing, malformed or not clearly local.
 */
function assertSafeTestDatabase(env = process.env) {
  if (env.NODE_ENV === 'production') throw new UnsafeTestDatabaseError('NODE_ENV is "production"');
  const raw = env.TEST_DATABASE_URL;
  if (typeof raw !== 'string' || !raw.trim()) throw new UnsafeTestDatabaseError('TEST_DATABASE_URL is not set');
  const connectionString = raw.trim();

  let url;
  try { url = new URL(connectionString); } catch { throw new UnsafeTestDatabaseError('TEST_DATABASE_URL is not a valid URL'); }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new UnsafeTestDatabaseError('TEST_DATABASE_URL must start with postgres:// or postgresql://');
  if (!url.hostname) throw new UnsafeTestDatabaseError('TEST_DATABASE_URL has no host (a missing host would fall back to PGHOST or a socket)');
  if (url.hostname.includes(',') || url.host.includes(',')) throw new UnsafeTestDatabaseError('TEST_DATABASE_URL lists several hosts');
  if (!LOCAL_HOSTS.has(stripBrackets(url.hostname))) throw new UnsafeTestDatabaseError('the database host is not localhost, 127.0.0.1 or ::1');
  let path;
  try { path = decodeURIComponent(url.pathname.replace(/^\//, '')); } catch { throw new UnsafeTestDatabaseError('the database name is not valid'); }
  if (path !== TEST_DATABASE) throw new UnsafeTestDatabaseError(`the database name is not exactly ${TEST_DATABASE}`);
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(key)) throw new UnsafeTestDatabaseError(`the connection parameter "${key.slice(0, 40)}" is not allowed in TEST_DATABASE_URL`);
  }

  // What the driver will really use, after its own parsing and its PG* environment fallbacks (pg reads those from
  // process.env when the parameters are built). Building a Client does not connect.
  let effective;
  try { effective = new Client({ connectionString }).connectionParameters; } catch { throw new UnsafeTestDatabaseError('the connection settings cannot be parsed'); }
  const host = typeof effective.host === 'string' ? stripBrackets(effective.host) : '';
  if (!LOCAL_HOSTS.has(host)) throw new UnsafeTestDatabaseError('the effective database host (after connection parameters and PG* variables) is not local');
  if (effective.database !== TEST_DATABASE) throw new UnsafeTestDatabaseError(`the effective database name is not exactly ${TEST_DATABASE}`);
  return { connectionString, host, database: effective.database, port: effective.port };
}

/**
 * Second check on an open connection, right before a destructive statement: the server must report the test database
 * and a loopback (or Unix socket) address.
 */
async function assertConnectedToTestDatabase(client) {
  const { rows } = await client.query('SELECT current_database() AS database, host(inet_server_addr()) AS address');
  const { database, address } = rows[0] || {};
  if (database !== TEST_DATABASE) throw new UnsafeTestDatabaseError(`the connected database is not ${TEST_DATABASE}`);
  if (address !== null && address !== undefined && !['127.0.0.1', '::1'].includes(address)) throw new UnsafeTestDatabaseError('the connected server is not on a loopback address');
}

module.exports = { assertSafeTestDatabase, assertConnectedToTestDatabase, UnsafeTestDatabaseError, LOCAL_HOSTS, TEST_DATABASE };
