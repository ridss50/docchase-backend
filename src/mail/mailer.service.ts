import { Injectable } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { EmailDeliveryError, EmailProvider, displayName, headerText, type Address, type SendResult } from './email-provider';
import { renderHtml, renderText, type MailContent } from './email-template';

export { renderHtml, type MailContent };
export interface SendOptions { idempotencyKey?: string; tags?: Record<string, string> }
const EMAIL = /^[^\s@<>"(),;:\\[\]]+@[^\s@<>"(),;:\\[\]]+\.[^\s@<>"(),;:\\[\]]+$/;

/**
 * Turns content into a finished message and hands it to the configured provider. The sender address is always
 * MAIL_FROM (a verified address); the organization only appears in the display name, "<organization> via DocChase".
 * Replies go to MAIL_REPLY_TO when it is set. Names and subjects are stripped of anything that could inject a header.
 */
@Injectable()
export class MailerService {
  constructor(private readonly provider: EmailProvider, private readonly config: AppConfig) {}

  get providerName(): EmailProvider['name'] { return this.provider.name; }

  async send(to: Address, content: MailContent, options: SendOptions = {}): Promise<SendResult> {
    const { MAIL_FROM, MAIL_FROM_NAME, MAIL_REPLY_TO } = this.config.env;
    if (!EMAIL.test(to.email) || to.email.length > 254) throw new EmailDeliveryError('permanent', 'invalid_recipient', 'The recipient address is not valid');
    const organization = displayName(content.organizationName);
    const fromName = organization && organization !== MAIL_FROM_NAME ? `${organization} via ${MAIL_FROM_NAME}` : MAIL_FROM_NAME;
    // Only Mailpit embeds the logo as an inline attachment; other providers show the name, and no private file gets a public URL.
    const logo = this.provider.name === 'mailpit' ? content.logo ?? null : null;
    const rendered: MailContent = { ...content, subject: headerText(content.subject), logo, support: content.support === undefined ? MAIL_REPLY_TO ?? null : content.support };
    return this.provider.send({
      from: { name: displayName(fromName), email: MAIL_FROM }, to: { name: displayName(to.name), email: to.email.trim() }, ...(MAIL_REPLY_TO ? { replyTo: MAIL_REPLY_TO } : {}),
      subject: rendered.subject, html: renderHtml(rendered), text: renderText(rendered), inlineLogo: logo,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}), ...(options.tags ? { tags: options.tags } : {}),
    });
  }
}
