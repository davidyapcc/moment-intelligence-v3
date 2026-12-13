import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS } from '../redis/redis.module.js';
import { OutboxRelay } from './outbox-relay.js';
import { DELIVERIES_QUEUE, ORDERS_QUEUE, PURCHASES_QUEUE } from './outbox.js';

/** BullMQ on the shared Redis connection, the queues and the outbox relay that fills them. */
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [REDIS],
      useFactory: (redis: Redis) => ({ connection: redis }),
    }),
    BullModule.registerQueue({ name: ORDERS_QUEUE }, { name: PURCHASES_QUEUE }, { name: DELIVERIES_QUEUE }),
  ],
  providers: [OutboxRelay],
  exports: [BullModule],
})
export class QueueModule {}
