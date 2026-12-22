import { HttpException } from '@nestjs/common';

export interface ErrorDetail { path: string; message: string }
export class AppError extends HttpException {
  constructor(status: number, readonly code: string, message: string, readonly details?: ErrorDetail[]) { super(message, status); }
  static badRequest(message: string, details?: ErrorDetail[]): AppError { return new AppError(400, 'BAD_REQUEST', message, details); }
  static unauthorized(message = 'Sign in to continue'): AppError { return new AppError(401, 'UNAUTHENTICATED', message); }
  static forbidden(message = 'You do not have permission to do this'): AppError { return new AppError(403, 'FORBIDDEN', message); }
  /** Also used for records that belong to another tenant, so their existence is never confirmed. */
  static notFound(what = 'Record'): AppError { return new AppError(404, 'NOT_FOUND', `${what} not found`); }
  static conflict(message: string, code = 'CONFLICT', details?: ErrorDetail[]): AppError { return new AppError(409, code, message, details); }
  static invalid(message: string, code = 'UNPROCESSABLE'): AppError { return new AppError(422, code, message); }
}
