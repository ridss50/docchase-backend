import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { AppConfig } from '../config/app-config';
import { SchedulerService } from '../jobs/scheduler.service';

/** pnpm jobs:simulate 2027-01-01 runs every scheduled job, for all organizations, as if it were that date. */
async function main(): Promise<void> {
  const date = process.argv[2];
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Usage: pnpm jobs:simulate YYYY-MM-DD');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['warn', 'error'] });
  if (!app.get(AppConfig).devTools) throw new Error('Set ENABLE_DEV_TOOLS=true (development only) to simulate jobs');
  const now = new Date(`${date}T23:00:00Z`);
  const scheduler = app.get(SchedulerService);
  console.log(JSON.stringify({ ...(await scheduler.tick(now)), ...(await scheduler.housekeeping(now)) }, null, 2));
  await app.close();
  process.exit(0);
}
main().catch((e: Error) => { console.error(e.message); process.exit(1); });
