import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

/** One connection per transaction. Nested calls become savepoints on that same connection. */
@Injectable()
export class TransactionService {
  constructor(private readonly db: DatabaseService) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    const outer = this.db.tx.getStore();
    if (outer) {
      const name = `sp_${outer.depth + 1}`;
      await outer.client.query(`SAVEPOINT ${name}`);
      try {
        const result = await this.db.tx.run({ client: outer.client, depth: outer.depth + 1 }, work);
        await outer.client.query(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        await outer.client.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw error;
      }
    }
    const client = await this.db.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await this.db.tx.run({ client, depth: 0 }, work);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (e) { broken = e as Error; }
      throw error;
    } finally {
      client.release(broken);
    }
  }
}
