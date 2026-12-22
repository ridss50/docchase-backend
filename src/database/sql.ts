import type { PageMeta } from '@docchase/types';
import type { AuthContext } from '../common/context';
import { AppError } from '../common/errors';
import type { DatabaseService, SqlValue } from './database.service';

/** Collects parameters for hand-written SQL so dynamic values are always bound, never interpolated. */
export class Params {
  readonly values: SqlValue[] = [];
  add(value: SqlValue): string { this.values.push(value); return `$${this.values.length}`; }
}

export interface ListQuery { page: number; pageSize: number; sort?: string | undefined; order: 'asc' | 'desc' }

/** Runs a listing with allowlisted sorting and a window count, so paging and totals come from one query. */
export async function paginate<T>(
  db: DatabaseService,
  o: { select: string; from: string; where: string[]; params: Params; query: ListQuery; sortable: Record<string, string>; defaultSort: string; tieBreaker: string },
): Promise<{ data: T[]; meta: PageMeta }> {
  const { query, params } = o;
  if (query.sort && !(query.sort in o.sortable)) throw AppError.badRequest(`Cannot sort by "${query.sort}"`);
  const direction = query.order === 'desc' ? 'DESC' : 'ASC';
  const orderBy = query.sort ? `${o.sortable[query.sort]} ${direction} NULLS LAST` : o.defaultSort;
  const where = o.where.length ? `WHERE ${o.where.join(' AND ')}` : '';
  const countParams = [...params.values];
  const limit = params.add(query.pageSize);
  const offset = params.add((query.page - 1) * query.pageSize);
  const rows = await db.many<T & { fullCount?: number }>(
    `SELECT ${o.select}, count(*) OVER() AS full_count FROM ${o.from} ${where} ORDER BY ${orderBy}, ${o.tieBreaker} LIMIT ${limit} OFFSET ${offset}`,
    params.values,
  );
  let total = rows[0]?.fullCount ?? 0;
  if (!rows.length && query.page > 1) total = (await db.get<{ n: number }>(`SELECT count(*) AS n FROM ${o.from} ${where}`, countParams)).n;
  for (const row of rows) delete row.fullCount;
  return { data: rows, meta: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) } };
}

export const likePattern = (search: string): string => `%${search.replace(/[\\%_]/g, '\\$&')}%`;

/** Accountants without `clients.view_all` only ever see clients assigned to them. */
export const clientScope = (p: Params, ctx: AuthContext, clientIdColumn: string): string[] =>
  ctx.scopeUserId
    ? [`EXISTS (SELECT 1 FROM client_assignments sc WHERE sc.client_id = ${clientIdColumn} AND sc.user_id = ${p.add(ctx.scopeUserId)})`]
    : [];

/** Per-request progress. Mirrors calculateProgress() in @docchase/shared. */
export const progressLateral = (requestId: string, alias = 'p'): string => `
  LEFT JOIN LATERAL (
    SELECT x.*, CASE WHEN x.required_total > 0 THEN round(100.0 * x.submitted_count / x.required_total) ELSE 0 END AS submission_percent,
      CASE WHEN x.required_total > 0 THEN round(100.0 * x.approved_count / x.required_total) ELSE 0 END AS approval_percent
    FROM (
      SELECT count(*) AS required_total,
        count(*) FILTER (WHERE ri.status IN ('uploaded', 'under_review', 'approved')) AS submitted_count,
        count(*) FILTER (WHERE ri.status = 'approved') AS approved_count,
        count(*) FILTER (WHERE ri.status IN ('pending', 'rejected')) AS missing_count,
        count(*) FILTER (WHERE ri.status = 'rejected') AS rejected_count
      FROM request_items ri WHERE ri.request_id = ${requestId} AND ri.is_required AND ri.status <> 'not_applicable'
    ) x
  ) ${alias} ON true`;
export const progressColumns = (alias = 'p'): string =>
  ['required_total', 'submitted_count', 'approved_count', 'missing_count', 'rejected_count', 'submission_percent', 'approval_percent'].map((c) => `${alias}.${c}`).join(', ');

/** "Today" in the organization's own timezone. */
export const orgToday = (orgIdExpr: string): string => `(now() AT TIME ZONE (SELECT os.timezone FROM organization_settings os WHERE os.organization_id = ${orgIdExpr}))::date`;
export const OPEN_SQL = `('sent', 'viewed', 'in_progress', 'submitted', 'under_review', 'changes_requested')`;
