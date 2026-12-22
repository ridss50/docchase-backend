# API

Base URL `http://localhost:4000/api/v1`. The complete reference is Swagger at http://localhost:4000/api/docs. Request bodies and query parameters there come from the same schemas that validate them. Paged lists and errors have generic response schemas; the exact response types are in `packages/types/src/index.ts`.

## Authentication

1. `POST /auth/login` sets the `docchase_session` cookie.
2. `GET /auth/me` returns `csrfToken`, the organization and the permissions.
3. Send `X-CSRF-Token` with every POST, PUT, PATCH and DELETE.

The portal works the same way with `POST /portal/exchange` and `GET /portal/request`. Its session cannot call any other endpoint.

## Conventions

- Lists accept `page`, `pageSize` (up to 200), `search`, `sort` and `order`, and return `{ data, meta: { page, pageSize, total, totalPages } }`.
- Filters with several values are separated by commas: `status=sent,viewed`.
- Dates are `YYYY-MM-DD`. Timestamps are ISO 8601 in UTC.
- Errors look like this:

```json
{ "error": { "code": "POSSIBLE_DUPLICATE", "message": "...", "details": [{ "path": "email", "message": "..." }], "requestId": "..." } }
```

| Status | Meaning |
|---|---|
| 400 | Validation failed |
| 401 | Not signed in, or the portal session ended |
| 403 | Missing permission, CSRF token or known origin |
| 404 | Does not exist, or belongs to someone else |
| 409 | Conflicts with the current state, such as a duplicate or a closed request |
| 410 | Portal link expired, revoked or cancelled |
| 413, 415 | File too large, or not an accepted format |
| 422 | Breaks a business rule |
| 429 | Too many attempts (sign-in and portal links) |
| 503 | `STORAGE_UNAVAILABLE`: document storage could not be reached after retries. Safe to retry later |

Email endpoints (history, retry, webhooks, limits) are described in [email.md](email.md).

## Resources

`/auth` `/users/me` `/organizations` `/team` `/settings` `/clients` (with `/contacts` and `/notes`) `/requests` `/request-templates` `/uploads` `/documents` `/reviews` `/recurring-requests` `/reminders` `/email-templates` `/email-logs` `/dashboard` `/calendar` `/search` `/reports` `/notifications` `/activity-logs` `/portal` and, in development, `/dev/simulate`
