# A provider purchase is separate from the eSIM it is for

The provider's `order/create` is asynchronous and idempotent per idempotency key, and can fail permanently (e.g. `5044` no card available), after which buying again needs a new key. We model the request as a provider purchase with its own unique idempotency key and provider `orderNo`, and an eSIM has many provider purchases with at most one live. Putting these fields on the eSIM would overwrite the failed attempt's history and blur which part is idempotent.
