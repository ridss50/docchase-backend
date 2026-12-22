import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { inviteSchema, memberUpdateSchema, reassignSchema } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { ZBody } from '../../common/zod';
import { TeamService } from './team.service';

@ApiTags('team')
@Controller('team')
export class TeamController {
  constructor(private readonly team: TeamService) {}
  @Get('assignable') assignable(@Ctx() ctx: AuthContext) { return this.team.assignable(ctx); }
  @Get('members') @Requires('team.view', 'team.manage') members(@Ctx() ctx: AuthContext) { return this.team.members(ctx); }
  @Patch('members/:userId') @Requires('team.manage') @HttpCode(204)
  update(@Ctx() ctx: AuthContext, @Param('userId', ParseUUIDPipe) id: string, @ZBody(memberUpdateSchema) body: z.output<typeof memberUpdateSchema>) { return this.team.updateMember(ctx, id, body); }
  @Delete('members/:userId') @Requires('team.manage') @HttpCode(204) remove(@Ctx() ctx: AuthContext, @Param('userId', ParseUUIDPipe) id: string) { return this.team.removeMember(ctx, id); }
  @Post('members/:userId/reassign') @Requires('clients.assign') @HttpCode(200)
  reassign(@Ctx() ctx: AuthContext, @Param('userId', ParseUUIDPipe) id: string, @ZBody(reassignSchema) body: z.output<typeof reassignSchema>) { return this.team.reassign(ctx, id, body.toUserId); }
  @Get('invitations') @Requires('team.view', 'team.manage') invitations(@Ctx() ctx: AuthContext) { return this.team.invitations(ctx); }
  @Post('invitations') @Requires('team.manage') invite(@Ctx() ctx: AuthContext, @ZBody(inviteSchema) body: z.output<typeof inviteSchema>) { return this.team.invite(ctx, body); }
  @Post('invitations/:id/resend') @Requires('team.manage') @HttpCode(204) resend(@Ctx() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.team.resendInvitation(ctx, id); }
  @Delete('invitations/:id') @Requires('team.manage') @HttpCode(204) revoke(@Ctx() ctx: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.team.revokeInvitation(ctx, id); }
}
