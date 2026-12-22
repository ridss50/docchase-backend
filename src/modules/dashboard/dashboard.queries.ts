import { OPEN_SQL } from '../../database/sql';

/** Every dashboard query starts from the clients this member may see. $1 organization, $2 scope user or null, $3 timezone. */
const VISIBLE = `vis AS (SELECT c.* FROM clients c WHERE c.organization_id = $1 AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM client_assignments sc WHERE sc.client_id = c.id AND sc.user_id = $2))),
  req AS (SELECT r.*, vis.company_name, (r.sent_at AT TIME ZONE $3)::date AS sent_on, (r.completed_at AT TIME ZONE $3)::date AS completed_on, (r.cancelled_at AT TIME ZONE $3)::date AS cancelled_on, (now() AT TIME ZONE $3)::date AS today FROM document_requests r JOIN vis ON vis.id = r.client_id WHERE r.archived_at IS NULL AND r.sent_at IS NOT NULL)`;
const wasOpen = (date: string): string => `sent_on < ${date} AND COALESCE(completed_on, cancelled_on, 'infinity') >= ${date}`;

/** $4 from, $5 to, $6 previous from, $7 previous to. */
export const CARDS = `WITH ${VISIBLE} SELECT
  (SELECT count(*) FROM vis WHERE status IN ('active', 'onboarding')) AS active_clients,
  (SELECT count(*) FROM vis WHERE status <> 'inactive' AND (created_at AT TIME ZONE $3)::date < $4 AND (archived_at IS NULL OR (archived_at AT TIME ZONE $3)::date >= $4)) AS active_clients_prev,
  (SELECT count(*) FROM req WHERE status IN ${OPEN_SQL}) AS active_requests, (SELECT count(*) FROM req WHERE ${wasOpen('$4::date')}) AS active_requests_prev,
  (SELECT count(*) FROM request_items i JOIN req ON req.id = i.request_id WHERE req.status IN ${OPEN_SQL} AND i.is_required AND i.status IN ('pending', 'rejected')) AS pending_documents,
  (SELECT count(*) FROM req WHERE status IN ${OPEN_SQL} AND due_date < today) AS overdue, (SELECT count(*) FROM req WHERE ${wasOpen('$4::date')} AND due_date < $4) AS overdue_prev,
  (SELECT count(*) FROM documents d JOIN vis ON vis.id = d.client_id WHERE d.status = 'under_review' AND d.deleted_at IS NULL AND d.archived_at IS NULL) AS awaiting_review,
  (SELECT count(*) FROM req WHERE completed_on BETWEEN $4 AND $5) AS completed, (SELECT count(*) FROM req WHERE completed_on BETWEEN $6 AND $7) AS completed_prev,
  (SELECT count(*) FROM documents d JOIN vis ON vis.id = d.client_id WHERE d.status = 'rejected' AND d.deleted_at IS NULL AND d.archived_at IS NULL) AS rejected,
  (SELECT round(100.0 * count(*) FILTER (WHERE status = 'completed') / NULLIF(count(*), 0)) FROM req WHERE status <> 'cancelled' AND sent_on BETWEEN $4 AND $5) AS rate,
  (SELECT round(100.0 * count(*) FILTER (WHERE status = 'completed' AND completed_on <= $7) / NULLIF(count(*), 0)) FROM req WHERE status <> 'cancelled' AND sent_on BETWEEN $6 AND $7) AS rate_prev`;

/** The six months ending with the selected period. $4 is the period end. */
export const MONTHLY = `WITH ${VISIBLE}, months AS (SELECT m::date AS month, (m + interval '1 month - 1 day')::date AS last FROM generate_series(date_trunc('month', $4::date) - interval '5 months', date_trunc('month', $4::date), interval '1 month') m)
  SELECT to_char(months.month, 'YYYY-MM') AS month,
    (SELECT count(*) FROM document_versions v JOIN documents d ON d.id = v.document_id JOIN vis ON vis.id = d.client_id WHERE (v.created_at AT TIME ZONE $3)::date BETWEEN months.month AND months.last) AS uploaded,
    (SELECT count(*) FROM document_reviews rv JOIN documents d ON d.id = rv.document_id JOIN vis ON vis.id = d.client_id WHERE rv.decision = 'approved' AND (rv.created_at AT TIME ZONE $3)::date BETWEEN months.month AND months.last) AS approved,
    (SELECT count(*) FROM request_items i JOIN req ON req.id = i.request_id WHERE req.sent_on BETWEEN months.month AND months.last AND req.status <> 'cancelled' AND i.is_required AND i.status IN ('uploaded', 'under_review', 'approved')) AS received,
    (SELECT count(*) FROM request_items i JOIN req ON req.id = i.request_id WHERE req.sent_on BETWEEN months.month AND months.last AND req.status <> 'cancelled' AND i.is_required AND i.status IN ('pending', 'rejected')) AS pending,
    (SELECT round(avg(extract(epoch FROM completed_at - sent_at) / 86400)::numeric, 1) FROM req WHERE completed_on BETWEEN months.month AND months.last) AS days,
    (SELECT count(*) FROM req WHERE sent_on <= months.last AND due_date < LEAST(months.last, today) AND COALESCE(completed_on, cancelled_on, 'infinity') > LEAST(months.last, today)) AS overdue
  FROM months ORDER BY months.month`;
