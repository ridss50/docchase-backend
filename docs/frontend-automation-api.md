# Frontend automation API

How the Next.js frontend manages recurring requests, automatic reminders and automation settings, and how it shows automation status and history. This document is based on the backend code. Email endpoints (history, retry, resend) are in [frontend-email-api.md](frontend-email-api.md).

- Base URL: `${NEXT_PUBLIC_API_URL}`, for example `https://docchase-backend.onrender.com/api/v1`.
- Paths below are relative to `/api/v1`.

> The scheduler endpoint `POST /internal/automation/run` is for the external scheduler only. It uses a server secret that must never reach the browser. **Do not call it from the frontend.** Use `GET /automation/preview` and `GET /automation/status` instead.

## Conventions

These are the same as the rest of the API (see `frontend-email-api.md` §2):

- **Session:** an HTTP-only session cookie. Send every request with `credentials: 'include'`.
- **CSRF:** every non-GET request needs the `X-CSRF-Token` header, with the token from `GET /auth/me` → `csrfToken`.
- **Permissions:** check the member's actual permissions in `GET /auth/me` → `permissions`. The default role permissions are:

  | Permission | Owner | Admin | Accountant |
  |---|:-:|:-:|:-:|
  | `automation.manage` | ✓ | ✓ | |
  | `reminders.manage` | ✓ | ✓ | ✓ |
  | `settings.manage` | ✓ | | |

- **Client scope:** members without `clients.view_all` (accountants) see only their clients' data.
- **Errors:** `{ "error": { "code", "message", "details"?, "requestId"? } }`. Common ones: `400 BAD_REQUEST` (with `details[].path` per field), `401 UNAUTHENTICATED`, `403 FORBIDDEN` or `CSRF`, `404 NOT_FOUND`, `409 CONFLICT`, `422`.
- **Pagination:** `page` (default 1), `pageSize` (1–200, default 25), `sort`, `order` (`asc` or `desc`). Responses are `{ data: T[], meta: { page, pageSize, total, totalPages } }`.

## Feature map

| Feature | Endpoint | Status |
|---|---|---|
| Is automation running? | `GET /automation/status` | **New** |
| Turn automation on or off for the organization | `PATCH /settings` `{ automationEnabled }` | **New field** |
| Quiet hours, overdue repeats | `PATCH /settings` | **New fields** |
| Send hour, weekends, maximum reminders, timezone | `PATCH /settings` | Existing |
| Default reminder schedule | `GET` and `PUT /settings/reminder-rules` | Existing |
| Preview what the next run would do | `GET /automation/preview` | **New** |
| Automation history (reminders and recurring runs) | `GET /automation/history` | **New** |
| Recurring schedules: list, create, update, get | `/recurring-requests` | Existing |
| Pause, resume, stop, skip, run now | `/recurring-requests/:id/…` | Existing |
| Preview a schedule's next dates | `POST /recurring-requests/preview`, `GET /recurring-requests/:id/preview` | Existing |
| Runs of a schedule, retry a failed or missed run | `GET /recurring-requests/:id/runs`, `POST …/runs/:runId/retry` | Existing; **`missed` is new** |
| Reminder overview, history, manual reminder, pause | `/reminders/…` | Existing |
| Retry a failed email | `POST /email-logs/:id/retry` | Existing (see the email doc) |

---

## 1. Automation status

### `GET /automation/status`

Any member. No CSRF (GET).

```ts
interface AutomationStatus {
  server: {
    enabled: boolean;              // AUTOMATION_ENABLED on the server
    schedulerConfigured: boolean;  // a scheduler secret is set (the endpoint is open to the scheduler)
    lastRun: { startedAt: string; finishedAt: string | null; status: 'running' | 'succeeded' | 'partial' | 'failed' } | null;  // last run, any organization
  };
  organization: {
    enabled: boolean;              // organization_settings.automation_enabled
    timezone: string; reminderHour: number; quietHoursStart: number | null; quietHoursEnd: number | null;
    excludeWeekends: boolean; maxReminders: number; overdueRepeatDays: number | null;
  };
  active: boolean;                 // server.enabled && organization.enabled: scheduled emails will go out
  upcoming: { nextReminderAt: string | null; nextRecurringRunOn: string | null };  // ISO time / YYYY-MM-DD
  attention: {
    dueReminders: number;          // planned reminders whose time has passed and that have not been processed yet
    failedReminders: number;       // last 30 days
    failedRecurringRuns: number;
    missedRecurringRuns: number;   // last 30 days
  };
}
```

