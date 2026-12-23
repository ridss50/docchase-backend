import { Controller, Headers, HttpCode, Logger, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Resend } from 'resend';
import { Public, type AppRequest } from '../common/decorators';
import { AppError } from '../common/errors';
import { AppConfig } from '../config/app-config';
import { EmailEventsService } from './email-events.service';

interface ResendEvent { type?: string; created_at?: string; data?: { email_id?: string; bounce?: { message?: string; type?: string; subType?: string }; failed?: { reason?: string }; suppressed?: { message?: string } } }

/**
 * Resend delivery webhooks: POST /api/v1/webhooks/resend. Off (404) until RESEND_WEBHOOK_SECRET is set. Every request
 * must carry a valid signature over the exact raw body (Svix / Standard Webhooks scheme, verified by the Resend SDK);
 * there is no unsigned mode. No session or CSRF token applies, because the signature is the authentication.
 */
@ApiExcludeController()
@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger('Webhooks');
  private readonly verifier: Resend;
  constructor(private readonly config: AppConfig, private readonly events: EmailEventsService) {
    // Verification needs only the signing secret; the API key is never used here.
    this.verifier = new Resend(config.env.RESEND_API_KEY ?? 're_signature_verification_only');
  }

  @Post('resend') @Public() @HttpCode(200)
  async resend(@Req() req: AppRequest & { rawBody?: Buffer }, @Headers() headers: Record<string, string | undefined>): Promise<{ received: true; result: string }> {
    const secret = this.config.env.RESEND_WEBHOOK_SECRET;
    if (!secret) throw AppError.notFound('Route');
    const raw = req.rawBody;
    const id = headers['svix-id'] ?? headers['webhook-id'];
    const timestamp = headers['svix-timestamp'] ?? headers['webhook-timestamp'];
    const signature = headers['svix-signature'] ?? headers['webhook-signature'];
    if (!raw || !id || !timestamp || !signature) throw new AppError(400, 'BAD_WEBHOOK', 'Missing webhook body or signature headers');
    let event: ResendEvent;
    try {
      event = this.verifier.webhooks.verify({ payload: raw.toString('utf8'), headers: { id, timestamp, signature }, webhookSecret: secret }) as ResendEvent;
    } catch {
      this.logger.warn('Rejected a Resend webhook with an invalid or expired signature');
      throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
    }
    const d = event.data ?? {};
    const detail = d.bounce ? [d.bounce.type, d.bounce.subType, d.bounce.message].filter(Boolean).join(': ') : d.failed?.reason ?? d.suppressed?.message ?? null;
    const occurred = event.created_at ? new Date(event.created_at) : null;
    const result = await this.events.handle({
      id: `resend:${id}`, provider: 'resend', type: String(event.type ?? 'unknown').slice(0, 60), messageId: d.email_id ?? null,
      occurredAt: occurred && !Number.isNaN(occurred.getTime()) ? occurred : null, detail: detail ? String(detail).slice(0, 500) : null,
      ...(event.type === 'email.bounced' ? { permanent: !/^(transient|undetermined)$/i.test(d.bounce?.type ?? '') } : {}),
    });
    return { received: true, result };
  }
}
