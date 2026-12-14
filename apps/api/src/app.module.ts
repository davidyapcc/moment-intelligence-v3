import { Module } from '@nestjs/common';
import { ChannelsModule } from './channels/channels.module.js';
import { ConfigModule } from './config/config.module.js';
import { HealthController } from './health/health.controller.js';
import { OrdersModule } from './orders/orders.module.js';
import { PricingModule } from './pricing/pricing.module.js';
import { ProfitModule } from './profit/profit.module.js';
import { PublishingModule } from './publishing/publishing.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ProviderModule } from './provider/provider.module.js';
import { QueueModule } from './queue/queue.module.js';
import { RedisModule } from './redis/redis.module.js';

@Module({
  imports: [ConfigModule, PrismaModule, RedisModule, QueueModule, ProviderModule, ChannelsModule, PricingModule, PublishingModule, OrdersModule, ProfitModule],
  controllers: [HealthController],
})
export class AppModule {}
