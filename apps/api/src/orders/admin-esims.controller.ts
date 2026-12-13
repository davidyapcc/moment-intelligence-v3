import { BadRequestException, Controller, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import { EsimPurchases } from './esim-purchases.js';

/** An id the int4 column can hold. */
const esimIdSchema = z.coerce.number().int().positive().max(2_147_483_647);

@Controller('admin/esims')
@UseGuards(AdminApiKeyGuard)
export class AdminEsimsController {
  constructor(private readonly purchases: EsimPurchases) {}

  /** Buys again for an eSIM whose provider purchase failed; the purchase itself runs in the background. */
  @Post(':id/retry')
  @HttpCode(202)
  retry(@Param('id') id: string) {
    const parsed = esimIdSchema.safeParse(id);
    if (!parsed.success) throw new BadRequestException('eSIM id must be a positive whole number');
    return this.purchases.retry(parsed.data);
  }
}
