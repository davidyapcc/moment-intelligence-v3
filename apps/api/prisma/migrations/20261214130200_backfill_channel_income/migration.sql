-- Orders paid (they have eSIMs) before intake recorded income (ADR 0016). A cancelled marketplace order gets none.
INSERT INTO "SettlementEntry" ("orderId", "kind", "amount", "currency", "source", "label", "isFinal", "updatedAt")
SELECT o."id", 'CHANNEL_INCOME', SUM(i."unitPriceMyr" * i."quantity"), 'MYR',
  (CASE o."channel" WHEN 'WEBSITE' THEN 'WEBSITE_PAYMENT' WHEN 'SHOPEE' THEN 'SHOPEE_ESCROW' ELSE 'LAZADA_FINANCE' END)::"SettlementSource",
  CASE o."channel" WHEN 'WEBSITE' THEN 'Website payment' ELSE 'Order total (estimate)' END,
  o."channel" = 'WEBSITE', now()
FROM "Order" o
JOIN "OrderItem" i ON i."orderId" = o."id"
WHERE EXISTS (SELECT 1 FROM "Esim" e JOIN "OrderItem" x ON x."id" = e."orderItemId" WHERE x."orderId" = o."id")
  AND NOT EXISTS (SELECT 1 FROM "SettlementEntry" s WHERE s."orderId" = o."id" AND s."kind" = 'CHANNEL_INCOME')
  AND COALESCE(o."channelStatus", '') NOT IN ('CANCELLED', 'canceled')
GROUP BY o."id"
ORDER BY o."id";
