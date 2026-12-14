import { Controller, Get, HttpCode, NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminApiKeyGuard } from '../auth/admin-api-key.guard.js';
import type { Prisma } from '../generated/prisma/client.js';
import { Channel } from '../generated/prisma/enums.js';
import { parseRequest } from '../http/parse-request.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PROFIT_INCLUDE, toOrderProfit } from './order-profit.js';
import { SettlementSync } from './settlement-sync.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_PAGE_SIZE = 100;

const idSchema = z.coerce.number().pipe(z.int32().positive());
const listSchema = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  channel: z.enum(Channel).optional(),
  page: idSchema.default(1),
  limit: z.coerce.number().pipe(z.int().min(1).max(MAX_PAGE_SIZE)).default(50),
});

/** A day starts at midnight in Malaysia, as in the report (ADR 0017). */
const startOfDay = (day: string) => new Date(`${day}T00:00:00+08:00`);

@Controller('admin/orders')
@UseGuards(AdminApiKeyGuard)
export class AdminProfitController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settlements: SettlementSync,
  ) {}

  /** Each order's profit, newest first. `from` and `to` are the days the orders were placed, both included. */
  @Get('profit')
  async list(@Query() query: unknown) {
    const { from, to, channel, page, limit } = parseRequest(listSchema, query);
    const where: Prisma.OrderWhereInput = {
      channel,
      placedAt: { gte: from && startOfDay(from), lt: to && new Date(startOfDay(to).getTime() + DAY_MS) },
    };
    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: PROFIT_INCLUDE,
      }),
      this.prisma.order.count({ where }),
    ]);
    return { orders: orders.map(toOrderProfit), total, page, limit };
  }

  @Get(':id/profit')
  profit(@Param('id') id: string) {
    return this.read(parseRequest(idSchema, id));
  }

  /** Fetches one marketplace order's settlement now, and answers with its profit after. */
  @Post(':id/settlement/sync')
  @HttpCode(200)
  async sync(@Param('id') id: string) {
    const orderId = parseRequest(idSchema, id);
    const result = await this.settlements.sync(orderId);
    return { result, ...(await this.read(orderId)) };
  }

  private async read(orderId: number) {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, include: PROFIT_INCLUDE });
    if (!order) throw new NotFoundException(`No order ${orderId}`);
    return toOrderProfit(order);
  }
}
