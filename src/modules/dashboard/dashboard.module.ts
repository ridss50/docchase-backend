import { Controller, Get, Injectable, Module, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { addDays, diffDays, upcomingOccurrences, type Priority, type RecurrenceRule, type RequestStatus } from '@docchase/shared';
import type { CalendarEvent, Dashboard, DashboardCard } from '@docchase/types';
import { calendarQuery, rangeQuery } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx } from '../../common/decorators';
import { ZQuery } from '../../common/zod';
import { DatabaseService, type SqlValue } from '../../database/database.service';
import { likePattern } from '../../database/sql';
import { CALENDAR, CARDS, MONTHLY, SEARCH, STATUS, WIDGETS, WORKLOAD } from './dashboard.queries';

type Monthly = { month: string; uploaded: number; approved: number; received: number; pending: number; days: number | null; overdue: number };
interface EventRow { id: string; requestId?: string; title: string; clientName: string; date: string; status: RequestStatus; priority: Priority; overdue?: boolean; audience?: string; documents?: number }

@Injectable()
export class DashboardService {
  constructor(private readonly db: DatabaseService) {}
  private base(ctx: AuthContext): SqlValue[] { return [ctx.organizationId, ctx.scopeUserId, ctx.timezone]; }

  async overview(ctx: AuthContext, from: string, to: string): Promise<Dashboard> {
    const base = this.base(ctx);
    const length = diffDays(to, from) + 1;
    const widget = <K extends keyof typeof WIDGETS & keyof Dashboard>(k: K): Promise<Dashboard[K]> => this.db.many(WIDGETS[k], base) as unknown as Promise<Dashboard[K]>;
    const [c, monthly, statusDistribution, workload, recentUploads, upcomingDeadlines, overdueClients, pendingApprovals, recentActivity, attention, scheduledReminders] = await Promise.all([
      this.db.get<Record<string, number | null>>(CARDS, [...base, from, to, addDays(from, -length), addDays(from, -1)]), this.db.many<Monthly>(MONTHLY, [...base, to]),
      this.db.many<Dashboard['statusDistribution'][number]>(STATUS, base), this.db.many<Dashboard['workload'][number]>(WORKLOAD, base),
      widget('recentUploads'), widget('upcomingDeadlines'), widget('overdueClients'), widget('pendingApprovals'), widget('recentActivity'), widget('attention'), widget('scheduledReminders'),
    ]);
    const card = (key: string, label: string, value: number | null | undefined, previous: number | null | undefined, href: string, extra: Partial<DashboardCard> = {}): DashboardCard => ({ key, label, value: value ?? 0, previous: previous ?? null, href, ...extra });
    return {
      cards: [
        card('activeClients', 'Active clients', c.activeClients, c.activeClientsPrev, '/clients?status=active,onboarding'),
        card('activeRequests', 'Active requests', c.activeRequests, c.activeRequestsPrev, '/requests?open=true'),
        card('pendingDocuments', 'Pending documents', c.pendingDocuments, null, '/reminders'),
        card('overdue', 'Overdue requests', c.overdue, c.overduePrev, '/requests?overdue=true', { lowerIsBetter: true }),
        card('awaitingReview', 'Awaiting review', c.awaitingReview, null, '/review'),
        card('completed', 'Completed requests', c.completed, c.completedPrev, `/requests?status=completed&completedFrom=${from}&completedTo=${to}`),
        card('rejected', 'Rejected documents', c.rejected, null, '/documents?status=rejected', { lowerIsBetter: true }),
        card('completionRate', 'Completion rate', c.rate, c.ratePrev, '/reports?report=client-completion', { unit: 'percent' }),
      ],
      collectionTrend: monthly.map(({ month, uploaded, approved }) => ({ month, uploaded, approved })), receivedVsPending: monthly.map(({ month, received, pending }) => ({ month, received, pending })),
      collectionTime: monthly.map(({ month, days }) => ({ month, days })), overdueTrend: monthly.map(({ month, overdue }) => ({ month, overdue })),
      statusDistribution, workload, recentUploads, upcomingDeadlines, overdueClients, pendingApprovals, recentActivity, attention, scheduledReminders,
    };
  }
  async calendar(ctx: AuthContext, q: z.output<typeof calendarQuery>): Promise<CalendarEvent[]> {
    const params: SqlValue[] = [...this.base(ctx), q.from, q.to, q.clientId, q.assignedUserId, q.status, q.priority];
    const [requests, reminders, reviews, schedules] = await Promise.all([
      this.db.many<EventRow>(CALENDAR.requests, params), this.db.many<EventRow>(CALENDAR.reminders, params), this.db.many<EventRow>(CALENDAR.reviews, params),
      q.status.length || q.priority.length ? [] : this.db.many<RecurrenceRule & { id: string; name: string; nextRunOn: string; clients: number }>(
        `SELECT rr.id, rr.name, rr.frequency, rr.generation_day, rr.start_date, rr.end_date, rr.period_rule, rr.due_rule, rr.due_value, rr.next_run_on, (SELECT count(*) FROM recurring_request_clients rc WHERE rc.recurring_request_id = rr.id) AS clients
         FROM recurring_requests rr WHERE rr.organization_id = $1 AND rr.status = 'active' AND rr.next_run_on IS NOT NULL AND ($3::uuid IS NULL OR rr.assigned_user_id = $3)
           AND EXISTS (SELECT 1 FROM recurring_request_clients rc WHERE rc.recurring_request_id = rr.id AND ($4::uuid IS NULL OR rc.client_id = $4) AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM client_assignments sc WHERE sc.client_id = rc.client_id AND sc.user_id = $2)))`, [ctx.organizationId, ctx.scopeUserId, q.assignedUserId, q.clientId]),
    ]);
    const common = (r: EventRow) => ({ date: r.date, subtitle: r.title, priority: r.priority, status: r.status });
    return [
      ...requests.map((r): CalendarEvent => ({ id: `due:${r.id}`, type: r.overdue ? 'overdue' : 'deadline', title: r.clientName, link: `/requests/${r.id}`, ...common(r) })),
      ...reminders.map((r): CalendarEvent => ({ id: `rem:${r.id}`, type: 'reminder', title: `${r.audience === 'accountant' ? 'Escalation' : 'Reminder'}: ${r.clientName}`, link: `/requests/${r.requestId}`, ...common(r) })),
      ...reviews.map((r): CalendarEvent => ({ id: `rev:${r.id}`, type: 'review', title: `Review ${r.documents} for ${r.clientName}`, link: `/requests/${r.id}`, ...common(r) })),
      ...schedules.flatMap((s) => upcomingOccurrences(s, s.nextRunOn > q.from ? s.nextRunOn : q.from, 60).filter((o) => o.runOn <= q.to).map((o): CalendarEvent => ({ id: `run:${s.id}:${o.runOn}`, type: 'recurring', date: o.runOn, title: s.name, subtitle: `${s.clients} client${s.clients === 1 ? '' : 's'}`, link: `/recurring?open=${s.id}` }))),
    ].sort((a, b) => a.date.localeCompare(b.date));
  }
  async search(ctx: AuthContext, term: string) {
    if (term.trim().length < 2) return { clients: [], requests: [], documents: [] };
    const params = [...this.base(ctx), likePattern(term.trim().slice(0, 100))];
    const [clients, requests, documents] = await Promise.all([this.db.many(SEARCH.clients, params), this.db.many(SEARCH.requests, params), this.db.many(SEARCH.documents, params)]);
    return { clients, requests, documents };
  }
}
@ApiTags('dashboard')
@Controller()
export class DashboardController {
  constructor(private readonly service: DashboardService) {}
  @Get('dashboard') overview(@Ctx() ctx: AuthContext, @ZQuery(rangeQuery) q: z.output<typeof rangeQuery>) { return this.service.overview(ctx, q.from, q.to); }
  @Get('calendar') calendar(@Ctx() ctx: AuthContext, @ZQuery(calendarQuery) q: z.output<typeof calendarQuery>) { return this.service.calendar(ctx, q); }
  @Get('search') search(@Ctx() ctx: AuthContext, @Query('q') q?: string) { return this.service.search(ctx, String(q ?? '')); }
}
@Module({ controllers: [DashboardController], providers: [DashboardService] })
export class DashboardModule {}
