-- AlterTable
ALTER TABLE "Esim" ADD COLUMN     "flaggedReason" TEXT,
ADD COLUMN     "profileStatusAt" TIMESTAMPTZ(3),
ADD COLUMN     "providerOrderStatusAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "externalLineIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "ProviderPurchase" ADD COLUMN     "iccid" TEXT,
ADD COLUMN     "lpaString" TEXT;

