# Scheduled automation

DocChase runs two kinds of scheduled work:

- **Recurring document requests:** for example, "on the 1st of every month, ask for last month's bookkeeping documents, due on the 7th".
- **Automatic reminders:** emails before and after a request's due date, for the documents still missing, plus an escalation notice to the accountant.

Both reuse the normal request workflow, the client portal, the email templates and the Resend delivery pipeline (see [email.md](email.md)). Nothing here is a second way of sending email.

## Architecture

Render's free web service sleeps when idle, and the plan has no background worker. So automation does **not** depend on timers inside the API, or on an always-on process. An external scheduler calls one authenticated endpoint at a regular interval:

```
external scheduler ──POST /api/v1/internal/automation/run──▶ API ──▶ AutomationService.run()
   (hourly, at :07)    Authorization: Bearer <secret>                 1. recurring requests
                                                                      2. reminders
                                                                      3. email retries
                                                                      4. webhook catch-up
                                                                      5. housekeeping
```

- **Missed calls are harmless.** Every call checks what is due right now. If the service was asleep or a call was skipped, the next call picks up from there, following the catch-up rules below.
- **The worker uses the same runner.** Where a worker runs (`node dist/worker.js`, for example locally with `pnpm dev`), its one-minute tick calls the same `AutomationService.run()`, with the same switches, lease and limits.
- **Scripts.** `pnpm automation:dry-run` and `pnpm automation:run` call it from the command line.
- **No new infrastructure.** No Redis or paid worker. PostgreSQL row locks and a lease row do the coordination.

### Switches

Automatic sending needs **all** of these:

| Switch | Where | Default |
|---|---|---|
| `AUTOMATION_ENABLED=true` | Server environment | `false` |
| `AUTOMATION_SCHEDULER_SECRET` set, and a scheduler calling the endpoint | Server environment, plus your scheduler | Not set (the endpoint answers 404) |
| `automationEnabled` | Organization settings (Settings → automation; `PATCH /settings`) | **Off for organizations that existed before this release**, on for new ones |
| Request not paused, reminders allowed (`maxReminders > 0`) | Per request | Not paused |

Without them, everything else keeps working: immediate emails (new requests, password resets, invitations…), manual reminders, "Email new link", staff retries and webhooks.

## Execution lifecycle

1. **Authenticate.** The secret must arrive as `Authorization: Bearer <secret>`, compared in constant time. It is never read from the query string. No secret configured → `404`. Wrong secret → `401`. `AUTOMATION_ENABLED` false → `503 AUTOMATION_DISABLED` (a dry run is still allowed). The endpoint is also rate limited to 12 calls per minute.
2. **Take the lease.** A row in `automation_leases` makes runs mutually exclusive. It works through Neon's connection pooler, where session advisory locks are not reliable. If another run holds a live lease, the call returns `status: "skipped"` straight away. A run that crashed simply lets its lease expire (after twice the time limit plus a minute), and the next run takes over and marks the crashed run as failed.
3. **Record the run** in `automation_runs` (counts only, no client data).
4. **Recurring requests.** Up to `AUTOMATION_BATCH_SIZE` due schedules, oldest first, each in its own transaction (`SELECT … FOR UPDATE SKIP LOCKED`).
5. **Reminders.** Up to `AUTOMATION_BATCH_SIZE` due reminders, newest first, each in its own short transaction with the row locked. Eligibility is checked again inside that transaction, immediately before the email is queued.
6. **Email retries.** Due retries, and attempts abandoned by a crash, through the normal delivery code.
7. **Webhook catch-up** (events that arrived before their email was recorded) and **housekeeping** (deadline notifications, expired tokens, old temporary files).
8. **Finish.** Write the summary, release the lease and return the summary.

**Time limit.** `AUTOMATION_MAX_RUNTIME_MS` (default 25 s) caps a run. When it is reached, no new item is started, `timeLimitReached` is true, and the rest waits for the next call.

