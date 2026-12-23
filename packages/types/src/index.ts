import type {
  ClientStatus, DateFormat, DocumentStatus, DueRule, EmailType, FileFormat, Frequency, ItemStatus, NotificationType, PeriodRule, Permission, Priority, RequestStatus, RoleKey, ValidationStatus,
} from '@docchase/shared';

/** Response contracts shared by the API and the web app. Timestamps are ISO strings once serialized. */
export interface PageMeta { page: number; pageSize: number; total: number; totalPages: number }
export interface Page<T> { data: T[]; meta: PageMeta }
export interface ApiErrorBody { error: { code: string; message: string; details?: { path: string; message: string }[]; requestId?: string } }

export interface Organization {
  id: string; name: string; businessType: string | null; companySize: string | null; contactEmail: string | null; phone: string | null; website: string | null;
  address: string | null; brandColor: string; hasLogo: boolean; onboardingStep: number; onboardingCompletedAt: string | null;
}
export interface OrganizationSettings {
  timezone: string; dateFormat: DateFormat; currency: string; financialYearStartMonth: number; emailSignature: string; portalWelcomeMessage: string; portalTokenTtlDays: number;
  defaultMaxFileSizeMb: number; reminderHour: number; excludeWeekends: boolean; maxReminders: number; ocrEnabled: boolean; retentionMonths: number | null;
  /** Scheduled reminders and recurring requests for this organization (the server must also have automation enabled). */
  automationEnabled: boolean; quietHoursStart: number | null; quietHoursEnd: number | null; overdueRepeatDays: number | null;
}
export interface Me {
  csrfToken: string;
  user: { id: string; email: string; fullName: string; jobTitle: string | null; phone: string | null; emailVerified: boolean };
  organization: Organization | null; settings: OrganizationSettings | null; role: RoleKey | null; permissions: Permission[];
  memberships: { organizationId: string; name: string; role: RoleKey }[];
  preferences: { theme: 'light' | 'dark' | 'system'; mutedNotifications: NotificationType[] };
  devTools: boolean;
}
export interface ProgressCounts { requiredTotal: number; submittedCount: number; approvedCount: number; missingCount: number; rejectedCount: number; submissionPercent: number; approvalPercent: number }

export interface ClientRow {
  id: string; clientCode: string; companyName: string; contactPerson: string; email: string; phone: string | null; businessType: string | null; industry: string | null; country: string | null;
  currency: string; status: ClientStatus; assignedUserId: string | null; assignedUserName: string | null; tags: string[]; openRequests: number; overdueRequests: number; missingDocuments: number; nextDeadline: string | null; createdAt: string;
}
export interface ClientDetail extends ClientRow {
  address: string | null; taxId: string | null; financialYearStartMonth: number; lastSubmissionAt: string | null; submissionPercent: number; completedRequests: number; rejectedDocuments: number;
}
export interface Contact { id: string; name: string; email: string; phone: string | null; title: string | null; isPrimary: boolean; canAccessPortal: boolean }
export interface Note { id: string; body: string; authorId: string; authorName: string; createdAt: string; updatedAt: string }

export interface ChecklistItem {
  id: string; name: string; categoryId: string | null; categoryName: string | null; description: string; instructions: string; isRequired: boolean; acceptedFormats: FileFormat[]; maxFileSizeMb: number;
  allowMultiple: boolean; minFiles: number; expectedPeriodStart?: string | null; expectedPeriodEnd?: string | null; exampleFilename: string | null; exampleStorageKey?: string | null; position: number;
}
export interface Template {
  id: string; name: string; description: string; instructions: string; defaultDueDays: number; reminderOffsets: number[]; isDefault: boolean; archivedAt: string | null; updatedAt: string; itemCount: number; requiredCount: number;
}
export interface TemplateDetail extends Template { sections: { id: string; name: string; items: ChecklistItem[] }[] }

