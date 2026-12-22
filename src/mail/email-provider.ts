export type EmailProviderName = 'mailpit' | 'resend' | 'mock' | 'disabled';

export interface Address { name: string; email: string }
/** A fully rendered message. Recipients, sender and content are all decided by the server, never taken from a request. */
export interface OutgoingEmail {
  from: Address;
  to: Address;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  /** The same key on every automatic retry of one message, so the provider sends it at most once. */
  idempotencyKey?: string;
  /** Short labels the provider may show and return in webhooks: email type and message id. */
  tags?: Record<string, string>;
  /** Organization logo shown inline. Only the Mailpit provider embeds it; others show the organization name instead. */
  inlineLogo?: Buffer | null;
}
export interface SendResult { provider: EmailProviderName; messageId: string | null }

/**
 * Why a send failed, in terms delivery can act on:
 *   transient     try again later (network, timeout, provider error)
 *   rate_limited  try again after `retryAfterMs`
 *   permanent     retrying the same message cannot help (rejected address, bad configuration)
 *   disabled      email delivery is switched off
 * `message` is safe to store and show: it never contains credentials, links or the message body.
 */
export class EmailDeliveryError extends Error {
  constructor(readonly kind: 'transient' | 'rate_limited' | 'permanent' | 'disabled', readonly code: string, message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'EmailDeliveryError';
  }
}

/** One way of delivering a rendered email. Implementations: Mailpit (local), Resend (production), mock (tests), disabled. */
export abstract class EmailProvider {
  abstract readonly name: EmailProviderName;
  /** Resolves when the provider accepted the message. Acceptance is not delivery: that is confirmed later, if at all. */
  abstract send(email: OutgoingEmail): Promise<SendResult>;
  close?(): void;
}

/** Strips what could break or inject a header: line breaks, control characters, and quotes and angle brackets in names. */
export const headerText = (value: string, max = 200): string => value.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max);
export const displayName = (value: string): string => headerText(value, 100).replace(/["<>\\]/g, '');