**Failure isolation.** Each schedule, reminder and step fails on its own. One organization's error never stops another's. A step that throws is listed in `failedSteps`; details go to the log only.

**Emails.** Emails are queued inside each item's transaction and sent right after it commits (`EMAIL_DELIVERY=immediate`), with no transaction open during the Resend call.

### Response

```json
{
  "runId": "9f1c…", "status": "succeeded", "trigger": "scheduler",
  "startedAt": "2027-01-01T03:45:00.120Z", "finishedAt": "2027-01-01T03:45:04.880Z", "durationMs": 4760, "timeLimitReached": false,
  "recurring": { "due": 3, "created": 12, "failed": 0, "missed": 0, "deferred": 0, "errors": 0, "notReached": 0 },
  "reminders": { "due": 18, "queued": 9, "escalated": 1, "skipped": 8, "deferred": 0, "failed": 0, "notReached": 0,
                 "reasons": { "Nothing is missing": 5, "Replaced by a more recent reminder": 3 } },
  "emails": { "retried": 2 }, "webhookEventsApplied": 0, "housekeeping": { "deadlines": 4, "temporaryFiles": 0 }, "failedSteps": []
}
```

Possible `status` values:

| Status | Meaning |
|---|---|
| `succeeded` | Everything ran without errors |
| `partial` | Some items or one step failed |
| `failed` | Three or more steps failed |
| `skipped` | Another run was in progress |
| `dry_run` | Nothing was changed |

The response never contains names, email addresses, links or secrets.

## Recurring requests

A schedule has:
- a frequency (`weekly`, `monthly`, `quarterly`, `half_yearly` or `annually`) and a generation day (day of month, or weekday for weekly);
- a period rule (`previous`, `current` or `next` period);
- a due rule (a day of month, or N days after generation);
- a start date and an optional end date;
- a timezone, a template, clients, an assignee and reminder offsets;
- a status: `active`, `paused` or `stopped`.

`next_run_on` stores the next generation date.

**When an occurrence is due.** An occurrence is due once its date has arrived in the schedule's timezone **and** the organization's send hour (`reminderHour`, 9:00 by default) has passed locally. For example, a monthly schedule on the 1st, for the previous month, due on the 7th, generates the December 2026 request on 1 January 2027 at 9:00 local time, due 7 January 2027.

**Generating.**
- One request per active client, through the normal request workflow (template checklist, portal link, email).
- `recurrence_runs` has a unique `(schedule, client, period)` key, so retries and concurrent runs never create a second request for the same period.
- Archived clients are skipped.
- An archived template fails the run visibly (status `failed`, with a notification) instead of sending an outdated checklist.

**Dates.** Months roll over years, and a generation or due day of 29, 30 or 31 is clamped to the month's end without drifting: 31 Jan → 28 Feb → 31 Mar, and 29 Feb in leap years.

### Catch-up policy (after downtime)

- Only the **most recent** due occurrence is generated, and only if it fell due at most **7 days** ago.
- Every other occurrence that fell due while nothing ran is recorded as **`missed`** in the schedule's runs, with the reason. Staff get one notification ("N periods not generated"). Missed periods are never generated or emailed automatically.
- Staff can still create a missed period deliberately with "Retry" (`POST /recurring-requests/:id/runs/:runId/retry`).
- Paused schedules are never run. Resuming continues from the next future date; runs that fell inside the pause are not generated.

## Reminders

Reminders are planned when a request is sent, and re-planned when its deadline or reminder settings change. They are stored in `scheduled_reminders` at the organization's `reminderHour` in its timezone. The client offsets come from the request (copied from the template, schedule or organization defaults), for example `[-7, -3, -1, 0, 1, 3, 7]` in days relative to the due date. With `excludeWeekends`, they move off weekends.

