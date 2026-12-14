import type { ChannelReturnLine, MarketplaceChannel } from '../channels/channel-adapters.js';
import type { EsimStatus } from '../generated/prisma/enums.js';
import { esimUsage } from './esim-usage.js';

/** One eSIM of the returned order, in the shape picking needs. */
export interface ReturnableEsim {
  id: number;
  status: EsimStatus;
  providerOrderStatus: string | null;
  profileStatus: string | null;
  orderItemId: number;
  /** Lazada: one trade order line id per unit of the item, in eSIM id order. */
  externalLineIds: string[];
  productCode: string;
  externalSkuId: string | null;
  /** Held by another refund that was not rejected. */
  isTaken: boolean;
  /** That other refund is still REQUESTED, so it may yet let the eSIM go. */
  isPending: boolean;
  /** Already an item of this refund. */
  isPicked: boolean;
}

/** A return we cannot map to eSIMs: nothing is changed and nothing is guessed (ADR 0015). */
export class ReturnMismatchError extends Error {
  constructor(
    externalRefundId: string,
    reason: string,
    /** It would match if the undecided refunds let go. */
    readonly isRetryable = false,
  ) {
    super(`Return ${externalRefundId} not recorded: ${reason}`);
    this.name = 'ReturnMismatchError';
  }
}

/**
 * The eSIM ids a marketplace return covers; `esims` are the order's, in id order. Throws a plain
 * reason, for the caller to name the return, when a line cannot be matched.
 */
export function pickEsims(channel: MarketplaceChannel, lines: ChannelReturnLine[], esims: ReturnableEsim[]): number[] {
  const ids = channel === 'LAZADA' ? byLineId(lines, esims) : byQuantity(lines, esims);
  if (ids.length === 0) throw new Error('it names no units');
  return ids;
}

function byLineId(lines: ChannelReturnLine[], esims: ReturnableEsim[]): number[] {
  const unitOf = new Map<string, ReturnableEsim>();
  const seen = new Map<number, number>();
  for (const esim of esims) {
    const index = seen.get(esim.orderItemId) ?? 0;
    seen.set(esim.orderItemId, index + 1);
    const lineId = esim.externalLineIds[index];
    if (lineId) unitOf.set(lineId, esim);
  }
  const named = lines.flatMap((line) => {
    if (line.externalLineIds.length !== line.quantity) throw new Error(`${line.quantity} units but ${line.externalLineIds.length} line ids`);
    return line.externalLineIds;
  });
  return [...new Set(named)].map((lineId) => {
    const esim = unitOf.get(lineId);
    if (!esim) throw new Error(`no eSIM has line id ${lineId}`);
    if (esim.isTaken) throw new Error(`the unit of line id ${lineId} is in another refund`);
    return esim.id;
  });
}

/** Shopee names only the model: keep earlier picks, then take the least used, ties by id. */
function byQuantity(lines: ChannelReturnLine[], esims: ReturnableEsim[]): number[] {
  const wanted = new Map<string, number>();
  for (const line of lines) {
    const productCode = (
      esims.find((esim) => esim.productCode === line.sellerSku) ??
      esims.find((esim) => esim.externalSkuId !== null && esim.externalSkuId === line.externalSkuId)
    )?.productCode;
    if (!productCode) throw new Error(`the order has no SKU "${line.sellerSku}"`);
    wanted.set(productCode, (wanted.get(productCode) ?? 0) + line.quantity);
  }

  return [...wanted].flatMap(([productCode, quantity]) => {
    const free = esims
      .filter((esim) => esim.productCode === productCode && !esim.isTaken)
      .toSorted((a, b) => Number(b.isPicked) - Number(a.isPicked) || useRank(a) - useRank(b) || a.id - b.id);
    if (free.length < quantity) throw new Error(`${quantity} of ${productCode} returned but ${free.length} can be refunded`);
    return free.slice(0, quantity).map((esim) => esim.id);
  });
}

/** Lower is safer to refund: not issued, then issued, then delivered but not installed, then installed. */
function useRank(esim: ReturnableEsim): number {
  if (esimUsage(esim) === 'IN_USE') return 3;
  if (esim.status === 'DELIVERED') return 2;
  return esim.status === 'ISSUED' ? 1 : 0;
}