```json
{
  "server": { "enabled": true, "schedulerConfigured": true, "lastRun": { "startedAt": "2027-01-04T09:15:02.110Z", "finishedAt": "2027-01-04T09:15:05.420Z", "status": "succeeded" } },
  "organization": { "enabled": true, "timezone": "Asia/Kolkata", "reminderHour": 9, "quietHoursStart": 20, "quietHoursEnd": 7, "excludeWeekends": true, "maxReminders": 6, "overdueRepeatDays": 7 },
  "active": true,
  "upcoming": { "nextReminderAt": "2027-01-05T03:30:00.000Z", "nextRecurringRunOn": "2027-02-01" },
  "attention": { "dueReminders": 0, "failedReminders": 1, "failedRecurringRuns": 0, "missedRecurringRuns": 0 }
}
```

**UI suggestions**

- `active: false`: show a banner.
  - `!server.enabled`: "Automatic reminders and recurring requests are not running on this server."
  - `!organization.enabled`: "Automation is off for your firm. [Turn on]", for members with `settings.manage`.
- `server.lastRun` older than about 2 hours while `server.enabled`: "The scheduler has not run recently." Reminders then wait (§9).
- `attention.*` > 0: link to the history filtered by status.

---

## 2. Automation settings

### `GET /settings` · `PATCH /settings`

`PATCH` needs `settings.manage` and CSRF. The body is partial: send only what changes. The response is the full `OrganizationSettings`.

```ts
interface OrganizationSettings {
  timezone: string;                 // IANA, e.g. "Asia/Kolkata" (Asia/Calcutta also accepted)
  dateFormat: string; currency: string; financialYearStartMonth: number; emailSignature: string; portalWelcomeMessage: string;
  portalTokenTtlDays: number; defaultMaxFileSizeMb: number;
  reminderHour: number;             // 0–23: local hour reminders are planned for and recurring requests are sent
  excludeWeekends: boolean;         // move reminders off Saturday and Sunday
  maxReminders: number;             // 0–50: default client reminders per request (0 = none)
  ocrEnabled: boolean; retentionMonths: number | null;
  // New
  automationEnabled: boolean;       // scheduled reminders and recurring requests for this firm
  quietHoursStart: number | null;   // 0–23, local; nothing automatic is sent from start (inclusive)...
  quietHoursEnd: number | null;     // ...to end (exclusive); may wrap midnight (20 → 7)
  overdueRepeatDays: number | null; // 1–30: after the last overdue reminder, repeat every N days (capped by maxReminders)
}
```

Validation:
- `quietHoursStart` and `quietHoursEnd` must be sent together, and must be both numbers or both `null`. Otherwise `400`: "Set both quiet hours, or clear both".
- They must differ. Otherwise `400`: "Quiet hours must start and end at different hours".
- Out-of-range values give `400` with `details[].path`.

```json
// PATCH /settings
{ "automationEnabled": true, "quietHoursStart": 20, "quietHoursEnd": 7, "overdueRepeatDays": 7 }
```

**Behavior**

- **Existing firms** start with `automationEnabled: false`. When the toggle is turned on, nothing that piled up earlier is sent in bulk: overdue reminders more than 36 hours late and recurring periods more than 7 days late are recorded as missed. Show this in the confirmation dialog.
- `reminderHour`, `excludeWeekends` and `overdueRepeatDays` apply to reminders planned **after** the change: new requests, or requests whose deadline or reminder settings change.
- Quiet hours apply at sending time, to everything automatic.

### `GET /settings/reminder-rules` · `PUT /settings/reminder-rules`

The default schedule used for new requests. GET is for any member; PUT needs `settings.manage` and CSRF and answers `204`.

```ts
interface ReminderRules { clientOffsets: number[]; escalationOffset: number | null }
// clientOffsets: days relative to the due date (-60..120, max 20), e.g. [-7, -3, -1, 0, 1, 3, 7]
// escalationOffset: days after the due date when the assigned accountant is notified in-app (0..120), or null
```

