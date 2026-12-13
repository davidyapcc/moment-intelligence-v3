# Webhook signatures flatten arrays with index paths

The provider's signature (§7.5) flattens nested objects with dot paths but does not say how arrays are flattened, and its profile and order status events (`eventType` 4 and 5) carry their payload in an array. We flatten an array like an object whose keys are the indexes: `data.data.0.iccid`, `data.data.0.iccidOrderList.1`. Every element is then covered by the signature, the rule is the one already used for objects, and nothing depends on matching the provider's JSON serialisation byte for byte.

## Considered Options

- Skip arrays: the simplest, but then the iccids and statuses in `eventType` 4 and 5 are unsigned and can be changed in transit.
- Sign an array as its JSON string (`data.data[{"iccid":...}]`): covers everything, but key order, spacing and number formatting would all have to match the provider's serialiser.
- Bracket paths (`data.data[0].iccid`): equally safe; dot paths were chosen to match the spec's own notation for objects.

## Consequences

If the real provider uses another rule, every `eventType` 4 and 5 webhook fails verification while `eventType` 1 (no arrays) still passes. That failure is loud, not silent, and the rule lives in one function (`flatten` in `provider/webhook-signature.ts`), so switching it is a one-line change once the provider confirms its rule.

The provider's rule itself joins keys and values with no separator, so two different bodies can share a signature (`{ code: "0000" }` and `{ code0: "000" }`). A valid signature therefore proves who sent the values, not the body's shape: the webhook handler validates the body with a strict zod schema after the signature passes.
