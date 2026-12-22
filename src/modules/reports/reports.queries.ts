import type { ReportColumn } from '@docchase/types';
import { OPEN_SQL } from '../../database/sql';

/**
 * $1 organization, $2 scope user or null, $3 timezone, $4 from, $5 to, $6 client, $7 accountant, $8 category, $9 statuses.
 * `req` holds sent requests created in the range. `docs` holds documents of visible clients that match the filters.
 */
const BASE = `WITH vis AS (SELECT c.* FROM clients c WHERE c.organization_id = $1 AND ($6::uuid IS NULL OR c.id = $6) AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM client_assignments sc WHERE sc.client_id = c.id AND sc.user_id = $2))),
  allreq AS (SELECT r.*, vis.company_name, u.full_name AS accountant, (now() AT TIME ZONE $3)::date AS today FROM document_requests r JOIN vis ON vis.id = r.client_id LEFT JOIN users u ON u.id = r.assigned_user_id
    WHERE r.sent_at IS NOT NULL AND ($7::uuid IS NULL OR r.assigned_user_id = $7) AND (cardinality($9::text[]) = 0 OR r.status = ANY($9)) AND ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM request_items i WHERE i.request_id = r.id AND i.category_id = $8))),
  req AS (SELECT * FROM allreq WHERE (created_at AT TIME ZONE $3)::date BETWEEN $4 AND $5),
  docs AS (SELECT d.*, vis.company_name FROM documents d JOIN vis ON vis.id = d.client_id LEFT JOIN document_requests r ON r.id = d.request_id WHERE ($7::uuid IS NULL OR r.assigned_user_id = $7) AND ($8::uuid IS NULL OR d.category_id = $8) AND (cardinality($9::text[]) = 0 OR r.status = ANY($9)))`;
const LIMIT = 'LIMIT 5000';
const col = (key: string, label: string, type: ReportColumn['type'] = 'text'): ReportColumn => ({ key, label, type });
const DAYS = (a: string, b: string): string => `round(avg(extract(epoch FROM ${a} - ${b}) / 86400)::numeric, 1)`;