Per-request overrides go in the request body (`POST /requests`, `PUT /requests/:id`): `reminderOffsets`, `escalationOffset`, `excludeWeekends`, `maxReminders`. Templates and recurring schedules carry `reminderOffsets` as well.

---

## 3. Preview (dry run)

### `GET /automation/preview`

Needs `automation.manage`. What the scheduler would do **right now** for this organization. It reads only: nothing is sent, created or advanced, and calling it often is harmless.

```ts
interface AutomationPreview {
  runId: null; status: 'dry_run'; trigger: 'scheduler';
  startedAt: string; finishedAt: string; durationMs: number; timeLimitReached: boolean;
  recurring: {
    due: number; created: number; failed: number; missed: number; deferred: number; errors: number; notReached: number;
    items: {
      scheduleId: string; scheduleName: string | null; organizationId: string;
      action: 'generate' | 'missed' | 'defer' | 'none';
      generated: string[];         // period keys to generate, e.g. "2026-12-01_2026-12-31"
      missed: string[];            // period keys that would be recorded as missed
      clients: number; created: number; failed: number;
      reason?: string;             // e.g. "Quiet hours", "The template is archived"
    }[];
  };
  reminders: {
    due: number; queued: number; escalated: number; skipped: number; deferred: number; failed: number; notReached: number;
    reasons: Record<string, number>;     // skip reason -> count
    items: {
      reminderId: string; organizationId: string; requestId: string; requestTitle: string | null; clientName: string | null;
      audience: 'client' | 'accountant'; scheduledFor: string;
      action: 'send' | 'escalate' | 'skip' | 'defer';
      reason?: string; emailType?: 'upcoming_deadline' | 'overdue_reminder'; recipients?: number;
    }[];
  };
  emails: { waiting: number };     // emails due for a retry
  webhookEventsApplied: 0; housekeeping: null; failedSteps: string[];
}
```

```json
{
  "runId": null, "status": "dry_run", "trigger": "scheduler", "startedAt": "2027-01-01T03:20:00.000Z", "finishedAt": "2027-01-01T03:20:00.180Z", "durationMs": 180, "timeLimitReached": false,
  "recurring": { "due": 1, "created": 2, "failed": 0, "missed": 0, "deferred": 0, "errors": 0, "notReached": 0,
    "items": [{ "scheduleId": "0b6d…", "scheduleName": "Monthly bookkeeping", "organizationId": "7c1e…", "action": "generate", "generated": ["2026-12-01_2026-12-31"], "missed": [], "clients": 2, "created": 2, "failed": 0 }] },
  "reminders": { "due": 2, "queued": 1, "escalated": 0, "skipped": 1, "deferred": 0, "failed": 0, "notReached": 0, "reasons": { "Nothing is missing": 1 },
    "items": [
      { "reminderId": "a1…", "organizationId": "7c1e…", "requestId": "r1…", "requestTitle": "December 2026 Monthly Bookkeeping", "clientName": "Patel Traders", "audience": "client", "scheduledFor": "2027-01-01T03:30:00.000Z", "action": "send", "emailType": "upcoming_deadline", "recipients": 1 },
      { "reminderId": "a2…", "organizationId": "7c1e…", "requestId": "r2…", "requestTitle": "Q4 2026 VAT", "clientName": "Okafor Logistics", "audience": "client", "scheduledFor": "2027-01-01T03:30:00.000Z", "action": "skip", "reason": "Nothing is missing" }
    ] },
  "emails": { "waiting": 0 }, "webhookEventsApplied": 0, "housekeeping": null, "failedSteps": []
}
```

The preview shows what is due at this moment, not future days. For a schedule's future dates, use `GET /recurring-requests/:id/preview` (§5).

---

## 4. Automation history

### `GET /automation/history`

Needs `reminders.manage` or `automation.manage`, plus client scope. It returns automatic and manual reminders and recurring runs as one paginated list.

