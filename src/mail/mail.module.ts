import { Global, Inject, Logger, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { DeliveryService } from './delivery.service';
import { EmailEventsService } from './email-events.service';
import { EmailProvider } from './email-provider';
import { WebhooksController } from './email.controllers';
import { MailerService } from './mailer.service';
import { createEmailProvider } from './providers';

@Global()
@Module({
  controllers: [WebhooksController],
  providers: [{ provide: EmailProvider, useFactory: createEmailProvider, inject: [AppConfig] }, MailerService, DeliveryService, EmailEventsService],
  exports: [EmailProvider, MailerService, DeliveryService, EmailEventsService],
})
export class MailModule implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(EmailProvider) private readonly provider: EmailProvider, private readonly config: AppConfig) {}
  onModuleInit(): void {
    const { EMAIL_PROVIDER, EMAIL_DELIVERY, RESEND_WEBHOOK_SECRET, NODE_ENV } = this.config.env;
    if (NODE_ENV === 'test') return;
    const logger = new Logger('Email');
    logger.log(`Provider ${EMAIL_PROVIDER}, delivery ${EMAIL_DELIVERY === 'immediate' ? 'immediate (no worker needed)' : 'by the worker'}, webhooks ${RESEND_WEBHOOK_SECRET ? 'on' : 'off'}`);
    if (EMAIL_PROVIDER === 'disabled') logger.warn('Email delivery is disabled: no email will be sent. Set EMAIL_PROVIDER=resend to send.');
  }
  onModuleDestroy(): void { this.provider.close?.(); }
}