export interface RequestRow extends ProgressCounts {
  id: string; title: string; clientId: string; clientName: string; assignedUserId: string | null; assignedUserName: string | null; status: RequestStatus; priority: Priority; periodStart: string | null; periodEnd: string | null;
  dueDate: string; isOverdue: boolean; remindersPaused: boolean; archivedAt: string | null; sentAt: string | null; completedAt: string | null; createdAt: string;
}
export interface ItemDocument {
  id: string; displayName: string; status: DocumentStatus; currentVersion: number; versionId: string; originalFilename: string; extension: string; mimeType: string; sizeBytes: number; validationStatus: ValidationStatus; uploadedAt: string;
  rejectionReason: string | null; rejectionInstructions: string | null; versions: { id: string; versionNumber: number; originalFilename: string; sizeBytes: number; createdAt: string }[];
}
export interface RequestItem extends ChecklistItem { status: ItemStatus; unavailableReason: string | null; unavailableAt: string | null; waivedAt: string | null; documents: ItemDocument[] }
export interface RequestDetail extends RequestRow {
  description: string; instructions: string; internalNotes: string; templateId: string | null; recurringRequestId: string | null; reminderOffsets: number[]; escalationOffset: number | null; excludeWeekends: boolean; maxReminders: number;
  viewedAt: string | null; submittedAt: string | null; cancelledAt: string | null;
  sections: { id: string; name: string; items: RequestItem[] }[];
  recipients: { id: string; contactId: string; name: string; email: string; activeLinks: number; lastAccessAt: string | null }[];
}
export interface Comment { id: string; body: string; visibility: 'internal' | 'client'; authorName: string; fromClient: boolean; requestItemId: string | null; documentId: string | null; itemName: string | null; createdAt: string }

export interface DocumentRow {
  id: string; displayName: string; clientId: string; clientName: string; requestId: string | null; requestTitle: string | null; requestItemId: string | null; itemName: string | null; categoryId: string | null; categoryName: string | null;
  status: DocumentStatus; validationStatus: ValidationStatus; currentVersion: number; versionId: string; originalFilename: string; extension: string; mimeType: string; sizeBytes: number; periodStart: string | null; periodEnd: string | null; uploadedAt: string; submittedAt: string | null;
  uploadedByName: string | null; reviewerId: string | null; reviewerName: string | null; archivedAt: string | null; deletedAt: string | null;
}
export interface ValidationResult { checkKey: string; kind: 'deterministic' | 'heuristic'; status: ValidationStatus; message: string }
export interface DocumentVersion {
  id: string; versionNumber: number; originalFilename: string; extension: string; mimeType: string; sizeBytes: number; sha256: string; validationStatus: ValidationStatus; uploadedByName: string | null; createdAt: string;
  extracted: { textPreview?: string; pageCount?: number; detectedType?: string | null; detectedPeriods?: string[]; method?: string };
  validations: ValidationResult[]; review: { decision: 'approved' | 'rejected'; reason: string | null; instructions: string; reviewerName: string; createdAt: string } | null;
}
export interface DocumentDetail extends DocumentRow { expectedPeriodStart: string | null; expectedPeriodEnd: string | null; itemInstructions: string | null; itemStatus: ItemStatus | null; clientEmail: string; contactPerson: string; versions: DocumentVersion[]; comments: Comment[] }

export interface Recurring {
  id: string; name: string; templateId: string; templateName: string; assignedUserId: string | null; assignedUserName: string | null; frequency: Frequency; generationDay: number; periodRule: PeriodRule; dueRule: DueRule; dueValue: number;
  startDate: string; endDate: string | null; timezone: string; reminderOffsets: number[]; status: 'active' | 'paused' | 'stopped'; nextRunOn: string | null; clients: { id: string; name: string }[]; failedRuns: number; createdAt: string;
}
export interface RecurrenceRun { id: string; clientId: string; clientName: string; periodKey: string; scheduledFor: string; status: 'running' | 'succeeded' | 'failed' | 'skipped' | 'missed'; trigger: string; requestId: string | null; error: string | null; attempts: number; createdAt: string }
export interface ReminderRow {
  requestId: string; requestTitle: string; clientId: string; clientName: string; dueDate: string; status: RequestStatus; isOverdue: boolean; lastReminderAt: string | null; nextReminderAt: string | null; reminderCount: number; maxReminders: number;
  pendingDocuments: string[]; deliveryStatus: string | null; remindersPaused: boolean;
}
export interface EmailTemplate { type: EmailType; label: string; subject: string; body: string; isCustomized: boolean; updatedAt: string | null }
export type EmailDeliveryStatus = 'pending' | 'processing' | 'accepted' | 'delayed' | 'delivered' | 'failed' | 'bounced' | 'complained' | 'suppressed' | 'cancelled';
/** `status` is the original two-value summary; `deliveryStatus` distinguishes accepted by the provider from delivered. */
export interface EmailLog {
  id: string; type: string; toEmail: string; toName: string | null; subject: string; body: string; status: 'sent' | 'failed'; deliveryStatus: EmailDeliveryStatus; provider: string | null;
  attemptCount: number; lastAttemptAt: string | null; acceptedAt: string | null; deliveredAt: string | null; failedAt: string | null; error: string | null;
  clientName: string | null; requestId: string | null; requestTitle: string | null; createdAt: string; canRetry: boolean;
}
export interface Notification { id: string; type: NotificationType; title: string; body: string; link: string | null; readAt: string | null; createdAt: string }
export interface ActivityLog { id: string; actorType: 'user' | 'client' | 'system'; actorName: string; action: string; entityType: string; entityId: string | null; clientId: string | null; clientName: string | null; requestId: string | null; summary: string; changes: Record<string, unknown>; createdAt: string }

