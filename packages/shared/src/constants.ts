export const REQUEST_STATUSES = [
  'draft', 'sent', 'viewed', 'in_progress', 'submitted', 'under_review', 'changes_requested', 'completed', 'cancelled',
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
/** Statuses in which a client may still act on the request. */
export const OPEN_REQUEST_STATUSES: readonly RequestStatus[] = [
  'sent', 'viewed', 'in_progress', 'submitted', 'under_review', 'changes_requested',
];

export const ITEM_STATUSES = ['pending', 'uploaded', 'under_review', 'approved', 'rejected', 'not_applicable'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const DOCUMENT_STATUSES = ['uploaded', 'under_review', 'approved', 'rejected'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const VALIDATION_STATUSES = ['pending', 'passed', 'warning', 'failed', 'manual_review'] as const;
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number];

export const CLIENT_STATUSES = ['active', 'inactive', 'onboarding', 'archived'] as const;
export type ClientStatus = (typeof CLIENT_STATUSES)[number];

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'half_yearly', 'annually'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const PERIOD_RULES = ['previous', 'current', 'next'] as const;
export type PeriodRule = (typeof PERIOD_RULES)[number];
export const DUE_RULES = ['day_of_month', 'days_after'] as const;
export type DueRule = (typeof DUE_RULES)[number];

export const REJECTION_REASONS = {
  incorrect_document: 'Incorrect document',
  incorrect_month: 'Incorrect month',
  incorrect_year: 'Incorrect year',
  missing_pages: 'Missing pages',
  blurry: 'Blurry document',
  unreadable: 'Unreadable document',
  incomplete: 'Incomplete information',
  duplicate: 'Duplicate document',
  incorrect_client: 'Incorrect client',
  other: 'Other',
} as const;
export type RejectionReason = keyof typeof REJECTION_REASONS;

export const FILE_FORMATS = ['pdf', 'jpg', 'jpeg', 'png', 'xlsx', 'csv', 'docx'] as const;
export type FileFormat = (typeof FILE_FORMATS)[number];
export const MAX_FILE_SIZE_MB = 25;

export const DATE_FORMATS = ['dd MMM yyyy', 'MMM d, yyyy', 'dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

export const BUSINESS_TYPES = ['Accounting firm', 'CPA firm', 'Chartered accountants', 'Bookkeeping agency', 'Tax consultancy', 'Financial consultancy', 'Outsourced accounting'] as const;
export const COMPANY_SIZES = ['1', '2-10', '11-50', '51-200', '200+'] as const;
export const CLIENT_BUSINESS_TYPES = ['Sole proprietor', 'Partnership', 'Limited company', 'Corporation', 'LLC', 'Non-profit', 'Individual', 'Other'] as const;

export const PERMISSIONS = {
  'clients.view_all': 'View every client (otherwise only assigned clients)',
  'clients.manage': 'Create, edit, import and archive clients',
  'clients.assign': 'Assign accountants to clients',
  'requests.manage': 'Create, edit and send document requests',
  'requests.reopen': 'Reopen completed requests',
  'documents.review': 'Approve, reject and waive documents',
  'documents.manage': 'Upload, rename, archive and restore documents',
  'templates.manage': 'Create and edit request templates',
  'automation.manage': 'Manage recurring requests and email templates',
  'reminders.manage': 'Pause, resume and send reminders',
  'reports.view': 'View and export reports',
  'team.view': 'View team members and workload',
  'team.manage': 'Invite, deactivate and change team roles',
  'activity.view': 'View organization activity logs',
  'settings.manage': 'Change organization settings and branding',
  'permissions.manage': 'Change role permissions',
} as const;
export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export const ROLE_KEYS = ['owner', 'admin', 'accountant'] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];
export const ROLE_LABELS: Record<RoleKey, string> = { owner: 'Organization Owner', admin: 'Admin', accountant: 'Accountant' };
export const DEFAULT_ROLE_PERMISSIONS: Record<RoleKey, Permission[]> = {
  owner: ALL_PERMISSIONS,
  admin: [
    'clients.view_all', 'clients.manage', 'clients.assign', 'requests.manage', 'requests.reopen', 'documents.review',
    'documents.manage', 'templates.manage', 'automation.manage', 'reminders.manage', 'reports.view', 'team.view', 'activity.view',
  ],
  accountant: ['requests.manage', 'documents.review', 'documents.manage', 'reminders.manage'],
};

export const NOTIFICATION_TYPES = {
  document_uploaded: 'New document uploaded',
  request_submitted: 'Request submitted',
  document_approved: 'Document approved',
  document_rejected: 'Document rejected',
  client_comment: 'Client comment received',
  deadline_approaching: 'Deadline approaching',
  request_overdue: 'Request overdue',
  member_assigned: 'Team member assigned',
  recurring_generated: 'Recurring request generated',
  email_failed: 'Email delivery failed',
  link_requested: 'Client asked for a new portal link',
  reminder_escalation: 'Reminder escalated to accountant',
} as const;
export type NotificationType = keyof typeof NOTIFICATION_TYPES;

export const DEFAULT_CATEGORIES = [
  'Banking', 'Sales', 'Purchases', 'Expenses', 'Payroll', 'Tax', 'Loans', 'Fixed Assets', 'Legal & Corporate', 'Identification', 'Other',
] as const;

/** Offsets are days relative to the due date; negative values are before the deadline. */
export const DEFAULT_REMINDER_OFFSETS = [-3, -1, 0, 2, 5, 10];
export const DEFAULT_ESCALATION_OFFSET = 10;
