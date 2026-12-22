import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { loadEnv } from './config/app-config';
import { explainStartupError } from './startup-error';
import { setupSwagger } from './swagger';

async function main(): Promise<void> {
  const env = loadEnv();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false, abortOnError: false, logger: ['log', 'warn', 'error'] });
  configureApp(app);
  if (env.NODE_ENV !== 'production') setupSwagger(app);
  app.enableShutdownHooks();
 await app.listen(
  Number(process.env.PORT || env.API_PORT),
  '0.0.0.0',
);
  new Logger('API').log(`Ready on ${env.API_URL}  Docs: ${env.API_URL}/api/docs`);
}
main().catch(explainStartupError);
