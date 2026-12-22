import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import PgBoss from 'pg-boss';
import { AppConfig } from '../config/app-config';
import { DatabaseService } from '../database/database.service';

export const QUEUES = { outbox: 'outbox-deliver', bulk: 'bulk-requests', analysis: 'document-analysis', tick: 'scheduler-tick', housekeeping: 'housekeeping' } as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/** Owns the pg-boss connection. The API only sends; the worker process also supervises and schedules. */
@Injectable()
export class JobsService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('Jobs');
  readonly boss: PgBoss;

  constructor(config: AppConfig, private readonly db: DatabaseService) {
    const worker = process.env.DOCCHASE_ROLE === 'worker';
    this.boss = new PgBoss({ connectionString: config.env.DATABASE_URL, max: worker ? 4 : 2, supervise: worker, schedule: worker });
    this.boss.on('error', (e) => this.logger.error(e.message));
  }
  async onModuleInit(): Promise<void> {
    // The API and the worker start together. On a new database both would create the job tables, so one waits for the other.
    const lock = await this.db.pool.connect();
    try {
      await lock.query('SELECT pg_advisory_lock(727274)');
      await this.boss.start();
      for (const name of Object.values(QUEUES)) await this.boss.createQueue(name, { name, retryLimit: 3, retryDelay: 15, retryBackoff: true, expireInSeconds: 600 });
    } finally {
      await lock.query('SELECT pg_advisory_unlock(727274)').catch(() => undefined);
      lock.release();
    }
  }
  /** Joins the caller's transaction, so a job becomes visible only if the business change commits. */
  async send(name: QueueName, data: object, options: PgBoss.SendOptions = {}): Promise<void> {
    await this.boss.send(name, data, { ...options, db: { executeSql: async (text: string, values: unknown[]) => this.db.raw(text, values) } });
  }
  async onApplicationShutdown(): Promise<void> { await this.boss.stop({ graceful: true, wait: false, timeout: 5000 }).catch(() => undefined); }
}
