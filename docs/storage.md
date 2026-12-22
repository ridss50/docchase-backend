# Document storage

DocChase keeps document **metadata** in PostgreSQL and document **content** in file storage. Two storage providers exist, chosen with `STORAGE_PROVIDER`:

| Provider | Where files live | Use for |
|---|---|---|
| `local` | `STORAGE_DIR/uploads` on the server's disk | Development, tests, or a server whose disk survives restarts |
| `r2` | A private Cloudflare R2 bucket, through its S3-compatible API | Production, including hosts with an ephemeral disk such as Render |

When `STORAGE_PROVIDER` is not set, development and test use `local`. **Production refuses to start without it**, so documents can never fall back to a disk that is wiped on redeploy. Both providers use the same object keys.

## Directory structure

```
organizations/{organizationId}/
  clients/{clientId}/{YYYY}/{MM}/{categorySlug}/{documentId}/v{n}.{ext}   document versions
  examples/{objectId}                                                    example attachments on checklist items
  branding/{objectId}                                                    organization logo
  quarantine/{objectId}.{ext}                                            reserved, see below
  exports/{exportId}/{fileName}                                          reserved, see below
```

Examples:

```
organizations/6b42…a364/clients/9b35…2932/2026/12/bank-statements/3bbf…56a1/v1.pdf
organizations/6b42…a364/clients/9b35…2932/2026/12/bank-statements/3bbf…56a1/v2.pdf
organizations/6b42…a364/clients/9b35…2932/2026/12/bank-statements/3bbf…56a1/v3.csv
organizations/6b42…a364/clients/9b35…2932/2026/10/gst-returns/f12e…f10/v1.pdf
organizations/6b42…a364/clients/19e2…ff56/2027/01/other-documents/4438…5f55/v1.png
organizations/6b42…a364/branding/48ad…7ab3
```

- Keys contain only ids from database records, validated dates, slugs and fixed words. They never contain client names, emails or original filenames, and never the bucket name.
- Every key is built in `src/storage/storage-keys.ts` and checked against its pattern before any storage operation. A key from a browser is never used to find a file: downloads look up the key stored on the version record, after the tenant and permission checks.
- R2 has no real folders, so nothing creates empty "folder" objects. Retrieval reads one key directly and never lists the bucket.
- `quarantine/` and `exports/` have key builders but no writer today: uploads are quarantined on the local temporary disk until they pass inspection, and ZIP files and reports are streamed to the browser, not stored.

## Accounting period: `{YYYY}/{MM}`

1. **The document's accounting period.** The year and month in which the period **starts**, zero-padded (`2026/03`). It's the same month the document is filed under in the folder view and in ZIP downloads, so storage and the app agree.
   - A document uploaded against a checklist item takes the item's expected period, or the request's period.
   - A document added directly to a client folder takes the period entered with it.
   - A December 2026 statement uploaded in January 2027 goes to `2026/12`.
2. **Quarterly, annual and custom periods** are filed under their first month: October to December 2026 goes to `2026/10`, April 2025 to March 2026 goes to `2025/04`.
3. **No period** (a standalone upload without one): the month of the upload in the organization's timezone (Settings, `organization_settings.timezone`), or UTC if that timezone is unknown. The server's own timezone is never used.

## Category: `{categorySlug}`

The slug comes from the document's category in the database. No list is built into the code, so custom categories work the same as the defaults.

- Lowercase ASCII letters, digits and single hyphens, at most 60 characters. Accents are dropped, `&` becomes `and`, anything else becomes a hyphen. `Bank Statements` gives `bank-statements`, `Café & Co. / Receipts!!` gives `cafe-and-co-receipts`. Dots and slashes cannot survive, so a slug can never be `..` or contain a path.
- A document without a category goes to `other-documents`. So does one whose category id is not of its own organization (the database then refuses the record anyway).
- A name with no usable letters (for example only Chinese characters) gives `category-{first 8 characters of the category id}`.
- If two categories give the same slug (`GST Returns` and `GST-Returns`), the older category keeps `gst-returns` and the other gets `gst-returns-{first 8 characters of its id}`, so their folders never merge.

## Versions: `{documentId}/v{n}.{ext}`

- Each document has its own directory, named by its id. The id is created on the server before the record, because the key contains it.
- The version number is the one the database records: it is decided in the same transaction, under the request's row lock. The file is uploaded inside that transaction, so two concurrent replacements become `v2` and `v3`, never two `v2`.
- Before uploading, the API checks that no record uses the key. A stray object left by an earlier failed attempt is removed first. If the record cannot be saved after the upload, the new object is deleted again.
- The extension comes from the validated file type, so versions may differ (`v1.pdf`, `v2.csv`). The original filename stays in `document_versions.original_filename` and is used for downloads.
- **All versions of a document share one directory.** When its current version is already in this layout, the new version goes next to it. Renaming a category or changing a request's period therefore never splits a document. Otherwise (the first version, or a document whose earlier versions use an old layout), the directory comes from the document's own stored period and category, not the request's current ones.
- Older versions stay downloadable with `?version=<id>`.

## Documents stored before this layout

The key stored on each version record is the source of truth. Keys are never rebuilt from current names or periods to find a file, so documents stored under earlier layouts keep working (preview, download, version history, ZIP) with no change:

| Earlier layout | Example |
|---|---|
| First R2 layout | `organizations/{org}/clients/{client}/documents/{objectId}` |
| Local layout before R2 | `{org}/{YYYY}/{objectId}` |

