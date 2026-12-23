import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { DeliveryService } from '../mail/delivery.service';
import { RecurringService } from '../modules/recurring-requests/recurring.service';
import { RemindersService } from '../modules/reminders/reminders.service';
import { FileStorage } from '../storage/storage.service';

/** What the worker does on each tick. The development simulator calls the same methods with another date. */
@Injectable()
export class SchedulerService {
  constructor(private readonly recurring: RecurringService, private readonly reminders: RemindersService, private readonly delivery: DeliveryService, private readonly storage: FileStorage, private readonly db: DatabaseService) {}

  async tick(now: Date, organizationId: string | null = null) {
    const recurring = await this.recurring.processDue(now, organizationId);
    const reminders = await this.reminders.processDue(now, organizationId);
    const emails = await this.delivery.deliverPending();
    return { recurring, reminders, emails };
  }
  async housekeeping(now: Date, organizationId: string | null = null) {
    const deadlines = await this.reminders.notifyDeadlines(now, organizationId);
    const temporaryFiles = await this.storage.cleanTemporary(24 * 3_600_000);
    await this.db.exec(`DELETE FROM sessions WHERE expires_at < now() - interval '30 days' OR revoked_at < now() - interval '30 days'`);
    await this.db.exec(`DELETE FROM portal_sessions WHERE expires_at < now() - interval '30 days'`);
    await this.db.exec(`DELETE FROM password_reset_tokens WHERE expires_at < now() - interval '7 days'`);
    await this.db.exec(`DELETE FROM email_verification_tokens WHERE expires_at < now() - interval '7 days'`);
    await this.db.exec(`DELETE FROM automation_runs WHERE started_at < now() - interval '90 days'`);
    await this.db.exec(`DELETE FROM email_webhook_events WHERE processed_at < now() - interval '90 days' OR (processed_at IS NULL AND received_at < now() - interval '30 days')`);
    return { deadlines, temporaryFiles };
  }
}
