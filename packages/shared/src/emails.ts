export const EMAIL_TYPES = {
  account_verification: 'Account verification',
  password_reset: 'Password reset',
  team_invitation: 'Team invitation',
  document_request: 'Document request',
  upcoming_deadline: 'Upcoming deadline',
  overdue_reminder: 'Overdue reminder',
  document_rejection: 'Document rejection',
  resubmission_request: 'Resubmission request',
  submission_confirmation: 'Submission confirmation',
  request_completion: 'Request completion',
} as const;
export type EmailType = keyof typeof EMAIL_TYPES;

export const EMAIL_VARIABLES = {
  client_name: 'Contact name', company_name: 'Your firm name', accountant_name: 'Assigned accountant', request_title: 'Request title',
  accounting_period: 'Accounting period', due_date: 'Due date', pending_documents: 'List of missing documents',
  upload_link: 'Secure link', completion_percentage: 'Submission progress',
} as const;
export type EmailVariable = keyof typeof EMAIL_VARIABLES;
export type EmailVars = Partial<Record<EmailVariable, string>>;

const SIGN = '\n\nThank you,\n{{accountant_name}}\n{{company_name}}';
export const DEFAULT_EMAIL_TEMPLATES: Record<EmailType, { subject: string; body: string }> = {
  account_verification: { subject: 'Verify your DocChase email address', body: 'Hi {{client_name}},\n\nPlease confirm your email address to finish setting up your account.\n\n{{upload_link}}\n\nIf you did not create this account you can ignore this email.' },
  password_reset: { subject: 'Reset your DocChase password', body: 'Hi {{client_name}},\n\nUse the link below to choose a new password. It expires in one hour.\n\n{{upload_link}}\n\nIf you did not ask for this, no action is needed.' },
  team_invitation: { subject: 'Join {{company_name}} on DocChase', body: 'Hi {{client_name}},\n\n{{accountant_name}} invited you to join {{company_name}} on DocChase.\n\n{{upload_link}}\n\nThe invitation expires in 7 days.' },
  document_request: { subject: 'Documents needed: {{request_title}}', body: 'Hi {{client_name}},\n\nWe need the following documents for {{accounting_period}}:\n\n{{pending_documents}}\n\nPlease upload them using your secure document portal before {{due_date}}. No account or password is needed.\n\n{{upload_link}}' + SIGN },
  upcoming_deadline: { subject: 'Pending documents for {{request_title}}', body: 'Hi {{client_name}},\n\nWe are waiting for the following documents:\n\n{{pending_documents}}\n\nPlease upload them using your secure document portal before {{due_date}}.\n\n{{upload_link}}' + SIGN },
  overdue_reminder: { subject: 'Overdue: documents for {{request_title}}', body: 'Hi {{client_name}},\n\nThe deadline of {{due_date}} has passed and we still need:\n\n{{pending_documents}}\n\nPlease upload them as soon as you can. You are {{completion_percentage}} complete.\n\n{{upload_link}}' + SIGN },
  document_rejection: { subject: 'Action needed: a document for {{request_title}}', body: 'Hi {{client_name}},\n\nWe reviewed your documents and need a replacement for:\n\n{{pending_documents}}\n\nPlease upload a corrected version using the link below.\n\n{{upload_link}}' + SIGN },
  resubmission_request: { subject: 'Please resubmit documents for {{request_title}}', body: 'Hi {{client_name}},\n\nCould you send an updated version of:\n\n{{pending_documents}}\n\n{{upload_link}}' + SIGN },
  submission_confirmation: { subject: 'We received your documents for {{request_title}}', body: 'Hi {{client_name}},\n\nThank you. Your documents for {{accounting_period}} were submitted for review. You are {{completion_percentage}} complete.\n\nStill outstanding:\n\n{{pending_documents}}\n\nYou can return to your portal at any time:\n\n{{upload_link}}' + SIGN },
  request_completion: { subject: 'All done: {{request_title}}', body: 'Hi {{client_name}},\n\nEvery document for {{request_title}} has been approved. Nothing else is needed from you.' + SIGN },
};

export const renderTemplate = (text: string, vars: EmailVars): string =>
  text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (whole, key: string) => (key in EMAIL_VARIABLES ? (vars[key as EmailVariable] ?? '') : whole));
export const unknownVariables = (text: string): string[] =>
  [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1] ?? '').filter((k) => !(k in EMAIL_VARIABLES));
