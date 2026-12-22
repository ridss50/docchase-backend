import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { listQuery } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx } from '../../common/decorators';
import { ZQuery } from '../../common/zod';
import { NotificationsService } from './notifications.service';

@ApiTags('notifications')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}
  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(listQuery) q: z.output<typeof listQuery>, @Query('unread') unread?: string) { return this.service.list(ctx, q, unread === 'true'); }
  @Get('unread-count') async count(@Ctx() ctx: AuthContext) { return { count: await this.service.unreadCount(ctx) }; }
  @Post('read-all') @HttpCode(204) readAll(@Ctx() ctx: AuthContext) { return this.service.markRead(ctx, null); }
  @Post(':id/read') @HttpCode(204) read(@Ctx() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.service.markRead(ctx, id); }
}