export const STATUS = `WITH ${VISIBLE} SELECT status, count(*) AS count FROM req GROUP BY status ORDER BY count(*) DESC`;
export const WORKLOAD = `WITH ${VISIBLE} SELECT u.id AS user_id, u.full_name AS name, count(req.id) AS open_requests, count(req.id) FILTER (WHERE req.due_date < req.today) AS overdue,
    (SELECT count(*) FROM documents d JOIN req q ON q.id = d.request_id WHERE q.assigned_user_id = u.id AND d.status = 'under_review' AND d.deleted_at IS NULL) AS pending_reviews
  FROM req JOIN users u ON u.id = req.assigned_user_id WHERE req.status IN ${OPEN_SQL} GROUP BY u.id ORDER BY count(req.id) DESC LIMIT 10`;
export const WIDGETS = {
  recentUploads: `WITH ${VISIBLE} SELECT d.id, d.display_name AS name, vis.company_name AS client_name, v.created_at AS uploaded_at, d.status FROM documents d JOIN vis ON vis.id = d.client_id JOIN document_versions v ON v.document_id = d.id AND v.version_number = d.current_version WHERE d.deleted_at IS NULL ORDER BY v.created_at DESC LIMIT 6`,
  upcomingDeadlines: `WITH ${VISIBLE} SELECT req.id, req.title, req.company_name AS client_name, req.due_date, COALESCE((SELECT round(100.0 * count(*) FILTER (WHERE i.status IN ('uploaded', 'under_review', 'approved')) / NULLIF(count(*), 0)) FROM request_items i WHERE i.request_id = req.id AND i.is_required AND i.status <> 'not_applicable'), 0) AS submission_percent FROM req WHERE status IN ${OPEN_SQL} AND due_date >= today ORDER BY due_date, req.id LIMIT 6`,
  overdueClients: `WITH ${VISIBLE} SELECT client_id, company_name AS client_name, count(*) AS overdue_requests, min(due_date) AS oldest_due FROM req WHERE status IN ${OPEN_SQL} AND due_date < today GROUP BY 1, 2 ORDER BY min(due_date) LIMIT 6`,
  pendingApprovals: `WITH ${VISIBLE} SELECT d.id, d.display_name AS name, vis.company_name AS client_name, d.submitted_at FROM documents d JOIN vis ON vis.id = d.client_id WHERE d.status = 'under_review' AND d.deleted_at IS NULL AND d.archived_at IS NULL ORDER BY d.submitted_at LIMIT 6`,
  recentActivity: `WITH ${VISIBLE} SELECT a.id, a.actor_name, a.summary, a.created_at FROM activity_logs a WHERE a.organization_id = $1 AND ($2::uuid IS NULL OR a.actor_user_id = $2 OR a.client_id IN (SELECT id FROM vis)) AND $3::text IS NOT NULL ORDER BY a.created_at DESC LIMIT 8`,
  attention: `WITH ${VISIBLE}, x AS (
      SELECT client_id, company_name, 1 AS rank, count(*) || ' overdue request' || CASE WHEN count(*) = 1 THEN '' ELSE 's' END AS reason FROM req WHERE status IN ${OPEN_SQL} AND due_date < today GROUP BY 1, 2 HAVING count(*) > 1
      UNION ALL SELECT req.client_id, req.company_name, 2, 'Says ' || i.name || ' is unavailable' FROM request_items i JOIN req ON req.id = i.request_id WHERE i.unavailable_at IS NOT NULL AND i.status IN ('pending', 'rejected') AND req.status IN ${OPEN_SQL}
      UNION ALL SELECT client_id, company_name, 3, 'Has not opened ' || title FROM req WHERE status = 'sent' AND sent_on < today - 5
      UNION ALL SELECT req.client_id, req.company_name, 4, 'Has not replaced a rejected document' FROM req WHERE status = 'changes_requested' AND updated_at < now() - interval '4 days')
    SELECT DISTINCT ON (rank, client_id) client_id, company_name AS client_name, reason FROM x ORDER BY rank, client_id LIMIT 6`,
  scheduledReminders: `WITH ${VISIBLE} SELECT req.id AS request_id, req.title, req.company_name AS client_name, min(s.scheduled_for) AS scheduled_for FROM scheduled_reminders s JOIN req ON req.id = s.request_id WHERE s.status = 'scheduled' AND s.audience = 'client' AND NOT req.reminders_paused GROUP BY req.id, req.title, req.company_name ORDER BY 4 LIMIT 6`,
};
export const CALENDAR = {
  requests: `WITH ${VISIBLE} SELECT req.id, req.title, req.company_name AS client_name, req.due_date AS date, req.status, req.priority, req.status IN ${OPEN_SQL} AND req.due_date < req.today AS overdue FROM req WHERE req.status <> 'cancelled' AND req.due_date BETWEEN $4 AND $5 AND ($6::uuid IS NULL OR req.client_id = $6) AND ($7::uuid IS NULL OR req.assigned_user_id = $7) AND (cardinality($8::text[]) = 0 OR req.status = ANY($8)) AND (cardinality($9::text[]) = 0 OR req.priority = ANY($9)) ORDER BY req.due_date LIMIT 1000`,
  reminders: `WITH ${VISIBLE} SELECT s.id, req.id AS request_id, req.title, req.company_name AS client_name, (s.scheduled_for AT TIME ZONE $3)::date AS date, s.audience, req.status, req.priority FROM scheduled_reminders s JOIN req ON req.id = s.request_id WHERE s.status = 'scheduled' AND NOT req.reminders_paused AND (s.scheduled_for AT TIME ZONE $3)::date BETWEEN $4 AND $5 AND ($6::uuid IS NULL OR req.client_id = $6) AND ($7::uuid IS NULL OR req.assigned_user_id = $7) AND (cardinality($8::text[]) = 0 OR req.status = ANY($8)) AND (cardinality($9::text[]) = 0 OR req.priority = ANY($9)) ORDER BY s.scheduled_for LIMIT 1000`,
  reviews: `WITH ${VISIBLE} SELECT req.id, req.title, req.company_name AS client_name, (min(d.submitted_at) AT TIME ZONE $3)::date AS date, count(*) AS documents, req.status, req.priority FROM documents d JOIN req ON req.id = d.request_id WHERE d.status = 'under_review' AND d.deleted_at IS NULL AND ($6::uuid IS NULL OR req.client_id = $6) AND ($7::uuid IS NULL OR req.assigned_user_id = $7) AND (cardinality($8::text[]) = 0 OR req.status = ANY($8)) AND (cardinality($9::text[]) = 0 OR req.priority = ANY($9)) GROUP BY req.id, req.title, req.company_name, req.status, req.priority HAVING (min(d.submitted_at) AT TIME ZONE $3)::date BETWEEN $4 AND $5`,
};
export const SEARCH = {
  clients: `WITH ${VISIBLE} SELECT id, company_name AS title, client_code || ' · ' || contact_person AS subtitle, '/clients/' || id AS link FROM vis WHERE $3::text IS NOT NULL AND (company_name ILIKE $4 OR contact_person ILIKE $4 OR email ILIKE $4 OR client_code ILIKE $4) ORDER BY company_name LIMIT 5`,
  requests: `WITH ${VISIBLE} SELECT r.id, r.title, vis.company_name AS subtitle, '/requests/' || r.id AS link FROM document_requests r JOIN vis ON vis.id = r.client_id WHERE $3::text IS NOT NULL AND (r.title ILIKE $4 OR vis.company_name ILIKE $4) ORDER BY r.created_at DESC LIMIT 5`,
  documents: `WITH ${VISIBLE} SELECT d.id, d.display_name AS title, vis.company_name AS subtitle, '/review/' || d.id AS link FROM documents d JOIN vis ON vis.id = d.client_id JOIN document_versions v ON v.document_id = d.id AND v.version_number = d.current_version WHERE $3::text IS NOT NULL AND d.deleted_at IS NULL AND (d.display_name ILIKE $4 OR v.original_filename ILIKE $4) ORDER BY d.created_at DESC LIMIT 5`,
};