| Query | Type | Notes |
|---|---|---|
| `page`, `pageSize` | see Conventions | |
| `sort` | `executedAt` (default) \| `scheduledFor` \| `status` | |
| `order` | `asc` \| `desc` | Default `desc` |
| `type` | `reminder` \| `recurring` | |
| `status` | CSV of `pending`, `processing`, `succeeded`, `failed`, `skipped`, `missed`, `cancelled` | An unknown value gives `400` |
| `clientId`, `requestId`, `recurringRequestId` | UUID | |
| `from`, `to` | `YYYY-MM-DD` | On `scheduledFor`, inclusive |

```ts
type AutomationStatusValue = 'pending' | 'processing' | 'succeeded' | 'failed' | 'skipped' | 'missed' | 'cancelled';
interface AutomationEvent {
  id: string;
  type: 'reminder' | 'recurring';
  status: AutomationStatusValue;
  rawStatus: string;               // reminder: scheduled | queued | sent | skipped | failed; recurring: running | succeeded | failed | skipped | missed
  reason: string | null;           // skip or failure reason, safe to show
  trigger: string;                 // reminder: auto | manual; recurring: schedule | manual | retry
  clientId: string; clientName: string;
  requestId: string | null; requestTitle: string | null;          // the request reminded, or created by a recurring run
  recurringRequestId: string | null; scheduleName: string | null; // recurring runs only
  audience: 'client' | 'accountant' | null;                       // reminders only ("accountant" = escalation, in-app)
  offsetDays: number | null;                                      // reminders: days relative to the due date; null for manual
  periodKey: string | null;                                       // recurring: "YYYY-MM-DD_YYYY-MM-DD"
  scheduledFor: string;                                           // planned moment (ISO)
  executedAt: string | null;                                      // processed (ISO); null while pending
  attempts: number;                                               // email attempts (reminders) or generation attempts (recurring)
  nextRetryAt: string | null;                                     // next automatic email retry, if one is pending
  emailLogIds: string[];                                          // email history rows of this reminder (see GET /email-logs)
}
// Response: Page<AutomationEvent>
```

```json
{
  "data": [
    { "id": "5e0a…", "type": "reminder", "status": "succeeded", "rawStatus": "sent", "reason": null, "trigger": "auto", "clientId": "c1…", "clientName": "Patel Traders",
      "requestId": "r1…", "requestTitle": "December 2026 Monthly Bookkeeping", "recurringRequestId": null, "scheduleName": null, "audience": "client", "offsetDays": -3, "periodKey": null,
      "scheduledFor": "2027-01-04T03:30:00.000Z", "executedAt": "2027-01-04T03:31:12.000Z", "attempts": 1, "nextRetryAt": null, "emailLogIds": ["e7d…"] },
    { "id": "9b2c…", "type": "recurring", "status": "missed", "rawStatus": "missed", "reason": "Not generated: a later period was already due when automation ran", "trigger": "schedule",
      "clientId": "c2…", "clientName": "Okafor Logistics", "requestId": null, "requestTitle": null, "recurringRequestId": "0b6d…", "scheduleName": "Monthly bookkeeping", "audience": null, "offsetDays": null,
      "periodKey": "2026-11-01_2026-11-30", "scheduledFor": "2026-12-01T00:00:00.000Z", "executedAt": "2027-01-01T03:45:03.000Z", "attempts": 1, "nextRetryAt": null, "emailLogIds": [] }
  ],
  "meta": { "page": 1, "pageSize": 25, "total": 2, "totalPages": 1 }
}
```

**Normalized statuses**

| `status` | Reminder (`rawStatus`) | Recurring (`rawStatus`) |
|---|---|---|
| `pending` | `scheduled`: planned, not processed yet | — |
| `processing` | `queued`: email being delivered or awaiting a retry | `running` |
| `succeeded` | `sent`, or `queued` once its email was accepted | `succeeded` (a request was created) |
| `failed` | `failed`: email failed for good | `failed`: see `reason`; retryable |
| `skipped` | `skipped`: see `reason` | `skipped`: skipped by staff |
| `missed` | — (stale reminders are `skipped` with a reason starting "Missed") | `missed`: fell due while automation was not running; retryable |
| `cancelled` | — (cancelled reminders are left out) | — |

**Linking**

