import { Body, Controller, HttpCode, Inject, Post, UnauthorizedException } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { verifyWebhook } from '../provider/webhook-signature.js';
import { ProviderEvents, type SignedBody } from './provider-events.js';

/** The one callback URL given to the provider (§7). */
@Controller('webhooks')
export class ProviderWebhookController {
  constructor(
    private readonly events: ProviderEvents,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Answers success for every signed event, known or not: anything else makes the provider retry.
   * No outside call happens here, so it is well inside the provider's 10 seconds (ADR 0013).
   */
  @Post('provider')
  @HttpCode(200)
  async receive(@Body() body: unknown) {
    if (!verifyWebhook(body, this.env.PROVIDER_WEBHOOK_SECRET)) throw new UnauthorizedException('Bad signature');
    await this.events.receive(body as SignedBody);
    return { code: '0000', msg: 'success' };
  }
}