- **Repeated overdue reminders.** With `overdueRepeatDays` set, reminders are added every N days after the last offset, up to 120 days overdue and never beyond `maxReminders`.
- **Escalation.** An accountant notice is sent at `escalationOffset` days overdue. It is in-app, not email.

### Eligibility

Checked in this order, inside the locked transaction right before queuing. A skipped reminder is recorded with its reason.

| Skipped when | Reason recorded |
|---|---|
| The request is completed, cancelled or draft | `Request is …` |
| The request is archived | `Request is archived` |
| The client is archived | `Client is archived` |
| Reminders are paused on the request | `Reminders are paused` |
| A more recent reminder of the same request is also due (downtime) | `Replaced by a more recent reminder` |
| It is more than **36 hours** late | `Missed: automation was not running when it was due` |
| No required document is missing or rejected: everything is uploaded and waiting for review | `Nothing is missing` |
| `maxReminders` client reminders were already sent or queued | `Reminder limit reached` |
| No contact with portal access | `No contact with portal access` |
| The recipient address bounced or complained earlier (checked at delivery) | `Not sent: this address bounced or reported…` |

Two more conditions make a reminder wait rather than be skipped:
- **Automation is off** for the organization: its reminders wait, and once they are more than 36 hours late they become missed.
- **Quiet hours** (`quietHoursStart`–`quietHoursEnd`, local, possibly across midnight): the reminder waits until the window ends.

**Content.** A reminder lists only the documents that still need client action (missing, or rejected by a reviewer), using the organization's `upcoming_deadline` or `overdue_reminder` template, branding and a fresh secure portal link. Rejected documents also produce their own rejection or resubmission email at review time.

## Timezones

| Question | Answer |
|---|---|
| Which timezone? | The schedule's own timezone for recurring requests, then the organization's (`organization_settings.timezone`), then UTC. Reminders use the organization's |
| What is stored? | Absolute moments (`scheduled_for`, `processed_at`, run times) in UTC. Accounting periods, due dates and `next_run_on` are calendar dates (`YYYY-MM-DD`) and never shift |
| Valid names | Any IANA name the runtime and PostgreSQL know. `Asia/Calcutta` and `Asia/Kolkata` are both accepted and behave identically. No UTC offsets are hard-coded, and the server's own timezone is never used |
| Daylight saving | Local hours convert to UTC per day. A local hour that does not exist (clocks jump forward) becomes the first valid time after the gap: 02:00 on a spring-forward day in New York is sent at 03:00. A local hour that happens twice (clocks go back) uses the earlier one. With the default 9:00 send hour, neither case occurs |
| Changing a timezone | Recurring periods are unique per schedule and client, so a change can never generate a period twice. Reminders that are already planned keep their moment; they are re-planned the next time the request's deadline or reminder settings change |

## Email delivery guarantees

- **No transaction during sending.** Delivery claims an outbox message with a short lease (status `processing`, `locked_until`), prepares links and content in a short transaction, calls Resend with no transaction open, and records the result in another short transaction.
- **Retries.** Temporary failures (network errors, timeouts, HTTP 5xx, 429) are retried up to 5 attempts, with exponential backoff (30 s, 1, 2, 4 min) or longer if Resend asks. Permanent failures are not retried.
- **Crashes.** If the process dies mid-send, the lease expires and the next run sends again with the **same idempotency key and the same link**, so Resend does not deliver twice.
  - **Remaining limit:** Resend keeps idempotency keys for 24 hours. A message abandoned for longer than that and then retried could, in theory, be delivered twice if the first attempt had actually gone through.
- **Uncertain responses.** A timeout counts as temporary and is retried with the same key.
- **No historical sends.** Messages older than 48 hours are never sent. Migration `0006` skipped the backlog that existed before email delivery, and migration `0007` leaves existing organizations' automation off.
- **Scheduler and immediate delivery don't race.** The scheduler leaves never-attempted messages younger than 2 minutes to the immediate delivery that created them.

