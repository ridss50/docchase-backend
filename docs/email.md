# Transactional email

DocChase sends every email through one pipeline, whichever provider delivers it:

1. The change that needs an email (a new request, a password reset, an invitation…) writes a row to `notification_outbox` **in the same database transaction**. A dedupe key makes this idempotent. The row holds ids only, never links or content.
2. Right after that transaction commits, the API delivers the row itself (`EMAIL_DELIVERY=immediate`), before it answers the request. No worker is needed. At most 10 emails, or 20 seconds, are sent inline per request; anything left over waits for a retry run.
3. Delivery locks the row, rechecks the business state (is the request still open, does the contact still have access, is anything still missing?), creates the secure link, renders the message and hands it to the provider.
4. The result goes to `email_logs`, one row per message. Provider webhooks later update that row to delivered, bounced, complained and so on.

| `EMAIL_PROVIDER` | Delivers to | Use |
|---|---|---|
| `mailpit` | The local Mailpit inbox over SMTP on a loopback address | Development (default) |
| `resend` | The Resend HTTPS API | Production |
| `mock` | Memory | Automated tests (default in tests) |
| `disabled` | Nowhere. History shows "cancelled: email delivery is turned off" | Rollout, or an emergency stop (default in production) |

Production refuses `mailpit` and `mock`. It also refuses a `WEB_URL` or `API_URL` that is not a public `https://` address, so emails can never contain localhost links.

## Emails

| Type | Sent when | To |
|---|---|---|
| Account verification | Registration, or "resend verification" | The new user |
| Welcome | The email address is confirmed for the first time | The user |
| Password reset | Forgot password (only for an existing, active account; the answer is the same either way) | The user |
| Password changed | A password reset or a password change | The user |
| Team invitation | Invite or resend invite | The invitee |
| Invitation accepted | The invitee joins | Whoever invited them |
| Document request | A request is sent, or staff use "Email new link" | Each client contact with portal access, one email each |
| Upcoming deadline / Overdue reminder | A manual reminder, or the reminder schedule (needs a scheduler, see below) | Client contacts, only while something is missing |
| Document rejection / Resubmission request | A reviewer rejects a document, with the reason and instructions | Client contacts |
| Submission confirmation | The client presses "Submit for review" | That contact |
| New client submission / All documents received | The client submits; the second when nothing required is missing any more | The assigned accountant, or owners and admins; respects "Request submitted" in muted notifications |
| Request completion | Every required document is approved | Client contacts |
| Request cancelled | A request that was already sent is cancelled | Client contacts (no link) |

Failed deliveries, bounces and complaints also create an in-app **Email delivery failed** notification.

Not emailed, on purpose: an approval email per document (the completion email covers it, without one email per document), an email per upload (the submission email covers it), and a "pending review" digest (that needs a scheduler and is left for later).

Organizations can customize every template under **Email templates**. Customized templates keep working unchanged.

## Security

- **Links.** Portal, reset, verification and invitation links contain a 256-bit token. Only its SHA-256 hash is stored. The token of one message is derived from the message id with `SESSION_SECRET`, so every retry of that message carries the same link. A link whose message finally fails is revoked.
- **History.** Bodies are stored with every link replaced by `[secure link]`. Logs and errors never contain tokens, the API key or message bodies.
- **Scanners.** Email security scanners that open links do no harm. Opening a portal link only shows the portal: the client still has to use it. Reset and invitation tokens sit after `#`, which is never sent to the server, and are only used when the person submits a form.
- **Recipients and senders.** Recipients come from database records the staff member may see. The sender is always `MAIL_FROM`; the organization appears only in the display name, as "Patel & Co via DocChase". No endpoint accepts a recipient, sender or HTML from a browser.
- **Header injection.** Names and subjects are stripped of line breaks, quotes and angle brackets.
- **Attachments and logos.** No attachments are sent, and nothing from R2 is linked. Logos are embedded only in local Mailpit mail; Resend emails show the organization name instead.
- **Subjects** contain the request title or accounting period, never amounts or document contents.

