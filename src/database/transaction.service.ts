import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from './database.service';

/** One connection per transaction. Nested calls become savepoints on that same connection. */
@Injectable()
export class TransactionService {
  private readonly logger = new Logger('Transaction');
  constructor(private readonly db: DatabaseService) {}

  /**
   * Runs `work` once the current transaction has committed, for side effects outside the database such as sending an
   * email. Nothing runs if the transaction (or the savepoint that registered it) rolls back. Outside a transaction it
   * runs at once. The caller of the outermost `run` waits for it; failures are logged and never undo the commit.
   */
  async afterCommit(work: () => Promise<void>): Promise<void> {
    const state = this.db.tx.getStore();
    if (state) { state.afterCommit.push(work); return; }
    await this.runHooks([work]);
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    const outer = this.db.tx.getStore();
    if (outer) {
      const name = `sp_${outer.depth + 1}`;
      await outer.client.query(`SAVEPOINT ${name}`);
      const hooks: (() => Promise<void>)[] = [];
      try {
        const result = await this.db.tx.run({ client: outer.client, depth: outer.depth + 1, afterCommit: hooks }, work);
        await outer.client.query(`RELEASE SAVEPOINT ${name}`);
        outer.afterCommit.push(...hooks);
        return result;
      } catch (error) {
        await outer.client.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw error;
      }
    }
    const client = await this.db.pool.connect();
    const hooks: (() => Promise<void>)[] = [];
    let broken: Error | undefined;
    let result: T;
    try {
      await client.query('BEGIN');
      result = await this.db.tx.run({ client, depth: 0, afterCommit: hooks }, work);
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (e) { broken = e as Error; }
      throw error;
    } finally {
      client.release(broken);
    }
    await this.runHooks(hooks);
    return result;
  }

  private async runHooks(hooks: (() => Promise<void>)[]): Promise<void> {
    for (const hook of hooks) {
      try { await hook(); } catch (error) { this.logger.error(`After-commit work failed: ${(error as Error).message}`); }
    }
  }
}
