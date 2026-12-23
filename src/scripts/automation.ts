/**
 * Runs scheduled automation once from the command line, against the database in DATABASE_URL.
 *
 *   pnpm automation:dry-run [--organization <id>]   what would happen now; reads only, sends nothing, changes nothing
 *   pnpm automation:run     [--organization <id>]   one real run (needs AUTOMATION_ENABLED=true), same as the scheduler endpoint
 *
 * Prints the run summary as JSON: counts, ids and reasons, never names, addresses or links.
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { AppConfig } from '../config/app-config';
import { AutomationService } from '../jobs/automation.service';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = !args.includes('--execute');
  const i = args.indexOf('--organization');
  const organizationId = i >= 0 ? args[i + 1] : undefined;
  if (organizationId !== undefined && !/^[0-9a-f-]{36}$/.test(organizationId)) throw new Error('--organization must be an organization id');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['warn', 'error'] });
  try {
    const config = app.get(AppConfig);
    const db = new URL(config.env.DATABASE_URL);
    console.error(`${dryRun ? 'DRY RUN (nothing is sent or changed)' : 'RUN'} against ${db.hostname}${db.pathname}${organizationId ? `, organization ${organizationId}` : ''}`);
    if (!dryRun && !config.env.AUTOMATION_ENABLED) throw new Error('AUTOMATION_ENABLED is not true. Use pnpm automation:dry-run to preview, or enable automation first.');
    const summary = await app.get(AutomationService).run({ trigger: 'script', dryRun, ...(organizationId ? { organizationId } : {}) });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await app.close();
  }
}
main().then(() => process.exit(0), (e: Error) => { console.error(e.message); process.exit(1); });
