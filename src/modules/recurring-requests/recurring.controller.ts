import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { listQuery, recurringSchema } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { ZBody, ZQuery } from '../../common/zod';
import { RecurringService } from './recurring.service';

const Id = () => Param('id', ParseUUIDPipe);
const Manage = () => Requires('automation.manage');
@ApiTags('recurring-requests')
@Controller('recurring-requests')
export class RecurringController {
  constructor(private readonly recurring: RecurringService) {}
  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(listQuery) q: z.output<typeof listQuery>, @Query('clientId', new ParseUUIDPipe({ optional: true })) clientId?: string) { return this.recurring.list(ctx, q, clientId); }
  @Post() @Manage() create(@Ctx() ctx: AuthContext, @ZBody(recurringSchema) body: z.output<typeof recurringSchema>) { return this.recurring.save(ctx, null, body); }
  @Post('preview') @HttpCode(200) preview(@ZBody(recurringSchema) body: z.output<typeof recurringSchema>) { return this.recurring.preview(body, body.timezone); }
  @Get(':id') get(@Ctx() ctx: AuthContext, @Id() id: string) { return this.recurring.get(ctx, id); }
  @Put(':id') @Manage() update(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(recurringSchema) body: z.output<typeof recurringSchema>) { return this.recurring.save(ctx, id, body); }
  @Get(':id/preview') async next(@Ctx() ctx: AuthContext, @Id() id: string) { const r = await this.recurring.get(ctx, id); return this.recurring.preview(r, r.timezone); }
  @Get(':id/runs') runs(@Ctx() ctx: AuthContext, @Id() id: string) { return this.recurring.runs(ctx, id); }
  @Post(':id/runs/:runId/retry') @Manage() @HttpCode(200) retry(@Ctx() ctx: AuthContext, @Id() id: string, @Param('runId', ParseUUIDPipe) runId: string) { return this.recurring.retryRun(ctx, id, runId); }
  @Post(':id/pause') @Manage() @HttpCode(204) pause(@Ctx() ctx: AuthContext, @Id() id: string) { return this.recurring.setStatus(ctx, id, 'paused'); }
  @Post(':id/resume') @Manage() @HttpCode(204) resume(@Ctx() ctx: AuthContext, @Id() id: string) { return this.recurring.setStatus(ctx, id, 'active'); }
  @Post(':id/stop') @Manage() @HttpCode(204) stop(@Ctx() ctx: AuthContext, @Id() id: string) { return this.recurring.setStatus(ctx, id, 'stopped'); }
  @Post(':id/skip') @Manage() @HttpCode(204) skip(@Ctx() ctx: AuthContext, @Id() id: string) { return this.recurring.skipNext(ctx, id); }
  @Post(':id/run') @Manage() @HttpCode(200) run(@Ctx() ctx: AuthContext, @Id() id: string) { return this.recurring.runNow(ctx, id); }
}
