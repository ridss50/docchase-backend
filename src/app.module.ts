import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AllExceptionsFilter } from './common/filters/exception.filter';
import { SessionGuard } from './common/guards/session.guard';
import { RequestLogMiddleware } from './common/interceptors/logging.interceptor';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { DevController } from './jobs/dev.controller';
import { JobsModule } from './jobs/jobs.module';
import { SchedulerService } from './jobs/scheduler.service';
import { AutomationController } from './jobs/automation.controller';
import { AutomationService } from './jobs/automation.service';
import { AutomationQueries, OrgAutomationController } from './modules/automation/automation.controller';
import { MailModule } from './mail/mail.module';
import { AuthModule } from './modules/auth/auth.module';
import { ClientsModule } from './modules/clients/clients.module';
import { CoreModule } from './modules/core.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { EmailTemplatesModule } from './modules/email-templates/email-templates.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { PortalModule } from './modules/portal/portal.module';
import { RecurringModule } from './modules/recurring-requests/recurring.module';
import { RemindersModule } from './modules/reminders/reminders.module';
import { ReportsModule } from './modules/reports/reports.module';
import { RequestsModule } from './modules/requests/requests.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { SettingsModule } from './modules/settings/settings.module';
import { TemplatesModule } from './modules/templates/templates.module';
import { UsersModule } from './modules/users/users.module';
import { StorageModule } from './storage/storage.module';

@Module({
  imports: [
    AppConfigModule, DatabaseModule, JobsModule, StorageModule, MailModule, CoreModule, ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 300 }]),
    OrganizationsModule, AuthModule, UsersModule, SettingsModule, ClientsModule, TemplatesModule, RemindersModule, DocumentsModule, RequestsModule, ReviewsModule, RecurringModule, PortalModule, EmailTemplatesModule, DashboardModule, ReportsModule,
  ],
  controllers: [DevController, AutomationController, OrgAutomationController],
  providers: [SchedulerService, AutomationService, AutomationQueries, { provide: APP_GUARD, useClass: SessionGuard }, { provide: APP_FILTER, useClass: AllExceptionsFilter }],
  exports: [SchedulerService, AutomationService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void { consumer.apply(RequestLogMiddleware).forRoutes('{*path}'); }
}
