import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { bulkAssignSchema, bulkIdsSchema, clientListQuery, clientSchema, contactSchema, importSchema, noteSchema } from '@docchase/validation';
import type { Response } from 'express';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { contentDisposition } from '../../common/utils/http';
import { ZBody, ZQuery } from '../../common/zod';
import { ClientsRepository } from './clients.repository';
import { ClientsService } from './clients.service';

const Id = () => Param('id', ParseUUIDPipe);
const csv = (res: Response, name: string, body: string): void => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', contentDisposition('attachment', name)); res.send(body); };

@ApiTags('clients')
@Controller('clients')
export class ClientsController {
  constructor(private readonly clients: ClientsService, private readonly repo: ClientsRepository) {}

  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(clientListQuery) q: z.output<typeof clientListQuery>) { return this.repo.list(ctx, q); }
  @Get('export') async export(@Ctx() ctx: AuthContext, @ZQuery(clientListQuery) q: z.output<typeof clientListQuery>, @Res() res: Response) { csv(res, 'clients.csv', await this.clients.exportCsv(ctx, q)); }
  @Get('import/sample') sample(@Res() res: Response) { csv(res, 'docchase-clients-sample.csv', this.clients.sampleCsv()); }
  @Post('import/preview') @Requires('clients.manage') @HttpCode(200) preview(@Ctx() ctx: AuthContext, @ZBody(importSchema) body: z.output<typeof importSchema>) { return this.clients.previewImport(ctx, body); }
  @Post('import') @Requires('clients.manage') @HttpCode(200) import(@Ctx() ctx: AuthContext, @ZBody(importSchema) body: z.output<typeof importSchema>) { return this.clients.importClients(ctx, body); }
  @Post('bulk/assign') @Requires('clients.assign') @HttpCode(204) assign(@Ctx() ctx: AuthContext, @ZBody(bulkAssignSchema) body: z.output<typeof bulkAssignSchema>) { return this.clients.bulkAssign(ctx, body.clientIds, body.userId); }
  @Post('bulk/archive') @Requires('clients.manage') @HttpCode(200) archive(@Ctx() ctx: AuthContext, @ZBody(bulkIdsSchema) body: z.output<typeof bulkIdsSchema>) { return this.clients.setArchived(ctx, body.ids, true); }
  @Post('bulk/restore') @Requires('clients.manage') @HttpCode(200) restore(@Ctx() ctx: AuthContext, @ZBody(bulkIdsSchema) body: z.output<typeof bulkIdsSchema>) { return this.clients.setArchived(ctx, body.ids, false); }

  @Post() @Requires('clients.manage') create(@Ctx() ctx: AuthContext, @ZBody(clientSchema) body: z.output<typeof clientSchema>) { return this.clients.create(ctx, body); }
  @Get(':id') get(@Ctx() ctx: AuthContext, @Id() id: string) { return this.clients.get(ctx, id); }
  @Patch(':id') @Requires('clients.manage') @HttpCode(204) update(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(clientSchema) body: z.output<typeof clientSchema>) { return this.clients.update(ctx, id, body); }

  @Get(':id/notes') notes(@Ctx() ctx: AuthContext, @Id() id: string) { return this.clients.notes(ctx, id); }
  @Post(':id/notes') addNote(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(noteSchema) body: z.output<typeof noteSchema>) { return this.clients.addNote(ctx, id, body.body); }
  @Patch(':id/notes/:noteId') @HttpCode(204) editNote(@Ctx() ctx: AuthContext, @Id() id: string, @Param('noteId', ParseUUIDPipe) n: string, @ZBody(noteSchema) body: z.output<typeof noteSchema>) { return this.clients.updateNote(ctx, id, n, body.body); }
  @Delete(':id/notes/:noteId') @HttpCode(204) deleteNote(@Ctx() ctx: AuthContext, @Id() id: string, @Param('noteId', ParseUUIDPipe) n: string) { return this.clients.updateNote(ctx, id, n, null); }
}

@ApiTags('contacts')
@Controller('clients/:id/contacts')
export class ContactsController {
  constructor(private readonly clients: ClientsService) {}
  @Get() list(@Ctx() ctx: AuthContext, @Id() id: string) { return this.clients.contacts(ctx, id); }
  @Post() @Requires('clients.manage', 'requests.manage') add(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(contactSchema) body: z.output<typeof contactSchema>) { return this.clients.saveContact(ctx, id, null, body); }
  @Patch(':contactId') @Requires('clients.manage', 'requests.manage') @HttpCode(200) edit(@Ctx() ctx: AuthContext, @Id() id: string, @Param('contactId', ParseUUIDPipe) c: string, @ZBody(contactSchema) body: z.output<typeof contactSchema>) { return this.clients.saveContact(ctx, id, c, body); }
  @Delete(':contactId') @Requires('clients.manage') @HttpCode(204) remove(@Ctx() ctx: AuthContext, @Id() id: string, @Param('contactId', ParseUUIDPipe) c: string) { return this.clients.archiveContact(ctx, id, c); }
}
