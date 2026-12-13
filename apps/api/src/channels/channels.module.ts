import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { CHANNEL_REGISTRY, type ChannelRegistry } from './channel-adapters.js';
import { StubChannel, stubAdapters } from './stub/stub-channel.js';

/** Provides CHANNEL_REGISTRY: adapters for Shopee and Lazada, none for the website. */
@Global()
@Module({
  providers: [
    {
      provide: CHANNEL_REGISTRY,
      inject: [ENV],
      // CHANNEL_MODE only allows 'stub' until DAV-17/DAV-18 add the real clients.
      useFactory: (env: Env): ChannelRegistry => ({
        SHOPEE: stubAdapters(new StubChannel('SHOPEE', env.SHOPEE_PARTNER_KEY)),
        LAZADA: stubAdapters(new StubChannel('LAZADA', env.LAZADA_APP_SECRET)),
      }),
    },
  ],
  exports: [CHANNEL_REGISTRY],
})
export class ChannelsModule {}
