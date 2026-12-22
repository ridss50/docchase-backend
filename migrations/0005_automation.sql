-- Up Migration
CREATE TABLE reminder_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  offset_days int NOT NULL CHECK (offset_days BETWEEN -60 AND 120),
  audience text NOT NULL DEFAULT 'client' CHECK (audience IN ('client', 'accountant')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, audience, offset_days)
);

CREATE TABLE notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  type text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  -- Identifiers only. Secure links are minted at delivery time and never stored.
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON notification_outbox (next_attempt_at) WHERE status = 'pending';

CREATE TABLE scheduled_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'auto' CHECK (kind IN ('auto', 'manual')),
  audience text NOT NULL DEFAULT 'client' CHECK (audience IN ('client', 'accountant')),
  offset_days int,
  due_date date NOT NULL,
  scheduled_for timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'queued', 'sent', 'skipped', 'cancelled', 'failed')),
  pending_count int,
  note text,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, request_id) REFERENCES document_requests(organization_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX scheduled_reminders_once_idx ON scheduled_reminders (request_id, audience, offset_days, due_date) WHERE kind = 'auto' AND status <> 'cancelled';
CREATE INDEX scheduled_reminders_due_idx ON scheduled_reminders (scheduled_for) WHERE status = 'scheduled';
CREATE INDEX scheduled_reminders_request_idx ON scheduled_reminders (request_id, scheduled_for);

CREATE TABLE email_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, type)
);

CREATE TABLE email_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  outbox_id uuid REFERENCES notification_outbox(id) ON DELETE SET NULL,
  type text NOT NULL,
  to_email text NOT NULL,
  to_name text,
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL CHECK (status IN ('sent', 'failed')),
  error text,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  request_id uuid REFERENCES document_requests(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_logs_org_idx ON email_logs (organization_id, created_at DESC);
CREATE INDEX email_logs_request_idx ON email_logs (request_id, created_at DESC);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  type text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  link text,
  dedupe_key text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members(organization_id, user_id) ON DELETE CASCADE
);
CREATE INDEX notifications_user_idx ON notifications (user_id, organization_id, created_at DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id, organization_id) WHERE read_at IS NULL;
CREATE UNIQUE INDEX notifications_dedupe_idx ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE activity_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'client', 'system')),
  actor_user_id uuid REFERENCES users(id),
  actor_contact_id uuid REFERENCES client_contacts(id) ON DELETE SET NULL,
  actor_name text NOT NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
  request_id uuid REFERENCES document_requests(id) ON DELETE SET NULL,
  summary text NOT NULL,
  changes jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_org_idx ON activity_logs (organization_id, created_at DESC);
CREATE INDEX activity_client_idx ON activity_logs (client_id, created_at DESC);
CREATE INDEX activity_request_idx ON activity_logs (request_id, created_at DESC);

CREATE TABLE portal_access_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, request_id, recipient_id) REFERENCES request_recipients(organization_id, request_id, id) ON DELETE CASCADE
);
CREATE INDEX portal_tokens_request_idx ON portal_access_tokens (request_id) WHERE revoked_at IS NULL;
CREATE TABLE portal_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  access_token_id uuid NOT NULL REFERENCES portal_access_tokens(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  ip_address text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (organization_id, request_id, recipient_id) REFERENCES request_recipients(organization_id, request_id, id) ON DELETE CASCADE
);
CREATE INDEX portal_sessions_request_idx ON portal_sessions (request_id) WHERE revoked_at IS NULL;

CREATE TRIGGER t_outbox BEFORE UPDATE ON notification_outbox FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_email_templates BEFORE UPDATE ON email_templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Down Migration
DROP TABLE portal_sessions, portal_access_tokens, activity_logs, notifications, email_logs, email_templates, scheduled_reminders, notification_outbox, reminder_rules;
