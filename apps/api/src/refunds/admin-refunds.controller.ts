import {
  BadGatewayException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import { MARKETPLACE_CHANNELS } from '../channels/channel-adapters.js';
import { RefundStatus } from '../generated/prisma/enums.js';
import { parseRequest } from '../http/parse-request.js';
import { MarketplaceReturns, OrderNotStoredError, ReturnFetchError } from './marketplace-returns.js';
import { Refunds } from './refunds.js';
import { ReturnMismatchError } from './return-picks.js';

const idSchema = z.coerce.number().pipe(z.int32().positive());
// Money arrives as a string, as entered, and must fit Decimal(12,2).
const moneySchema = z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'a decimal string of 0 or more with at most 2 decimal places');
const approveSchema = z.strictObject({ buyerRefundMyr: moneySchema.optional() });
const creditSchema = z.strictObject({ creditUsd: moneySchema });
const listSchema = z.object({ status: z.enum(RefundStatus).optional(), awaitingCredit: z.enum(['true', 'false']).optional() });
const syncSchema = z.strictObject({ channel: z.enum(MARKETPLACE_CHANNELS), externalRefundId: z.string().min(1).max(100) });

@Controller('admin')
@UseGuards(AdminApiKeyGuard)
export class AdminRefundsController {
  constructor(
    private readonly refunds: Refunds,
    private readonly returns: MarketplaceReturns,
  ) {}

  @Get('refunds')
  list(@Query() query: unknown) {
    const { status, awaitingCredit } = parseRequest(listSchema, query);
    return this.refunds.list({ status, awaitingCredit: awaitingCredit === 'true' });
  }

  @Post('refunds/:id/approve')
  @HttpCode(200)
  approve(@Param('id') id: string, @Body() body: unknown) {
    return this.refunds.approve(parseRequest(idSchema, id), parseRequest(approveSchema, body ?? {}).buyerRefundMyr);
  }

  @Post('refunds/:id/reject')
  @HttpCode(200)
  reject(@Param('id') id: string) {
    return this.refunds.reject(parseRequest(idSchema, id));
  }

  /** Fetches one marketplace return by hand, for a push that was lost or failed. */
  @Post('refunds/sync')
  @HttpCode(200)
  async sync(@Body() body: unknown) {
    const { channel, externalRefundId } = parseRequest(syncSchema, body);
    const refundId = await this.returns.sync(channel, externalRefundId).catch((error: unknown) => {
      if (error instanceof ReturnMismatchError) throw new UnprocessableEntityException(error.message);
      if (error instanceof OrderNotStoredError) throw new ConflictException(error.message);
      if (error instanceof ReturnFetchError) throw new BadGatewayException(error.message);
      throw error;
    });
    return this.refunds.view(refundId);
  }

  @Put('refund-items/:id/provider-credit')
  recordCredit(@Param('id') id: string, @Body() body: unknown) {
    return this.refunds.recordCredit(parseRequest(idSchema, id), parseRequest(creditSchema, body).creditUsd);
  }
}
