import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma, ProviderPurchase } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { writeOutbox } from '../queue/outbox.js';
import { lockEsim, settleFailedEsim } from './esim-purchases.js';

/** A provider webhook body whose signature has been checked. */
export type SignedBody = Record<string, unknown> & { sign: string };

const text = z.string().min(1);
const optional = z.string().nullish();
const time = z.iso.datetime({ offset: true });
const envelope = { code: text, msg: optional, timestamp: optional, sign: text };

// Strict: a valid signature does not prove the body's shape (ADR 0009).
const orderCreatedSchema = z
  .strictObject({
    ...envelope,
    data: z.strictObject({
      eventType: z.literal(1),
      businessType: optional,
      idempotencyKey: text.nullish(),
      orderInfo: z
        .strictObject({
          orderNo: optional,
          channelOrderNo: optional,
          iccid: optional,
          qrCode: optional,
          imsi: optional,
          msisdn: optional,
          latestActivationTime: optional,
          createdTime: optional,
          orderType: optional,
        })
        .nullish(),
    }),
  })
  .refine(({ code, data }) => code !== '0000' || (data.orderInfo?.iccid && data.orderInfo.qrCode), 'A success needs iccid and qrCode');

const profileStatusSchema = z.strictObject({
  ...envelope,
  data: z.strictObject({
    eventType: z.literal(4),
    businessType: optional,
    data: z.array(
      z.strictObject({
        iccid: text,
        state: text,
        installDevice: optional,
        installCount: z.union([z.string(), z.number()]).nullish(),
        installTime: optional,
        updateTime: time,
        iccidOrderList: z.array(z.string()).nullish(),
      }),
    ),
  }),
});

const orderStatusSchema = z.strictObject({
  ...envelope,
  data: z.strictObject({
    eventType: z.literal(5),
    businessType: optional,
    data: z.array(z.strictObject({ orderNo: text, channelOrderNo: optional, iccid: optional, orderStatus: text, statusChangeTime: time })),
  }),
});

const eventSchema = z.union([orderCreatedSchema, profileStatusSchema, orderStatusSchema]);

type OrderCreated = z.infer<typeof orderCreatedSchema>;
type StatusEvent = z.infer<typeof profileStatusSchema> | z.infer<typeof orderStatusSchema>;

/** Applies the provider's webhooks, each inside one transaction with its InboundEvent (ADR 0007, 0013). */
@Injectable()
export class ProviderEvents {
  private readonly logger = new Logger(ProviderEvents.name);

  constructor(private readonly prisma: PrismaService) {}

  async receive(body: SignedBody): Promise<void> {
    const parsed = eventSchema.safeParse(body);
    await this.prisma.$transaction(async (tx) => {
      if (!parsed.success) {
        // Acknowledged, since a repeat would read no better, but kept for a person to look at.
        const reason = z.prettifyError(parsed.error);
        this.logger.error(`Provider event of an unknown type or shape, kept unprocessed: ${reason}`);
        await store(tx, `unread:${body.sign}`, body, reason);
      } else if (parsed.data.data.eventType === 1) {
        await this.orderCreated(tx, parsed.data as OrderCreated, body);
      } else {
        await this.statusChanged(tx, parsed.data as StatusEvent, body);
      }
    });
  }

  /** eventType 1: the eSIM a purchase asked for was issued, or could not be. */
  private async orderCreated(tx: Prisma.TransactionClient, { code, msg, data }: OrderCreated, body: SignedBody) {
    const match = await findPurchase(tx, data);
    const dedupeKey = `1:${match?.idempotencyKey ?? data.idempotencyKey ?? body.sign}`;
    const unmatched = match ? null : 'No provider purchase matches this event';
    if (!(await store(tx, dedupeKey, body, unmatched))) return this.logger.log(`Repeat of provider event ${dedupeKey}`);
    if (!match) return this.logger.error(`Provider event ${dedupeKey}: ${unmatched}`);

    // Locked before the purchase is read again, so an admin retry or a worker cannot change it under us.
    const esim = (await lockEsim(tx, match.esimId))!;
    const purchase = await tx.providerPurchase.findUniqueOrThrow({ where: { id: match.id } });
    const orderNo = purchase.orderNo ?? data.orderInfo?.orderNo;

    if (code !== '0000') {
      this.logger.error(`Provider could not issue eSIM ${esim.id}: ${code} ${msg ?? ''}`);
      const { count } = await tx.providerPurchase.updateMany({
        where: { id: purchase.id, status: { in: ['CREATED', 'ACCEPTED'] } },
        data: { status: 'FAILED', errorCode: code, errorMessage: msg, orderNo },
      });
      if (count > 0) await settleFailedEsim(tx, esim.id);
      return;
    }

    const bought = { iccid: data.orderInfo!.iccid!, lpaString: data.orderInfo!.qrCode! };
    // esim.providerPurchases holds only the live ones: a different one there is a retry's.
    const isSuperseded = esim.providerPurchases.some((live) => live.id !== purchase.id);
    await tx.providerPurchase.update({
      where: { id: purchase.id },
      // The money is spent, so what it bought is recorded whatever happens to the eSIM.
      data: { ...bought, orderNo, ...(!isSuperseded && { status: 'ISSUED', errorCode: null, errorMessage: null }) },
    });

    // Spent even if nothing is delivered. One cost per eSIM (unique index), so a second purchase's is skipped.
    await tx.settlementEntry.createMany({
      data: [
        {
          orderId: esim.orderItem.orderId,
          esimId: esim.id,
          kind: 'ESIM_COST',
          amount: esim.costUsd.negated(),
          currency: 'USD',
          source: 'PROVIDER_NET_PRICE',
          label: 'Provider net price',
          isFinal: true,
        },
      ],
      skipDuplicates: true,
    });

    if (isSuperseded) return this.flag(tx, esim.id, 'Bought twice after a retry: we may own two eSIMs');
    if (esim.status === 'REFUNDED') {
      await tx.esim.update({ where: { id: esim.id }, data: bought });
      return this.flag(tx, esim.id, 'Issued after it was refunded: ask the provider for credit');
    }
    await tx.esim.update({ where: { id: esim.id }, data: { ...bought, status: 'ISSUED' } });
    await writeOutbox(tx, 'deliver-esim', [{ esimId: esim.id }]);
  }

