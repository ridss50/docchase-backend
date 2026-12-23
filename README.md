# DocChase backend

The REST API and background worker for DocChase, a local multi-tenant app that lets accounting firms collect documents from clients. This repository also holds the database migrations, uploaded files, and the scripts that start a portable PostgreSQL and Mailpit. No Docker or Redis is needed. In development no email leaves the machine (it goes to Mailpit); in production documents are stored in Cloudflare R2 and emails are sent through Resend (see [docs/email.md](docs/email.md)).

The web app is a separate repository, `docchase-frontend`, and talks to this API at http://localhost:4000/api/v1.

## Requirements

Node.js 22.12 or newer and pnpm 10 or newer (`npm install --global pnpm`). For PostgreSQL 14+ and Mailpit, use your own installations or let the setup script download portable copies.

## First-time setup (Windows)

```powershell
pnpm install
pnpm setup:local -PortableTools
```

`-PortableTools` downloads PostgreSQL 17 and Mailpit into `.tools\` (about 350 MB). Nothing is installed system-wide, and deleting `.tools\` removes them **together with the portable database**. Leave out `-PortableTools` if PostgreSQL and Mailpit are already running on ports 5432 and 1025.

The script creates `.env` with a random `SESSION_SECRET`, installs packages, creates the databases, runs migrations and loads demo data. You can run it again safely.

To do the same by hand: copy `.env.example` to `.env` and set a random `SESSION_SECRET` of at least 32 characters. Then run `pnpm install`, `pnpm db:create`, `pnpm db:migrate` and `pnpm db:seed`. If your PostgreSQL password is not `postgres`, change `DATABASE_URL` and `TEST_DATABASE_URL` in `.env`.

## Running

```powershell
pnpm services     # PostgreSQL and Mailpit, once per session
pnpm dev          # API and worker with reload
```

Wait for `Ready on http://localhost:4000`. Ctrl+C stops it. `pnpm services:stop` stops PostgreSQL and Mailpit.

| What | Where |
|---|---|
| API | http://localhost:4000/api/v1 |
| Swagger | http://localhost:4000/api/docs |
| Mailpit inbox | http://localhost:8025 |
| PostgreSQL | localhost:5432, databases `docchase_dev` and `docchase_test` |

## Demo accounts

Development only. Every account uses the password `Demo-2026-local`.

| Firm | Owner | Admin | Accountant |
|---|---|---|---|
| Northstar Accounting | owner@northstar.example | admin@northstar.example | accountant@northstar.example |
| Harbor & Finch CPAs | owner@harborfinch.example | admin@harborfinch.example | accountant@harborfinch.example |

`accountant2@` and `accountant3@` also exist at both firms.

## Commands

| Command | Does |
|---|---|
| `pnpm dev` | API and worker with reload |
| `pnpm dev:api`, `pnpm dev:worker` | Only one of them |
| `pnpm build`, then `pnpm start` | Compiled API and worker without reload |
| `pnpm services`, `services:stop`, `services:status` | Portable PostgreSQL and Mailpit |
| `pnpm db:create` | Creates the databases if they are missing |
| `pnpm db:migrate`, `db:rollback`, `db:status` | Migrations. Rollback undoes one; add `--count all` for everything |
| `pnpm db:seed` | Loads demo data into an empty database |
| `pnpm db:reset` | **Deletes everything** in `DATABASE_URL`, migrates and seeds. Refuses any database not named `docchase_dev`, `docchase_test` or `docchase_e2e` |
| `pnpm jobs:simulate 2027-01-01` | Runs the scheduled jobs of all organizations as if it were that date |
| `pnpm storage:smoke` | Optional check of the real Cloudflare R2 bucket with harmless test objects |
| `pnpm automation:dry-run` | What scheduled automation would do now (reads only). `pnpm automation:run` runs it once (needs `AUTOMATION_ENABLED=true`). See [docs/automation.md](docs/automation.md) |
| `pnpm email:smoke` | Optional check of the email provider: `EMAIL_SMOKE_TO=you@example.com pnpm email:smoke --send`. See [docs/email.md](docs/email.md) |
| `pnpm storage:migrate` | Dry run of moving existing local documents to R2; add `--execute` to do it. See [docs/storage.md](docs/storage.md) |
| `pnpm storage:restructure` | Dry run of moving documents stored in an earlier layout to the accounting-period folders; add `--execute`. See [docs/storage.md](docs/storage.md) |
| `pnpm lint`, `typecheck`, `format` | Static checks and formatting |
| `pnpm test` | Unit tests |
| `pnpm test:integration` | API and database tests. Recreates `docchase_test` |

## Shared code

`packages/` holds the business rules (`@docchase/shared`), validation (`@docchase/validation`) and API types (`@docchase/types`). The frontend has its own copy. **When you change a file here, make the same change in `docchase-frontend/packages/`**, or the two will disagree about rules and types. Each project builds `packages/` when it starts, so restart after changing a file there.

## Testing scheduled work without waiting

With `ENABLE_DEV_TOOLS=true`, the Reminders and Recurring Requests pages show **Simulate a date** to owners and admins. It runs the real jobs for your organization as if it were the end of that day, and creates real records and emails in your local setup.

## Configuration

All settings are in `.env`, and `.env.example` explains each one. If you change `API_PORT`, also change `NEXT_PUBLIC_API_URL` in the frontend. Documents are stored locally in development (`STORAGE_PROVIDER=local`) and in a private Cloudflare R2 bucket in production (`STORAGE_PROVIDER=r2` with the `R2_*` variables); see [Document storage](docs/storage.md). The API and worker refuse to start when `SMTP_HOST` is not a loopback address, so mail can only reach Mailpit.

## Problems

| Message | Fix |
|---|---|
| PostgreSQL is not reachable | `pnpm services`, or start your PostgreSQL service |
| The database has no tables yet | `pnpm db:migrate` |
| Port 4000 is already used | Stop the process named in the message |
| Emails do not arrive | Locally, check that Mailpit is running. Emails are sent right after the action (`EMAIL_DELIVERY=immediate`); failed ones are retried up to 5 times, and Email Templates > History shows the reason |
| A bulk request stays at "waiting" | The worker is not running. `pnpm dev` starts it |

## Documentation

[Architecture](docs/architecture.md), [Database](docs/database.md), [Workflows and formulas](docs/workflows.md), [API](docs/api.md), [Document storage](docs/storage.md), [Email](docs/email.md), [Automation](docs/automation.md), [Progress and limitations](docs/PROGRESS.md)

This is a local application with synthetic data. It has had no independent security review and makes no claim of compliance certification or production readiness.