## Delivery, retries and duplicates

- **Failure types.** Transient failures (network errors, timeouts, HTTP 5xx) are retried up to 5 attempts in total, with backoff (30 s, 1 min, 2 min, 4 min). A rate limit (HTTP 429) waits at least as long as Resend asks. Permanent failures (rejected addresses, bad API key, invalid sender) are not retried.
- **Idempotency.** Every attempt of a message sends the same `Idempotency-Key` (`docchase-email/<message id>`), and the same link, so if Resend accepted an attempt that timed out, the retry does not send a second email.
- **Locking.** A row lock means two processes can never deliver one message at once. A message that was sent is never sent again by an automatic retry.
- **Staff resends.** "Send again" creates a new message, which Resend treats as a separate email.
- **Stale messages.** A message that could not go out within 48 hours is dropped, never sent late. Migration `0006` marks everything still pending at deployment as skipped, so switching Resend on does not send a backlog.
- **Accepted is not delivered.** "Accepted" means Resend took the message. "Delivered" is set only by the `email.delivered` webhook.

### Without a worker (Render free)

These work without a worker:
- every immediate email
- manual reminders
- "Email new link"
- staff retries
- webhooks

Retries are attempted again whenever the API sends the next email of the same organization. Account emails (password reset, verification) and quiet organizations are retried only by a scheduler run, the worker, or "Send again". Messages can sit as "pending" until then.

These need something that runs on a schedule, either the worker (`pnpm start` runs it) or an external scheduler calling `POST /api/v1/internal/scheduler/tick` (see "Scheduled reminders"):
- automatic reminders
- recurring requests
- deadline notifications
- timed retries while nobody uses the app

## Email history API

All endpoints need a staff session. Changes also need the CSRF token. Results are limited to the caller's organization, and accountants see only their own clients.

`GET /api/v1/email-logs`: paginated history. Query parameters:
- `page`, `pageSize`, `sort`
- `search`: recipient or subject
- `status`: `sent` or `failed`, the original summary
- `deliveryStatus`: comma-separated, from `pending`, `accepted`, `delayed`, `delivered`, `failed`, `bounced`, `complained`, `suppressed`, `cancelled`
- `type`, `clientId`, `requestId`

Each item:
```json
{ "id": "…", "type": "document_request", "toEmail": "client@example.com", "toName": "Asha", "subject": "Document Request – November 2026",
  "body": "…[secure link]…", "status": "sent", "deliveryStatus": "delivered", "provider": "resend", "attemptCount": 1,
  "lastAttemptAt": "…", "acceptedAt": "…", "deliveredAt": "…", "failedAt": null, "error": null,
  "clientName": "Patel Traders", "requestId": "…", "requestTitle": "November books", "createdAt": "…", "canRetry": false }
```

`POST /api/v1/email-logs/:id/retry`: sends a failed or cancelled email again as a new message. It needs the `requests.manage` or `automation.manage` permission. It answers `202 { "queued": true }`, or one of these errors:

| Status | Code | Meaning |
|---|---|---|
| 404 | `NOT_FOUND` | Not this organization's email, or a client the member cannot see |
| 409 | `NOT_RETRYABLE` | The email was not a failure, the address is blocked, or it is an account email |
| 409 | `SUPPRESSED` | The address bounced or complained earlier |
| 409 | `REQUEST_CLOSED` | The request is no longer open |
| 429 | `RETRY_TOO_SOON` | It was sent again in the last 5 minutes |
| 503 | `MAIL_DISABLED` | Email delivery is turned off |

These existing endpoints gained limits:
- `POST /api/v1/requests/:id/links/email` ("Email new link") answers `429 RESEND_TOO_SOON` within 2 minutes of the previous link email to the same contact.
- `POST /api/v1/reminders/:id/send` (manual reminder) keeps its one-per-minute limit (`409 DUPLICATE_REMINDER`) and adds at most 5 per request per 24 hours (`429 TOO_MANY_REMINDERS`).

## Setting up Resend

### 1. Account and domain

