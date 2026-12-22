import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { ApiErrorBody } from '@docchase/types';
import type { Request, Response } from 'express';
import { AppError } from '../errors';

const PG_ERRORS: Record<string, [number, string, string]> = {
  '23505': [409, 'DUPLICATE', 'A record with the same details already exists'],
  '23503': [409, 'REFERENCE_CONFLICT', 'This record is linked to something that is missing or still in use'],
  '23514': [422, 'CONSTRAINT', 'The change breaks a data rule'],
  '22P02': [400, 'BAD_REQUEST', 'Invalid identifier or value'],
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(error: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request & { requestId?: string }>();
    let status = 500;
    let body: ApiErrorBody['error'] = { code: 'INTERNAL', message: 'Something went wrong. Try again.' };
    const pgCode = (error as { code?: string }).code;
    if (error instanceof AppError) {
      status = error.getStatus();
      body = { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) };
    } else if (error instanceof HttpException) {
      status = error.getStatus();
      const codes: Record<number, string> = { 404: 'NOT_FOUND', 413: 'FILE_TOO_LARGE', 429: 'RATE_LIMITED' };
      const messages: Record<number, string> = { 413: 'The file is larger than the allowed limit', 429: 'Too many attempts. Wait a minute and try again.' };
      body = { code: codes[status] ?? 'HTTP_ERROR', message: messages[status] ?? error.message };
    } else if (pgCode && PG_ERRORS[pgCode]) {
      const [s, code, message] = PG_ERRORS[pgCode];
      status = s;
      body = { code, message };
    } else if ((error as { type?: string }).type === 'entity.too.large') {
      status = 413;
      body = { code: 'FILE_TOO_LARGE', message: 'The request is too large' };
    } else if (error instanceof SyntaxError) {
      status = 400;
      body = { code: 'BAD_REQUEST', message: 'The request body is not valid JSON' };
    }
    if (status >= 500) this.logger.error(`${req.requestId ?? '-'} ${error instanceof Error ? error.stack : String(error)}`);
    if (res.headersSent) { res.destroy(); return; }
    res.status(status).json({ error: { ...body, requestId: req.requestId } } satisfies ApiErrorBody);
  }
}
