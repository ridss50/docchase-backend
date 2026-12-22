-- Up Migration
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  client_id uuid NOT NULL,
  request_id uuid,
  request_item_id uuid,
  category_id uuid,
  display_name text NOT NULL CHECK (length(trim(display_name)) > 0),
  status text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'under_review', 'approved', 'rejected')),
  current_version int NOT NULL DEFAULT 1 CHECK (current_version > 0),
  accounting_period_start date,
  accounting_period_end date,
  submitted_at timestamptz,
  archived_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK ((request_id IS NULL) = (request_item_id IS NULL)),
  FOREIGN KEY (organization_id, client_id) REFERENCES clients(organization_id, id),
  FOREIGN KEY (organization_id, client_id, request_id) REFERENCES document_requests(organization_id, client_id, id),
  FOREIGN KEY (organization_id, request_id, request_item_id) REFERENCES request_items(organization_id, request_id, id),
  FOREIGN KEY (organization_id, category_id) REFERENCES document_categories(organization_id, id)
);
CREATE INDEX documents_item_idx ON documents (request_item_id) WHERE deleted_at IS NULL;
CREATE INDEX documents_request_idx ON documents (request_id);
CREATE INDEX documents_client_idx ON documents (client_id, accounting_period_start);
CREATE INDEX documents_org_status_idx ON documents (organization_id, status, submitted_at) WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX documents_org_created_idx ON documents (organization_id, created_at DESC);

CREATE TABLE document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_number int NOT NULL CHECK (version_number > 0),
  original_filename text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  extension text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 char(64) NOT NULL,
  uploaded_by_user_id uuid REFERENCES users(id),
  uploaded_by_contact_id uuid REFERENCES client_contacts(id) ON DELETE SET NULL,
  validation_status text NOT NULL DEFAULT 'pending' CHECK (validation_status IN ('pending', 'passed', 'warning', 'failed', 'manual_review')),
  extracted jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_number),
  UNIQUE (organization_id, document_id, id),
  FOREIGN KEY (organization_id, document_id) REFERENCES documents(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX document_versions_hash_idx ON document_versions (organization_id, sha256);
CREATE INDEX document_versions_created_idx ON document_versions (organization_id, created_at);

CREATE TABLE document_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_id uuid NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES users(id),
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason text,
  instructions text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (decision = 'approved' OR reason IS NOT NULL),
  FOREIGN KEY (organization_id, document_id, version_id) REFERENCES document_versions(organization_id, document_id, id) ON DELETE CASCADE
);
CREATE INDEX document_reviews_doc_idx ON document_reviews (document_id, created_at DESC);
CREATE INDEX document_reviews_org_idx ON document_reviews (organization_id, created_at);

CREATE TABLE document_validations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_id uuid NOT NULL,
  check_key text NOT NULL,
  -- deterministic results are facts about the file; heuristic results are guesses that a person must confirm.
  kind text NOT NULL CHECK (kind IN ('deterministic', 'heuristic')),
  status text NOT NULL CHECK (status IN ('passed', 'warning', 'failed', 'manual_review')),
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, check_key),
  FOREIGN KEY (organization_id, document_id, version_id) REFERENCES document_versions(organization_id, document_id, id) ON DELETE CASCADE
);

CREATE TABLE document_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_item_id uuid,
  document_id uuid,
  visibility text NOT NULL CHECK (visibility IN ('internal', 'client')),
  author_user_id uuid REFERENCES users(id),
  author_contact_id uuid REFERENCES client_contacts(id) ON DELETE SET NULL,
  author_name text NOT NULL,
  body text NOT NULL CHECK (length(trim(body)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A client can never author an internal note.
  CHECK (visibility = 'client' OR author_contact_id IS NULL),
  FOREIGN KEY (organization_id, request_id) REFERENCES document_requests(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, request_id, request_item_id) REFERENCES request_items(organization_id, request_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, document_id) REFERENCES documents(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX document_comments_request_idx ON document_comments (request_id, created_at);

CREATE TABLE document_access_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_id uuid,
  user_id uuid REFERENCES users(id),
  contact_id uuid REFERENCES client_contacts(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('preview', 'download', 'zip')),
  ip_address text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, document_id) REFERENCES documents(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX document_access_logs_idx ON document_access_logs (document_id, created_at DESC);
CREATE TRIGGER t_documents BEFORE UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Down Migration
DROP TABLE document_access_logs, document_comments, document_validations, document_reviews, document_versions, documents;