- Reminders link to the request (`/requests/:requestId`) and to their emails (`GET /email-logs?requestId=…`, or the ids in `emailLogIds`).
- Recurring runs link to the schedule, and to the created request when there is one.

---

## 5. Recurring schedules (existing)

`GET` endpoints need any member; changes need `automation.manage` and CSRF.

| Method and path | Body | Response |
|---|---|---|
| `GET /recurring-requests?page&pageSize&search&sort&order&clientId` | — | `Page<Recurring>`. Sort: `name`, `nextRunOn`, `status`. Default: active first, then next run |
| `POST /recurring-requests` | `RecurringInput` | `201 { id }` |
| `GET /recurring-requests/:id` | — | `Recurring` |
| `PUT /recurring-requests/:id` | `RecurringInput` | `{ id }` |
| `POST /recurring-requests/preview` | `RecurringInput` | `PreviewOccurrence[]`: the next 5 occurrences of an unsaved schedule |
| `GET /recurring-requests/:id/preview` | — | `PreviewOccurrence[]` |
| `GET /recurring-requests/:id/runs` | — | `RecurrenceRun[]`, newest first, at most 200 |
| `POST /recurring-requests/:id/runs/:runId/retry` | — | `{ outcome: 'created' \| 'failed' \| 'exists' }`, for `failed` and `missed` runs |
| `POST /recurring-requests/:id/pause` · `/resume` · `/stop` · `/skip` | — | `204` |
| `POST /recurring-requests/:id/run` | — | `{ created: number; failed: number }`: runs the next occurrence now (manual) |

```ts
type Frequency = 'weekly' | 'monthly' | 'quarterly' | 'half_yearly' | 'annually';
interface RecurringInput {
  name: string;                                  // 1–160
  templateId: string;                            // must not be archived
  assignedUserId?: string | null;
  clientIds: string[];                           // at least 1; must be visible to the member
  frequency: Frequency;
  generationDay: number;                         // 1–31 (clamped to the month's end); weekly: 1 = Monday … 7 = Sunday
  periodRule?: 'previous' | 'current' | 'next';  // default "previous"
  dueRule?: 'day_of_month' | 'days_after';       // default "day_of_month"
  dueValue: number;                              // day_of_month: 1–31; days_after: 0–365
  startDate: string; endDate?: string | null;    // YYYY-MM-DD; endDate >= startDate
  timezone: string;                              // IANA
  reminderOffsets?: number[];                    // default [-3, -1, 0, 2, 5, 10]
}
interface Recurring extends Omit<RecurringInput, 'clientIds' | 'periodRule' | 'dueRule' | 'reminderOffsets'> {
  id: string; templateName: string; assignedUserName: string | null; periodRule: string; dueRule: string; reminderOffsets: number[];
  status: 'active' | 'paused' | 'stopped'; nextRunOn: string | null; clients: { id: string; name: string }[]; failedRuns: number; createdAt: string;
}
interface PreviewOccurrence { runOn: string; periodStart: string; periodEnd: string; dueDate: string; periodKey: string; title: string }  // title e.g. "December 2026"
interface RecurrenceRun {
  id: string; clientId: string; clientName: string; periodKey: string; scheduledFor: string;
  status: 'running' | 'succeeded' | 'failed' | 'skipped' | 'missed';  // "missed" is new
  trigger: string; requestId: string | null; error: string | null; attempts: number; createdAt: string;
}
```

Example: monthly, generated on the 1st for the previous month, due on the 7th.

```json
{ "name": "Monthly bookkeeping", "templateId": "…", "clientIds": ["…"], "frequency": "monthly", "generationDay": 1, "periodRule": "previous", "dueRule": "day_of_month", "dueValue": 7, "startDate": "2027-01-01", "timezone": "Asia/Kolkata" }
```

**Errors**

| Status | Code | When |
|---|---|---|
| 400 | `BAD_REQUEST` | Validation failed (weekly day above 7, due day out of range, end before start, unknown timezone) |
| 404 | `NOT_FOUND` | Schedule, client or template not found |
| 409 | `CONFLICT` | "This template is archived"; "A stopped schedule cannot be edited"; "This schedule was stopped and cannot be restarted"; "There is no upcoming run to skip"; "Resume this schedule before running it" |
| 422 | `NO_OCCURRENCE` | The schedule has no future run (move the end date) |

