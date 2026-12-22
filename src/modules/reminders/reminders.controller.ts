import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { requestListQuery } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { ZQuery } from '../../common/zod';
import { RemindersService } from './reminders.service';

const Id = () => Param('requestId', ParseUUIDPipe);
@ApiTags('reminders')
@Controller('reminders')
export class RemindersController {
  constructor(private readonly reminders: RemindersService) {}
  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(requestListQuery) q: z.output<typeof requestListQuery>) { return this.reminders.list(ctx, q); }
  @Get(':requestId/history') history(@Ctx() ctx: AuthContext, @Id() id: string) { return this.reminders.history(ctx, id); }
  @Post(':requestId/send') @Requires('reminders.manage') @HttpCode(202) send(@Ctx() ctx: AuthContext, @Id() id: string) { return this.reminders.sendManual(ctx, id); }
  @Post(':requestId/pause') @Requires('reminders.manage') @HttpCode(204) pause(@Ctx() ctx: AuthContext, @Id() id: string) { return this.reminders.setPaused(ctx, id, true); }
  @Post(':requestId/resume') @Requires('reminders.manage') @HttpCode(204) resume(@Ctx() ctx: AuthContext, @Id() id: string) { return this.reminders.setPaused(ctx, id, false); }
}
