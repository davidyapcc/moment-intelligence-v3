-- One provider credit per eSIM: a correction updates the entry, so profit cannot count a credit twice.
CREATE UNIQUE INDEX "SettlementEntry_esimId_provider_credit_key" ON "SettlementEntry"("esimId") WHERE (kind = 'PROVIDER_CREDIT');
