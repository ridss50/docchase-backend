import { Body, Controller, Delete, Get, HttpCode, Ip, Param, ParseUUIDPipe, Patch, Post, Query, Res, UploadedFile } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { bulkIdsSchema, documentListQuery, renameDocumentSchema, uploadMetaSchema } from '@docchase/validation';
import type { Response } from 'express';
import type { z } from 'zod';
import { actorOf, type AuthContext } from '../../common/context';
import { Ctx, Requires, UploadFile } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { sendFile } from '../../common/utils/http';
import { ZBody, ZQuery, ZodPipe } from '../../common/zod';
import { ClientAccess } from '../clients/client-access';
import { DocumentsRepository } from './documents.repository';
import { DocumentsService } from './documents.service';

const Id = () => Param('id', ParseUUIDPipe);
const Manage = () => Requires('documents.manage');
type ListQuery = z.output<typeof documentListQuery>;

@ApiTags('documents')
@Controller('documents')
export class DocumentsController {
  constructor(private readonly documents: DocumentsService, private readonly repo: DocumentsRepository, private readonly access: ClientAccess) {}

  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(documentListQuery) q: ListQuery) { return this.repo.list(ctx, q); }
  @Get('folders') folders(@Ctx() ctx: AuthContext, @ZQuery(documentListQuery) q: ListQuery) { return this.repo.folders(ctx, q); }
  @Get('storage') storage(@Ctx() ctx: AuthContext) { return this.repo.storage(ctx); }
  @Post('zip') @HttpCode(200) async zip(@Ctx() ctx: AuthContext, @ZBody(bulkIdsSchema) body: z.output<typeof bulkIdsSchema>, @Res() res: Response) { await this.documents.zipDocuments(ctx, body.ids, res); }
  @Post('bulk/archive') @Manage() @HttpCode(204) archive(@Ctx() ctx: AuthContext, @ZBody(bulkIdsSchema) body: z.output<typeof bulkIdsSchema>) { return this.documents.setArchived(ctx, body.ids, true); }
  @Post('bulk/unarchive') @Manage() @HttpCode(204) unarchive(@Ctx() ctx: AuthContext, @ZBody(bulkIdsSchema) body: z.output<typeof bulkIdsSchema>) { return this.documents.setArchived(ctx, body.ids, false); }

  @Post() @Manage() @UploadFile()
  upload(@Ctx() ctx: AuthContext, @Body(new ZodPipe(uploadMetaSchema)) body: z.output<typeof uploadMetaSchema>, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw AppError.badRequest('Choose a file to upload');
    return this.documents.uploadLoose(ctx, body, file);
  }
  /** Staff upload on a client's behalf, for example a document received on paper. */
  @Post('requests/:requestId/items/:itemId') @Manage() @UploadFile()
  async uploadToItem(@Ctx() ctx: AuthContext, @Param('requestId', ParseUUIDPipe) requestId: string, @Param('itemId', ParseUUIDPipe) itemId: string, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw AppError.badRequest('Choose a file to upload');
    await this.access.assertRequest(ctx, requestId);
    return this.documents.uploadToItem(ctx.organizationId, requestId, itemId, file, actorOf(ctx));
  }
  @Get(':id') get(@Ctx() ctx: AuthContext, @Id() id: string) { return this.documents.get(ctx, id); }
  @Patch(':id') @Manage() @HttpCode(204) rename(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(renameDocumentSchema) body: z.output<typeof renameDocumentSchema>) { return this.documents.rename(ctx, id, body.displayName); }
  @Delete(':id') @Manage() @HttpCode(204) trash(@Ctx() ctx: AuthContext, @Id() id: string) { return this.documents.setTrashed(ctx, id, true); }
  @Post(':id/restore') @Manage() @HttpCode(204) restore(@Ctx() ctx: AuthContext, @Id() id: string) { return this.documents.setTrashed(ctx, id, false); }
  @Get(':id/file')
  async file(@Ctx() ctx: AuthContext, @Id() id: string, @Ip() ip: string, @Res() res: Response, @Query('version', new ParseUUIDPipe({ optional: true })) version?: string, @Query('download') download?: string) {
    await this.access.assertDocument(ctx, id);
    const inline = download !== 'true';
    sendFile(res, await this.documents.open(ctx.organizationId, id, version ?? null, inline ? 'preview' : 'download', { userId: ctx.userId }, ip), inline);
  }
}
