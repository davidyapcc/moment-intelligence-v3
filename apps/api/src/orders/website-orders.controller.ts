import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';
import { parseRequest } from '../http/parse-request.js';
import { WEBSITE_ON_SALE } from '../listings/website-on-sale.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NO_SUCH_ORDER, Refunds } from '../refunds/refunds.js';
import { OrderIntake } from './order-intake.js';
import { UNIT_PRICER, type UnitPricer } from './unit-pricer.js';

const MAX_ITEMS = 10;
const MAX_QUANTITY = 10;

const itemSchema = z.strictObject({ variationId: z.int32().positive(), quantity: z.int32().min(1).max(MAX_QUANTITY) });

/** The website's own order number. It goes into channelOrderNo and URLs, hence the narrow alphabet. */
const orderNoSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const emailSchema = z.email().max(254);

const placeOrderSchema = z.strictObject({
  orderNo: orderNoSchema,
  buyer: z.strictObject({
    // Postgres cannot store a NUL character.
    name: z.string().trim().min(1).max(200).refine((name) => !name.includes('\0'), 'No NUL characters'),
    email: emailSchema,
  }),
  items: z
    .array(itemSchema)
    .min(1)
    .max(MAX_ITEMS)
    .refine((items) => new Set(items.map((item) => item.variationId)).size === items.length, 'List each variation once'),
});

const refundRequestSchema = z.strictObject({
  email: emailSchema,
  esimIds: z
    .array(z.int32().positive())
    .min(1)
    .max(MAX_ITEMS * MAX_QUANTITY)
    .refine((ids) => new Set(ids).size === ids.length, 'List each eSIM once'),
});

type PlaceOrder = z.infer<typeof placeOrderSchema>;

const ORDER_WITH_ITEMS = {
  items: {
    orderBy: { id: 'asc' },
    include: {
      variation: { select: { providerProduct: { select: { productCode: true } } } },
      esims: { orderBy: { id: 'asc' }, select: { id: true, status: true } },
    },
  },
} satisfies Prisma.OrderInclude;

type StoredOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_WITH_ITEMS }>;

/**
 * The website's order endpoint. Payment is out of scope, so an order is paid on arrival (ADR 0012).
 * shortcut: no authentication or rate limit; add both before this is reachable without payment in front.
 */
@Controller('orders')
export class WebsiteOrdersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly intake: OrderIntake,
    @Inject(UNIT_PRICER) private readonly pricer: UnitPricer,
    private readonly refunds: Refunds,
  ) {}

  /** 201 for a new order, 200 for a repeat of it, 409 for the same number with a different body. */
  @Post()
  async place(@Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const parsed = placeOrderSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
    const request = parsed.data;

    // Looked up before validating against the catalogue: a repeat must work after a product is gone.
    const isNew = (await this.find(request.orderNo)) ? false : (await this.create(request)).isNew;

    const order = (await this.find(request.orderNo))!;
    if (!isNew) {
      if (!isSameRequest(order, request)) throw new ConflictException(`Order ${request.orderNo} already exists with a different body`);
      response.status(200);
    }
    return toResponse(order);
  }

  /**
   * The buyer's eSIMs with their QR codes, once issued. Order number plus email is the only check
   * (ADR 0006, guest checkout). Refunded eSIMs are never shown.
   */
  @Get(':orderNo/esims')
  async esims(@Param('orderNo') orderNo: string, @Query('email') email: unknown) {
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) throw new BadRequestException('email is required');
    const order = await this.findOwn(orderNo, parsed.data);

    const esims = await this.prisma.esim.findMany({
      where: { orderItem: { orderId: order.id }, status: { not: 'REFUNDED' } },
      orderBy: { id: 'asc' },
      include: { orderItem: { select: { variation: { select: { providerProduct: { select: { productCode: true } } } } } } },
    });
    return {
      orderNo,
      esims: esims.map(({ id, status, iccid, lpaString, orderItem }) => {
        const isIssued = status === 'ISSUED' || status === 'DELIVERED';
        const { productCode } = orderItem.variation.providerProduct;
        return { id, productCode, status, iccid: isIssued ? iccid : null, lpaString: isIssued ? lpaString : null };
      }),
    };
  }

  /** Asks for a refund of some of the order's eSIMs; an admin decides it (ADR 0015). */
  @Post(':orderNo/refunds')
  async requestRefund(@Param('orderNo') orderNo: string, @Body() body: unknown) {
    const { email, esimIds } = parseRequest(refundRequestSchema, body);
    const order = await this.findOwn(orderNo, email);
    return { orderNo, esimIds, ...(await this.refunds.request(order.id, esimIds)) };
  }

  /** The order, if the email is the buyer's. A wrong email answers like a missing order, so numbers cannot be probed. */
  private async findOwn(orderNo: string, email: string): Promise<StoredOrder> {
    const order = orderNoSchema.safeParse(orderNo).success ? await this.find(orderNo) : null;
    if (order?.buyerEmail?.toLowerCase() !== email.toLowerCase()) throw new NotFoundException(NO_SUCH_ORDER);
    return order;
  }

  private async create({ orderNo, buyer, items }: PlaceOrder): Promise<{ isNew: boolean }> {
    const onSale = await this.prisma.variation.findMany({
      where: { id: { in: items.map((item) => item.variationId) }, ...WEBSITE_ON_SALE },
      select: { id: true },
    });
    const missing = items.filter((item) => !onSale.some((variation) => variation.id === item.variationId));
    if (missing.length > 0) {
      throw new BadRequestException(`Not on sale on the website: variation ${missing.map((item) => item.variationId).join(', ')}`);
    }
    const lines = await Promise.all(
      items.map(async (item) => ({ ...item, unitPriceMyr: (await this.pricer.priceFor(item.variationId)).priceMyr })),
    );
    return this.intake.record({
      channel: 'WEBSITE',
      externalOrderId: orderNo,
      channelStatus: null,
      isReady: true,
      placedAt: new Date(),
      buyer,
      lines,
    });
  }

  private find(externalOrderId: string): Promise<StoredOrder | null> {
    return this.prisma.order.findUnique({
      where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId } },
      include: ORDER_WITH_ITEMS,
    });
  }
}

/** Same buyer and the same quantity of the same variations, in any order; prices may have moved since. */
function isSameRequest(order: StoredOrder, { buyer, items }: PlaceOrder): boolean {
  const key = (list: { variationId: number; quantity: number }[]) =>
    list
      .map(({ variationId, quantity }) => `${variationId}x${quantity}`)
      .toSorted()
      .join();
  return order.buyerName === buyer.name && order.buyerEmail === buyer.email && key(order.items) === key(items);
}

function toResponse(order: StoredOrder) {
  return {
    orderNo: order.externalOrderId,
    channel: order.channel,
    placedAt: order.placedAt,
    buyer: { name: order.buyerName, email: order.buyerEmail },
    items: order.items.map((item) => ({
      variationId: item.variationId,
      productCode: item.variation.providerProduct.productCode,
      quantity: item.quantity,
      unitPriceMyr: item.unitPriceMyr.toFixed(2),
      esims: item.esims,
    })),
  };
}
