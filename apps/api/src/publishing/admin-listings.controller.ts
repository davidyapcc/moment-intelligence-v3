import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import { MARKETPLACE_CHANNELS } from '../channels/channel-adapters.js';
import { Channel } from '../generated/prisma/enums.js';
import { parseRequest } from '../http/parse-request.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { publishListing, pushListingPrices, queueUnpublished } from './listing-queue.js';
import { listingSummaries, listingVariations } from './listing-views.js';

const listingIdSchema = z.coerce.number().pipe(z.int32().positive());
// Strict for the same reason: a mistyped ?channel= would publish both.
const querySchema = z.strictObject({ channel: z.enum(MARKETPLACE_CHANNELS).optional() });
// The website has listings to read but nothing to publish.
const listQuerySchema = z.strictObject({ channel: z.enum(Channel).optional() });
// Strict: a mistyped key would otherwise create a second item instead of linking the existing one.
// Platform item ids are digits; the stub's also have letters and hyphens.
const publishSchema = z.strictObject({ externalItemId: z.string().regex(/^[A-Za-z0-9-]{1,100}$/).optional() });

/** Publishing and price pushes; the platform calls themselves run in the background (ADR 0014). */
@Controller('admin/listings')
@UseGuards(AdminApiKeyGuard)
export class AdminListingsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  list(@Query() query: unknown) {
    return listingSummaries(this.prisma, parseRequest(listQuerySchema, query).channel);
  }

  @Get(':id/variations')
  variations(@Param('id') id: string) {
    return listingVariations(this.prisma, parseRequest(listingIdSchema, id));
  }

  @Post('publish')
  @HttpCode(202)
  async publishAll(@Query() query: unknown): Promise<{ queued: number }> {
    const only = parseRequest(querySchema, query).channel;
    return { queued: await queueUnpublished(this.prisma, only && [only]) };
  }

  @Post(':id/publish')
  @HttpCode(202)
  async publish(@Param('id') id: string, @Body() body: unknown): Promise<{ listingId: number }> {
    const listingId = parseRequest(listingIdSchema, id);
    await publishListing(this.prisma, listingId, parseRequest(publishSchema, body ?? {}).externalItemId);
    return { listingId };
  }

  @Post(':id/push-prices')
  @HttpCode(202)
  async pushPrices(@Param('id') id: string): Promise<{ listingId: number }> {
    const listingId = parseRequest(listingIdSchema, id);
    await pushListingPrices(this.prisma, listingId);
    return { listingId };
  }
}
