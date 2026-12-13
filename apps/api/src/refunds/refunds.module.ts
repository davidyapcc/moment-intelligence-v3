import { Module } from '@nestjs/common';
import { AdminRefundsController } from './admin-refunds.controller.js';
import { MarketplaceReturns } from './marketplace-returns.js';
import { Refunds } from './refunds.js';

/** Refund requests from all three channels and what an admin records about them. */
@Module({
  controllers: [AdminRefundsController],
  providers: [Refunds, MarketplaceReturns],
  exports: [Refunds, MarketplaceReturns],
})
export class RefundsModule {}
