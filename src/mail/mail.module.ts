import { Global, Module } from '@nestjs/common';
import { DeliveryService } from './delivery.service';
import { MailerService } from './mailer.service';

@Global()
@Module({ providers: [MailerService, DeliveryService], exports: [MailerService, DeliveryService] })
export class MailModule {}
