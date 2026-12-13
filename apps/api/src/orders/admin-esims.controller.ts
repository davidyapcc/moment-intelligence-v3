import { BadRequestException, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import { EsimStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EsimPurchases } from './esim-purchases.js';

/** An id the int4 column can hold. */
const esimIdSchema = z.coerce.number().int().positive().max(2_147_483_647);
const statusSchema = z.enum(EsimStatus);
// shortcut: the newest only, no paging; page this once the back-office needs older ones.
const LIST_LIMIT = 500;

@Controller('admin/esims')
@UseGuards(AdminApiKeyGuard)
export class AdminEsimsController {
  constructor(
    private readonly purchases: EsimPurchases,
    private readonly prisma: PrismaService,
  ) {}

  /** eSIMs in one status with why the latest purchase failed: flagged ones first, so the limit cannot hide them. */
  @Get()
  async list(@Query('status') status: unknown) {
    const parsed = statusSchema.safeParse(status);
    if (!parsed.success) throw new BadRequestException(`status must be one of ${Object.values(EsimStatus).join(', ')}`);
    const esims = await this.prisma.esim.findMany({
      where: { status: parsed.data },
      orderBy: [{ flaggedReason: { sort: 'asc', nulls: 'last' } }, { id: 'desc' }],
      take: LIST_LIMIT,
      include: {
        providerPurchases: { orderBy: { id: 'desc' }, take: 1 },
        orderItem: {
          select: {
            order: { select: { channel: true, externalOrderId: true } },
            variation: { select: { providerProduct: { select: { productCode: true } } } },
          },
        },
      },
    });
    return esims.map(({ id, status, flaggedReason, updatedAt, providerPurchases: [latest], orderItem: { order, variation } }) => ({
      id,
      status,
      channel: order.channel,
      orderNo: order.externalOrderId,
      productCode: variation.providerProduct.productCode,
      errorCode: latest?.errorCode ?? null,
      errorMessage: latest?.errorMessage ?? null,
      flaggedReason,
      updatedAt,
    }));
  }

  /** Buys again for an eSIM whose provider purchase failed; the purchase itself runs in the background. */
  @Post(':id/retry')
  @HttpCode(202)
  retry(@Param('id') id: string) {
    const parsed = esimIdSchema.safeParse(id);
    if (!parsed.success) throw new BadRequestException('eSIM id must be a positive whole number');
    return this.purchases.retry(parsed.data);
  }
}
