import 'reflect-metadata';
process.env.DOCCHASE_ROLE = 'worker';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfig } from './config/app-config';
import { JobsService, QUEUES } from './jobs/jobs.service';
import { SchedulerService } from './jobs/scheduler.service';
import { DeliveryService } from './mail/delivery.service';
import { DocumentAnalysisService } from './modules/documents/analysis.service';
import { RequestsService } from './modules/requests/requests.service';
import { explainStartupError } from './startup-error';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { abortOnError: false, logger: ['warn', 'error', 'log'] });
  app.enableShutdownHooks();
  const logger = new Logger('Worker');
  const { boss } = app.get(JobsService);
  const scheduler = app.get(SchedulerService);
  const delivery = app.get(DeliveryService);
  const analysis = app.get(DocumentAnalysisService);
  const requests = app.get(RequestsService);
  const concurrency = app.get(AppConfig).env.WORKER_CONCURRENCY;

  await boss.work<{ outboxId: string }>(QUEUES.outbox, { batchSize: 10, pollingIntervalSeconds: 1 }, async (jobs) => { for (const j of jobs) await delivery.deliver(j.data.outboxId); });
  await boss.work<{ jobId: string }>(QUEUES.bulk, { pollingIntervalSeconds: 1 }, async ([job]) => { if (job) await requests.processBulk(job.data.jobId); });
  for (let i = 0; i < concurrency; i++) await boss.work<{ versionId: string }>(QUEUES.analysis, { pollingIntervalSeconds: 2 }, async ([job]) => { if (job) await analysis.analyze(job.data.versionId); });
  await boss.work(QUEUES.tick, { pollingIntervalSeconds: 5 }, async () => {
    const r = await scheduler.tick(new Date());
    if (r.recurring.created || r.recurring.failed || r.reminders.queued || r.reminders.skipped) logger.log(`Tick ${JSON.stringify(r)}`);
  });
  await boss.work(QUEUES.housekeeping, { pollingIntervalSeconds: 10 }, async () => { await scheduler.housekeeping(new Date()); });
  await boss.schedule(QUEUES.tick, '* * * * *');
  await boss.schedule(QUEUES.housekeeping, '*/15 * * * *');
  // Catch up immediately after downtime instead of waiting for the next minute.
  await boss.send(QUEUES.tick, {}, { singletonKey: 'startup' });
  await boss.send(QUEUES.housekeeping, {}, { singletonKey: 'startup' });
  logger.log('Ready: outbox, bulk requests, document analysis, recurring requests and reminders');
}
main().catch(explainStartupError);
