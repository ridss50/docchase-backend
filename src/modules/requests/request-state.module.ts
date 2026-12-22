import { Module } from '@nestjs/common';
import { RemindersModule } from '../reminders/reminders.module';
import { RequestStateService } from './request-state.service';

@Module({ imports: [RemindersModule], providers: [RequestStateService], exports: [RequestStateService] })
export class RequestStateModule {}
