import {
  BadRequestException,
  Controller,
  HttpCode,
  Inject,
  Logger,
  Post,
  Req,
  UnauthorizedException,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { CHANNEL_REGISTRY, type ChannelRegistry, type MarketplaceChannel, type ParsedPush } from '../channels/channel-adapters.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { writeOutbox } from '../queue/outbox.js';

/**
 * Where Shopee and Lazada push. It only stores the message and queues the work, so the reply
 * beats Lazada's 500 ms; the order or return is fetched by a worker (ADR 0012, 0015).
 */
@Controller('webhooks')
export class MarketplacePushController {
  private readonly logger = new Logger(MarketplacePushController.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CHANNEL_REGISTRY) private readonly registry: ChannelRegistry,
  ) {}

  @Post('shopee')
  @HttpCode(200)
  async shopee(@Req() request: RawBodyRequest<Request>): Promise<void> {
    await this.receive('SHOPEE', request);
  }

  @Post('lazada')
  @HttpCode(200)
  async lazada(@Req() request: RawBodyRequest<Request>): Promise<void> {
    await this.receive('LAZADA', request);
  }

  private async receive(channel: MarketplaceChannel, { rawBody, headers }: RawBodyRequest<Request>): Promise<void> {
    const feed = this.registry[channel]!.orders;
    if (!rawBody || !feed.verifyPush(rawBody, headers)) throw new UnauthorizedException('Bad signature');

    let push: ParsedPush;
    try {
      push = feed.parsePush(rawBody);
    } catch (error) {
      this.logger.error(`Unreadable ${channel} push: ${error instanceof Error ? error.message : String(error)}`);
      throw new BadRequestException('Unreadable push');
    }
    const { kind, dedupeKey, externalId } = push;
    if (kind === 'OTHER') this.logger.warn(`${channel} push ${dedupeKey} needs no action from the system; check the seller account`);

    try {
      await this.prisma.$transaction(async (tx) => {
        const event = await tx.inboundEvent.create({
          data: {
            source: channel,
            dedupeKey,
            payload: JSON.parse(rawBody.toString('utf8')) as Prisma.InputJsonValue,
            processedAt: kind === 'OTHER' ? new Date() : null,
          },
        });
        if (kind === 'ORDER') {
          await writeOutbox(tx, 'fetch-order', [{ channel, externalOrderId: externalId, inboundEventId: event.id }]);
        } else if (kind === 'RETURN') {
          await writeOutbox(tx, 'fetch-return', [{ channel, externalRefundId: externalId, inboundEventId: event.id }]);
        }
      });
    } catch (error) {
      // A repeat of a push already stored: acknowledge it and do nothing (ADR 0007).
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    }
  }
}