1. Create an account at resend.com.
2. **Domains → Add domain.** Use a dedicated sending subdomain, for example `docchase.stackholic.com`, rather than the root domain. This keeps the reputation of your normal business email separate.
3. Resend shows the DNS records to add: DKIM (a TXT record under `resend._domainkey…`) and SPF plus a bounce MX record on a subdomain it names. **Copy the exact names and values from the dashboard**; do not type them from memory or from this document.
4. Add them at your DNS provider and press **Verify**. Verification can take from minutes to a few hours.

### 2. Avoiding conflicts with existing email DNS

- A name may have only **one** SPF (`v=spf1 …`) TXT record. Resend puts its SPF on its own subdomain, so it does not touch the SPF of your root domain. If you ever must combine providers on one name, merge them into a single record (`v=spf1 include:a include:b ~all`) instead of adding a second one.
- Resend's MX record is on its subdomain too. Leave the MX records of the root domain (Google Workspace, Microsoft 365…) unchanged.
- If the root domain has a DMARC record with `sp=reject` or a strict alignment policy, check that mail from the sending subdomain passes (DKIM aligned) before going live. Adding a DMARC record for the subdomain (`_dmarc.docchase…`, starting with `p=none`) is recommended.

### 3. API key

**API Keys → Create API key**: permission **Sending access**, restricted to the verified domain. Copy it once; it starts with `re_`.

### 4. Tracking

Under the domain's settings, make sure **open tracking and click tracking are off**. Click tracking rewrites links through a redirect service, which is unwanted for password, invitation and portal links. DocChase never requests tracking.

### 5. Render environment variables

Under Render → the backend service → **Environment**:

| Variable | Value |
|---|---|
| `EMAIL_PROVIDER` | `disabled` first, `resend` once verified |
| `RESEND_API_KEY` | the `re_…` key |
| `MAIL_FROM` | `notifications@docchase.stackholic.com` (an address on the verified domain) |
| `MAIL_FROM_NAME` | `DocChase` |
| `MAIL_REPLY_TO` | `support@stackholic.com` (optional) |
| `WEB_URL` | `https://docchase-frontend.onrender.com` |
| `API_URL` | `https://docchase-backend.onrender.com` |
| `EMAIL_DELIVERY` | `immediate` (default) |
| `RESEND_WEBHOOK_SECRET` | see step 6 (optional at first) |
| `CRON_SECRET` | only for scheduled reminders, see below |

Keep `SMTP_HOST` unset or `localhost`. It is only used by Mailpit, and Resend needs no SMTP server.

### 6. Webhooks

1. Resend → **Webhooks → Add endpoint**, URL `https://docchase-backend.onrender.com/api/v1/webhooks/resend`.
2. Events: `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`, `email.suppressed`. Open and click events are not needed.
3. Open the endpoint and copy its **Signing secret** (`whsec_…`) into `RESEND_WEBHOOK_SECRET` on Render.

The endpoint answers 404 while the secret is unset, and 401 to anything not signed with it. Duplicate deliveries of one event are ignored, events may arrive in any order, and events that arrive before the send result is recorded are applied as soon as it is. A permanent bounce, a complaint or `email.suppressed` blocks the address in `email_suppressions`: DocChase sends no more email there.

## Deployment, step by step

1. Run migration `0006` against the production database yourself. It is backward compatible and never runs automatically:
   ```
   DATABASE_URL=<neon url> pnpm db:migrate
   ```
   It adds delivery columns to `email_logs`, creates `email_webhook_events` and `email_suppressions`, and marks emails still pending in the outbox as skipped.