## Database changes (migration `0007_automation_scheduling`)

| Change | Purpose |
|---|---|
| `organization_settings.automation_enabled` (false for existing rows, true for new organizations) | Per-organization switch |
| `organization_settings.quiet_hours_start` / `quiet_hours_end` (both or neither) | Quiet hours |
| `organization_settings.overdue_repeat_days` | Repeated overdue reminders |
| `notification_outbox.status` gains `processing`; new `locked_until` | Delivery leases |
| `recurrence_runs.status` gains `missed` | Catch-up policy |
| New `automation_runs` table | One row per run, kept 90 days |
| New `automation_leases` table | Mutual exclusion |
| Indexes: abandoned deliveries, reminder → outbox lookup, history by organization | Bounded queries |

The migration is additive: no rows are deleted, and nothing is enabled for existing organizations.

**Render applies migrations automatically.** The start command `pnpm run db:migrate && node dist/main.js` applies this migration on the next deploy. Back up the database first (create a Neon branch).

**Rollback.**
1. Set `AUTOMATION_ENABLED=false` and stop the scheduler. That alone stops all scheduled sending.
2. To undo the schema, run `pnpm db:rollback` against the database.
3. Effects of the down migration:
   - The automation settings, run history and leases are lost.
   - `missed` runs become `skipped`.
   - Emails mid-delivery return to `pending`.
4. The previous application version keeps working on the rolled-back schema.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `AUTOMATION_ENABLED` | `false` | Master switch for scheduled automation (endpoint and worker) |
| `AUTOMATION_SCHEDULER_SECRET` | — | 32+ random characters. The endpoint is closed (404) without it. `CRON_SECRET` is the old name and is still accepted |
| `AUTOMATION_BATCH_SIZE` | `25` (1–200) | Schedules and reminders per run, each |
| `AUTOMATION_CONCURRENCY` | `1` (1–4) | Items processed in parallel. Keep 1 on Render Free |
| `AUTOMATION_MAX_RUNTIME_MS` | `25000` (5000–120000) | Time limit per run. Keep it below your scheduler's request timeout |

They work alongside the existing email variables (`EMAIL_PROVIDER`, `EMAIL_DELIVERY=immediate`, `RESEND_*`).

## External scheduler

Any service that can send an HTTPS POST with a header on a schedule works: the included GitHub Actions workflow (below), cron-job.org, EasyCron, Render Cron Jobs (paid), or a server's crontab.

- **Hourly** is the default of the included workflow (minute 7, so a run follows the 9:00 send hour by a few minutes). Every 15 minutes gives more punctual reminders and more throughput; more often than every 5 minutes is pointless.
- **Request:**
  ```
  POST https://docchase-backend.onrender.com/api/v1/internal/automation/run
  Authorization: Bearer <AUTOMATION_SCHEDULER_SECRET>
  Content-Type: application/json

  {}
  ```
  Send `{"dryRun": true}` to preview.
- **Timeout:** set the scheduler's request timeout to at least 60 seconds. The first call after the service slept includes Render's cold start (often 30–60 s).
- **Retries:** if the scheduler retries a failed call, that is safe.
- Never put the secret in the URL, and keep it out of logs and screenshots.

The repository includes a ready-made GitHub Actions scheduler; see the next section.

## GitHub Actions scheduler

`.github/workflows/automation-scheduler.yml` ("DocChase Automation Scheduler") calls the scheduler endpoint from GitHub. It needs no checkout, no dependencies and no GitHub API permissions: it is just `curl` and a short Node script on `ubuntu-latest`.

### Configuration

Under GitHub → the repository → **Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
|---|---|---|
| Secret | `AUTOMATION_SCHEDULER_SECRET` | Exactly the same value as `AUTOMATION_SCHEDULER_SECRET` on Render |
| Variable | `AUTOMATION_SCHEDULE_ENABLED` | `false` (or not set) to keep scheduled runs off; `true` to turn them on |

