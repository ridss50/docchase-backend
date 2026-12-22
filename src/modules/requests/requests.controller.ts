import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { bulkRequestSchema, commentSchema, extendDeadlineSchema, linkSchema, reasonSchema, requestCreateSchema, requestListQuery, requestUpdateSchema, waiveSchema } from '@docchase/validation';
import type { Response } from 'express';
import type { z } from 'zod';
import type { AuthContext } from '../../common/context';
import { Ctx, Requires } from '../../common/decorators';
import { ZBody, ZQuery } from '../../common/zod';
import { DocumentsService } from '../documents/documents.service';
import { RequestsRepository } from './requests.repository';
import { RequestsService } from './requests.service';

const Id = () => Param('id', ParseUUIDPipe);
const Manage = () => Requires('requests.manage');

@ApiTags('requests')
@Controller('requests')
export class RequestsController {
  constructor(private readonly requests: RequestsService, private readonly repo: RequestsRepository, private readonly documents: DocumentsService) {}

  @Get() list(@Ctx() ctx: AuthContext, @ZQuery(requestListQuery) q: z.output<typeof requestListQuery>) { return this.repo.list(ctx, q); }
  @Post() @Manage() create(@Ctx() ctx: AuthContext, @ZBody(requestCreateSchema) body: z.output<typeof requestCreateSchema>) { return this.requests.create(ctx, body); }
  @Post('bulk') @Manage() @HttpCode(202) bulk(@Ctx() ctx: AuthContext, @ZBody(bulkRequestSchema) body: z.output<typeof bulkRequestSchema>) { return this.requests.createBulk(ctx, body); }
  @Get('bulk/:id') bulkStatus(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.bulkStatus(ctx, id); }
  @Post('bulk/:id/retry') @Manage() @HttpCode(202) retry(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.retryBulk(ctx, id); }

  @Get(':id') get(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.get(ctx, id); }
  @Put(':id') @Manage() @HttpCode(204) update(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(requestUpdateSchema) body: z.output<typeof requestUpdateSchema>) { return this.requests.update(ctx, id, body); }
  @Post(':id/send') @Manage() @HttpCode(204) send(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.publish(ctx, id); }
  @Post(':id/duplicate') @Manage() duplicate(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.duplicate(ctx, id); }
  @Post(':id/extend') @Manage() @HttpCode(204) extend(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(extendDeadlineSchema) body: z.output<typeof extendDeadlineSchema>) { return this.requests.extendDeadline(ctx, id, body.dueDate); }
  @Post(':id/cancel') @Manage() @HttpCode(204) cancel(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(reasonSchema) body: z.output<typeof reasonSchema>) { return this.requests.cancel(ctx, id, body.reason); }
  @Post(':id/complete') @Requires('documents.review') @HttpCode(204) complete(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.complete(ctx, id); }
  @Post(':id/reopen') @Requires('requests.reopen') @HttpCode(204) reopen(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(reasonSchema) body: z.output<typeof reasonSchema>) { return this.requests.reopen(ctx, id, body.reason); }
  @Post(':id/archive') @Manage() @HttpCode(204) archive(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.setArchived(ctx, id, true); }
  @Post(':id/restore') @Manage() @HttpCode(204) restore(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.setArchived(ctx, id, false); }
  @Post(':id/items/:itemId/waive') @Requires('documents.review') @HttpCode(204)
  waive(@Ctx() ctx: AuthContext, @Id() id: string, @Param('itemId', ParseUUIDPipe) item: string, @ZBody(waiveSchema) body: z.output<typeof waiveSchema>) { return this.requests.waive(ctx, id, item, body.waived); }

  @Post(':id/links') @Manage() link(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(linkSchema) body: z.output<typeof linkSchema>) { return this.requests.createLink(ctx, id, body.recipientId); }
  @Post(':id/links/email') @Manage() @HttpCode(202) async emailLink(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(linkSchema) body: z.output<typeof linkSchema>) { await this.requests.emailLink(ctx, id, body.recipientId); return { queued: true }; }
  @Post(':id/links/revoke') @Manage() @HttpCode(200) revoke(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.revokeLinks(ctx, id); }

  @Get(':id/comments') comments(@Ctx() ctx: AuthContext, @Id() id: string) { return this.requests.comments(ctx, id); }
  @Post(':id/comments') comment(@Ctx() ctx: AuthContext, @Id() id: string, @ZBody(commentSchema) body: z.output<typeof commentSchema>) { return this.requests.addComment(ctx, id, body); }
  @Get(':id/download') async download(@Ctx() ctx: AuthContext, @Id() id: string, @Res() res: Response) { await this.documents.zipRequest(ctx, id, res); }
}
