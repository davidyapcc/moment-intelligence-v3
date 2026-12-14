-- eSIMs issued before the webhook recorded costs (ADR 0016). Bought = the eSIM or one of its purchases has an ICCID.
INSERT INTO "SettlementEntry" ("orderId", "esimId", "kind", "amount", "currency", "source", "label", "isFinal", "updatedAt")
SELECT i."orderId", e."id", 'ESIM_COST', -e."costUsd", 'USD', 'PROVIDER_NET_PRICE', 'Provider net price', true, now()
FROM "Esim" e
JOIN "OrderItem" i ON i."id" = e."orderItemId"
WHERE e."iccid" IS NOT NULL
   OR EXISTS (SELECT 1 FROM "ProviderPurchase" p WHERE p."esimId" = e."id" AND p."iccid" IS NOT NULL)
ORDER BY e."id"
ON CONFLICT DO NOTHING;
