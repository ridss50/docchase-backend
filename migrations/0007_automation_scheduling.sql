-- Up Migration
-- Scheduled automation (recurring requests and reminders) driven by an external scheduler instead of an always-on worker.
-- Additive only: no data is deleted, and nothing starts sending by itself.

-- Per-organization switch. Existing organizations stay OFF until someone turns automation on in Settings, so enabling the
-- scheduler never releases reminders or recurring requests that piled up while nothing ran. Organizations created from
-- now on start ON (they still need AUTOMATION_ENABLED=true on the server).
ALTER TABLE organization_settings
  ADD COLUMN automation_enabled boolean NOT NULL DEFAULT false,
  -- Local hours (organization timezone) in which nothing automatic is sent; the window may wrap midnight (20 -> 7).
  ADD COLUMN quiet_hours_start int CHECK (quiet_hours_start BETWEEN 0 AND 23),
  ADD COLUMN quiet_hours_end int CHECK (quiet_hours_end BETWEEN 0 AND 23),
  -- After the last configured overdue reminder, repeat every N days (still capped by max_reminders).
  ADD COLUMN overdue_repeat_days int CHECK (overdue_repeat_days BETWEEN 1 AND 30),
  ADD CONSTRAINT organization_settings_quiet_hours_check CHECK ((quiet_hours_start IS NULL) = (quiet_hours_end IS NULL) AND (quiet_hours_start IS NULL OR quiet_hours_start <> quiet_hours_end));
ALTER TABLE organization_settings ALTER COLUMN automation_enabled SET DEFAULT true;

-- Email delivery claims a message with a short lease instead of holding a transaction during the provider request.
-- A message whose lease expired (the process died mid-send) is claimed again and resent with the same idempotency key.
ALTER TABLE notification_outbox DROP CONSTRAINT notification_outbox_status_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_status_check CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'skipped'));
ALTER TABLE notification_outbox ADD COLUMN locked_until timestamptz;
CREATE INDEX outbox_abandoned_idx ON notification_outbox (locked_until) WHERE status = 'processing';
-- Links a reminder occurrence to the emails it produced (automation history).
CREATE INDEX outbox_reminder_idx ON notification_outbox ((payload->>'reminderId')) WHERE payload ? 'reminderId';

-- "missed": an occurrence that fell due while automation was not running and was not generated (see docs/automation.md).
ALTER TABLE recurrence_runs DROP CONSTRAINT recurrence_runs_status_check;
ALTER TABLE recurrence_runs ADD CONSTRAINT recurrence_runs_status_check CHECK (status IN ('running', 'succeeded', 'failed', 'skipped', 'missed'));
CREATE INDEX recurrence_runs_org_idx ON recurrence_runs (organization_id, updated_at DESC);
CREATE INDEX scheduled_reminders_org_processed_idx ON scheduled_reminders (organization_id, processed_at DESC) WHERE status NOT IN ('scheduled', 'cancelled');

-- One row per scheduler invocation (all organizations). Holds counts only: no client data.
CREATE TABLE automation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger text NOT NULL CHECK (trigger IN ('scheduler', 'worker', 'script')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  summary jsonb NOT NULL DEFAULT '{}',
  error text
);
CREATE INDEX automation_runs_started_idx ON automation_runs (started_at DESC);

-- Mutual exclusion that works through connection poolers (Neon's pooled endpoint): a lease row, not a session lock.
-- A crashed run simply lets its lease expire.
CREATE TABLE automation_leases (
  name text PRIMARY KEY,
  holder uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE automation_leases, automation_runs;
DROP INDEX scheduled_reminders_org_processed_idx, recurrence_runs_org_idx, outbox_reminder_idx, outbox_abandoned_idx;
UPDATE recurrence_runs SET status = 'skipped' WHERE status = 'missed';
ALTER TABLE recurrence_runs DROP CONSTRAINT recurrence_runs_status_check;
ALTER TABLE recurrence_runs ADD CONSTRAINT recurrence_runs_status_check CHECK (status IN ('running', 'succeeded', 'failed', 'skipped'));
UPDATE notification_outbox SET status = 'pending' WHERE status = 'processing';
ALTER TABLE notification_outbox DROP COLUMN locked_until;
ALTER TABLE notification_outbox DROP CONSTRAINT notification_outbox_status_check;
ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_status_check CHECK (status IN ('pending', 'sent', 'failed', 'skipped'));
ALTER TABLE organization_settings DROP CONSTRAINT organization_settings_quiet_hours_check,
  DROP COLUMN overdue_repeat_days, DROP COLUMN quiet_hours_end, DROP COLUMN quiet_hours_start, DROP COLUMN automation_enabled;
