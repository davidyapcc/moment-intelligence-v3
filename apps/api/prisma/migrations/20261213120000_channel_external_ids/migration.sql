-- AlterTable
ALTER TABLE "Listing" ADD COLUMN     "externalItemId" TEXT;

-- AlterTable
ALTER TABLE "Variation" ADD COLUMN     "externalSkuId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_externalSkuId_key" ON "Variation"("channel", "externalSkuId");