The backend URL is set in the workflow (`API_BASE_URL: https://docchase-backend.onrender.com`). Change it there if the service moves.

### Behavior

- **Triggers:**
  - **Schedule:** cron `7 * * * *`, hourly at minute 7. The job runs only if `AUTOMATION_SCHEDULE_ENABLED` is exactly `true`; missing or any other value means the job is skipped, and skipped jobs use no runner minutes.
  - **Manual:** "Run workflow", with a mode of `dry-run` (the default) or `live`. `live` needs the confirmation text `RUN LIVE AUTOMATION`; otherwise the workflow stops before calling anything.
- **Restrictions:** the job runs only for `refs/heads/main` and never in forks.
- **Concurrency:** one run at a time (`concurrency` group, `cancel-in-progress: false`). A new run waits for the active one, and is never cancelled mid-call. The backend's lease adds a second layer.
- **Cold start:** the workflow first wakes the service with up to 4 safe `GET /api/v1/` requests (40 s each, 5 s apart). Any answer below 500 means the app is up.
- **The call:** then exactly one `POST /api/v1/internal/automation/run`, with `{"dryRun": true}` for a dry run or `{}` for a live run.
  - HTTPS only, certificates verified.
  - 30 s to connect, 100 s in total.
  - The job times out after 5 minutes.
- **No blind retries.** The POST is never retried. After a timeout or a server error the server may already have done the work. The next scheduled run continues safely, because the backend only processes what is still due.
- **Secret handling:** the secret goes into a private header file, never on a command line, and is never printed. GitHub masks it in logs as well.

### Results

| Server answer | Job result | Summary |
|---|---|---|
| 200 `succeeded` | ✅ | Counts for recurring requests, reminders, skip reasons, emails |
| 200 `dry_run` | ✅ | Same counts; nothing was sent or changed |
| 200 `skipped` (another run held the lease) | ✅ with a notice | "Another run was in progress" |
| 200 `partial` | ✅ with a warning | Failed steps named; details in the Render log |
| 200 `failed` | ❌ | Failed steps named |
| 503 `AUTOMATION_DISABLED` | Scheduled: ✅ with a warning (the server kill switch is on). Manual live: ❌ | "Automation is turned off on the server" |
| 401 | ❌ | The GitHub secret does not match Render |
| 404 | ❌ | The endpoint is closed (no secret on Render) or the URL is wrong |
| 429 | ❌ | Rate limited; not retried |
| 5xx, or a Render gateway page | ❌ | Server error; not retried |
| Timeout | ❌ | Not retried; the run may have completed on the server |
| Service never woke up | ❌ | Nothing was sent |

The job summary and logs contain only the run status and id, the duration, counts, skip reasons and failed step names. Never client or request ids, names, email addresses, links, tokens or raw response bodies.

### Manual testing (safe)

1. Add the secret, and leave `AUTOMATION_SCHEDULE_ENABLED` unset or `false`.
2. **Actions → DocChase Automation Scheduler → Run workflow**, branch `main`, mode `dry-run`.
3. Expected: a green run with status **dry_run** and the counts of what would happen now. This works even while `AUTOMATION_ENABLED=false` on Render, and changes nothing.
4. If it fails:
   - 401: the secrets differ. Paste the same value in both places.
   - 404: `AUTOMATION_SCHEDULER_SECRET` is missing on Render.
   - Never woke: Render is down.

### Production activation

1. Run a manual **dry-run** as above and review the counts and skip reasons.
2. In DocChase (Settings), turn automation on for the organizations that should use it. Existing organizations start off.
3. On Render, set `AUTOMATION_ENABLED=true`. Saving redeploys the service.
4. Run the workflow manually in **live** mode with confirmation `RUN LIVE AUTOMATION`. Expect status `succeeded`. Check `GET /api/v1/automation/history` and the email history in the app.
5. Set the repository variable `AUTOMATION_SCHEDULE_ENABLED` to `true`. Scheduled runs start at the next :07.

