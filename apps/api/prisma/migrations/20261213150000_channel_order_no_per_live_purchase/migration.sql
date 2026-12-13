-- DropIndex
DROP INDEX "ProviderPurchase_channelOrderNo_key";

-- CreateIndex
CREATE UNIQUE INDEX "ProviderPurchase_channelOrderNo_key" ON "ProviderPurchase"("channelOrderNo") WHERE (status <> 'FAILED');

