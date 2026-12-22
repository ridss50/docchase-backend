import { Controller, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createOrganizationSchema, reminderRulesSchema, rolePermissionsSchema, settingsSchema } from '@docchase/validation';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { ZBody } from '../../common/zod';
import { SettingsService } from './settings.service';

@ApiTags('settings')
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}
  @Get() get(@Ctx() ctx: AuthContext) { return this.settings.get(ctx); }
  @Patch() @Requires('settings.manage') update(@Ctx() ctx: AuthContext, @ZBody(settingsSchema) body: z.output<typeof settingsSchema>) { return this.settings.update(ctx, body); }
  @Get('reminder-rules') rules(@Ctx() ctx: AuthContext) { return this.settings.reminderRules(ctx); }
  @Put('reminder-rules') @Requires('settings.manage') @HttpCode(204) setRules(@Ctx() ctx: AuthContext, @ZBody(reminderRulesSchema) body: z.output<typeof reminderRulesSchema>) { return this.settings.setReminderRules(ctx, body); }
  @Get('role-permissions') @Requires('permissions.manage', 'team.view') roles(@Ctx() ctx: AuthContext) { return this.settings.rolePermissions(ctx); }
  @Put('role-permissions/:role') @Requires('permissions.manage') @HttpCode(204)
  setRole(@Ctx() ctx: AuthContext, @Param('role') role: string, @ZBody(rolePermissionsSchema) body: z.output<typeof rolePermissionsSchema>) { return this.settings.setRolePermissions(ctx, role, body.permissions); }
  @Get('categories') categories(@Ctx() ctx: AuthContext) { return this.settings.categories(ctx); }
  @Post('categories') @Requires('templates.manage') addCategory(@Ctx() ctx: AuthContext, @ZBody(createOrganizationSchema) body: z.output<typeof createOrganizationSchema>) { return this.settings.addCategory(ctx, body.name); }
  @Get('tags') tags(@Ctx() ctx: AuthContext) { return this.settings.tags(ctx); }
}
