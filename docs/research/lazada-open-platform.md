# Lazada Open Platform (MY): facts for the channel client

Researched 2026-12-13. The doc pages are rendered client-side, so they were read through their public JSON endpoints. Citations: "DOC n" = `https://open.lazada.com/apps/doc/doc?docId=n`; "API /path" = `https://open.lazada.com/apps/doc/api?path=/path`. Most API pages date from July 2022; the FAQ (DOC 239755) is from 2026 and contradicts older pages in places.

## Request signing (DOC 108068, DOC 108067)

1. Take all request parameters (system and business) except `sign` and file parameters; the samples also skip empty keys or values.
2. Sort by name (ASCII), join as `name + value` with no separators, and put the API path in front.
3. `sign = uppercase hex(HMAC-SHA256(app_secret, string))`.

- System parameters: `app_key`, `access_token` (seller APIs), `timestamp` (epoch ms, or ISO UTC; within 7200 s), `sign_method=sha256`, `sign`.
- Test vector (DOC 108069), recomputed and matching: app_key `123456`, access_token `test`, timestamp `1517820392000`, sign_method `sha256`, order_id `1234`, secret `helloworld`. String: `/order/getaccess_tokentestapp_key123456order_id1234sign_methodsha256timestamp1517820392000`. Sign: `4190D32361CFB9581350222F345CB77F3B19F0E31D162316848A2C1FFD5FAB4A`. The page calls it `hex(sha256(...))`, but it is HMAC keyed with the secret.

## Authorization (DOC 108260)

- `https://auth.lazada.com/oauth/authorize?response_type=code&force_auth=true&redirect_uri&client_id` → `code` (single use, 30 minutes).
- `/auth/token/create {code}` and `/auth/token/refresh {refresh_token}` on `https://auth.lazada.com/rest` → `access_token`, `refresh_token`, `expires_in`, `refresh_expires_in` (seconds), `country`, `country_user_info[]`.
- Lifetimes contradict each other: DOC 108260's example is 10 days / 50 days; the FAQ (DOC 239755 item 2) says about 1 day for apps in Testing and 30 / 180 days Online. **Read both expiries from the response.**
- Refreshing does not extend the refresh token's deadline; after it, the seller must authorize again.
- API host for Malaysia: `https://api.lazada.com.my/rest`. There is no sandbox host; testing uses test seller accounts in the App Console.

## Push (DOC 120168, DOC 120164)

- HTTPS with an OV/EV certificate. Header `Authorization = hex(HMAC-SHA256(app_secret, app_key + raw_body))`, **lowercase** (API signing is uppercase); compare case-insensitively over the raw body.
- Reply HTTP 200 within 500 ms, or Lazada retries every 30 minutes up to 12 times, each retry carrying the latest status. At-least-once; over 50% failures stops pushes. Recommended: also poll `/orders/get` slowly.
- `message_type 0` trade order (DOC 120196): `data {order_status, trade_order_id, trade_order_line_id, status_update_time}`, top-level `seller_id`, `timestamp`, `site`.
- `message_type 10` reverse order (DOC 120232): `reverse_order_id`, `reverse_order_line_id`, `reverse_status` (CANCEL_INIT, CANCEL_SUCCESS, CANCEL_REFUND_ISSUED, RTM_*, RTW_*, REFUND_INIT, REFUND_PENDING, REFUND_SUCCESS, REFUND_REJECTED), `trade_order_id`, `trade_order_line_id`, `status_update_time`.
- `message_type 8`: token expiring within 48 h.
- `timestamp` is milliseconds in one sample and seconds in another.

## Products with variations (DOC 120949, DOC 120259, DOC 121228)

