import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CHANNEL_REGISTRY, type ChannelRegistry } from './channel-adapters.js';
import { lazadaAdapters } from './lazada/lazada-channel.js';
import { StubChannel, stubAdapters } from './stub/stub-channel.js';

/** Provides CHANNEL_REGISTRY: adapters for Shopee and Lazada, none for the website. */
@Global()
@Module({
  providers: [
    {
      provide: CHANNEL_REGISTRY,
      inject: [ENV, PrismaService],
      // CHANNEL_MODE=http: the real clients; Shopee stays the stub until DAV-17 adds its client.
      useFactory: (env: Env, prisma: PrismaService): ChannelRegistry => ({
        SHOPEE: stubAdapters(new StubChannel('SHOPEE', env.SHOPEE_PARTNER_KEY)),
        LAZADA:
          env.CHANNEL_MODE === 'http' ? lazadaAdapters(env, prisma) : stubAdapters(new StubChannel('LAZADA', env.LAZADA_APP_SECRET)),
      }),
    },
  ],
  exports: [CHANNEL_REGISTRY],
})
export class ChannelsModule {}
