import { OPEN_SQL, orgToday } from '../../database/sql';

export const LOAD_PLAN = `SELECT r.organization_id, r.status, r.due_date, r.reminder_offsets, r.escalation_offset, r.exclude_weekends, s.timezone, s.reminder_hour
  FROM document_requests r JOIN organization_settings s ON s.organization_id = r.organization_id WHERE r.id = $1`;

/** Row locks with SKIP LOCKED let several workers share the queue without processing a reminder twice. */
export const CLAIM_DUE = `
  SELECT sr.id, sr.organization_id, sr.request_id, sr.audience, sr.due_date, r.status, r.title, r.client_id, r.reminders_paused, r.archived_at, r.max_reminders, r.assigned_user_id, c.company_name,
    (SELECT count(*) FROM request_items ri WHERE ri.request_id = r.id AND ri.is_required AND (ri.status = 'rejected' OR (ri.status = 'pending' AND ri.unavailable_at IS NULL))) AS pending_count,
    (SELECT count(*) FROM scheduled_reminders x WHERE x.request_id = r.id AND x.audience = 'client' AND x.status IN ('queued', 'sent')) AS sent_count
  FROM scheduled_reminders sr JOIN document_requests r ON r.id = sr.request_id JOIN clients c ON c.id = r.client_id
  WHERE sr.status = 'scheduled' AND sr.scheduled_for <= $1 AND ($2::uuid IS NULL OR sr.organization_id = $2)
  ORDER BY sr.scheduled_for DESC FOR UPDATE OF sr SKIP LOCKED LIMIT 500`;

export const REMINDER_FROM = `document_requests r JOIN clients c ON c.id = r.client_id
  LEFT JOIN LATERAL (SELECT max(processed_at) FILTER (WHERE status = 'sent') AS last_reminder_at, min(scheduled_for) FILTER (WHERE status = 'scheduled') AS next_reminder_at, count(*) FILTER (WHERE status IN ('sent', 'queued')) AS reminder_count,
    (array_agg(status ORDER BY processed_at DESC NULLS LAST, created_at DESC) FILTER (WHERE status NOT IN ('scheduled', 'cancelled')))[1] AS delivery_status
    FROM scheduled_reminders sr WHERE sr.request_id = r.id AND sr.audience = 'client') q ON true`;
export const REMINDER_SELECT = `r.id AS request_id, r.title AS request_title, r.client_id, c.company_name AS client_name, r.due_date, r.status, r.due_date < ${orgToday('r.organization_id')} AS is_overdue, r.max_reminders, r.reminders_paused,
  q.last_reminder_at, CASE WHEN r.reminders_paused THEN NULL ELSE q.next_reminder_at END AS next_reminder_at, q.reminder_count, q.delivery_status,
  COALESCE((SELECT array_agg(ri.name ORDER BY ri.position) FROM request_items ri WHERE ri.request_id = r.id AND ri.is_required AND (ri.status = 'rejected' OR (ri.status = 'pending' AND ri.unavailable_at IS NULL))), '{}') AS pending_documents`;
export const REMINDER_OPEN = `r.status IN ${OPEN_SQL} AND r.archived_at IS NULL`;

/** One notification per request and per kind, for deadlines inside three days and for newly overdue requests. */
export const DEADLINE_CANDIDATES = `
  SELECT r.id, r.organization_id, r.title, r.due_date, r.assigned_user_id, c.company_name, r.due_date < (($1::timestamptz) AT TIME ZONE s.timezone)::date AS overdue
  FROM document_requests r JOIN clients c ON c.id = r.client_id JOIN organization_settings s ON s.organization_id = r.organization_id
  WHERE ${REMINDER_OPEN} AND ($2::uuid IS NULL OR r.organization_id = $2) AND r.due_date BETWEEN (($1::timestamptz) AT TIME ZONE s.timezone)::date - 30 AND (($1::timestamptz) AT TIME ZONE s.timezone)::date + 3
    AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.organization_id = r.organization_id AND n.dedupe_key = CASE WHEN r.due_date < (($1::timestamptz) AT TIME ZONE s.timezone)::date THEN 'overdue:' ELSE 'deadline:' END || r.id || ':' || r.due_date)
  LIMIT 500`;
