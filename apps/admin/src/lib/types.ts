/** The API's answers, as far as the screens read them. Money is a string, as the API sends it. */

export const CHANNELS = ['WEBSITE', 'SHOPEE', 'LAZADA'] as const;
export type Channel = (typeof CHANNELS)[number];

export interface PricingConfig {
  markup: string;
  fxRateUsdMyr: string;
}

export interface ListingSummary {
  id: number;
  channel: Channel;
  title: string;
  tiers: { name: string; values: string[] }[];
  variationCount: number;
  minPriceMyr: string | null;
  maxPriceMyr: string | null;
  priceRatio: string | null;
  publishStatus: string;
  publishError: string | null;
  flaggedReason: string | null;
}

export interface ListingDetail {
  id: number;
  channel: Channel;
  title: string;
  tierNames: string[];
  publishStatus: string;
  publishError: string | null;
  flaggedReason: string | null;
  variations: {
    id: number;
    productCode: string;
    tierValues: string[];
    defaultPriceMyr: string;
    overridePriceMyr: string | null;
    priceMyr: string;
    priceSyncStatus: string;
    priceSyncError: string | null;
    pushedPriceMyr: string | null;
  }[];
}

export interface Refund {
  id: number;
  channel: Channel;
  orderNo: string;
  status: string;
  buyerRefundMyr: string;
  createdAt: string;
  items: {
    id: number;
    esimId: number;
    productCode: string;
    usage: string;
    costUsd: string;
    awaitingCredit: boolean;
    flaggedReason: string | null;
  }[];
}

export interface OrderList {
  orders: {
    id: number;
    channel: Channel;
    orderNo: string;
    channelStatus: string | null;
    buyerName: string | null;
    placedAt: string;
    esimStatuses: string[];
  }[];
  total: number;
  page: number;
  limit: number;
}

export interface OrderDetail {
  id: number;
  channel: Channel;
  orderNo: string;
  channelStatus: string | null;
  buyerName: string | null;
  buyerEmail: string | null;
  placedAt: string;
  fxRateUsdMyr: string;
  items: {
    id: number;
    productCode: string;
    tierValues: string[];
    quantity: number;
    unitPriceMyr: string;
    esims: {
      id: number;
      status: string;
      iccid: string | null;
      costUsd: string;
      providerOrderStatus: string | null;
      profileStatus: string | null;
      flaggedReason: string | null;
      purchaseStatus: string | null;
      purchaseError: string | null;
    }[];
  }[];
}

export interface OrderProfit {
  entries: {
    kind: string;
    label: string | null;
    source: string;
    currency: string;
    amount: string;
    amountMyr: string;
    isFinal: boolean;
    esimId: number | null;
  }[];
  infoLines: { refundId: number; buyerRefundMyr: string; note: string }[];
  profitMyr: string;
  isFinal: boolean;
}

export interface ReportRow {
  day: string;
  channel: Channel;
  destination: string;
  orders: number;
  notFinalOrders: number;
  totals: Record<'CHANNEL_INCOME' | 'ESIM_COST' | 'BUYER_REFUND' | 'PROVIDER_CREDIT' | 'FEE', string>;
  profitMyr: string;
  esimsBought: number;
  esimsRefunded: number;
  refundRate: number | null;
}
