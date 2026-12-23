import { UnsafeTestDatabaseError, assertConnectedToTestDatabase, assertSafeTestDatabase } from '../db-guard';

/** The guard that protects the destructive integration-test setup (DROP SCHEMA). No test here opens a connection. */
const SECRET = 'S3cret-Pa55word';
const check = (url: string | undefined, extra: Record<string, string> = {}) => assertSafeTestDatabase({ NODE_ENV: 'development', ...(url === undefined ? {} : { TEST_DATABASE_URL: url }), ...extra });
const reason = (fn: () => unknown): string => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(UnsafeTestDatabaseError); return (e as Error).message; }
  throw new Error('expected the guard to refuse');
};

describe('test database guard: accepted', () => {
  it.each([
    ['postgresql://postgres:postgres@localhost:5432/docchase_test', 'localhost'],
    ['postgres://postgres@127.0.0.1/docchase_test', '127.0.0.1'],
    ['postgresql://postgres:postgres@[::1]:5433/docchase_test', '::1'],
    ['postgresql://postgres:postgres@localhost:5432/docchase_test?sslmode=disable&application_name=tests&connect_timeout=5', 'localhost'],
    ['  postgresql://postgres:postgres@localhost:5432/docchase_test  ', 'localhost'],
  ])('%s', (url, host) => {
    expect(check(url)).toMatchObject({ connectionString: url.trim(), host, database: 'docchase_test' });
  });
});

describe('test database guard: rejected', () => {
  it.each([
    ['missing', undefined, /TEST_DATABASE_URL is not set/],
    ['empty', '   ', /TEST_DATABASE_URL is not set/],
    ['malformed', 'not a url', /not a valid URL/],
    ['another protocol', 'mysql://root@localhost/docchase_test', /must start with postgres/],
    ['no host (would use PGHOST or a socket)', 'postgresql:///docchase_test', /has no host/],
    ['Neon production', `postgresql://owner:${SECRET}@ep-cool-sky-123456.us-east-2.aws.neon.tech/neondb?sslmode=require`, /host is not localhost/],
    ['Neon with the test name', `postgresql://owner:${SECRET}@ep-cool-sky-123456-pooler.us-east-2.aws.neon.tech/docchase_test?sslmode=require`, /host is not localhost/],
    ['a remote IP', 'postgresql://postgres@10.0.0.5/docchase_test', /host is not localhost/],
    ['another loopback address', 'postgresql://postgres@127.0.0.2/docchase_test', /host is not localhost/],
    ['a lookalike host', 'postgresql://postgres@localhost.example.com/docchase_test', /host is not localhost/],
    ['several hosts', 'postgresql://postgres@localhost,db.example.com/docchase_test', /several hosts|not localhost/],
    ['the development database', 'postgresql://postgres@localhost/docchase_dev', /not exactly docchase_test/],
    ['a similar name', 'postgresql://postgres@localhost/docchase_test_copy', /not exactly docchase_test/],
    ['no database name', 'postgresql://postgres@localhost:5432', /not exactly docchase_test/],
    ['a path after the name', 'postgresql://postgres@localhost/docchase_test/x', /not exactly docchase_test/],
    ['a host override in the parameters', `postgresql://owner:${SECRET}@localhost/docchase_test?host=ep-cool-sky-123456.aws.neon.tech`, /parameter "host" is not allowed/],
    ['a database override in the parameters', 'postgresql://postgres@localhost/other?dbname=docchase_test', /not exactly docchase_test/],
    ['other connection parameters', 'postgresql://postgres@localhost/docchase_test?options=-c%20search_path%3Dx', /parameter "options" is not allowed/],
    ['a host address override', 'postgresql://postgres@localhost/docchase_test?hostaddr=203.0.113.9', /parameter "hostaddr" is not allowed/],
  ])('%s', (_name, url, expected) => {
    const message = reason(() => check(url));
    expect(message).toMatch(expected);
    // Never echoes the password, the remote host or the URL.
    expect(message).not.toContain(SECRET);
    expect(message).not.toMatch(/neon\.tech|10\.0\.0\.5|203\.0\.113\.9/);
    if (url?.trim()) expect(message).not.toContain(url.trim());
  });

  it('refuses NODE_ENV=production', () => {
    expect(reason(() => check('postgresql://postgres@localhost/docchase_test', { NODE_ENV: 'production' }))).toMatch(/NODE_ENV is "production"/);
  });
});

describe('test database guard: environment overrides', () => {
  const saved = { ...process.env };
  afterEach(() => { for (const k of Object.keys(process.env)) if (k.startsWith('PG')) delete process.env[k]; Object.assign(process.env, saved); });
  it('cannot be redirected by PGHOST or PGDATABASE: the URL must name both, and wins over them', () => {
    process.env.PGHOST = 'ep-cool-sky-123456.aws.neon.tech';
    process.env.PGDATABASE = 'neondb';
    expect(check('postgresql://postgres@localhost/docchase_test')).toMatchObject({ host: 'localhost', database: 'docchase_test' });
    expect(reason(() => check('postgresql:///docchase_test'))).toMatch(/has no host/);
    expect(reason(() => check('postgresql://postgres@localhost'))).toMatch(/not exactly docchase_test/);
  });
});

describe('test database guard: open connection', () => {
  const client = (database: string, address: string | null) => ({ query: async () => ({ rows: [{ database, address }] }) }) as never;
  it('accepts the local test database over TCP or a socket', async () => {
    await expect(assertConnectedToTestDatabase(client('docchase_test', '127.0.0.1'))).resolves.toBeUndefined();
    await expect(assertConnectedToTestDatabase(client('docchase_test', '::1'))).resolves.toBeUndefined();
    await expect(assertConnectedToTestDatabase(client('docchase_test', null))).resolves.toBeUndefined();
  });
  it('refuses another database or a non-loopback server before anything is dropped', async () => {
    await expect(assertConnectedToTestDatabase(client('neondb', '127.0.0.1'))).rejects.toThrow(/connected database is not docchase_test/);
    await expect(assertConnectedToTestDatabase(client('docchase_test', '10.0.0.5'))).rejects.toThrow(/not on a loopback address/);
  });
});
