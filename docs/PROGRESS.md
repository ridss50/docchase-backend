# Progress

Last updated: 21 December 2026. All seven phases are implemented and verified locally on Windows 11 with Node.js 24, PostgreSQL 17.10 and Mailpit.

## Product

Accounting firms request documents from clients, clients upload through secure links, and DocChase validates, reminds, tracks and reports. See [README.md](../README.md) to run it and [docs/architecture.md](architecture.md) for the design decisions.

## Project layout (changed 22 December 2026)

The code is split into two projects that run separately: `docchase-backend` (API, worker, migrations, uploaded files and its own `.env`) and `docchase-frontend` (Next.js, with `.env.local`). Shared rules and types stay in `packages/`. After the move all suites were run again and pass.

Later on 22 December 2026 the two projects became fully standalone, so each can be pushed as its own repository. Each has its own copy of `packages/`, its own pnpm workspace and lockfile, its own lint and TypeScript config, and its own README. The portable PostgreSQL and Mailpit (`.tools/`) and `scripts/services.mjs` and `scripts/setup.ps1` moved into `docchase-backend`, and `scripts/e2e.mjs` moved into `docchase-frontend`. A change to the shared code must be made in both copies.

## Status by phase

| Phase | Status | Contents |
|---|---|---|
| 1 Foundation | Done | Monorepo, raw SQL layer, 5 migrations, authentication, tenancy, design system, layout |
| 2 Core | Done | Clients, CSV import, team, templates, request builder, bulk requests, portal, uploads |
| 3 Documents | Done | Review queue, preview, approval and rejection, versions, folders, ZIP |
| 4 Automation | Done | Email templates, outbox, worker, recurring requests, reminders, history |
| 5 Management | Done | Dashboard, 10 reports with CSV, Excel and PDF, calendar, notifications, settings, activity |
| 6 Intelligence | Done | Duplicates, text extraction, period and type detection, local OCR |
| 7 Quality | Done | Seed data, tests, responsive and accessibility checks, documentation |

Database: 5 of 5 migrations applied. Up, full rollback and up again were tested.
API: every resource in the specification, 134 documented paths.
Frontend: every page uses the live API. There is no mock data.

## Test results (21 December 2026)

| Suite | Result |
|---|---|
| Unit, API and shared rules (`pnpm test`) | 27 passed |
| Component, web (`pnpm test`) | 11 passed |
| Integration, API and database (`pnpm test:integration`) | 55 passed |
| End to end in Chromium (`pnpm test:e2e`) | 11 passed: 9 desktop, 2 mobile |
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | Clean |

The mandatory acceptance workflow passes twice: through the API, and through the browser with real emails in Mailpit. The browser suite also checks 23 pages in light and dark mode for script errors and for serious accessibility problems with axe.

Checked by hand: text recognition on a scanned PNG and a scanned PDF, and data surviving a restart of PostgreSQL, the API and the worker.

## Differences from the specification

- **Library versions.** Some libraries are one major version behind the newest release, because those combinations are proven together: NestJS 11, TypeScript 5.9, pg-boss 10, TanStack Table 8, ESLint 9.
- **Folder layout.** DTOs are Zod schemas in `packages/validation`. Integration tests are in `docchase-backend/test`, and the seed script is `docchase-backend/src/scripts/seed.ts`. Smaller modules use fewer files than the suggested layout.
- **Extra tables.** `recurring_request_clients`, `bulk_request_jobs` and `bulk_request_items`.
- **Status colors.** Small text uses darker shades of the success, warning, error and information colors, because the specified ones do not reach readable contrast on tinted badges.

## Known limitations

- DOCX, XLSX and CSV files have no preview, only download.
- There is no malware scanning. The interface exists; the default implementation does nothing.
- Period and document type detection is a heuristic for English text, and OCR data is English only.
- PDF report exports support Latin characters. Others are replaced with `?`. CSV and Excel support everything.
- Swagger describes requests exactly, but responses only generically.
- Rate limits are kept in memory, so they reset when the API restarts.
- A crash between sending an email and saving the result can send that email twice.
- Automated browser tests cover Chromium only.
- No independent security, accounting or accessibility audit has been done.

## Possible next steps

Previews for Office files, a local malware scanner, two-factor sign-in, more OCR languages.
