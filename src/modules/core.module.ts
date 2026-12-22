import { Global, Module } from '@nestjs/common';
import { OutboxService } from '../mail/outbox.service';
import { ActivityService } from './audit-logs/activity.service';
import { AuditLogsController } from './audit-logs/audit-logs.controller';
import { SessionStore } from './auth/session.store';
import { ClientAccess } from './clients/client-access';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';

/** Cross-cutting services used by nearly every business module. */
@Global()
@Module({
  controllers: [NotificationsController, AuditLogsController],
  providers: [ActivityService, NotificationsService, OutboxService, SessionStore, ClientAccess],
  exports: [ActivityService, NotificationsService, OutboxService, SessionStore, ClientAccess],
})
export class CoreModule {}
