# Document storage

DocChase keeps document **metadata** in PostgreSQL and document **content** in file storage. Two storage providers exist, chosen with `STORAGE_PROVIDER`:

| Provider | Where files live | Use for |
|---|---|---|
| `local` | `STORAGE_DIR/uploads` on the server's disk | Development, tests, or a server whose disk survives restarts |
| `r2` | A private Cloudflare R2 bucket, through its S3-compatible API | Production, including hosts with an ephemeral disk such as Render |

When `STORAGE_PROVIDER` is not set, development and test use `local`. **Production refuses to start without it**, so documents can never fall back to a disk that is wiped on redeploy.

## How a file moves

1. **Upload.** multer streams the upload to `STORAGE_DIR/temporary/<random>.upload` on the local disk, whatever the provider. The 25 MB limit (`MAX_UPLOAD_MB`) applies here.
2. **Quarantine and inspection.** While it is still in the temporary folder, the file is checked: size, extension, real content (magic bytes), image and PDF integrity. Nothing reaches permanent storage before it passes.
3. **Permanent storage.** The file is streamed to a new, server-generated key, with its SHA-256 and MIME type.
4. **Database.** The version row is written in a transaction. If that fails (for example, a duplicate file), the new object is deleted again.
5. **Cleanup.** The temporary file is deleted whether the upload succeeded or failed. A sweep in the API (hourly) and in the worker (every 15 minutes) also deletes anything older than 24 hours left behind by a crash.

Downloads, previews, ZIP exports, example attachments, logos, email logos and the analysis worker all read through the same storage service. Files always pass through the API, after authentication and tenant checks. The bucket stays private, and no object URL or signed URL is ever sent to a browser.

## Object keys

Keys contain only server-generated ids, never names, emails or filenames:

```
organizations/{organizationId}/clients/{clientId}/documents/{objectId}   one document version
organizations/{organizationId}/examples/{objectId}                       example attachment
organizations/{organizationId}/branding/{objectId}                       organization logo
{organizationId}/{year}/{objectId}                                       legacy local key (before R2 support), read-only
diagnostics/smoke-test/{runId}/{objectId}                                 objects of the R2 smoke test
```

- Every version of a document is its own object, so replacing a document never overwrites or deletes the earlier version. `document_versions.storage_key` is unique.
- The original filename, MIME type, size and SHA-256 are kept in `document_versions`. No schema change was needed.
- Every key is checked against these patterns before any storage operation. A key containing `..`, a foreign shape, or another organization's id is refused.
- Example attachment keys travel through the browser in checklist data. The API accepts one only when it is an example of the caller's own organization. This means a document or logo key cannot be attached as an example and shown to clients.
- ZIP files and reports are generated on demand and streamed, so they are never stored.

## Configuration

| Variable | Required | Notes |
|---|---|---|
| `STORAGE_PROVIDER` | In production | `local` or `r2` |
| `STORAGE_DIR` | No | Default `./storage`. Holds temporary uploads always, and documents when `local` |
| `R2_ACCOUNT_ID` | When `r2` | Cloudflare account id |
| `R2_ACCESS_KEY_ID` | When `r2` | From an R2 API token |
| `R2_SECRET_ACCESS_KEY` | When `r2` | From the same token. Never commit it |
| `R2_BUCKET_NAME` | When `r2` | For example `docchase-documents` |
| `R2_ENDPOINT` | No | Defaults to `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. The dashboard form with `/<bucket>` at the end is accepted too |
| `R2_REGION` | No | Default `auto` |

Give the R2 API token **Object Read & Write** permission on this one bucket only. If anything is missing or malformed, startup fails with a message that names the variable and never repeats its value.

At startup, the API checks R2 in the background and logs `Cloudflare R2 storage ready (bucket …)` or the reason it is not reachable (for example `AccessDenied HTTP 403`).

## Failures and limits

- Each R2 call is retried up to 3 times, with backoff, on network errors, timeouts, HTTP 5xx, 408 and 429. Missing objects and rejected credentials are not retried. Connections time out after 10 seconds, and an idle transfer after 60 seconds.
- A missing object answers **404** `Stored file not found`. Storage that cannot be reached answers **503** `STORAGE_UNAVAILABLE`, so the frontend knows to try again.
- ZIP downloads add one file at a time, so memory use and open connections do not grow with the number of files. Files missing from storage are left out and listed in `MISSING FILES.txt` inside the ZIP.
- A replaced logo is deleted only after the new one is stored and saved. If deleting an unused object fails, the failure is logged and the object is left behind. That wastes space but never breaks a record.

## Commands

| Command | Does |
|---|---|
| `pnpm storage:smoke` | Optional check against the real R2 bucket. Writes two small objects under `diagnostics/smoke-test/<run id>/`, reads them back, verifies SHA-256, checks missing-object handling and deletes them. Touches nothing else and no database |
| `pnpm storage:migrate` | Dry run of copying existing local files to R2. Changes nothing |
| `pnpm storage:migrate --execute` | Copies, verifies and updates the database |

Both need the `R2_*` variables, whatever `STORAGE_PROVIDER` says.

## Moving existing local documents to R2

Run this on the machine that **has the local files**, with `DATABASE_URL` pointing at the database that refers to them. Files already lost from an ephemeral disk cannot be recovered by this or any tool; the dry run lists them as `missing-local`.

1. Back up the database (for Neon, create a branch or a restore point).
2. Dry run: `pnpm storage:migrate`. Check the summary:
   - `would-migrate`: ready to copy
   - `missing-local`: no file on this machine; left untouched
   - `mismatch`: the local file differs from its database record; left untouched
   - `already-in-r2` / `missing-in-r2`: already uses an R2 key; shows whether the object exists
3. Optionally try a few first: `pnpm storage:migrate --execute --limit 5`, or one firm: `--organization <id>`.
4. Run it: `pnpm storage:migrate --execute`. For each object it uploads, **downloads it back and compares size and SHA-256**, and only then updates every reference in one transaction.
5. Run it again until it reports no `failed`. Reruns are safe: finished objects are skipped, and an interrupted one is completed without uploading it again.

Use `--storage-dir <path>` if the files are not in `STORAGE_DIR`. Local files are never deleted; remove them yourself once you are satisfied. Run it at a quiet time: a checklist saved during the run could write an old example key back, and a rerun fixes that.
