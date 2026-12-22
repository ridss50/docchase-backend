-- Up Migration
CREATE TABLE document_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, name)
);

CREATE TABLE request_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  default_due_days int NOT NULL DEFAULT 7 CHECK (default_due_days BETWEEN 0 AND 365),
  reminder_offsets int[] NOT NULL DEFAULT '{-3,-1,0,2,5,10}',
  is_default boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX request_templates_org_idx ON request_templates (organization_id, archived_at);

CREATE TABLE template_sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  template_id uuid NOT NULL,
  name text NOT NULL,
  position int NOT NULL,
  UNIQUE (organization_id, template_id, id),
  FOREIGN KEY (organization_id, template_id) REFERENCES request_templates(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX template_sections_idx ON template_sections (template_id, position);

CREATE TABLE template_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  template_id uuid NOT NULL,
  section_id uuid NOT NULL,
  category_id uuid,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  is_required boolean NOT NULL DEFAULT true,
  accepted_formats text[] NOT NULL DEFAULT '{pdf,jpg,jpeg,png,xlsx,csv,docx}' CHECK (cardinality(accepted_formats) > 0),
  max_file_size_mb int NOT NULL DEFAULT 25 CHECK (max_file_size_mb BETWEEN 1 AND 25),
  allow_multiple boolean NOT NULL DEFAULT false,
  min_files int NOT NULL DEFAULT 1 CHECK (min_files BETWEEN 1 AND 50),
  example_storage_key text,
  example_filename text,
  position int NOT NULL,
  CHECK (allow_multiple OR min_files = 1),
  FOREIGN KEY (organization_id, template_id, section_id) REFERENCES template_sections(organization_id, template_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, category_id) REFERENCES document_categories(organization_id, id)
);
CREATE INDEX template_items_idx ON template_items (template_id, position);

CREATE TABLE recurring_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  template_id uuid NOT NULL,
  assigned_user_id uuid,
  frequency text NOT NULL CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'half_yearly', 'annually')),
  generation_day int NOT NULL CHECK (generation_day BETWEEN 1 AND 31),
  period_rule text NOT NULL DEFAULT 'previous' CHECK (period_rule IN ('previous', 'current', 'next')),
  due_rule text NOT NULL DEFAULT 'day_of_month' CHECK (due_rule IN ('day_of_month', 'days_after')),
  due_value int NOT NULL CHECK (due_value BETWEEN 0 AND 365),
  start_date date NOT NULL,
  end_date date,
  timezone text NOT NULL,
  reminder_offsets int[] NOT NULL DEFAULT '{-3,-1,0,2,5,10}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'stopped')),
  next_run_on date,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK (frequency <> 'weekly' OR generation_day <= 7),
  CHECK (due_rule <> 'day_of_month' OR due_value BETWEEN 1 AND 31),
  FOREIGN KEY (organization_id, template_id) REFERENCES request_templates(organization_id, id),
  FOREIGN KEY (organization_id, assigned_user_id) REFERENCES organization_members(organization_id, user_id)
);
CREATE INDEX recurring_due_idx ON recurring_requests (next_run_on) WHERE status = 'active';
CREATE INDEX recurring_org_idx ON recurring_requests (organization_id, status);

CREATE TABLE recurring_request_clients (
  organization_id uuid NOT NULL,
  recurring_request_id uuid NOT NULL,
  client_id uuid NOT NULL,
  PRIMARY KEY (recurring_request_id, client_id),
  FOREIGN KEY (organization_id, recurring_request_id) REFERENCES recurring_requests(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX recurring_clients_client_idx ON recurring_request_clients (client_id);

CREATE TABLE document_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  client_id uuid NOT NULL,
  assigned_user_id uuid,
  template_id uuid,
  recurring_request_id uuid,
  title text NOT NULL CHECK (length(trim(title)) > 0),
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  internal_notes text NOT NULL DEFAULT '',
  accounting_period_start date,
  accounting_period_end date,
  due_date date NOT NULL,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'viewed', 'in_progress', 'submitted', 'under_review', 'changes_requested', 'completed', 'cancelled')),
  reminder_offsets int[] NOT NULL DEFAULT '{-3,-1,0,2,5,10}',
  escalation_offset int DEFAULT 10,
  exclude_weekends boolean NOT NULL DEFAULT false,
  max_reminders int NOT NULL DEFAULT 10 CHECK (max_reminders BETWEEN 0 AND 50),
  reminders_paused boolean NOT NULL DEFAULT false,
  sent_at timestamptz,
  viewed_at timestamptz,
  first_upload_at timestamptz,
  submitted_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, client_id, id),
  CHECK ((accounting_period_start IS NULL) = (accounting_period_end IS NULL)),
  CHECK (accounting_period_end >= accounting_period_start),
  CHECK (status = 'draft' OR status = 'cancelled' OR sent_at IS NOT NULL),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id),
  FOREIGN KEY (organization_id, assigned_user_id) REFERENCES organization_members(organization_id, user_id),
  FOREIGN KEY (organization_id, template_id) REFERENCES request_templates(organization_id, id),
  FOREIGN KEY (organization_id, recurring_request_id) REFERENCES recurring_requests(organization_id, id)
);
CREATE INDEX requests_org_status_due_idx ON document_requests (organization_id, status, due_date) WHERE archived_at IS NULL;
CREATE INDEX requests_client_idx ON document_requests (client_id, created_at DESC);
CREATE INDEX requests_assigned_idx ON document_requests (organization_id, assigned_user_id, status);
CREATE INDEX requests_org_created_idx ON document_requests (organization_id, created_at DESC);
CREATE INDEX requests_period_idx ON document_requests (organization_id, accounting_period_start);

