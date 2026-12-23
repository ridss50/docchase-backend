import { Body, Controller, Headers, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Public } from '../common/decorators';
import { AppError } from '../common/errors';
import { safeEqual } from '../common/utils/crypto';
import { AppConfig } from '../config/app-config';
import { AutomationService, type AutomationSummary } from './automation.service';

/**
 * The external scheduler's entry point: POST /api/v1/internal/automation/run with "Authorization: Bearer <secret>".
 * - Closed (404) until AUTOMATION_SCHEDULER_SECRET is set; the secret is only ever read from this header.
 * - Runs only with AUTOMATION_ENABLED=true (503 otherwise); a dry run ({"dryRun": true}) is always allowed.
 * - Safe to call often or twice at once: overlapping calls return status "skipped".
 * The summary contains counts and ids, never names, addresses, links or secrets.
 * POST /api/v1/internal/scheduler/tick is the earlier name of the same endpoint.
 */
@ApiExcludeController()
@Controller()
export class AutomationController {
  constructor(private readonly config: AppConfig, private readonly automation: AutomationService) {}

  @Post(['internal/automation/run', 'internal/scheduler/tick']) @Public() @UseGuards(ThrottlerGuard) @Throttle({ default: { limit: 12, ttl: 60_000 } }) @HttpCode(200)
  async run(@Headers('authorization') authorization: string | undefined, @Body() body: unknown): Promise<AutomationSummary> {
    const secret = this.config.schedulerSecret;
    if (!secret) throw AppError.notFound('Route');
    if (!safeEqual(authorization ?? '', `Bearer ${secret}`)) throw AppError.unauthorized('Invalid scheduler token');
    const dryRun = typeof body === 'object' && body !== null && (body as { dryRun?: unknown }).dryRun === true;
    return this.automation.run({ trigger: 'scheduler', dryRun });
  }
}
