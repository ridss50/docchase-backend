import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** Structured access log. Only the path is recorded: never query strings, bodies, cookies or tokens. */
@Injectable()
export class RequestLogMiddleware implements NestMiddleware {
  private readonly logger = new Logger('Access');
  use(req: Request & { requestId?: string }, res: Response, next: NextFunction): void {
    const started = performance.now();
    req.requestId = randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    const path = req.originalUrl.split('?')[0];
    res.on('finish', () => {
      if (process.env.NODE_ENV === 'test') return;
      this.logger.log(JSON.stringify({ requestId: req.requestId, method: req.method, path, status: res.statusCode, ms: Math.round(performance.now() - started) }));
    });
    next();
  }
}
