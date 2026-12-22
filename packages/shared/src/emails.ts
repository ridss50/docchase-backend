export const EMAIL_TYPES = {
  account_verification: 'Account verification',
  welcome: 'Welcome',
  password_reset: 'Password reset',
  password_changed: 'Password changed',
  team_invitation: 'Team invitation',
  invitation_accepted: 'Invitation accepted',
  document_request: 'Document request',
  upcoming_deadline: 'Upcoming deadline',
  overdue_reminder: 'Overdue reminder',
  document_rejection: 'Document rejection',
  resubmission_request: 'Resubmission request',
  submission_confirmation: 'Submission confirmation',
  request_completion: 'Request completion',
  request_cancelled: 'Request cancelled',
  client_submission: 'New client submission (to staff)',
  documents_received: 'All documents received (to staff)',
} as const;
export type EmailType = keyof typeof EMAIL_TYPES;

/** Emails that tell the recipient something and need no link back. Every other template must keep {{upload_link}}. */
export const LINKLESS_EMAIL_TYPES: readonly EmailType[] = ['request_completion', 'request_cancelled'];

export const EMAIL_VARIABLES = {
  client_name: 'Recipient name', company_name: 'Your firm name', accountant_name: 'Assigned accountant', request_title: 'Request title',
  accounting_period: 'Accounting period', due_date: 'Due date', pending_documents: 'List of documents',
  upload_link: 'Secure link', completion_percentage: 'Submission progress', link_expires: 'When the secure link expires',
  rejection_reason: 'Reason a document was not accepted', client_company: 'Client company (staff emails)', member_name: 'New team member (staff emails)',
} as const;
export type EmailVariable = keyof typeof EMAIL_VARIABLES;
export type EmailVars = Partial<Record<EmailVariable, string>>;

const SIGN = '\n\nThank you,\n{{accountant_name}}\n{{company_name}}';
const QUESTIONS = '\n\nIf you have any questions, please contact your accounting firm.';
export const DEFAULT_EMAIL_TEMPLATES: Record<EmailType, { subject: string; body: string }> = {
  account_verification: { subject: 'Verify your DocChase email address', body: 'Hi {{client_name}},\n\nPlease confirm your email address to finish setting up your account.\n\n{{upload_link}}\n\nThis link expires on {{link_expires}}. If you did not create this account you can ignore this email.' },
  welcome: { subject: 'Welcome to DocChase', body: 'Hi {{client_name}},\n\nYour email address is confirmed and {{company_name}} is ready on DocChase. Send your first document request whenever you are ready.\n\n{{upload_link}}' },
  password_reset: { subject: 'Reset your DocChase password', body: 'Hi {{client_name}},\n\nUse the link below to choose a new password. It expires on {{link_expires}}.\n\n{{upload_link}}\n\nIf you did not ask for this, no action is needed and your password stays the same.' },
  password_changed: { subject: 'Your DocChase password was changed', body: 'Hi {{client_name}},\n\nThe password of your DocChase account was just changed, and other signed-in devices were signed out.\n\nIf you did this, no action is needed. If you did not, reset your password now and tell your administrator.\n\n{{upload_link}}' },
  team_invitation: { subject: 'Join {{company_name}} on DocChase', body: 'Hi {{client_name}},\n\n{{accountant_name}} invited you to join {{company_name}} on DocChase.\n\n{{upload_link}}\n\nThe invitation expires on {{link_expires}}.' },
  invitation_accepted: { subject: '{{member_name}} joined {{company_name}}', body: 'Hi {{client_name}},\n\n{{member_name}} accepted your invitation and joined {{company_name}} on DocChase.\n\n{{upload_link}}' },
  document_request: { subject: 'Document Request – {{accounting_period}}', body: 'Hello {{client_name}},\n\n{{company_name}} has requested the following documents for {{accounting_period}}:\n\n{{pending_documents}}\n\nPlease upload your documents securely using the button below. No account or password is needed.\n\n{{upload_link}}' + QUESTIONS + '\n\nThank you,\n{{company_name}}' },
  upcoming_deadline: { subject: 'Pending documents for {{request_title}}', body: 'Hi {{client_name}},\n\nWe are waiting for the following documents:\n\n{{pending_documents}}\n\nPlease upload them using your secure document portal before {{due_date}}.\n\n{{upload_link}}' + SIGN },
  overdue_reminder: { subject: 'Overdue: documents for {{request_title}}', body: 'Hi {{client_name}},\n\nThe deadline of {{due_date}} has passed and we still need:\n\n{{pending_documents}}\n\nPlease upload them as soon as you can. You are {{completion_percentage}} complete.\n\n{{upload_link}}' + SIGN },
  document_rejection: { subject: 'Action needed: a document for {{request_title}}', body: 'Hi {{client_name}},\n\nWe reviewed your documents and need a replacement for:\n\n{{pending_documents}}\n\n{{rejection_reason}}\n\nPlease upload a corrected version using the link below.\n\n{{upload_link}}' + SIGN },
  resubmission_request: { subject: 'Please resubmit documents for {{request_title}}', body: 'Hi {{client_name}},\n\nCould you send an updated version of:\n\n{{pending_documents}}\n\n{{rejection_reason}}\n\n{{upload_link}}' + SIGN },
  submission_confirmation: { subject: 'We received your documents for {{request_title}}', body: 'Hi {{client_name}},\n\nThank you. Your documents for {{accounting_period}} were submitted for review. You are {{completion_percentage}} complete.\n\nStill outstanding:\n\n{{pending_documents}}\n\nYou can return to your portal at any time:\n\n{{upload_link}}' + SIGN },
  request_completion: { subject: 'All done: {{request_title}}', body: 'Hi {{client_name}},\n\nEvery document for {{request_title}} has been approved. Nothing else is needed from you.' + SIGN },
  request_cancelled: { subject: 'No longer needed: {{request_title}}', body: 'Hi {{client_name}},\n\n{{company_name}} has cancelled the document request "{{request_title}}". You do not need to upload anything for it, and its secure link no longer works.' + QUESTIONS + SIGN },
  client_submission: { subject: '{{client_company}} submitted documents', body: 'Hi {{client_name}},\n\n{{client_company}} submitted documents for "{{request_title}}" and they are ready for review. The request is {{completion_percentage}} complete.\n\nStill outstanding:\n\n{{pending_documents}}\n\n{{upload_link}}' },
  documents_received: { subject: 'All documents received from {{client_company}}', body: 'Hi {{client_name}},\n\n{{client_company}} has submitted every requested document for "{{request_title}}". They are ready for your review.\n\n{{upload_link}}' },
};

export const renderTemplate = (text: string, vars: EmailVars): string =>
  text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (whole, key: string) => (key in EMAIL_VARIABLES ? (vars[key as EmailVariable] ?? '') : whole));
export const unknownVariables = (text: string): string[] =>
  [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1] ?? '').filter((k) => !(k in EMAIL_VARIABLES));