export interface TeamMember { userId: string; fullName: string; email: string; jobTitle: string | null; role: RoleKey; status: 'active' | 'inactive'; clientCount: number; openRequests: number; overdueRequests: number; pendingReviews: number; lastLoginAt: string | null; joinedAt: string }
export interface Invitation { id: string; email: string; fullName: string; role: RoleKey; invitedByName: string; expiresAt: string; isExpired: boolean; createdAt: string }

export interface BulkJob { id: string; total: number; succeeded: number; failed: number; pending: number; createdAt: string; items: { clientId: string; clientName: string; status: 'pending' | 'succeeded' | 'failed'; error: string | null; requestId: string | null }[] }

export interface DashboardCard { key: string; label: string; value: number; previous: number | null; unit?: 'percent'; href: string; lowerIsBetter?: boolean }
export interface Dashboard {
  cards: DashboardCard[];
  collectionTrend: { month: string; uploaded: number; approved: number }[]; statusDistribution: { status: RequestStatus; count: number }[];
  receivedVsPending: { month: string; received: number; pending: number }[]; collectionTime: { month: string; days: number | null }[]; overdueTrend: { month: string; overdue: number }[];
  workload: { userId: string; name: string; openRequests: number; pendingReviews: number; overdue: number }[];
  recentUploads: { id: string; name: string; clientName: string; uploadedAt: string; status: DocumentStatus }[];
  upcomingDeadlines: { id: string; title: string; clientName: string; dueDate: string; submissionPercent: number }[];
  overdueClients: { clientId: string; clientName: string; overdueRequests: number; oldestDue: string }[];
  pendingApprovals: { id: string; name: string; clientName: string; submittedAt: string | null }[];
  recentActivity: { id: string; actorName: string; summary: string; createdAt: string }[];
  attention: { clientId: string; clientName: string; reason: string }[];
  scheduledReminders: { requestId: string; title: string; clientName: string; scheduledFor: string }[];
}
export interface CalendarEvent { id: string; type: 'deadline' | 'overdue' | 'recurring' | 'reminder' | 'review'; date: string; title: string; subtitle: string; link: string; priority?: Priority; status?: RequestStatus }
export interface ReportColumn { key: string; label: string; type: 'text' | 'number' | 'percent' | 'date' | 'bytes' }
export interface Report { key: string; title: string; formula: string; columns: ReportColumn[]; rows: Record<string, string | number | null>[] }
export interface ReportMetrics { totalCreated: number; totalCompleted: number; avgDaysToComplete: number | null; onTimeRate: number | null; firstPassApprovalRate: number | null; remindersSent: number; avgRemindersPerRequest: number | null; missingDocuments: number; rejectedDocuments: number; repeatLateClients: number }

export interface PortalItem extends Omit<RequestItem, 'waivedAt' | 'exampleStorageKey' | 'documents'> { documents: Omit<ItemDocument, 'validationStatus'>[] }
export interface PortalRequest {
  csrfToken: string;
  firm: { name: string; brandColor: string; hasLogo: boolean; phone: string | null; email: string | null; website: string | null; welcomeMessage: string; dateFormat: DateFormat; timezone: string };
  accountant: { name: string; email: string } | null; contactName: string; companyName: string;
  request: { id: string; title: string; description: string; instructions: string; periodStart: string | null; periodEnd: string | null; dueDate: string; daysRemaining: number; status: RequestStatus; submittedAt: string | null } & ProgressCounts;
  sections: { id: string; name: string; items: PortalItem[] }[]; comments: Comment[]; history: { id: string; summary: string; actorName: string; createdAt: string }[];
}