### Monitoring

- **Actions tab:** every scheduled run, with its job summary. Enable GitHub notifications for failed workflow runs (Settings → Notifications → Actions).
- **In the app:** `GET /api/v1/automation/status` shows `server.lastRun` and the attention counts. A last run older than about 2 hours, while scheduling is on, means calls are not arriving.
- **Render logs:** lines `Run … succeeded in … ms` from `Automation`. Failed steps and items are logged there with details.
- **Warnings worth acting on:**
  - repeated `partial` or `failed` runs;
  - `timeLimitReached` on every run, meaning a backlog: consider a higher `AUTOMATION_BATCH_SIZE` or more frequent runs;
  - 401 or 404 after a secret rotation.

### Disabling and recovery

| Goal | Action | Effect |
|---|---|---|
| Stop scheduled calls | Set `AUTOMATION_SCHEDULE_ENABLED=false` (or delete it) | Immediate; manual runs still possible |
| Stop all automatic sending, from any caller | Set `AUTOMATION_ENABLED=false` on Render | Calls answer 503 (scheduled runs show a warning) |
| Stop one firm | Turn automation off in its Settings | Its reminders and schedules wait |
| Rotate the secret | Generate a new value; update Render first, then the GitHub secret | One or two runs may get 401 in between; harmless |

**Recovery after an outage** needs no action. Re-enable, and the next run processes what is due. Anything older than the catch-up limits (36 hours for reminders, 7 days for recurring periods) is recorded as missed, never sent in bulk. Missed recurring periods can be created by hand from the schedule's runs.

**After a failed or timed-out call:** check the next scheduled run, or the last run in `/automation/status`. Do not trigger several live runs in a row "to be sure": they are safe, but pointless.

### Execution count and cost

- **Runs per month:** 1 per hour × 24 × 30 = **720** scheduled runs a month (744 in a 31-day month), plus any manual runs.
- **Duration:** a run usually takes well under a minute, up to about 3 minutes when Render is cold. GitHub bills each job rounded up to the minute.
- **Public repository:** Actions minutes are free.
- **Private repository:** expect roughly 750–1,000 billed minutes a month (more if Render is often cold). That fits within the GitHub Free plan's 2,000 included minutes, alongside other workflows that use less than the rest.
  - A 30-minute schedule (`7,37 * * * *`) doubles this to about 1,440 runs a month.
  - A 15-minute schedule (`7,22,37,52 * * * *`) gives about 2,880 runs a month, which exceeds the Free plan's minutes in a private repository.
- **Paused schedule:** while scheduling is off, scheduled runs are skipped and use no minutes.

### Limitations

- GitHub starts scheduled workflows on a best-effort basis: delays of several minutes, and occasionally dropped runs, are normal at busy times. The backend's catch-up rules make this harmless.
- In public repositories, GitHub disables scheduled workflows after 60 days without repository activity. Re-enable the workflow from the Actions tab if that happens.
- Scheduled workflows always run from the default branch. This one runs only on `main`.

## Render deployment

1. Back up the database (create a Neon branch).
2. Deploy as usual. The build and start commands do not change; the start command applies migration `0007`.
3. In Render → Environment, add:
   - `AUTOMATION_SCHEDULER_SECRET`: generate it locally with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
   - `AUTOMATION_ENABLED=false` for now
4. Point the external scheduler at the endpoint with `{"dryRun": true}` first, and check the summaries.
5. Turn automation on for a test organization in Settings, then set `AUTOMATION_ENABLED=true`. Switch the scheduler to `{}`.
6. Turn it on for other organizations once you are happy.

## Local testing

PowerShell, from `docchase-backend`:

