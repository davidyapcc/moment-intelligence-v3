import { Inject, Injectable, Logger } from '@nestjs/common';
import { CHANNEL_REGISTRY, type ChannelRegistry } from '../channels/channel-adapters.js';
import type { Channel } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

interface Parcel {
  orderNo: string;
  email: string | null;
  lpaString: string;
}

// No mail provider or chat API exists, so each channel's message is a log line (ADR 0013).
// The LPA string is what the install QR code encodes.
const STUB_MESSAGES: Record<Channel, (parcel: Parcel) => string> = {
  WEBSITE: ({ orderNo, email, lpaString }) => `Stub email to ${email}: eSIM for order ${orderNo}, QR / LPA ${lpaString}`,
  SHOPEE: ({ orderNo, lpaString }) => `Stub: eSIM for order ${orderNo} sent through Shopee chat, QR / LPA ${lpaString}`,
  LAZADA: ({ orderNo, lpaString }) => `Stub message to the Lazada buyer of order ${orderNo}: QR / LPA ${lpaString}`,
};

/** Delivers one issued eSIM to its buyer, at least once (ADR 0013). */
@Injectable()
export class EsimDelivery {
  private readonly logger = new Logger(EsimDelivery.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CHANNEL_REGISTRY) private readonly registry: ChannelRegistry,
  ) {}

  /**
   * Sends first and marks after: a crash in between resends the same QR, while marking first could
   * lose a delivery the buyer paid for.
   */
  async deliver(esimId: number): Promise<void> {
    const esim = await this.prisma.esim.findUnique({
      where: { id: esimId },
      include: { orderItem: { include: { order: true, esims: { orderBy: { id: 'asc' }, select: { id: true } } } } },
    });
    // Delivered already, or refunded since it was queued.
    if (esim?.status !== 'ISSUED') return;
    const { order, esims, externalLineIds } = esim.orderItem;
    const { channel, externalOrderId, buyerEmail } = order;
    this.logger.log(STUB_MESSAGES[channel]({ orderNo: externalOrderId, email: buyerEmail, lpaString: esim.lpaString! }));

    // Lazada has one line id per unit, in the eSIMs' order; Shopee's adapter does nothing; the website has none.
    const lineId = externalLineIds[esims.findIndex((unit) => unit.id === esimId)];
    await this.registry[channel]?.orders.markDelivered(externalOrderId, lineId ? [lineId] : []);

    await this.prisma.esim.updateMany({ where: { id: esimId, status: 'ISSUED' }, data: { status: 'DELIVERED', deliveredAt: new Date() } });
  }
}
