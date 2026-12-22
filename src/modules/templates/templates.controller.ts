import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Res, UploadedFile } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { FILE_FORMATS, type FileFormat } from '@docchase/shared';
import { listQuery, templateSchema } from '@docchase/validation';
import type { Response } from 'express';
import fs from 'node:fs/promises';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires, UploadFile } from '../../common/decorators';
import { AppError } from '../../common/errors';
import { sendFile } from '../../common/utils/http';
import { ZBody, ZQuery } from '../../common/zod';
import { DatabaseService } from '../../database/database.service';
import { FileInspector, MIME, originalName } from '../../storage/file-inspector';
import { FileStorage } from '../../storage/storage.service';
import { ClientAccess } from '../clients/client-access';
import { TemplatesRepository } from './templates.repository';
import { TemplatesService } from './templates.service';

const Id = () => Param('id', ParseUUIDPipe);

@ApiTags('request-templates')
@Controller('request-templates')
export class TemplatesController {
  constructor(private readonly templates: TemplatesService, private readonly repo: TemplatesRepository) {}
  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(listQuery) q: z.output<typeof listQuery>, @Query('archived') archived?: string) { return this.repo.list(ctx.organizationId, q, archived === 'true'); }
  @Get(':id') get(@Ctx() ctx: AuthContext, @Id() id: string) { return this.templates.get(ctx.organizationId, id); }
  @Post() @Requires('templates.manage') create(@Ctx() ctx: AuthContext, @ZBody(templateSchema) body: z.output<typeof templateSchema>) { return this.templates.save(ctx, null, body); }
  @Put(':id') @Requires('templates.manage') update(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(templateSchema) body: z.output<typeof templateSchema>) { return this.templates.save(ctx, id, body); }
  @Post(':id/duplicate') @Requires('templates.manage') duplicate(@Ctx() ctx: AuthContext, @Id() id: string) { return this.templates.duplicate(ctx, id); }
  @Post(':id/archive') @Requires('templates.manage') @HttpCode(204) archive(@Ctx() ctx: AuthContext, @Id() id: string) { return this.templates.setArchived(ctx, id, true); }
  @Post(':id/restore') @Requires('templates.manage') @HttpCode(204) restore(@Ctx() ctx: AuthContext, @Id() id: string) { return this.templates.setArchived(ctx, id, false); }
}

@ApiTags('uploads')
@Controller('uploads')
export class UploadsController {
  constructor(private readonly inspector: FileInspector, private readonly storage: FileStorage, private readonly db: DatabaseService, private readonly access: ClientAccess) {}

  /** Stores an example attachment and returns the reference to save on a checklist item. */
  @Post('examples') @Requires('templates.manage', 'requests.manage') @UploadFile()
  async example(@Ctx() ctx: AuthContext, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw AppError.badRequest('Choose a file to upload');
    try {
      const name = originalName(file);
      const info = await this.inspector.inspect(file.path, name, { formats: FILE_FORMATS, maxMb: 10 });
      return { exampleStorageKey: await this.storage.store(ctx.organizationId, file.path, { kind: 'example' }, { sha256: info.sha256, contentType: info.mimeType }), exampleFilename: name };
    } finally { await fs.rm(file.path, { force: true }); }
  }
  @Get('examples/request-items/:id')
  async download(@Ctx() ctx: AuthContext, @Id() id: string, @Res() res: Response) {
    const row = await this.db.one<{ requestId: string; key: string | null; name: string }>('SELECT request_id, example_storage_key AS key, example_filename AS name FROM request_items WHERE id = $1 AND organization_id = $2', [id, ctx.organizationId]);
    if (!row?.key) throw AppError.notFound('Example');
    await this.access.assertRequest(ctx, row.requestId);
    sendFile(res, { ...(await this.storage.open(row.key)), filename: row.name, mimeType: MIME[row.name.split('.').pop()!.toLowerCase() as FileFormat] }, false);
  }
}