export const REPORTS: Record<string, { title: string; formula: string; columns: ReportColumn[]; sql: string }> = {
  'client-completion': {
    title: 'Client completion', formula: 'Submission % = received required items ÷ required items that are not waived. Approval % = approved required items ÷ the same total. Requests created in the date range.',
    columns: [col('client', 'Client'), col('requests', 'Requests', 'number'), col('completed', 'Completed', 'number'), col('requiredItems', 'Required items', 'number'), col('submissionPercent', 'Submitted', 'percent'), col('approvalPercent', 'Approved', 'percent')],
    sql: `${BASE} SELECT req.company_name AS client, count(DISTINCT req.id) AS requests, count(DISTINCT req.id) FILTER (WHERE req.status = 'completed') AS completed, count(i.id) AS required_items,
      round(100.0 * count(i.id) FILTER (WHERE i.status IN ('uploaded', 'under_review', 'approved')) / NULLIF(count(i.id), 0)) AS submission_percent, round(100.0 * count(i.id) FILTER (WHERE i.status = 'approved') / NULLIF(count(i.id), 0)) AS approval_percent
      FROM req LEFT JOIN request_items i ON i.request_id = req.id AND i.is_required AND i.status <> 'not_applicable' WHERE req.status <> 'cancelled' GROUP BY req.client_id, req.company_name ORDER BY submission_percent NULLS LAST, client ${LIMIT}`,
  },
  'missing-documents': {
    title: 'Missing documents', formula: 'Required items that are pending or rejected, in open requests created in the date range. Days late = today − due date, never below zero.',
    columns: [col('client', 'Client'), col('request', 'Request'), col('document', 'Document'), col('category', 'Category'), col('status', 'Status'), col('dueDate', 'Due', 'date'), col('daysLate', 'Days late', 'number')],
    sql: `${BASE} SELECT req.company_name AS client, req.title AS request, i.name AS document, dc.name AS category, i.status, req.due_date, GREATEST(req.today - req.due_date, 0) AS days_late FROM req JOIN request_items i ON i.request_id = req.id LEFT JOIN document_categories dc ON dc.id = i.category_id
      WHERE req.status IN ${OPEN_SQL} AND i.is_required AND i.status IN ('pending', 'rejected') AND ($8::uuid IS NULL OR i.category_id = $8) ORDER BY req.due_date, client, i.position ${LIMIT}`,
  },
  'overdue-requests': {
    title: 'Overdue requests', formula: 'Open requests whose due date is before today in the organization timezone. Requests created in the date range.',
    columns: [col('client', 'Client'), col('request', 'Request'), col('accountant', 'Accountant'), col('status', 'Status'), col('dueDate', 'Due', 'date'), col('daysLate', 'Days late', 'number'), col('missing', 'Missing', 'number')],
    sql: `${BASE} SELECT company_name AS client, title AS request, accountant, status, due_date, today - due_date AS days_late, (SELECT count(*) FROM request_items i WHERE i.request_id = req.id AND i.is_required AND i.status IN ('pending', 'rejected')) AS missing FROM req WHERE status IN ${OPEN_SQL} AND due_date < today ORDER BY due_date ${LIMIT}`,
  },
  'rejected-documents': {
    title: 'Rejected documents', formula: 'Every rejection decision made in the date range, including documents that were replaced later.',
    columns: [col('client', 'Client'), col('document', 'Document'), col('version', 'Version', 'number'), col('reason', 'Reason'), col('reviewer', 'Reviewer'), col('rejectedOn', 'Rejected', 'date'), col('currentStatus', 'Status now')],
    sql: `${BASE} SELECT docs.company_name AS client, docs.display_name AS document, v.version_number AS version, rv.reason, u.full_name AS reviewer, (rv.created_at AT TIME ZONE $3)::date AS rejected_on, docs.status AS current_status FROM document_reviews rv JOIN docs ON docs.id = rv.document_id JOIN document_versions v ON v.id = rv.version_id JOIN users u ON u.id = rv.reviewer_id
      WHERE rv.decision = 'rejected' AND (rv.created_at AT TIME ZONE $3)::date BETWEEN $4 AND $5 ORDER BY rv.created_at DESC ${LIMIT}`,
  },
  'collection-time': {
    title: 'Document collection time', formula: 'Average, fastest and slowest number of days from sending a request to the first upload of each document, grouped by category.',
    columns: [col('category', 'Category'), col('documents', 'Documents', 'number'), col('averageDays', 'Average days', 'number'), col('fastestDays', 'Fastest', 'number'), col('slowestDays', 'Slowest', 'number')],
    sql: `${BASE} SELECT COALESCE(dc.name, 'Uncategorized') AS category, count(*) AS documents, ${DAYS('v.created_at', 'req.sent_at')} AS average_days, round(min(extract(epoch FROM v.created_at - req.sent_at) / 86400)::numeric, 1) AS fastest_days, round(max(extract(epoch FROM v.created_at - req.sent_at) / 86400)::numeric, 1) AS slowest_days
      FROM req JOIN docs ON docs.request_id = req.id JOIN document_versions v ON v.document_id = docs.id AND v.version_number = 1 LEFT JOIN document_categories dc ON dc.id = docs.category_id WHERE docs.deleted_at IS NULL GROUP BY dc.name ORDER BY average_days DESC ${LIMIT}`,
  },
  'accountant-workload': {
    title: 'Accountant workload', formula: 'Open, overdue and waiting-for-review counts are as of now. Completed counts requests created in the date range.',
    columns: [col('accountant', 'Accountant'), col('clients', 'Clients', 'number'), col('open', 'Open requests', 'number'), col('overdue', 'Overdue', 'number'), col('awaitingReview', 'Awaiting review', 'number'), col('completed', 'Completed', 'number')],
    sql: `${BASE} SELECT COALESCE(accountant, 'Unassigned') AS accountant, count(DISTINCT client_id) AS clients, count(*) FILTER (WHERE status IN ${OPEN_SQL}) AS open, count(*) FILTER (WHERE status IN ${OPEN_SQL} AND due_date < today) AS overdue,
      COALESCE(sum((SELECT count(*) FROM documents d WHERE d.request_id = allreq.id AND d.status = 'under_review' AND d.deleted_at IS NULL)), 0) AS awaiting_review, count(*) FILTER (WHERE status = 'completed' AND (created_at AT TIME ZONE $3)::date BETWEEN $4 AND $5) AS completed FROM allreq GROUP BY accountant ORDER BY open DESC ${LIMIT}`,
  },
  'reminder-effectiveness': {
    title: 'Reminder effectiveness', formula: 'A reminder counts as effective when the client uploads to the same request within 3 days after it was sent. Reminders sent in the date range.',
    columns: [col('timing', 'Timing'), col('sent', 'Sent', 'number'), col('followedByUpload', 'Followed by upload', 'number'), col('effectiveness', 'Effectiveness', 'percent')],
    sql: `${BASE}, x AS (SELECT s.kind, s.offset_days, EXISTS (SELECT 1 FROM documents d JOIN document_versions v ON v.document_id = d.id WHERE d.request_id = s.request_id AND v.uploaded_by_user_id IS NULL AND v.created_at BETWEEN s.processed_at AND s.processed_at + interval '3 days') AS hit
        FROM scheduled_reminders s JOIN allreq ON allreq.id = s.request_id WHERE s.audience = 'client' AND s.status = 'sent' AND (s.processed_at AT TIME ZONE $3)::date BETWEEN $4 AND $5)
      SELECT CASE WHEN kind = 'manual' THEN 'Manual' WHEN offset_days < 0 THEN -offset_days || ' days before' WHEN offset_days = 0 THEN 'On the deadline' ELSE offset_days || ' days after' END AS timing, count(*) AS sent, count(*) FILTER (WHERE hit) AS followed_by_upload, round(100.0 * count(*) FILTER (WHERE hit) / NULLIF(count(*), 0)) AS effectiveness
      FROM x GROUP BY kind, offset_days ORDER BY kind, offset_days ${LIMIT}`,
  },
  'monthly-collection': {
    title: 'Monthly document collection', formula: 'Files uploaded (every version), approvals and rejections, counted in the month they happened.',
    columns: [col('month', 'Month'), col('uploaded', 'Uploaded', 'number'), col('approved', 'Approved', 'number'), col('rejected', 'Rejected', 'number')],
    sql: `${BASE}, e AS (SELECT v.created_at, 'uploaded' AS kind FROM document_versions v JOIN docs ON docs.id = v.document_id UNION ALL SELECT rv.created_at, rv.decision FROM document_reviews rv JOIN docs ON docs.id = rv.document_id)
      SELECT to_char(created_at AT TIME ZONE $3, 'YYYY-MM') AS month, count(*) FILTER (WHERE kind = 'uploaded') AS uploaded, count(*) FILTER (WHERE kind = 'approved') AS approved, count(*) FILTER (WHERE kind = 'rejected') AS rejected FROM e WHERE (created_at AT TIME ZONE $3)::date BETWEEN $4 AND $5 GROUP BY 1 ORDER BY 1 ${LIMIT}`,
  },
  'client-response-time': {
    title: 'Client response time', formula: 'Average days from sending a request to the first upload and to submission. Late = submitted after the due date, or overdue and still not submitted.',
    columns: [col('client', 'Client'), col('requests', 'Requests', 'number'), col('daysToFirstUpload', 'Days to first upload', 'number'), col('daysToSubmit', 'Days to submit', 'number'), col('late', 'Late', 'number')],
    sql: `${BASE} SELECT company_name AS client, count(*) AS requests, ${DAYS('first_upload_at', 'sent_at')} AS days_to_first_upload, ${DAYS('submitted_at', 'sent_at')} AS days_to_submit, count(*) FILTER (WHERE COALESCE((submitted_at AT TIME ZONE $3)::date, today) > due_date AND status <> 'cancelled') AS late FROM req GROUP BY client_id, company_name ORDER BY days_to_first_upload DESC NULLS LAST ${LIMIT}`,
  },
  'storage-usage': {
    title: 'Storage usage', formula: 'Total size of every stored version, including archived and trashed documents, uploaded in the date range.',
    columns: [col('client', 'Client'), col('documents', 'Documents', 'number'), col('versions', 'Versions', 'number'), col('size', 'Size', 'bytes')],
    sql: `${BASE} SELECT docs.company_name AS client, count(DISTINCT docs.id) AS documents, count(*) AS versions, sum(v.size_bytes) AS size FROM docs JOIN document_versions v ON v.document_id = docs.id WHERE (v.created_at AT TIME ZONE $3)::date BETWEEN $4 AND $5 GROUP BY docs.client_id, docs.company_name ORDER BY size DESC ${LIMIT}`,
  },
};
export const METRICS = `${BASE} SELECT (SELECT count(*) FROM req) AS total_created, (SELECT count(*) FROM req WHERE status = 'completed') AS total_completed, (SELECT ${DAYS('completed_at', 'sent_at')} FROM req WHERE status = 'completed') AS avg_days_to_complete,
  (SELECT round(100.0 * count(*) FILTER (WHERE (completed_at AT TIME ZONE $3)::date <= due_date) / NULLIF(count(*), 0)) FROM req WHERE status = 'completed') AS on_time_rate,
  (SELECT round(100.0 * count(*) FILTER (WHERE rv.decision = 'approved') / NULLIF(count(*), 0)) FROM req JOIN docs ON docs.request_id = req.id JOIN document_versions v ON v.document_id = docs.id AND v.version_number = 1 JOIN LATERAL (SELECT decision FROM document_reviews WHERE version_id = v.id ORDER BY created_at LIMIT 1) rv ON true) AS first_pass_approval_rate,
  (SELECT count(*) FROM scheduled_reminders s JOIN req ON req.id = s.request_id WHERE s.audience = 'client' AND s.status = 'sent') AS reminders_sent,
  (SELECT round((SELECT count(*) FROM scheduled_reminders s JOIN req ON req.id = s.request_id WHERE s.audience = 'client' AND s.status = 'sent')::numeric / NULLIF((SELECT count(*) FROM req), 0), 1)) AS avg_reminders_per_request,
  (SELECT count(*) FROM req JOIN request_items i ON i.request_id = req.id WHERE req.status IN ${OPEN_SQL} AND i.is_required AND i.status IN ('pending', 'rejected') AND ($8::uuid IS NULL OR i.category_id = $8)) AS missing_documents,
  (SELECT count(*) FROM req JOIN docs ON docs.request_id = req.id JOIN document_reviews rv ON rv.document_id = docs.id WHERE rv.decision = 'rejected') AS rejected_documents,
  (SELECT count(*) FROM (SELECT client_id FROM req WHERE status <> 'cancelled' AND COALESCE((submitted_at AT TIME ZONE $3)::date, today) > due_date GROUP BY client_id HAVING count(*) >= 2) l) AS repeat_late_clients`;
