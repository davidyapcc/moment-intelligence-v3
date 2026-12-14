import { Controller, Get, NotFoundException, Param, Query, UseGuards } from '@nestjs/common';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import type { Prisma } from '../generated/prisma/client.js';
import { parseRequest } from '../http/parse-request.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { placedBetween } from './malaysian-day.js';
import { orderIdSchema, orderListSchema } from './order-query.js';

const ORDER_DETAIL = {
  items: {
    orderBy: { id: 'asc' },
    include: {
      variation: { select: { tierValues: true, providerProduct: { select: { productCode: true } } } },
      esims: { orderBy: { id: 'asc' }, include: { providerPurchases: { orderBy: { id: 'desc' }, take: 1 } } },
    },
  },
} satisfies Prisma.OrderInclude;

/** Orders as stored, for the admin app (ADR 0018). Their profit is AdminProfitController's. */
@Controller('admin/orders')
@UseGuards(AdminApiKeyGuard)
export class AdminOrdersController {
  constructor(private readonly prisma: PrismaService) {}

  /** Newest first. `from` and `to` are the Malaysian days the orders were placed, both included. */
  @Get()
  async list(@Query() query: unknown) {
    const { from, to, channel, page, limit } = parseRequest(orderListSchema, query);
    const where: Prisma.OrderWhereInput = { channel, placedAt: placedBetween(from, to) };
    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: { items: { orderBy: { id: 'asc' }, select: { esims: { orderBy: { id: 'asc' }, select: { status: true } } } } },
      }),
      this.prisma.order.count({ where }),
    ]);
    return {
      orders: orders.map(({ id, channel: orderChannel, externalOrderId, channelStatus, buyerName, placedAt, items }) => ({
        id,
        channel: orderChannel,
        orderNo: externalOrderId,
        channelStatus,
        buyerName,
        placedAt,
        esimStatuses: items.flatMap((item) => item.esims.map((esim) => esim.status)),
      })),
      total,
      page,
      limit,
    };
  }

  /** The LPA string is left out: it installs the eSIM, and the back-office has no use for it. */
  @Get(':id')
  async detail(@Param('id') id: string) {
    const orderId = parseRequest(orderIdSchema, id);
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, include: ORDER_DETAIL });
    if (!order) throw new NotFoundException(`No order ${orderId}`);
    return {
      id: order.id,
      channel: order.channel,
      orderNo: order.externalOrderId,
      channelStatus: order.channelStatus,
      buyerName: order.buyerName,
      buyerEmail: order.buyerEmail,
      placedAt: order.placedAt,
      fxRateUsdMyr: order.fxRateUsdMyr.toString(),
      items: order.items.map(({ id: itemId, variation, quantity, unitPriceMyr, esims }) => ({
        id: itemId,
        productCode: variation.providerProduct.productCode,
        tierValues: variation.tierValues,
        quantity,
        unitPriceMyr: unitPriceMyr.toFixed(2),
        esims: esims.map(({ providerPurchases: [latest], ...esim }) => ({
          id: esim.id,
          status: esim.status,
          iccid: esim.iccid,
          costUsd: esim.costUsd.toFixed(2),
          deliveredAt: esim.deliveredAt,
          providerOrderStatus: esim.providerOrderStatus,
          profileStatus: esim.profileStatus,
          flaggedReason: esim.flaggedReason,
          purchaseStatus: latest?.status ?? null,
          purchaseError: latest?.errorCode ? `${latest.errorCode}: ${latest.errorMessage ?? ''}` : null,
        })),
      })),
    };
  }
}
