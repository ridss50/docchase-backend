import { Controller, HttpCode, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { zonedToUtc } from '@docchase/shared';
import { simulateSchema } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../common/context';
import { Ctx, Requires } from '../common/decorators';
import { AppError } from '../common/errors';
import { ZBody } from '../common/zod';
import { AppConfig } from '../config/app-config';
import { DeliveryService } from '../mail/delivery.service';
import { RecurringService } from '../modules/recurring-requests/recurring.service';
import { RemindersService } from '../modules/reminders/reminders.service';

/** Development only. Runs the real scheduled jobs for the caller's organization as if it were the end of the given day. */
@ApiTags('dev')
@Controller('dev')
export class DevController {
  constructor(private readonly config: AppConfig, private readonly recurring: RecurringService, private readonly reminders: RemindersService, private readonly delivery: DeliveryService) {}
  @Post('simulate') @Requires('automation.manage') @HttpCode(200)
  async simulate(@Ctx() ctx: AuthContext, @ZBody(simulateSchema) body: z.output<typeof simulateSchema>) {
    if (!this.config.devTools) throw AppError.notFound('Page');
    const now = zonedToUtc(body.asOf, 23, ctx.timezone);
    const wants = (job: string): boolean => body.job === job || body.job === 'all';
    const recurring = wants('recurring') ? await this.recurring.processDue(now, ctx.organizationId) : null;
    const reminders = wants('reminders') ? await this.reminders.processDue(now, ctx.organizationId) : null;
    const deadlines = wants('deadlines') ? await this.reminders.notifyDeadlines(now, ctx.organizationId) : null;
    await this.delivery.deliverPending();
    return { asOf: body.asOf, recurring, reminders, deadlines };
  }
}
