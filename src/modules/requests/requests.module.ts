import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { RemindersModule } from '../reminders/reminders.module';
import { TemplatesModule } from '../templates/templates.module';
import { RequestStateModule } from './request-state.module';
import { RequestsController } from './requests.controller';
import { RequestsRepository } from './requests.repository';
import { RequestsService } from './requests.service';

@Module({ imports: [RemindersModule, TemplatesModule, RequestStateModule, DocumentsModule], controllers: [RequestsController], providers: [RequestsService, RequestsRepository], exports: [RequestsService, RequestsRepository] })
export class RequestsModule {}