A new version of such a document is stored in the new layout, and the earlier versions stay where they are. Nothing moves or gets deleted automatically.

## Configuration

| Variable | Required | Notes |
|---|---|---|
| `STORAGE_PROVIDER` | In production | `local` or `r2` |
| `STORAGE_DIR` | No | Default `./storage`. Holds temporary uploads always, and documents when `local` |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | When `r2` | Give the API token **Object Read & Write** on this bucket only. Never commit the values |
| `R2_ENDPOINT` | No | Defaults to `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`; the dashboard form ending in `/<bucket>` is accepted |
| `R2_REGION` | No | Default `auto` |

This layout needs no new variables. If anything is missing or malformed, startup fails with a message that names the variable and never repeats its value.

## How a file moves

1. multer streams the upload to `STORAGE_DIR/temporary/<random>.upload` on the local disk (25 MB limit, `MAX_UPLOAD_MB`).
2. The file is inspected there: size, extension, real content, image and PDF integrity. Nothing unchecked reaches permanent storage.
3. In one transaction: the request is locked, the document and version are settled, the file is streamed to its key with its SHA-256, and the records are written.
4. The temporary file is deleted in every case. A sweep in the API (hourly) and the worker (every 15 minutes) deletes anything older than 24 hours left by a crash.

Uploading inside the transaction keeps it open for the duration of the upload, usually well under a second, and it only blocks other uploads to the **same request**.

## Failures and limits

- Each R2 call is retried up to 3 times on network errors, timeouts, HTTP 5xx, 408 and 429. Missing objects and rejected credentials are not retried.
- A missing object answers **404** `Stored file not found`. Unreachable storage answers **503** `STORAGE_UNAVAILABLE`.
- ZIP downloads add one file at a time. Missing files are listed in `MISSING FILES.txt` inside the ZIP.
- If deleting an unused object fails, that is logged and the object stays. That wastes space but never breaks a record.

## Commands

| Command | Does |
|---|---|
| `pnpm storage:smoke` | Optional check of the real R2 bucket with two harmless objects under `diagnostics/smoke-test/<run id>/` |
| `pnpm storage:migrate` | Dry run of copying files from **local** storage to R2 (add `--execute`) |
| `pnpm storage:restructure` | Dry run of moving documents stored in an earlier layout **inside** the configured storage to the accounting-period layout (add `--execute`) |

None of these runs automatically, and nothing runs on deploy.

## Optional: restructuring existing R2 documents

Documents uploaded before this layout keep working where they are. Run this only if you want them in the new folders too. It never deletes anything.

1. **Back up the database.** For Neon, create a branch from the production branch.
2. **Dry run**, with the production `DATABASE_URL` and `R2_*` values in your shell and `STORAGE_PROVIDER=r2`:
   ```
   pnpm storage:restructure
   pnpm storage:restructure --organization <id>     one firm first
   ```
   Outcomes:
   - `would-move`: ready to move
   - `collision`: a different object or another record already uses the target key; left alone
   - `missing-source`: the object is not in the bucket; left alone
3. **Execute.** Changing a database that is not on your machine needs its host name as a second confirmation:
   ```
   pnpm storage:restructure --execute --confirm-database <database host> [--organization <id>] [--limit <n>]
   ```
   For each document it copies every version inside R2 (a server-side copy, so no file passes through the server), downloads each copy back to check size and SHA-256 against the database, and only then switches all the document's versions to the new keys in one transaction. That switch only happens if nobody changed them meanwhile; otherwise it reports `changed`.
4. **Repeat until clean.** Reruns are safe: verified copies are reused, finished documents are skipped, and `failed` or `changed` documents are retried.
5. Every run writes a report to `storage-reports/restructure-<time>.jsonl` (git ignores it). Keep it.

### Rollback

The originals are never deleted, so rolling back only changes the database:

```
pnpm storage:restructure --rollback storage-reports/restructure-<time>.jsonl                              dry run
pnpm storage:restructure --rollback storage-reports/restructure-<time>.jsonl --execute --confirm-database <host>
```

Each version reported as `moved` goes back to its original key, unless its key changed again since then (`skipped`). Restoring the Neon branch also works. The copies made under the new keys stay in R2 until you delete them yourself.

## Optional: moving local documents to R2

`pnpm storage:migrate` copies files that are still in local storage (the layout before R2) to R2. Documents go straight into the accounting-period layout, and examples and logos into `examples/` and `branding/`. Run it on the machine that has the files, with `DATABASE_URL` pointing at the database that refers to them. It is a dry run unless you add `--execute`.

For each file it uploads, downloads the copy back, compares size and SHA-256, and only then updates the database. Local files are never deleted, and reruns are safe. Files already lost from an ephemeral disk show as `missing-local` and cannot be recovered. Options: `--organization <id>`, `--limit <n>`, `--storage-dir <path>`.

## Deployment checklist

1. No database migration and no new environment variables are needed.
2. Deploy, then check the log for `Cloudflare R2 storage ready (bucket …)`.
3. Open a document uploaded **before** the deploy: preview, download, an older version and a ZIP should all work.
4. Upload a new document against a request with a period. In the Cloudflare dashboard, it should appear under `organizations/<org>/clients/<client>/<YYYY>/<MM>/<category>/<document id>/v1.<ext>`.
5. Replace it: `v2` should appear in the same folder, and both versions should download.
6. Upload a document directly to a client folder without a period: it should land under the current month in the organization's timezone, in `other-documents` if it has no category.
7. Upload a portal file and a logo, then redeploy: everything should still open.