**How generation works** (show this near the schedule form)

- Requests are created on the generation day at the firm's send hour (`reminderHour`) in the schedule's timezone, when automation is active.
- Editing a schedule never generates the past: the next run is recalculated from today.
- After downtime, only the latest due period is generated, and only if it is at most 7 days late. Older ones appear as `missed` runs, with a Retry button to create them deliberately.

---

## 6. Reminders (existing)

| Method and path | Permission | Notes |
|---|---|---|
| `GET /reminders?page&pageSize&search&sort&order&clientId&assignedUserId&overdue` | any member | `Page<ReminderRow>` for open requests (see the email doc §7) |
| `GET /reminders/:requestId/history` | any member | `ReminderHistoryItem[]`, oldest first |
| `POST /reminders/:requestId/send` | `reminders.manage` | Manual reminder now: `202 { pending: number }` |
| `POST /reminders/:requestId/pause` · `/resume` | `reminders.manage` | `204`. Automatic reminders only |

```ts
interface ReminderHistoryItem {
  id: string; kind: 'auto' | 'manual'; audience: 'client' | 'accountant'; offsetDays: number | null; scheduledFor: string;
  status: 'scheduled' | 'queued' | 'sent' | 'skipped' | 'failed'; pendingCount: number | null; note: string | null; processedAt: string | null;
}
```

**Manual reminder errors**

| Status | Code | When |
|---|---|---|
| 409 | `CONFLICT` | The request is not open, or the client has no contact with portal access |
| 409 | `NOTHING_PENDING` | Nothing required is missing |
| 409 | `DUPLICATE_REMINDER` | Another manual reminder less than a minute ago |
| 429 | `TOO_MANY_REMINDERS` | 5 manual reminders for this request in 24 hours |

Manual reminders work even when automation is off.

**Skip reasons** you may see in `note` or `reason`. Show them as they are:

- `Request is completed`, `Request is cancelled`, `Request is archived`
- `Client is archived`
- `Reminders are paused`
- `Replaced by a more recent reminder`
- `Missed: automation was not running when it was due`
- `Nothing is missing`
- `Reminder limit reached`
- `No contact with portal access`
- `Not sent: this address bounced or reported an earlier email as spam`

---

## 7. Retrying

| What failed | How to retry |
|---|---|
| A reminder or request email | `POST /email-logs/:id/retry`, when `canRetry` is true (email doc §5). The `emailLogIds` in the history give the id |
| A recurring run (`failed` or `missed`) | `POST /recurring-requests/:id/runs/:runId/retry` (`automation.manage`) |
| A temporary email failure | Nothing to do: retried automatically (`nextRetryAt`) |

---

## 8. Frontend recommendations

1. **Automation card** on the dashboard or settings: `GET /automation/status`. Show "Active", "Off for your firm" or "Not running on the server", plus the last run time, the next reminder and attention counts.
2. **Toggle** `automationEnabled` with a confirmation that explains catch-up: late items become "missed", they are not sent in bulk. Members without `settings.manage` see it read-only.
3. **Quiet hours and overdue repeats** in the reminder settings form. Send both quiet hours or neither. Show times in the firm's timezone.
4. **"Preview next run"** button (`automation.manage`): `GET /automation/preview`, shown as two lists (recurring and reminders) with action badges and reasons.
5. **History page**: `GET /automation/history`, with filters for type, status and client, and date range. Badge colors:
   - `succeeded`: green
   - `pending` or `processing`: grey or blue
   - `skipped`: neutral
   - `missed`: amber
   - `failed`: red

   Each row links to the request or schedule and its emails.
6. **Schedule detail**: show runs with the new `missed` status and a Retry button for `failed` and `missed`.
7. **Never** call `/internal/automation/run`, or store or display a scheduler secret.
8. **Polling:** status and history change at most once per scheduler run (hourly by default). Refetch on focus; do not poll faster than once a minute.
9. **Types:** copy the backend's updated `packages/types` (`OrganizationSettings`, `RecurrenceRun`) and `packages/validation` (`settingsSchema`) into the frontend's `packages/`.
