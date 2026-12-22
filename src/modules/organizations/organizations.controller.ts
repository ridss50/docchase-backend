import { Controller, Delete, Get, HttpCode, Patch, Post, Res, UploadedFile } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createOrganizationSchema, onboardingSchema, organizationSchema, switchOrganizationSchema } from '@docchase/validation';
import type { Response } from 'express';
import fs from 'node:fs/promises';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { AllowNoOrganization, Ctx, Requires, UploadFile } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { ZBody } from '../../common/zod';
import { OrganizationsService } from './organizations.service';

@ApiTags('organizations')
@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly service: OrganizationsService) {}

  @Post() @AllowNoOrganization()
  create(@Ctx() ctx: AuthContext, @ZBody(createOrganizationSchema) body: z.output<typeof createOrganizationSchema>) { return this.service.create(ctx, body.name); }
  @Post('switch') @HttpCode(204) @AllowNoOrganization()
  switch(@Ctx() ctx: AuthContext, @ZBody(switchOrganizationSchema) body: z.output<typeof switchOrganizationSchema>) { return this.service.switch(ctx, body.organizationId); }
  @Get('current') current(@Ctx() ctx: AuthContext) { return this.service.current(ctx); }
  @Patch('current') @Requires('settings.manage')
  update(@Ctx() ctx: AuthContext, @ZBody(organizationSchema) body: z.output<typeof organizationSchema>) { return this.service.update(ctx, body); }
  @Get('current/checklist') checklist(@Ctx() ctx: AuthContext) { return this.service.checklist(ctx); }
  @Patch('current/onboarding') @HttpCode(204) @Requires('settings.manage')
  onboarding(@Ctx() ctx: AuthContext, @ZBody(onboardingSchema) body: z.output<typeof onboardingSchema>) { return this.service.onboarding(ctx, body.step, body.completed ?? false); }

  @Post('current/logo') @HttpCode(204) @Requires('settings.manage') @UploadFile()
  async uploadLogo(@Ctx() ctx: AuthContext, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw AppError.badRequest('Choose an image to upload');
    try { await this.service.setLogo(ctx, await fs.readFile(file.path)); } finally { await fs.rm(file.path, { force: true }); }
  }
  @Delete('current/logo') @HttpCode(204) @Requires('settings.manage') removeLogo(@Ctx() ctx: AuthContext) { return this.service.setLogo(ctx, null); }
  @Get('current/logo') async logo(@Ctx() ctx: AuthContext, @Res() res: Response) { await this.service.sendLogo(ctx.organizationId, res); }
}
