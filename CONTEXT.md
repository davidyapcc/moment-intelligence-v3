# eSIM Channel Management

We resell travel eSIMs bought one by one from an upstream provider on three sales channels, and this context covers how those eSIMs are listed, priced, sold, delivered and refunded.

## Language

### Catalogue and listings

**Provider**:
The upstream company we buy every eSIM from, through its API.
_Avoid_: Supplier, vendor, upstream

**Provider product**:
One item in the provider's catalogue, identified by its `productCode`, with a fixed type, country group, data allowance, number of days and cost in USD.
_Avoid_: SKU, plan, package

**Day pass**:
A provider product with a data allowance per day (or unlimited) for a number of days (`DAILY_PACK`).
_Avoid_: Daily plan, daily pack

**Top-tier day pass**:
A day pass with the highest daily allowance for its destination: Unlimited, or 100GB/Day in Hong Kong & Macau. It is always listed apart from the other day passes.
_Avoid_: Unlimited (for Hong Kong & Macau, whose top tier is capped), premium pass

**Data plan**:
A provider product with one data allowance for its whole period (`DATA_PACK`).
_Avoid_: Data pack, standard plan

**Destination**:
The country group a provider product covers, such as `TH` or `HK|MO`; a regional plan is one destination.
_Avoid_: Country (a group can hold several), region

**Channel**:
A place we sell on: the website, Shopee or Lazada.
_Avoid_: Platform, marketplace (when the website is included), store

**Listing**:
What a buyer sees as one product on one channel; it belongs to exactly one channel and groups variations under at most two tiers, with a variation for every combination of its tier values.
_Avoid_: Product, item, group

**Listing limits**:
The rules a channel puts on one listing: number of tiers, tier values per tier, variations, and highest ÷ lowest price.
_Avoid_: Channel rules, constraints

**Tier**:
One dimension a listing's variations vary along, such as Data or Days.
_Avoid_: Variation type, attribute, option

**Tier value**:
One value of a tier, such as 3GB/Day or 7 Days; Shopee and Lazada call it an option.
_Avoid_: Option (outside marketplace API code), attribute value

**Variation**:
One choice inside a listing, a combination of tier values, that maps to exactly one provider product.
_Avoid_: SKU, model, option

**Seller SKU**:
The code a variation is listed under on Shopee (`model_sku`) or Lazada (`SellerSku`); always its provider product's `productCode`, so an order line maps back to its variation.
_Avoid_: SKU on its own, model SKU

**Unlisted product**:
An active provider product with no variation on a channel, such as one the provider added after that channel's listings were set up; it waits for an admin to place it.
_Avoid_: Orphan, missing product

### Pricing

**Default price**:
The selling price in MYR worked out from a provider product's cost, the markup and the USD→MYR rate.
_Avoid_: List price, base price

**Override price**:
A price an admin sets for one variation, which replaces its default price on that variation's channel.
_Avoid_: Custom price, manual price

### Orders and eSIMs

**Order**:
A buyer's purchase on one channel, identified by that channel's own order id.
_Avoid_: Transaction, sale

**Push**:
A signed message Shopee or Lazada sends us when an order or a return changes; it only says that something changed, and we fetch the details.
_Avoid_: Webhook (keep that for the provider's messages), callback, notification

**Order item**:
One variation and the quantity of it bought within an order.
_Avoid_: Line, order line

**eSIM**:
One eSIM we owe a buyer for one unit of an order item; an order item with quantity 3 has three eSIMs.
_Avoid_: Unit, card, SIM, eSIM unit

**Provider purchase**:
One request to the provider to issue an eSIM, with its own idempotency key; an eSIM has at most one live provider purchase, and a new one only after an earlier one failed.
_Avoid_: Provider order (ambiguous with the provider's `orderNo`), attempt

### Refunds and money

**Refund**:
One refund request from a buyer on a channel, covering one or more eSIMs of one order, with the amount the buyer got back.
_Avoid_: Return, cancellation (a cancellation before delivery is still a refund)

**Refund item**:
One eSIM covered by a refund, with the provider credit for that eSIM.
_Avoid_: Refund line

**Buyer refund**:
The money, in MYR, that a buyer got back for a refund.
_Avoid_: Refund amount (ambiguous)

**Settlement entry**:
One movement of money tied to an order (and optionally one eSIM), such as channel income, eSIM cost, a buyer refund or a provider credit, recorded with its currency and where the figure came from.
_Avoid_: Transaction, payment, ledger line

**Channel income**:
What a channel actually pays us for an order after its fees, such as Shopee's escrow amount or Lazada's finance transactions.
_Avoid_: Revenue, sales, payout

**Provider credit**:
The money, in USD, that the provider credited back to us for one refunded eSIM; possibly zero, and recorded by hand by an admin.
_Avoid_: Provider refund, rebate
