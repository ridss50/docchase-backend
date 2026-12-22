# Database

PostgreSQL through `pg` with raw, parameterized SQL. There is no ORM or query builder, and ESLint blocks importing one.

## Migrations

SQL files in `docchase-backend/migrations`, run by node-pg-migrate in one transaction. Every file has a down section.

| File | Tables |
|---|---|
| 0001_identity | users, organizations, organization_settings, permissions, roles, role_permissions, organization_members, invitations, sessions, password_reset_tokens, email_verification_tokens, user_preferences |
| 0002_clients | clients, client_contacts, client_assignments, client_notes, tags, client_tags |
| 0003_requests | document_categories, request_templates, template_sections, template_items, recurring_requests, recurring_request_clients, document_requests, request_sections, request_items, request_recipients, recurrence_runs, bulk_request_jobs, bulk_request_items |
| 0004_documents | documents, document_versions, document_reviews, document_validations, document_comments, document_access_logs |
| 0005_automation | reminder_rules, notification_outbox, scheduled_reminders, email_templates, email_logs, notifications, activity_logs, portal_access_tokens, portal_sessions |

pg-boss manages its own tables in the `pgboss` schema.

## Conventions

- UUID keys, `timestamptz` in UTC, `date` for calendar dates. Dates are read as strings, so a due date never shifts with a timezone.
- Tenant tables carry `organization_id`, and foreign keys include it. A request cannot point at another organization's client, and a recipient must be a contact of the same client.
- Check constraints protect state, for example `completed` always has `completed_at`, and a client can never author an internal comment.
- Partial unique indexes allow one primary contact per client, one open invitation per email and one automatic reminder per deadline and offset.
- Results are mapped from snake_case to camelCase in `DatabaseService`.
- Sort columns come from an allowlist. An unknown column returns 400.
- Clients, documents, requests, templates and notes are archived or soft-deleted. Document versions are never overwritten.

## Writing a query

```ts
await this.db.many<Row>('SELECT id, company_name FROM clients WHERE organization_id = $1', [organizationId]);

await this.tx.run(async () => {
  await this.db.exec('UPDATE ...'); // same connection
  await this.db.exec('INSERT ...'); // same connection
});
```

Always filter by `organization_id`, and use `clientScope()` or `ClientAccess` so accountants only reach assigned clients.
