import { OPEN_SQL, orgToday } from '../../database/sql';

export const LOAD_PLAN = `SELECT r.organization_id, r.status, r.due_date, r.reminder_offsets, r.escalation_offset, r.exclude_weekends, r.max_reminders, s.timezone, s.reminder_hour, s.overdue_repeat_days
  FROM document_requests r JOIN organization_settings s ON s.organization_id = r.organization_id WHERE r.id = $1`;

/** Whether the organization (alias s) is inside its quiet hours at $1, in its own timezone. Such reminders wait. */
export const QUIET_NOW = `(s.quiet_hours_start IS NOT NULL AND (CASE WHEN s.quiet_hours_start < s.quiet_hours_end
  THEN extract(hour FROM ($1::timestamptz AT TIME ZONE s.timezone)) >= s.quiet_hours_start AND extract(hour FROM ($1::timestamptz AT TIME ZONE s.timezone)) < s.quiet_hours_end
  ELSE extract(hour FROM ($1::timestamptz AT TIME ZONE s.timezone)) >= s.quiet_hours_start OR extract(hour FROM ($1::timestamptz AT TIME ZONE s.timezone)) < s.quiet_hours_end END))`;

/** Due reminders of organizations with automation on, newest first, so a backlog never delays the current reminders. */
export const DUE_REMINDERS = `
  SELECT sr.id FROM scheduled_reminders sr JOIN organization_settings s ON s.organization_id = sr.organization_id
  WHERE sr.status = 'scheduled' AND sr.scheduled_for <= $1 AND s.automation_enabled AND ($2::uuid IS NULL OR sr.organization_id = $2) AND NOT ${QUIET_NOW}
  ORDER BY sr.scheduled_for DESC LIMIT $3`;

/**
 * One due reminder with everything its eligibility depends on. With FOR UPDATE SKIP LOCKED appended, a concurrent run
 * skips a reminder another run is handling, so it is processed once.
 */
export const LOAD_DUE = `
  SELECT sr.id, sr.organization_id, sr.request_id, sr.audience, sr.due_date, sr.scheduled_for, r.status, r.title, r.client_id, r.reminders_paused, r.archived_at, r.max_reminders, r.assigned_user_id,
    c.company_name, c.status = 'archived' AS client_archived, s.timezone, s.automation_enabled, s.quiet_hours_start, s.quiet_hours_end,
    (SELECT count(*) FROM request_items ri WHERE ri.request_id = r.id AND ri.is_required AND (ri.status = 'rejected' OR (ri.status = 'pending' AND ri.unavailable_at IS NULL)))::int AS pending_count,
    (SELECT count(*) FROM scheduled_reminders x WHERE x.request_id = r.id AND x.audience = 'client' AND x.status IN ('queued', 'sent'))::int AS sent_count,
    EXISTS (SELECT 1 FROM scheduled_reminders n WHERE n.request_id = sr.request_id AND n.audience = sr.audience AND n.id <> sr.id AND n.status <> 'cancelled'
      AND n.scheduled_for > sr.scheduled_for AND n.scheduled_for <= $2) AS replaced
  FROM scheduled_reminders sr JOIN document_requests r ON r.id = sr.request_id JOIN clients c ON c.id = r.client_id JOIN organization_settings s ON s.organization_id = sr.organization_id
  WHERE sr.id = $1 AND sr.status = 'scheduled'`;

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