  /** eventType 4 and 5: only the mirrored provider statuses, and only forwards in the provider's time. */
  private async statusChanged(tx: Prisma.TransactionClient, { data }: StatusEvent, body: SignedBody) {
    const updates =
      data.eventType === 4
        ? data.data.map(({ iccid, state, updateTime }) => ({
            dedupeKey: `4:${iccid}:${updateTime}`,
            esim: { iccid },
            newer: { OR: [{ profileStatusAt: null }, { profileStatusAt: { lt: new Date(updateTime) } }] },
            values: { profileStatus: state, profileStatusAt: new Date(updateTime) },
          }))
        : data.data.map(({ orderNo, orderStatus, statusChangeTime }) => ({
            dedupeKey: `5:${orderNo}:${orderStatus}:${statusChangeTime}`,
            esim: { providerPurchases: { some: { orderNo, status: { not: 'FAILED' as const } } } },
            newer: { OR: [{ providerOrderStatusAt: null }, { providerOrderStatusAt: { lt: new Date(statusChangeTime) } }] },
            values: { providerOrderStatus: orderStatus, providerOrderStatusAt: new Date(statusChangeTime) },
          }));

    for (const { dedupeKey, esim, newer, values } of updates) {
      const unmatched = (await tx.esim.count({ where: esim })) > 0 ? null : 'No eSIM matches this event';
      if (!(await store(tx, dedupeKey, body, unmatched))) continue;
      if (unmatched) this.logger.warn(`Provider event ${dedupeKey}: ${unmatched}`);
      else await tx.esim.updateMany({ where: { ...esim, ...newer }, data: values });
    }
  }

  private async flag(tx: Prisma.TransactionClient, esimId: number, flaggedReason: string): Promise<void> {
    this.logger.error(`eSIM ${esimId} needs an admin: ${flaggedReason}`);
    await tx.esim.update({ where: { id: esimId }, data: { flaggedReason } });
  }
}

/** False when the message was stored before: the unique key decides, not a check first (ADR 0007). */
async function store(tx: Prisma.TransactionClient, dedupeKey: string, body: SignedBody, error: string | null): Promise<boolean> {
  const { count } = await tx.inboundEvent.createMany({
    data: [{ source: 'PROVIDER', dedupeKey, payload: body as Prisma.InputJsonValue, error, processedAt: error ? null : new Date() }],
    skipDuplicates: true,
  });
  return count === 1;
}

/** By idempotencyKey, then orderNo; channelOrderNo only for an event without a key. */
async function findPurchase(tx: Prisma.TransactionClient, { idempotencyKey, orderInfo }: OrderCreated['data']): Promise<ProviderPurchase | null> {
  const { orderNo, channelOrderNo } = orderInfo ?? {};
  const lookups: Prisma.ProviderPurchaseWhereInput[] = [
    ...(idempotencyKey ? [{ idempotencyKey }] : []),
    ...(orderNo ? [{ orderNo }] : []),
    // Shared by every purchase of one eSIM, so only the live one, and never to override an unknown key.
    ...(!idempotencyKey && channelOrderNo ? [{ channelOrderNo, status: { not: 'FAILED' as const } }] : []),
  ];
  for (const where of lookups) {
    const purchase = await tx.providerPurchase.findFirst({ where });
    if (purchase) return purchase;
  }
  return null;
}
