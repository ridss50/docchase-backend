# Workflows and formulas

## Request status

| From | Event | To |
|---|---|---|
| Draft | Sent | Sent |
| Sent | Client opens the link | Viewed |
| Sent, Viewed | First upload | In progress |
| Any open | Client submits | Submitted, or Changes requested while a rejected document is waiting |
| Submitted | A reviewer opens a document | Under review |
| Any open | A document is rejected | Changes requested |
| Changes requested | Every rejected document is replaced | Under review |
| Any open | Every required document is approved or waived | Completed |
| Any open, Draft | Cancelled | Cancelled, and links stop working |
| Completed | Reopened (needs permission, and is logged) | Under review |

Overdue and archived are tracked separately. A request with no required documents never completes by itself; use **Mark complete**.

## Document status

Uploaded (not submitted yet), Under review, Approved, Rejected. A replacement for a rejected document goes straight back to the review queue. Approved documents cannot be replaced.

An item stays pending until it has its minimum number of files. When a client marks an item as unavailable, it stays outstanding but reminders leave it out until an accountant decides.

## Progress

- Submission % = required items that are uploaded, under review or approved ÷ required items that are not waived
- Approval % = approved required items ÷ required items that are not waived
- Rejected items count as missing. Optional items never count. With no required items, both are 0%.

## Reminders

Default: 3 and 1 days before the deadline, on the day, then 2, 5 and 10 days after, plus a notice to the accountant after 10 days. They go out at the organization's reminder hour in its timezone.

- Each reminder lists only required items that are missing or rejected, checked again right before sending.
- Changing the deadline moves the remaining reminders. A reminder already sent for the same deadline is not repeated.
- After downtime only the newest due reminder per request is sent.
- Without weekends: reminders before the deadline move to Friday, later ones to Monday.
- Reminders that fall inside a pause are skipped, not sent afterwards.

## Recurring requests

- Day 31 means the last day of shorter months, and does not drift afterwards.
- Runs missed while the application was off are created when it starts again. Runs that fall inside a pause are not.
- Editing a schedule affects future runs only.
- One failing client does not block the others. Failed runs show the reason and can be retried.

## Automatic checks

| Kind | Examples | Effect |
|---|---|---|
| Certain | Empty, wrong format, too large, damaged image, truncated PDF, same file twice on one item | Upload refused with a reason |
| Certain | Same file elsewhere, PDF that cannot be opened, password protected | Shown to the reviewer |
| Estimate | Different month, different document type, unreadable scan | Shown to the reviewer, marked as an estimate |

Nothing is approved or rejected automatically. Text recognition runs in the worker with bundled English data, and everything else works when it is turned off (`OCR_ENABLED=false`).

## Report formulas

The page shows the formula of every report. Metrics cover requests sent to a client and created in the date range:

| Metric | Formula |
|---|---|
| Days to complete | Average of completed − sent |
| Completed on time | Completed on or before the due date ÷ completed |
| Approved first time | First versions whose first decision was approval ÷ first versions with a decision |
| Reminders per request | Reminders sent ÷ requests |
| Repeatedly late clients | Clients with at least 2 requests submitted after the deadline, or overdue and not submitted |

A metric without data shows a dash instead of zero.

## Retention

**Keep documents for** is a note for the team. DocChase never deletes documents by itself.