CREATE TABLE request_sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  name text NOT NULL,
  position int NOT NULL,
  UNIQUE (organization_id, request_id, id),
  FOREIGN KEY (organization_id, request_id) REFERENCES document_requests(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX request_sections_idx ON request_sections (request_id, position);

CREATE TABLE request_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  section_id uuid NOT NULL,
  category_id uuid,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  is_required boolean NOT NULL DEFAULT true,
  accepted_formats text[] NOT NULL CHECK (cardinality(accepted_formats) > 0),
  max_file_size_mb int NOT NULL DEFAULT 25 CHECK (max_file_size_mb BETWEEN 1 AND 25),
  allow_multiple boolean NOT NULL DEFAULT false,
  min_files int NOT NULL DEFAULT 1 CHECK (min_files BETWEEN 1 AND 50),
  expected_period_start date,
  expected_period_end date,
  example_storage_key text,
  example_filename text,
  position int NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'uploaded', 'under_review', 'approved', 'rejected', 'not_applicable')),
  unavailable_reason text,
  unavailable_at timestamptz,
  waived_by uuid REFERENCES users(id),
  waived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, request_id, id),
  CHECK (allow_multiple OR min_files = 1),
  CHECK ((status = 'not_applicable') = (waived_at IS NOT NULL)),
  FOREIGN KEY (organization_id, request_id, section_id) REFERENCES request_sections(organization_id, request_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, category_id) REFERENCES document_categories(organization_id, id)
);
CREATE INDEX request_items_request_idx ON request_items (request_id, position);
CREATE INDEX request_items_org_status_idx ON request_items (organization_id, status);

CREATE TABLE request_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  client_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, contact_id),
  UNIQUE (organization_id, request_id, id),
  -- Both keys carry client_id, so a contact can only ever receive a request that belongs to the same client.
  FOREIGN KEY (organization_id, client_id, request_id) REFERENCES document_requests(organization_id, client_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, client_id, contact_id) REFERENCES client_contacts(organization_id, client_id, id) ON DELETE CASCADE
);

CREATE TABLE recurrence_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  recurring_request_id uuid NOT NULL,
  client_id uuid NOT NULL,
  period_key text NOT NULL,
  scheduled_for date NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
  trigger text NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'manual', 'retry')),
  request_id uuid REFERENCES document_requests(id) ON DELETE SET NULL,
  error text,
  attempts int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The idempotency guarantee: one request per client per recurrence period, whatever happens in the workers.
  UNIQUE (recurring_request_id, client_id, period_key),
  FOREIGN KEY (organization_id, recurring_request_id) REFERENCES recurring_requests(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX recurrence_runs_idx ON recurrence_runs (recurring_request_id, created_at DESC);

CREATE TABLE bulk_request_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES users(id),
  payload jsonb NOT NULL,
  send_immediately boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE TABLE bulk_request_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  job_id uuid NOT NULL,
  client_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  request_id uuid REFERENCES document_requests(id) ON DELETE SET NULL,
  error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, client_id),
  FOREIGN KEY (organization_id, job_id) REFERENCES bulk_request_jobs(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id) ON DELETE CASCADE
);

CREATE TRIGGER t_templates BEFORE UPDATE ON request_templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_recurring BEFORE UPDATE ON recurring_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_runs BEFORE UPDATE ON recurrence_runs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_requests BEFORE UPDATE ON document_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_items BEFORE UPDATE ON request_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_bulk_items BEFORE UPDATE ON bulk_request_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Down Migration
DROP TABLE bulk_request_items, bulk_request_jobs, recurrence_runs, request_recipients, request_items, request_sections, document_requests,
  recurring_request_clients, recurring_requests, template_items, template_sections, request_templates, document_categories;
