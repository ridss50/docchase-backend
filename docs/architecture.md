# Architecture

DocChase is a modular monolith with three processes that share one PostgreSQL database.

```
Browser ──> docchase-frontend (3000)   Next.js pages and components only
   │
   └──────> docchase-backend (4000) ──┬──> PostgreSQL (data and pg-boss queues)
            API + worker              └──> docchase-backend/storage (private files)
                                       └──> Mailpit (1025)
```

The frontend and backend are separate projects that run in their own processes. The backend runs two processes, the API and the worker. The worker uses the same modules as the API without HTTP. It delivers email, processes bulk requests, analyzes documents, and runs the schedule every minute.

## Where things are

| Path | Contents |
|---|---|
| `docchase-frontend/src/features` | One folder per area of the product |
| `docchase-frontend/src/components` | Shared components. `ui/` is Shadcn |
| `docchase-backend/src/modules` | Business modules |
| `docchase-backend/src/database` | Pool, transactions, paging, shared SQL fragments |
| `docchase-backend/src/mail` | Outbox, delivery, SMTP |
| `docchase-backend/src/jobs` | pg-boss, scheduler, development simulator |
| `packages/shared` | Pure business rules: progress, status transitions, recurrence, reminder plans, timezones |
| `packages/validation` | Zod schemas. The API validates with them, forms reuse them, and Swagger is generated from them. These are the DTOs |
| `packages/types` | Response types used by the API and the web app |

A module contains a controller, a service and a repository. SQL lives in repositories, in `*.queries.ts` for large modules, and directly in the service for small ones. Compact modules (reviews, portal, email templates, dashboard, reports) keep their controller in `*.module.ts`. Controllers never contain SQL, and components never contain business rules.

## Decisions

**Transactions use AsyncLocalStorage.** `TransactionService.run()` checks out one connection, and every query inside it uses that connection without passing it around. Nested calls become savepoints. The connection is always released.

**One place changes status.** `RequestStateService` locks the request row, recalculates items and the request using the pure functions in `packages/shared`, and writes the result. Uploads and reviews that arrive at the same time are serialized.

**Email goes through an outbox.** The message row and its job are written in the same transaction as the business change. A unique key makes queueing idempotent. The worker locks the row, checks the request again and sends. If the process crashes after Mailpit accepts a message but before the commit, that one message can be sent twice.

**Secure links are created when an email is sent.** Only a SHA-256 hash is stored. The outbox, email history and logs never contain a working link.

**Recurring requests rely on a constraint.** `recurrence_runs` is unique per schedule, client and period, and that row is claimed before a request is created. Duplicate jobs, restarts and parallel workers cannot create a second request.

## Security model

- Sessions are random tokens in HTTP-only cookies, stored as hashes in PostgreSQL. Passwords use Argon2id.
- One global guard protects every route by default. It checks the origin, the session, the CSRF token, the membership and the permissions, in that order.
- Records of other organizations, and clients not assigned to an accountant, answer 404. Foreign keys that include `organization_id` block cross-tenant links in the database as well.
- Portal links are exchanged for a session limited to one request and one contact, and the token is removed from the address bar. Portal responses are built from an explicit list of fields.
- Files are identified by content, stored under generated names outside the web root, and served with `nosniff`, a sandboxing CSP and safe names. Only PDF, PNG and JPG are shown inline.
- **Format checks are not malware scanning.** `MalwareScanner` in `storage/file-inspector.ts` is the place to connect a local scanner; the default does nothing.
