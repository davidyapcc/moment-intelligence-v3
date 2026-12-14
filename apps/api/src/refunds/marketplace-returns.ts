import { Inject, Injectable, Logger } from '@nestjs/common';
import { CHANNEL_REGISTRY, type ChannelRegistry, type ChannelReturn, type MarketplaceChannel } from '../channels/channel-adapters.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { writeOutbox, type OutboxPayloads } from '../queue/outbox.js';
import { lockOrder, markRefunded } from './refund-records.js';
import { pickEsims, ReturnMismatchError, type ReturnableEsim } from './return-picks.js';

/** The platform could not give us the return. */
export class ReturnFetchError extends Error {
  constructor(channel: MarketplaceChannel, externalRefundId: string, cause: unknown) {
    super(`Could not fetch ${channel} return ${externalRefundId}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'ReturnFetchError';
  }
}

/** The return beat its order here; the order poll usually brings it in, so the job retries. */
export class OrderNotStoredError extends Error {
  constructor(channel: MarketplaceChannel, { externalOrderId, externalReturnId }: ChannelReturn) {
    super(`Return ${externalReturnId}: ${channel} order ${externalOrderId} is not stored with eSIMs yet`);
    this.name = 'OrderNotStoredError';
  }
}

/** The one handler for Shopee and Lazada returns, fed by pushes and by an admin's sync (ADR 0015). */
@Injectable()
export class MarketplaceReturns {
  private readonly logger = new Logger(MarketplaceReturns.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CHANNEL_REGISTRY) private readonly registry: ChannelRegistry,
  ) {}

  /** The job behind a push: notes the outcome on its InboundEvent. */
  async handlePush({ channel, externalRefundId, inboundEventId }: OutboxPayloads['fetch-return']): Promise<void> {
    const where = { id: inboundEventId };
    try {
      await this.sync(channel, externalRefundId);
      await this.prisma.inboundEvent.updateMany({ where, data: { processedAt: new Date(), error: null } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.prisma.inboundEvent.updateMany({ where, data: { error: message } });
      if (!(error instanceof ReturnMismatchError)) throw error;
      this.logger.error(`${channel}: ${message}`);
      // Otherwise fetching it again would not match it either.
      if (error.isRetryable) throw error;
    }
  }

  /**
   * Fetches the return and applies what it now says, so pushes may repeat or come out of order.
   * Returns the refund's id.
   * shortcut: a fetch that started before another one but is applied after it can put a rejected
   * return back to REQUESTED until the next push or sync.
   */
  async sync(channel: MarketplaceChannel, externalRefundId: string): Promise<number> {
    const ret = await this.registry[channel]!.returns.fetchReturn(externalRefundId).catch((error: unknown) => {
      throw new ReturnFetchError(channel, externalRefundId, error);
    });
    const order = await this.prisma.order.findFirst({
      where: { channel, externalOrderId: ret.externalOrderId, items: { some: { esims: { some: {} } } } },
      select: { id: true },
    });
    if (!order) throw new OrderNotStoredError(channel, ret);
    return this.prisma.$transaction((tx) => this.apply(tx, channel, order.id, ret));
  }

  private async apply(tx: Prisma.TransactionClient, channel: MarketplaceChannel, orderId: number, ret: ChannelReturn): Promise<number> {
    await lockOrder(tx, orderId);
    const { externalReturnId: externalRefundId, state: status } = ret;
    const buyerRefundMyr = new Prisma.Decimal(ret.buyerRefundMyr);
    const existing = await tx.refund.findUnique({
      where: { channel_externalRefundId: { channel, externalRefundId } },
      include: { items: true },
    });

    if (existing?.status === 'APPROVED') {
      if (status !== 'APPROVED' || !buyerRefundMyr.equals(existing.buyerRefundMyr)) {
        this.logger.warn(
          `${channel} return ${externalRefundId} is approved; ignored its new state ${ret.rawStatus}, ${ret.buyerRefundMyr} MYR`,
        );
      }
      return existing.id;
    }
    // A rejected refund keeps its items: they free their eSIMs by their status.
    if (existing && status === 'REJECTED') {
      await tx.refund.update({ where: { id: existing.id }, data: { status, buyerRefundMyr } });
      return existing.id;
    }

    const esimIds = await this.match(tx, channel, orderId, ret, existing?.id);
    // Items go before the status changes, so one now held by another refund cannot come alive here.
    if (existing) await tx.refundItem.deleteMany({ where: { refundId: existing.id, esimId: { notIn: esimIds } } });
    const data = { status, buyerRefundMyr };
    const { id } = existing
      ? await tx.refund.update({ where: { id: existing.id }, data })
      : await tx.refund.create({ data: { ...data, channel, externalRefundId, orderId } });
    await tx.refundItem.createMany({
      data: esimIds
        .filter((esimId) => !existing?.items.some((item) => item.esimId === esimId))
        .map((esimId) => ({ refundId: id, esimId, status })),
    });
    if (status === 'APPROVED') {
      await markRefunded(tx, esimIds);
      // The platform's figures may have changed, even ones already final (ADR 0016).
      await writeOutbox(tx, 'resync-settlement', [{ orderId }]);
    }
    return id;
  }

  private async match(
    tx: Prisma.TransactionClient,
    channel: MarketplaceChannel,
    orderId: number,
    ret: ChannelReturn,
    refundId: number | undefined,
  ): Promise<number[]> {
    const rows = await tx.esim.findMany({
      where: { orderItem: { orderId } },
      orderBy: { id: 'asc' },
      include: {
        refundItems: { select: { refundId: true, status: true } },
        orderItem: {
          select: {
            externalLineIds: true,
            variation: { select: { externalSkuId: true, providerProduct: { select: { productCode: true } } } },
          },
        },
      },
    });
    const esims: ReturnableEsim[] = rows.map(({ orderItem, refundItems, ...esim }) => {
      // At most one: an eSIM is in one refund that was not rejected.
      const holder = refundItems.find((item) => item.refundId !== refundId && item.status !== 'REJECTED');
      return {
        ...esim,
        externalLineIds: orderItem.externalLineIds,
        productCode: orderItem.variation.providerProduct.productCode,
        externalSkuId: orderItem.variation.externalSkuId,
        isTaken: holder !== undefined,
        isPending: holder?.status === 'REQUESTED',
        isPicked: refundItems.some((item) => item.refundId === refundId),
      };
    });
    try {
      return pickEsims(channel, ret.lines, esims);
    } catch (error) {
      const freed = esims.map((esim) => (esim.isPending ? { ...esim, isTaken: false } : esim));
      throw new ReturnMismatchError(ret.externalReturnId, (error as Error).message, canPick(channel, ret, freed));
    }
  }
}

function canPick(channel: MarketplaceChannel, { lines }: ChannelReturn, esims: ReturnableEsim[]): boolean {
  try {
    pickEsims(channel, lines, esims);
    return true;
  } catch {
    return false;
  }
}
