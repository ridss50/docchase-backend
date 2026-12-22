import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppConfig } from './config/app-config';

/** Shared by main.ts and the integration tests, so tests run against the same HTTP stack. */
export const configureApp = (app: NestExpressApplication): void => {
  const { env } = app.get(AppConfig);
  app.setGlobalPrefix('api/v1');
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
  app.use(cookieParser());
  // Webhook signatures cover the exact bytes received, so only for webhook routes the raw body is kept as well.
  app.useBodyParser('json', { limit: '6mb', verify: (req: { url?: string; rawBody?: Buffer }, _res: unknown, buf: Buffer) => { if (req.url?.startsWith('/api/v1/webhooks/')) req.rawBody = Buffer.from(buf); } });
  app.enableCors({ origin: env.WEB_URL, credentials: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], allowedHeaders: ['Content-Type', 'X-CSRF-Token'], exposedHeaders: ['Content-Disposition', 'X-Request-Id'], maxAge: 600 });
};