- `/product/create`: POST form parameter `payload`, XML or JSON (JSON since 2022, DOC 120759). `Request.Product`: `PrimaryCategory` (leaf), `Images.Image[]` (≤ 8, Lazada-hosted URLs), `Attributes` (`name` ≤ 255, `description`, `brand_id`, category attributes), `variation`, `Skus.Sku[]` (`SellerSku`, `quantity`, `price`, `package_height/length/width` cm, `package_weight` kg, `saleProp {variationName: option}`). Response: `item_id`, `sku_list[{seller_sku, shop_sku, sku_id}]`.
- Custom variations: `"variation": {"variation1": {"name", "hasImage", "customize": true, "options": {"option": [...]}}, "variation2": {...}}`.
- At least one image is effectively required (error 4139, "lazada does not allow uploading items without images"); upload with `/image/migrate` (URL) or `/image/upload` (multipart).
- Package limits: ≤ 40 kg, L+W+H ≤ 300 cm. Whether digital goods can skip them: not found; `/category/attributes/get` says what a category requires.
- `/product/update` (SkuId mandatory per SKU, error 4216; to add a SKU to an item, DOC 120259 UpdateProduct CASE1 sets `AssociatedSku` to one of the item's seller SKUs), `/product/price_quantity/update` (`ItemId`, `SkuId`, `SellerSku`, `Price`; ≤ 50 SKUs per call, 20 recommended), `/product/sku/remove` (cannot remove every SKU; send only `ItemId` and `Skus`, since a `variation` block there deletes those sales attributes, DOC 120259).

## Limits (DOC 120259)

- 2 tiers; ≤ 50 options per tier; tier name ≤ 15 characters; option ≤ 20 characters; no `"^~<>|`.
- SKUs per product: not documented (error 209 only says "exceeds the upper limit"); the brief says 60.
- SellerSku length and characters: not documented. Uniqueness: "in the same item" (DOC 120949) vs "in the store" (DOC 121228); treat as store-unique.
- Price gap between SKUs: **not documented**. A third-party help page claims 7× for MY (https://support.zetpy.com/doc/how-to-solve-lazada-sync-error-in-zetpy, unverified).

## Orders (API /orders/get, /order/get, /order/items/get, DOC 121327, DOC 120167)

- `/orders/get` needs `created_after` or `update_after`; `limit` ≤ 100, `offset` ≤ 5000.
- No order-level status: `statuses[]` is the set of item statuses.
- **One order item per unit**: two identical units come back as two items with their own `order_item_id`; there is no quantity.
- Item fields: `order_item_id`, `status`, `sku` (= SellerSku), `shop_sku`, `sku_id`, `item_price`, `paid_price`, `is_digital`, `reverse_order_id`, `currency`.
- Item statuses: unpaid, pending, packed, ready_to_ship, shipped, delivered, confirmed, canceled, returned, failed_delivery, and more. Unpaid orders auto-cancel after 72 h.
- Digital goods: `/order/digital/delivered` exists, and digital orders go from pending to delivered.
- Buyer names, phones and addresses are masked from 2026-07-01 (FAQ DOC 239755).

## Money received

- `/finance/transaction/details/get` (`start_time`/`end_time` < 180 days, `trade_order_id`, `trade_order_line_id`): `amount` (signed string), `fee_type`, `fee_name`, `transaction_type`, `order_no`, `orderItem_no`, `statement`, `paid_status`, `transaction_date`.
- `fee_type` (DOC 120956): Item Price Credit 13; Item Price Subsidy 59; Payment Fee 3; Commission 16; Shipping Fee paid by customer 8 / by seller 7; Promotional Charges 117, 118, 209; Seller Funded Voucher 202; Reversal Item Price 14; Reversal Commission 15; Payment Fee Credit 4; Reversal Promotional 120/121/122; Refund Fee 29. About 100 codes in all.
- `/finance/payout/status/get`: statements with `payout` and `paid` (1/0).
- When an order's figures are final: not documented; `paid_status` and the statement's `paid=1` are the closest signals.

## Returns (DOC 121370-121372, API /reverse/getreverseordersforseller)

- Request types CANCEL, RETURN, ONLY_REFUND. Lines: `reverse_order_line_id`, `trade_order_line_id`, `reverse_status`, `refund_amount`, `item_unit_price`, `seller_sku_id`.
- **`refund_amount` and `item_unit_price` are in cents**; order APIs use decimal strings.
- API statuses (REQUEST_INITIATE, SELLER_AGREE_REFUND, REFUND_SUCCESS, …) differ from the push statuses (RTM_INIT, …); map both.

## Errors and rate limits (FAQ DOC 239755, DOC 108138)

- Success `{"code":"0","data":{...},"request_id"}`; error `{"type":"ISV|ISP|SYSTEM","code","message","request_id"}`. `code` may be a string or a number; some APIs wrap results as `result.success`.
- Per-API QPS is global (about a 1 s ban when hit); 10,000 calls/day while Testing, 10,000,000 Online. Errors `ApiCallLimit`, `AppApiCallLimit`, `SellerCallLimit`, `SYS_REQUEST_TOO_FAST`. Back off 1, 2, 4, 8 s.