2. Deploy with `EMAIL_PROVIDER=disabled` and check the startup log: `Provider disabled, delivery immediate (no worker needed), webhooks off`.
3. Verify the domain in Resend, then set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY` and `MAIL_FROM`.
4. Run the smoke test (next section).
5. Add the webhook and `RESEND_WEBHOOK_SECRET`. Redeploy.
6. Test the real workflows (below).

**Rollback.** Set `EMAIL_PROVIDER=disabled` to stop sending at once. `pnpm db:rollback` undoes migration `0006`: it drops the new columns and tables (delivery history detail is lost, older history stays). Outbox rows it marked skipped stay skipped.

## Testing

**Smoke test.** Sends one harmless email to an address you choose, with no portal or password links:
```
EMAIL_SMOKE_TO=you@example.com pnpm email:smoke           # shows what would be sent
EMAIL_SMOKE_TO=you@example.com pnpm email:smoke --send    # sends it
```
Run it with the production variables in your shell (not in a committed file). It prints `Accepted by resend, message id …`. Then check the inbox, including spam, and **Resend → Emails** for "Delivered".

**Document request.** Create a client whose contact email is your own, send a request with an accounting period, and check:
- the subject `Document Request – <period>`
- the list of documents and the due date
- the "Upload Documents Securely" button, which opens the portal on the frontend URL
- the expiry notice

The history should show "accepted", then "delivered" once the webhook arrives.

**Password reset.** Use "Forgot password" with your own account. The email arrives once, the link works once, and a "Your DocChase password was changed" email follows. An unknown address gets the same answer and no email.

**Team invitation.** Invite your own second address. Accepting the invitation sends "<name> joined <firm>" to you.

**History.** Email templates → History, or `GET /api/v1/email-logs?deliveryStatus=failed`.

## Troubleshooting

| Symptom | Where to look | What to do |
|---|---|---|
| Startup fails: `RESEND_API_KEY: is required…` | Render logs | Set the key, or `EMAIL_PROVIDER=disabled` |
| History: "Resend rejected the configuration: invalid_api_key" or "invalid_from_address" | History error | Fix the key, or use a `MAIL_FROM` on the verified domain. Then "Send again" |
| History: "pending" with "Resend rate limit reached" | History | It retries automatically. Resend allows a few requests per second by default |
| "bounced" | History, and Resend → Emails → the message | The address is blocked. Correct the client's email. To allow the address again after fixing it, delete its row: `DELETE FROM email_suppressions WHERE email = 'x@y.com'` |
| "complained" | History | The recipient marked an email as spam. Do not unblock without their consent |
| "suppressed" | History | Resend's own suppression list blocked it. Check Resend → Suppressions |
| Stays "accepted", never "delivered" | Resend dashboard | Webhooks not configured, or the secret is wrong (Render logs show "Rejected a Resend webhook") |
| Emails in spam | Resend domain page | Check DKIM and SPF are verified, add DMARC, keep tracking off |

## Scheduled reminders (later)

Automatic reminders, recurring requests and deadline notifications run on a schedule. Render's free web service sleeps when idle and has no always-on worker, so **they do not run there today**. Two ways to enable them:

1. **A worker.** Run `node dist/worker.js` as a background worker (a paid Render plan) and set `EMAIL_DELIVERY=worker` or keep `immediate`. Both are safe together.
2. **An external scheduler**, with no extra hosting:
   - Set `CRON_SECRET` to a random string of 32+ characters.
   - Have a scheduler (for example cron-job.org, or a GitHub Actions `schedule`) call this every 10–15 minutes:
     ```
     curl -X POST https://docchase-backend.onrender.com/api/v1/internal/scheduler/tick -H "Authorization: Bearer <CRON_SECRET>"
     ```
   - Each call wakes the service (the first call after sleep can take a minute), runs due reminders, recurring requests and email retries once, and returns a summary. Overlapping calls do nothing.

   This has not been verified against a sleeping Render service. Check the reminder history after enabling it.

Reminder schedules come from each organization's reminder settings and each request's reminder offsets, in the organization's timezone. Reminders go only to contacts with portal access, only while required documents are missing, and never for completed, cancelled, archived or paused requests. Every reminder is recorded in its history.

## Disabling email safely

Set `EMAIL_PROVIDER=disabled` and redeploy (or restart). Nothing is sent from then on. New emails are recorded as "cancelled" with the reason, so you can see what was not sent, and they are not sent later when you switch back.
