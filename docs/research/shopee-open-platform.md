# Shopee Open Platform v2 (MY): facts for the channel client

Researched 2026-12-13 from open.shopee.com, and checked again for DAV-17 against each API page (methods, field names) (read through the site's own JSON doc endpoints, because the pages are rendered client-side). Short names:

- DG16 = https://open.shopee.com/developer-guide/16 (API calls, updated 2025-11-21)
- DG18 = https://open.shopee.com/developer-guide/18 (Push, updated 2023-01-16, stale on returns)
- DG20 = https://open.shopee.com/developer-guide/20 (Authorization and Authentication, updated 2026-07-24)
- API pages: `https://open.shopee.com/documents/v2/<api_name>?module=..&type=1`

## Request signing (DG16, DG20)

- Base string, no separators:
  - shop API: `partner_id + api_path + timestamp + access_token + shop_id`
  - public API (including both token endpoints): `partner_id + api_path + timestamp`
- `sign = hex(HMAC-SHA256(partner_key, base))`, lowercase. `api_path` has no host, e.g. `/api/v2/product/add_item`.
- `timestamp` is in seconds and valid for 5 minutes.
- Common parameters (`partner_id`, `timestamp`, `access_token`, `shop_id`, `sign`) go in the query string for GET and POST. POST business parameters go in a JSON body; file uploads use a multipart form. Token endpoints also repeat `partner_id` in the body.
- DG16's worked example (`2001887/api/v2/shop/get_shop_info165571443159777174636562737266615546704c6d14701711` → `56f31d01…0e26`) never gives the partner_key, so it is not a usable test vector. A self-computed vector, using the sandbox key printed in DG20's Go demo (`1391fd986fe8ec7569bebed75b0c33ee35eb5a305bed7038657a5cd5f75b1c88`, as a UTF-8 string):
  - shop base string above → `87407e32ecf3a44d7b7262be1fe2a80a3ac0f71b11ceddc74c984d308afb5aa6`
  - public `2001887/api/v2/public/get_shops_by_partner1655714431` → `1c35e367d9270ebea7f4aba889457b2e9f2ab8ab7b7b422bc9afa7c794612b12`
- Ignore DG16's Python sample (its public-API sample wrongly includes access_token) and DG20's identical signs for two different paths (copy-paste error).

## Authorization (DG20)

- Link: `https://open.shopee.com/auth?partner_id&auth_type=seller&redirect_uri&response_type=code[&state]`; redirect returns `code` (single use, 10 minutes) and `shop_id`.
- `POST /api/v2/auth/token/get` `{code, partner_id, shop_id}` → `access_token`, `refresh_token`, `expire_in` (seconds).
- Lifetimes: access token 4 h (`expire_in` 14400); refresh token 30 days; seller authorization at most 365 days. The previous access token stays valid 5 minutes after a new one is issued.
- `POST /api/v2/auth/access_token/get` `{refresh_token, partner_id, shop_id}` returns a **new refresh token**, which must be used next time. DG20 says each refresh token is single-use; FAQ #144 (https://open.shopee.com/faq?categoryId=2017) says the old one keeps returning the same new token for 4 h. Design for single-use.
- `partner_id` and `shop_id` are int64 in the JSON body. Both token endpoints answer at the top level (`access_token`, `refresh_token`, `expire_in`), not under `response`. Their doc names are `v2.public.get_access_token` and `v2.public.refresh_access_token`.
- Hosts: production `https://partner.shopeemobile.com`; sandbox `https://openplatform.sandbox.test-stable.shopee.sg` (developer-guide/644). API pages list a different `partner.test-stable.shopeemobile.com` test URL.

## Push (DG18, https://open.shopee.com/push-mechanism/1)

- POST to the registered callback URL with header `Authorization = hex(HMAC-SHA256(partner_key, callback_url + "|" + raw_body))`, lowercase. Use the raw body and the exact registered URL.
- Envelope `{"data":{...},"shop_id":N,"code":N,"timestamp":N}`.
- Codes: 3 `order_status_push` (`data = {ordersn, status, completed_scenario, update_time}`), 29 `return_updates_push` (https://open.shopee.com/push-mechanism/32: `{order_sn, return_sn, updated_values[{update_field, old_value, new_value, update_time}]}`), 12 authorization expiring in 7 days, 1/2 shop authorization granted/cancelled.
- Reply HTTP 2xx with an **empty body** within 3 s. Retries at 300 s, 1800 s, 10800 s. Order and uniqueness are not guaranteed; a push only says something changed, so re-fetch. Under 30% success (over 600 pushes in 6 h) disables the subscription, and missed pushes are never resent.

## Listing with variations

- `POST /api/v2/product/add_item` required: `original_price`, `description`, `weight` (kg), `item_name`, `logistic_info[{logistic_id, enabled, …}]`, `category_id` (leaf), `image.image_id_list[]`. Optional: `item_status`, `dimension`, `attribute_list` (mandatory attributes from `get_attribute_tree` still required), `brand {brand_id 0 = No Brand}`, `pre_order`, `item_sku`, `seller_stock`.
- Images are mandatory (developer-guide/211): upload first with multipart `POST /api/v2/media_space/upload_image` (file field `image`, `scene=normal`, JPG/PNG ≤10 MB) → `response.image_info.image_id`. It is signed as a public API (no access_token or shop_id).
- `brand` is optional, but when sent needs both `brand_id` and `original_brand_name` ("No Brand" for id 0). `dimension` is `{package_length, package_width, package_height}` in whole cm.
- No virtual-goods or non-physical option was found; `logistic_info` and `weight` stay required.
- `POST /api/v2/product/init_tier_variation` `{item_id, standardise_tier_variation[], model[{tier_index[], original_price, seller_stock[{stock}], model_sku}]}`. **`tier_variation` was deprecated on 2025-09-12** in favour of `standardise_tier_variation`; custom tiers use `variation_id 0` + `variation_name` and `variation_option_id 0` + `variation_option_name` (FAQ #288). Developer guides 211 and 219 still show the old shape. Wait about 5 s after add_item. The response already returns each model's `model_id`; `GET get_model_list?item_id` returns `standardise_tier_variation` and `model[{model_id, model_sku, tier_index}]`.
- `update_tier_variation` `{item_id, standardise_tier_variation, model_list[{model_id, tier_index}]}` adds, removes, reorders or renames options but cannot change the number of tiers; `model_list` moves each kept model to its new index (FAQ #105, developer-guide/219). `add_model {item_id, model_list[]}`; `delete_model {item_id, model_id}`, one per call; Shopee refuses to delete every model.
- `POST /api/v2/product/update_price` `{item_id, price_list[{model_id, original_price}]}`, 1 to 50 entries, one item per call; the response lists `success_list` and `failure_list[{model_id, failed_reason}]`.

## Limits

- 2 tiers; ≤ 20 options per tier (`error_tier_opt_too_many`); ≤ 50 models (`error_tier_var_too_many`). The same error list has stale "under 20 (50 for TW)" text.
- Highest ÷ lowest variation price ≤ 7 for MY (https://open.shopee.com/developer-guide/223).
- `model_sku` ≤ 100 characters. Per-shop limits (name length, tier name/option length, price range) come from `v2.product.get_item_limit`.

## Orders

- `GET get_order_list`: `time_range_field` (`create_time` or `update_time`), `time_from`, `time_to` (≤ 15 days), `page_size` (≤ 100), `cursor`, `order_status` → `order_list[{order_sn}]`, `more`, `next_cursor`.
- `GET get_order_detail`: `order_sn_list` and `response_optional_fields` comma-joined (≤ 50 orders); `item_list` is an optional field. PENDING is returned only with `request_order_status_pending=true`. `item_list[]`: `item_id`, `item_sku`, `model_id`, `model_sku`, `model_quantity_purchased`, `model_original_price`, `model_discounted_price` (0 for bundle deals), `order_item_id`, `line_item_id` (2026-07: unique per line even in a bundle deal, where `order_item_id` may repeat).
- Statuses (https://open.shopee.com/developer-guide/31): UNPAID, PENDING, READY_TO_SHIP, PROCESSED, RETRY_SHIP, SHIPPED, TO_CONFIRM_RECEIVE, IN_CANCEL, CANCELLED, TO_RETURN, COMPLETED. The list filter also accepts INVOICE_PENDING.

## Money received: `GET /api/v2/payment/get_escrow_detail?order_sn`

- `order_income` includes `escrow_amount`, `buyer_total_amount`, `commission_fee`, `service_fee`, `seller_transaction_fee`, `seller_discount`, `voucher_from_seller`, `actual_shipping_fee`, `seller_return_refund`, `order_adjustment[]`, `escrow_amount_after_adjustment`, `items[]`, and about 40 other terms. The API page documents a reconciliation formula for `escrow_amount` over all of them.
- The fees are positive amounts that the `escrow_amount` formula subtracts (`… - seller_transaction_fee - service_fee - commission_fee - …`). The sign of `seller_return_refund` (added in the formula) is undocumented.
- `escrow_amount` "will change before order is completed". No escrow-detail field says whether it was released. Released payouts: `GET v2.payment.get_escrow_list` (`release_time_from`, `release_time_to`, `page_size` ≤ 100, `page_no`) → `escrow_list[{order_sn, payout_amount, escrow_release_time}]`, `more`; it cannot be searched by order. `v2.payment.get_income_detail` (2025-10) splits Released vs Pending, but its own doc contradicts itself on field names.

## Returns

- `get_return_list`; `GET /api/v2/returns/get_return_detail?return_sn` → `order_sn`, `refund_amount`, `status`, `item[{item_id, model_id, item_sku, variation_sku, amount, item_price, refund_amount}]`, `return_solution` (0 return and refund, 1 refund only). `item[].refund_amount` is sent only to shops whitelisted for partial-quantity returns; the docs never say `amount` is the quantity or whether `item_price` is per unit. One order can have several returns (https://open.shopee.com/developer-guide/227).
- Statuses: REQUESTED, ACCEPTED, CANCELLED, JUDGING, CLOSED, PROCESSING, SELLER_DISPUTE. From the status-flow diagram in developer-guide/227: every refund path ends in ACCEPTED; CLOSED is an agent closing the request with no refund; CANCELLED is the buyer withdrawing (or missing the shipping deadline); PROCESSING is a return under way; JUDGING and SELLER_DISPUTE are disputes. No status says the refund was paid out.

## Errors and rate limits (DG16)

- Envelope: `request_id`, `error` (empty on success), `message`, `warning`, `response`. Errors are strings: `error_param`, `error_auth`, `error_sign`, `invalid_acceess_token` (sic), `error_rate_limit`, `error_limit` (daily quota, resets 00:00 UTC+8).
- No numeric limits are published; FAQ #570 says the limit returns HTTP 429.
