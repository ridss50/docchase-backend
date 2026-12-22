import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { activityQuery } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { ZQuery } from '../../common/zod';
import { ClientAccess } from '../clients/client-access';
import { ActivityService } from './activity.service';

@ApiTags('activity-logs')
@Controller('activity-logs')
export class AuditLogsController {
  constructor(private readonly activity: ActivityService, private readonly access: ClientAccess) {}

  @Get() @Requires('activity.view')
  list(@Ctx() ctx: AuthContext, @ZQuery(activityQuery) q: z.output<typeof activityQuery>) { return this.activity.list(ctx, q); }

  /** Timeline of one client or request. Needs access to that record rather than to the whole organization log. */
  @Get('timeline')
  async timeline(@Ctx() ctx: AuthContext, @ZQuery(activityQuery) q: z.output<typeof activityQuery>) {
    if (q.requestId) await this.access.assertRequest(ctx, q.requestId);
    else await this.access.assertClient(ctx, q.clientId ?? '');
    return this.activity.list(ctx, q);
  }
}
