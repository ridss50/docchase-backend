/** Turns the usual local setup mistakes into something actionable. */
export const explainStartupError = (error: unknown): void => {
  const e = error as { code?: string; message?: string; errors?: { code?: string }[] };
  const code = e.code ?? e.errors?.[0]?.code;
  const hints: Record<string, string> = {
    ECONNREFUSED: 'PostgreSQL is not reachable. Run "pnpm services" or start your PostgreSQL service.', '3D000': 'The database does not exist. Run "pnpm db:create" and "pnpm db:migrate".', '42P01': 'The database has no tables yet. Run "pnpm db:migrate".',
    '28P01': 'PostgreSQL rejected the password. Check DATABASE_URL in .env.', EADDRINUSE: 'The port is already in use. Stop the other process or change API_PORT in .env.',
  };
  console.error(`\nDocChase could not start: ${(code && hints[code]) ?? e.message ?? String(error)}\n`);
  process.exit(1);
};
