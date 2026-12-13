-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProviderProductType" AS ENUM ('DAY_PASS', 'DATA_PLAN');

-- CreateEnum
CREATE TYPE "ProviderProductStatus" AS ENUM ('ACTIVE', 'DISCONTINUED');

-- CreateEnum
CREATE TYPE "PriceSyncStatus" AS ENUM ('PENDING', 'SYNCED', 'FAILED');

-- CreateEnum
CREATE TYPE "EsimStatus" AS ENUM ('PENDING', 'PURCHASING', 'ISSUED', 'DELIVERED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "ProviderPurchaseStatus" AS ENUM ('CREATED', 'ACCEPTED', 'ISSUED', 'FAILED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "Currency" AS ENUM ('MYR', 'USD');

-- CreateEnum
CREATE TYPE "SettlementKind" AS ENUM ('CHANNEL_INCOME', 'ESIM_COST', 'BUYER_REFUND', 'PROVIDER_CREDIT', 'FEE');

-- CreateEnum
CREATE TYPE "SettlementSource" AS ENUM ('SHOPEE_ESCROW', 'LAZADA_FINANCE', 'WEBSITE_PAYMENT', 'PROVIDER_NET_PRICE', 'ADMIN');

-- CreateEnum
CREATE TYPE "InboundEventSource" AS ENUM ('PROVIDER', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "id" SERIAL NOT NULL,
    "productCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "ProviderProductType" NOT NULL,
    "countryGroup" TEXT NOT NULL,
    "dataPerDayMb" INTEGER,
    "dataTotalMb" INTEGER,
    "isUnlimited" BOOLEAN NOT NULL DEFAULT false,
    "days" INTEGER NOT NULL,
    "netPriceUsd" DECIMAL(12,2) NOT NULL,
    "status" "ProviderProductStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastSyncedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingConfig" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "markup" DECIMAL(8,4) NOT NULL,
    "fxRateUsdMyr" DECIMAL(12,6) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PricingConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "title" TEXT NOT NULL,
    "tierNames" TEXT[],
    "flaggedReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Variation" (
    "id" SERIAL NOT NULL,
    "listingId" INTEGER NOT NULL,
    "channel" "Channel" NOT NULL,
    "providerProductId" INTEGER NOT NULL,
    "tierValues" TEXT[],
    "overridePriceMyr" DECIMAL(12,2),
    "priceSyncStatus" "PriceSyncStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Variation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "channelStatus" TEXT,
    "buyerName" TEXT,
    "buyerEmail" TEXT,
    "fxRateUsdMyr" DECIMAL(12,6) NOT NULL,
    "placedAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "variationId" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPriceMyr" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Esim" (
    "id" SERIAL NOT NULL,
    "orderItemId" INTEGER NOT NULL,
    "status" "EsimStatus" NOT NULL DEFAULT 'PENDING',
    "iccid" TEXT,
    "lpaString" TEXT,
    "costUsd" DECIMAL(12,2) NOT NULL,
    "deliveredAt" TIMESTAMPTZ(3),
    "providerOrderStatus" TEXT,
    "profileStatus" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Esim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderPurchase" (
    "id" SERIAL NOT NULL,
    "esimId" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "orderNo" TEXT,
    "channelOrderNo" TEXT NOT NULL,
    "status" "ProviderPurchaseStatus" NOT NULL DEFAULT 'CREATED',
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProviderPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalRefundId" TEXT,
    "orderId" INTEGER NOT NULL,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundItem" (
    "id" SERIAL NOT NULL,
    "refundId" INTEGER NOT NULL,
    "esimId" INTEGER NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "providerCreditUsd" DECIMAL(12,2),

    CONSTRAINT "RefundItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementEntry" (
    "id" SERIAL NOT NULL,
    "orderId" INTEGER NOT NULL,
    "esimId" INTEGER,
    "kind" "SettlementKind" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" "Currency" NOT NULL,
    "source" "SettlementSource" NOT NULL,
    "isFinal" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SettlementEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" SERIAL NOT NULL,
    "source" "InboundEventSource" NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMPTZ(3),
    "error" TEXT,

    CONSTRAINT "InboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxMessage" (
    "id" SERIAL NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboxMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelCredential" (
    "id" SERIAL NOT NULL,
    "channel" "Channel" NOT NULL,
    "shopId" TEXT NOT NULL,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "accessTokenExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ChannelCredential_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProduct_productCode_key" ON "ProviderProduct"("productCode");

-- CreateIndex
CREATE INDEX "Listing_channel_idx" ON "Listing"("channel");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_id_channel_key" ON "Listing"("id", "channel");

-- CreateIndex
CREATE INDEX "Variation_providerProductId_idx" ON "Variation"("providerProductId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_providerProductId_key" ON "Variation"("channel", "providerProductId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_listingId_tierValues_key" ON "Variation"("listingId", "tierValues");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_id_channel_key" ON "Order"("id", "channel");

-- CreateIndex
CREATE INDEX "OrderItem_orderId_idx" ON "OrderItem"("orderId");

-- CreateIndex
CREATE INDEX "OrderItem_variationId_idx" ON "OrderItem"("variationId");

-- CreateIndex
CREATE UNIQUE INDEX "Esim_iccid_key" ON "Esim"("iccid");

-- CreateIndex
CREATE INDEX "Esim_orderItemId_idx" ON "Esim"("orderItemId");

-- CreateIndex
CREATE INDEX "Esim_status_idx" ON "Esim"("status");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_idempotencyKey_key" ON "ProviderPurchase"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_orderNo_key" ON "ProviderPurchase"("orderNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_channelOrderNo_key" ON "ProviderPurchase"("channelOrderNo");

-- CreateIndex
CREATE INDEX "ProviderPurchase_esimId_idx" ON "ProviderPurchase"("esimId");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_esimId_key" ON "ProviderPurchase"("esimId") WHERE (status <> 'FAILED');

-- CreateIndex
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_externalRefundId_key" ON "Refund"("channel", "externalRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_id_status_key" ON "Refund"("id", "status");

-- CreateIndex
CREATE INDEX "RefundItem_esimId_idx" ON "RefundItem"("esimId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundItem_refundId_esimId_key" ON "RefundItem"("refundId", "esimId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundItem_esimId_key" ON "RefundItem"("esimId") WHERE (status <> 'REJECTED');

-- CreateIndex
CREATE INDEX "SettlementEntry_orderId_idx" ON "SettlementEntry"("orderId");

-- CreateIndex
CREATE INDEX "SettlementEntry_esimId_idx" ON "SettlementEntry"("esimId");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementEntry_esimId_key" ON "SettlementEntry"("esimId") WHERE (kind = 'ESIM_COST');

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_source_dedupeKey_key" ON "InboundEvent"("source", "dedupeKey");

-- CreateIndex
CREATE INDEX "OutboxMessage_status_availableAt_idx" ON "OutboxMessage"("status", "availableAt");

-- CreateIndex
CREATE UNIQUE INDEX "ChannelCredential_channel_shopId_key" ON "ChannelCredential"("channel", "shopId");

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_listingId_channel_fkey" FOREIGN KEY ("listingId", "channel") REFERENCES "Listing"("id", "channel") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "Variation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Esim" ADD CONSTRAINT "Esim_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderPurchase" ADD CONSTRAINT "ProviderPurchase_esimId_fkey" FOREIGN KEY ("esimId") REFERENCES "Esim"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_channel_fkey" FOREIGN KEY ("orderId", "channel") REFERENCES "Order"("id", "channel") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_refundId_status_fkey" FOREIGN KEY ("refundId", "status") REFERENCES "Refund"("id", "status") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_esimId_fkey" FOREIGN KEY ("esimId") REFERENCES "Esim"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementEntry" ADD CONSTRAINT "SettlementEntry_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementEntry" ADD CONSTRAINT "SettlementEntry_esimId_fkey" FOREIGN KEY ("esimId") REFERENCES "Esim"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written below: rules Prisma cannot express (it neither creates nor drops CHECK constraints).

-- A product has exactly one data allowance: per day, total, or unlimited; only data plans have a total.
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_data_check"
  CHECK (num_nonnulls("dataPerDayMb", "dataTotalMb") + "isUnlimited"::int = 1
         AND ("type" = 'DATA_PLAN') = ("dataTotalMb" IS NOT NULL));
-- A data amount that is set is a real amount.
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_dataPerDayMb_check" CHECK ("dataPerDayMb" > 0);
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_dataTotalMb_check" CHECK ("dataTotalMb" > 0);
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_days_check" CHECK ("days" > 0);
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_netPriceUsd_check" CHECK ("netPriceUsd" >= 0);

-- Pricing config is one row.
ALTER TABLE "PricingConfig" ADD CONSTRAINT "PricingConfig_single_row_check" CHECK ("id" = 1);
ALTER TABLE "PricingConfig" ADD CONSTRAINT "PricingConfig_positive_check" CHECK ("markup" > 0 AND "fxRateUsdMyr" > 0);
INSERT INTO "PricingConfig" ("id", "markup", "fxRateUsdMyr", "updatedAt") VALUES (1, 1.5, 4.00, CURRENT_TIMESTAMP);

-- At most two tiers per listing.
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_tierNames_check" CHECK (cardinality("tierNames") <= 2);
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_tierValues_check" CHECK (cardinality("tierValues") <= 2);
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_overridePriceMyr_check" CHECK ("overridePriceMyr" > 0);

ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_quantity_check" CHECK ("quantity" > 0);
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_unitPriceMyr_check" CHECK ("unitPriceMyr" >= 0);
ALTER TABLE "Esim" ADD CONSTRAINT "Esim_costUsd_check" CHECK ("costUsd" >= 0);
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_buyerRefundMyr_check" CHECK ("buyerRefundMyr" >= 0);
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_providerCreditUsd_check" CHECK ("providerCreditUsd" >= 0);

-- Signed ledger: money in is >= 0, money out is <= 0, so profit is a plain sum.
ALTER TABLE "SettlementEntry" ADD CONSTRAINT "SettlementEntry_amount_sign_check"
  CHECK (CASE WHEN "kind" IN ('CHANNEL_INCOME', 'PROVIDER_CREDIT') THEN "amount" >= 0 ELSE "amount" <= 0 END);

-- What we pay the provider and what it credits back are in USD; everything on the channel side is in MYR.
ALTER TABLE "SettlementEntry" ADD CONSTRAINT "SettlementEntry_currency_check"
  CHECK (("kind" IN ('ESIM_COST', 'PROVIDER_CREDIT')) = ("currency" = 'USD'));
