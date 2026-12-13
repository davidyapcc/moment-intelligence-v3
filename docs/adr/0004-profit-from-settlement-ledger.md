# Profit is summed from a settlement ledger

Each movement of money for an order (channel income, eSIM cost, buyer refund, provider credit, fees) is its own settlement entry, with amount, currency, source (e.g. Shopee escrow, Lazada finance transactions, provider net price, admin entry) and whether the figure is estimated or final. Profit per order is their sum in MYR at the exchange rate stored on the order. Columns on the order would hide where each number came from, and couldn't easily handle partial refunds or estimated income that the channel later settles.
