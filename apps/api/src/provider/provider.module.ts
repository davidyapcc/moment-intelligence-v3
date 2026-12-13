import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { HttpProviderClient } from './http-provider-client.js';
import { PROVIDER_CLIENT, type ProviderClient } from './provider-client.js';
import { StubProviderClient } from './stub-provider-client.js';

/** Provides PROVIDER_CLIENT: the HTTP client, or the in-memory stub when PROVIDER_MODE=stub. */
@Global()
@Module({
  providers: [
    {
      provide: PROVIDER_CLIENT,
      inject: [ENV],
      useFactory: (env: Env): ProviderClient =>
        env.PROVIDER_MODE === 'stub' ? new StubProviderClient(env.PROVIDER_WEBHOOK_SECRET) : new HttpProviderClient(env),
    },
  ],
  exports: [PROVIDER_CLIENT],
})
export class ProviderModule {}
