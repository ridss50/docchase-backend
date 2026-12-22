-- Up Migration
-- Transactional email through a provider such as Resend: one history row per message with its delivery status,
-- provider webhook events (stored once each), and addresses that must not be emailed again.

-- Emails queued while nothing delivered them (for example a deployment without a worker) are never sent late.
UPDATE notification_outbox SET status = 'skipped', last_error = 'Not sent: queued before email delivery was enabled' WHERE status = 'pending';

ALTER TABLE email_logs
  ADD COLUMN delivery_status text NOT NULL DEFAULT 'accepted'
    CHECK (delivery_status IN ('pending', 'processing', 'accepted', 'delayed', 'delivered', 'failed', 'bounced', 'complained', 'suppressed', 'cancelled')),
  ADD COLUMN provider text,
  ADD COLUMN provider_message_id text,
  ADD COLUMN template text,
  ADD COLUMN attempt_count int NOT NULL DEFAULT 1,
  ADD COLUMN last_attempt_at timestamptz,
  ADD COLUMN accepted_at timestamptz,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN failed_at timestamptz,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
-- Existing rows: Mailpit accepted what was "sent"; nothing was ever confirmed as delivered.
UPDATE email_logs SET delivery_status = CASE status WHEN 'failed' THEN 'failed' ELSE 'accepted' END, provider = 'mailpit', last_attempt_at = created_at,
  accepted_at = CASE WHEN status = 'sent' THEN created_at END, failed_at = CASE WHEN status = 'failed' THEN created_at END;
-- One history row per message from now on. Older messages could have one row per attempt: the latest keeps the link.
UPDATE email_logs e SET outbox_id = NULL WHERE outbox_id IS NOT NULL
  AND id <> (SELECT x.id FROM email_logs x WHERE x.outbox_id = e.outbox_id ORDER BY x.created_at DESC, x.id DESC LIMIT 1);
CREATE UNIQUE INDEX email_logs_outbox_idx ON email_logs (outbox_id) WHERE outbox_id IS NOT NULL;
CREATE UNIQUE INDEX email_logs_provider_message_idx ON email_logs (provider, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX email_logs_org_status_idx ON email_logs (organization_id, delivery_status, created_at DESC);
CREATE TRIGGER t_email_logs BEFORE UPDATE ON email_logs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Signed provider events. The provider's event id makes processing idempotent; events that arrive before the send
-- result is recorded wait here (processed_at IS NULL) and are applied as soon as the message id is known.
CREATE TABLE email_webhook_events (
  id text PRIMARY KEY,
  provider text NOT NULL,
  type text NOT NULL,
  provider_message_id text,
  occurred_at timestamptz,
  detail text,
  -- For bounces: false when the receiving server may still accept the message later.
  permanent boolean,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX email_webhook_events_waiting_idx ON email_webhook_events (provider, provider_message_id) WHERE processed_at IS NULL;

-- Addresses that bounced permanently or complained. Delivery to them is skipped; removing a row allows mail again.
CREATE TABLE email_suppressions (
  email text PRIMARY KEY CHECK (email = lower(email)),
  reason text NOT NULL CHECK (reason IN ('bounced', 'complained', 'suppressed')),
  detail text,
  provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE email_suppressions, email_webhook_events;
DROP TRIGGER t_email_logs ON email_logs;
DROP INDEX email_logs_org_status_idx, email_logs_provider_message_idx, email_logs_outbox_idx;
ALTER TABLE email_logs DROP COLUMN delivery_status, DROP COLUMN provider, DROP COLUMN provider_message_id, DROP COLUMN template, DROP COLUMN attempt_count,
  DROP COLUMN last_attempt_at, DROP COLUMN accepted_at, DROP COLUMN delivered_at, DROP COLUMN failed_at, DROP COLUMN updated_at;
