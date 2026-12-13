-- CreateEnum
CREATE TYPE "PublishStatus" AS ENUM ('UNPUBLISHED', 'PENDING', 'PUBLISHED', 'FAILED');

-- AlterTable
ALTER TABLE "Listing" ADD COLUMN     "publishError" TEXT,
ADD COLUMN     "publishStatus" "PublishStatus" NOT NULL DEFAULT 'UNPUBLISHED';

-- AlterTable
ALTER TABLE "Variation" ADD COLUMN     "priceSyncError" TEXT,
ADD COLUMN     "pushedPriceMyr" DECIMAL(12,2);

