import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

const RELAY_INTERVAL_MS = 1_000;

/**
 * Moves outbox rows onto BullMQ queues (ADR 0003). Business code never enqueues directly:
 * it writes an outbox row in the same transaction as the change that causes the work.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), RELAY_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  /**
   * Relays one batch and returns how many rows it moved.
   * shortcut: no outbox table until DAV-4; then claim rows with FOR UPDATE SKIP LOCKED,
   * add each to its queue with the row id as jobId, and mark it sent.
   */
  async relayBatch(): Promise<number> {
    return 0;
  }

  private async tick(): Promise<void> {
    try {
      await this.relayBatch();
    } catch (error) {
      this.logger.error('Outbox relay batch failed', error instanceof Error ? error.stack : error);
    }
  }
}
