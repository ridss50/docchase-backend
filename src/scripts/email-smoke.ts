/**
 * Optional check that the configured email provider really sends: pnpm email:smoke
 *
 *   EMAIL_SMOKE_TO=you@example.com pnpm email:smoke           shows what would be sent, sends nothing
 *   EMAIL_SMOKE_TO=you@example.com pnpm email:smoke --send    sends one harmless test email to that address
 *
 * The recipient comes only from EMAIL_SMOKE_TO, never from the database, so no client can be emailed by accident.
 * The message contains no portal or password links. Prints the provider's answer, never the API key.
 */
import { AppConfig, loadEnv } from '../config/app-config';
import { EmailDeliveryError } from '../mail/email-provider';
import { MailerService } from '../mail/mailer.service';
import { createEmailProvider } from '../mail/providers';

async function main(): Promise<void> {
  const config = new AppConfig(loadEnv());
  const to = (process.env.EMAIL_SMOKE_TO ?? '').trim();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(to)) throw new Error('Set EMAIL_SMOKE_TO to the test address that should receive the email.');
  const { EMAIL_PROVIDER, MAIL_FROM, MAIL_FROM_NAME, MAIL_REPLY_TO, WEB_URL } = config.env;
  if (EMAIL_PROVIDER === 'disabled' || EMAIL_PROVIDER === 'mock') throw new Error(`EMAIL_PROVIDER is "${EMAIL_PROVIDER}", which sends nothing. Use "resend" (or "mailpit" locally).`);
  console.log(`Email smoke test\n  provider  ${EMAIL_PROVIDER}\n  from      ${MAIL_FROM_NAME} <${MAIL_FROM}>${MAIL_REPLY_TO ? `\n  reply-to  ${MAIL_REPLY_TO}` : ''}\n  to        ${to}\n`);
  if (!process.argv.includes('--send')) { console.log('Nothing sent. Add --send to send one test email to the address above.'); return; }

  const provider = createEmailProvider(config);
  const mailer = new MailerService(provider, config);
  try {
    const result = await mailer.send({ name: 'DocChase test recipient', email: to }, {
      subject: 'DocChase email test', organizationName: 'DocChase', brandColor: '#4F46E5',
      body: `Hello,\n\nThis is a test email from DocChase, sent with the ${EMAIL_PROVIDER} provider at ${new Date().toISOString()}.\n\nIt contains no personal information and needs no action.\n\n• Sender and reply-to are configured\n• HTML and plain-text versions are included\n\n${WEB_URL}`,
      link: WEB_URL, linkLabel: 'Open DocChase', notice: 'This is a test. You can delete this email.',
    }, { idempotencyKey: `docchase-smoke/${Date.now()}`, tags: { email_type: 'smoke_test' } });
    console.log(`Accepted by ${result.provider}${result.messageId ? `, message id ${result.messageId}` : ''}.`);
    console.log('Acceptance is not delivery: check the inbox (and spam folder), and the provider dashboard for "delivered".');
  } catch (error) {
    if (error instanceof EmailDeliveryError) { console.error(`Not sent (${error.kind}, ${error.code}): ${error.message}`); process.exitCode = 1; return; }
    throw error;
  } finally { provider.close?.(); }
}
main().catch((e: Error) => { console.error(e.message); process.exit(1); });