```powershell
pnpm services                                  # PostgreSQL and Mailpit
pnpm db:migrate                                # applies 0007 to the local database
pnpm automation:dry-run                        # what would happen now; reads only
pnpm automation:dry-run -- --organization <organization id>
$env:AUTOMATION_ENABLED = "true"; pnpm automation:run      # one real run (emails go to Mailpit)
Remove-Item Env:AUTOMATION_ENABLED
```

The endpoint locally:

```powershell
$env:AUTOMATION_ENABLED = "true"; $env:AUTOMATION_SCHEDULER_SECRET = "local-secret-local-secret-local-123"; pnpm dev:api
# in another window:
Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/v1/internal/automation/run -Headers @{ Authorization = "Bearer local-secret-local-secret-local-123" } -ContentType 'application/json' -Body '{"dryRun":true}'
```

`pnpm jobs:simulate 2027-01-01` (development only) still runs the jobs as if it were a given date.

Automated tests use the isolated `docchase_test` database and a mock email provider. They never contact Resend:

```powershell
pnpm test; pnpm test:integration
```

## Dry runs

A dry run (endpoint `{"dryRun": true}`, `pnpm automation:dry-run`, or `GET /automation/preview` for one organization) reports:
- which schedules would generate which periods, for how many clients, or which periods would be recorded as missed;
- which reminders would be sent (email type and recipient count), skipped (with the reason) or left waiting;
- how many emails are waiting for a retry.

It sends nothing, creates nothing, advances nothing and records no run. It does not take the lease, so it can run while a real run is in progress.

## Production verification checklist

1. `POST …/internal/automation/run` without a header returns 401. With the secret and `{"dryRun": true}`, it returns `status: "dry_run"`.
2. `GET /api/v1/automation/status` (signed in) shows `server.enabled`, `schedulerConfigured: true` and a recent `lastRun`.
3. Create a test client with your own email address and a request due in 4 days. Check `GET /reminders/<id>/history` for planned reminders at your send hour.
4. Turn on automation for that organization. After the reminder time, the next run shows `reminders.queued ≥ 1`. The reminder arrives once, and email history shows `upcoming_deadline` going from accepted to delivered.
5. Create a monthly schedule whose next run is today, before the send hour. The run after the send hour creates exactly one request per client. Calling the endpoint again creates nothing more.
6. `GET /api/v1/automation/history` lists the reminder (`succeeded`, with its email log) and the recurring run.
7. Check the Render logs for `Run … succeeded` lines and no repeated errors.

## Limitations and capacity

- **Accuracy** depends on the scheduler interval plus Render's cold start. With the hourly schedule at :07, a reminder planned for 9:00 goes out at about 9:07–9:10, plus any delay in GitHub starting the run. A reminder planned between runs waits up to an hour.
- **Throughput.** Each run handles up to `AUTOMATION_BATCH_SIZE` schedules and up to that many reminders, within `AUTOMATION_MAX_RUNTIME_MS` (25 s). Hourly, at 25 per run, that is about 600 reminders a day.
  - Reminders cluster at each firm's send hour, so on a busy day some go out an hour or two later than planned. That is well within the 36-hour grace period, so none is lost.
  - If the job summary often shows `timeLimitReached` or `notReached`, raise `AUTOMATION_BATCH_SIZE` (for example to 50), or schedule more often.
  - The 25-second time limit, about 25–80 emails per run, is the real bound.
- **Email sending** is sequential within a run, at roughly 0.3–1 s per email through Resend. Resend's default rate limit (a few requests per second) and plan quota apply. Rate-limit errors are retried later.
- **Downtime.** An external scheduler outage longer than 36 hours turns reminders into "missed". Longer than 7 days turns recurring periods into "missed". Both are visible in history and recoverable by hand.
- **Hosting.** Render Free (512 MB) is enough: a run uses a few database connections and little memory. A paid worker is not required. For guaranteed punctuality without cold starts, use an always-on instance or a paid plan.
