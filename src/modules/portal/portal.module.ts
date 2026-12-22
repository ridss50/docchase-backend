import { Body, Controller, Delete, Get, HttpCode, Ip, Module, Param, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { portalCommentSchema, tokenSchema, unavailableSchema, uuid } from '@docchase/validation';
import type { Response } from 'express';
import type { z } from 'zod';
import { portalActor, type PortalContext } from '../../common/context';
import { Portal, PortalAccess, Public, UploadFile } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { PORTAL_COOKIE } from '../../common/guards/session.guard';
import { sendFile } from '../../common/utils/http';
import { ZBody } from '../../common/zod';
import { AppConfig } from '../../config/app-config';
import { DocumentsModule } from '../documents/documents.module';
import { DocumentsService } from '../documents/documents.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { RequestStateModule } from '../requests/request-state.module';
import { RequestsModule } from '../requests/requests.module';
import { PortalService } from './portal.service';

const Id = () => Param('id', ParseUUIDPipe);
const Limited = () => Throttle({ default: { limit: () => Number(process.env.AUTH_RATE_LIMIT ?? 10) * 3, ttl: 60_000 } });

@ApiTags('portal')
@Controller('portal')
@PortalAccess()
export class PortalController {
  constructor(private readonly portal: PortalService, private readonly documents: DocumentsService, private readonly orgs: OrganizationsService, private readonly config: AppConfig) {}

  @Post('exchange') @Public() @UseGuards(ThrottlerGuard) @Limited() @HttpCode(204)
  async exchange(@ZBody(tokenSchema) body: z.output<typeof tokenSchema>, @Ip() ip: string, @Res({ passthrough: true }) res: Response) {
    const s = await this.portal.exchange(body.token, ip);
    res.cookie(PORTAL_COOKIE, s.token, { httpOnly: true, sameSite: 'lax', secure: this.config.isProduction, path: '/api/v1/portal', expires: s.expiresAt });
  }
  @Post('request-link') @Public() @UseGuards(ThrottlerGuard) @Limited() @HttpCode(202)
  async newLink(@ZBody(tokenSchema) body: z.output<typeof tokenSchema>) { await this.portal.requestNewLink(body.token); return { message: 'Your accounting firm has been told that you need a new link.' }; }

  @Get('request') view(@Portal() ctx: PortalContext) { return this.portal.view(ctx); }
  @Get('logo') async logo(@Portal() ctx: PortalContext, @Res() res: Response) { await this.orgs.sendLogo(ctx.organizationId, res); }
  @Post('items/:id/upload') @UploadFile()
  upload(@Portal() ctx: PortalContext, @Id() id: string, @Body('replaceDocumentId') replaceId: unknown, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw AppError.badRequest('Choose a file to upload');
    const replace = replaceId ? uuid.safeParse(replaceId) : undefined;
    if (replace && !replace.success) throw AppError.badRequest('Invalid document');
    return this.documents.uploadToItem(ctx.organizationId, ctx.requestId, id, file, portalActor(ctx), replace?.data);
  }
  @Get('items/:id/example') async example(@Portal() ctx: PortalContext, @Id() id: string, @Res() res: Response) { sendFile(res, await this.portal.example(ctx, id), false); }
  @Post('items/:id/unavailable') @HttpCode(204) unavailable(@Portal() ctx: PortalContext, @Id() id: string, @ZBody(unavailableSchema) body: z.output<typeof unavailableSchema>) { return this.portal.setUnavailable(ctx, id, body.reason); }
  @Delete('items/:id/unavailable') @HttpCode(204) available(@Portal() ctx: PortalContext, @Id() id: string) { return this.portal.setUnavailable(ctx, id, null); }
  @Delete('documents/:id') @HttpCode(204) remove(@Portal() ctx: PortalContext, @Id() id: string) { return this.portal.removeDocument(ctx, id); }
  @Get('documents/:id/file')
  async file(@Portal() ctx: PortalContext, @Id() id: string, @Ip() ip: string, @Res() res: Response, @Query('version', new ParseUUIDPipe({ optional: true })) version?: string, @Query('download') download?: string) {
    await this.portal.assertDocument(ctx, id);
    const inline = download !== 'true';
    sendFile(res, await this.documents.open(ctx.organizationId, id, version ?? null, inline ? 'preview' : 'download', { contactId: ctx.contactId }, ip), inline);
  }
  @Post('submit') @HttpCode(204) submit(@Portal() ctx: PortalContext) { return this.portal.submit(ctx); }
  @Post('comments') @HttpCode(204) comment(@Portal() ctx: PortalContext, @ZBody(portalCommentSchema) body: z.output<typeof portalCommentSchema>) { return this.portal.comment(ctx, body.body, body.requestItemId); }
}

@Module({ imports: [DocumentsModule, RequestsModule, RequestStateModule], controllers: [PortalController], providers: [PortalService] })
export class PortalModule {}
