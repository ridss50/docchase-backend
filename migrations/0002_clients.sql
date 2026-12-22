-- Up Migration
CREATE TABLE clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  client_code text NOT NULL,
  company_name text NOT NULL CHECK (length(trim(company_name)) > 0),
  contact_person text NOT NULL,
  email text NOT NULL CHECK (email = lower(email)),
  phone text,
  business_type text,
  industry text,
  country text,
  currency char(3) NOT NULL DEFAULT 'USD',
  address text,
  tax_id text,
  financial_year_start_month int NOT NULL DEFAULT 1 CHECK (financial_year_start_month BETWEEN 1 AND 12),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'onboarding', 'archived')),
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, client_code),
  CHECK ((status = 'archived') = (archived_at IS NOT NULL))
);
CREATE INDEX clients_org_status_idx ON clients (organization_id, status, company_name);
CREATE INDEX clients_org_email_idx ON clients (organization_id, email);
CREATE INDEX clients_org_created_idx ON clients (organization_id, created_at);

CREATE TABLE client_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  client_id uuid NOT NULL,
  name text NOT NULL,
  email text NOT NULL CHECK (email = lower(email)),
  phone text,
  title text,
  is_primary boolean NOT NULL DEFAULT false,
  can_access_portal boolean NOT NULL DEFAULT true,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, client_id, id),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX client_contacts_primary_idx ON client_contacts (client_id) WHERE is_primary AND archived_at IS NULL;
CREATE UNIQUE INDEX client_contacts_email_idx ON client_contacts (client_id, email) WHERE archived_at IS NULL;

CREATE TABLE client_assignments (
  organization_id uuid NOT NULL,
  client_id uuid NOT NULL,
  user_id uuid NOT NULL,
  is_primary boolean NOT NULL DEFAULT true,
  assigned_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, user_id),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_members(organization_id, user_id)
);
CREATE UNIQUE INDEX client_assignments_primary_idx ON client_assignments (client_id) WHERE is_primary;
CREATE INDEX client_assignments_user_idx ON client_assignments (organization_id, user_id);

CREATE TABLE client_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  client_id uuid NOT NULL,
  author_id uuid NOT NULL REFERENCES users(id),
  body text NOT NULL CHECK (length(trim(body)) > 0),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX client_notes_client_idx ON client_notes (client_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX tags_name_idx ON tags (organization_id, lower(name));
CREATE TABLE client_tags (
  organization_id uuid NOT NULL,
  client_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  PRIMARY KEY (client_id, tag_id),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, tag_id) REFERENCES tags(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX client_tags_tag_idx ON client_tags (tag_id);

CREATE TRIGGER t_clients BEFORE UPDATE ON clients FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_contacts BEFORE UPDATE ON client_contacts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER t_notes BEFORE UPDATE ON client_notes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Down Migration
DROP TABLE client_tags, tags, client_notes, client_assignments, client_contacts, clients;
