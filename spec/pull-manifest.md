# Mode B Pull Manifest Specification

In Mode B Pull, a provider hosts two static JSON documents over HTTPS that Malibu Exchange polls on a schedule:

- `provider.json` — provider metadata and informational key listing
- `offers.json` — signed `ce-bid/v1` offer snapshot wrapped in a versioned envelope

Both documents MUST be served over HTTPS with `200 OK` and `Content-Type: application/json`, and MUST be valid strict JSON:

- Reject duplicate keys (case-insensitive within the same object)
- Reject non-ASCII object keys
- Reject unknown fields
- Reject trailing data after the root JSON value

## 1. `provider.json` Metadata Manifest

- **Transport:** HTTPS `GET`
- **Maximum body size:** 64 KiB (`65536` bytes)
- **Poll interval:** Every 5 minutes with ±20% jitter

Fields:

| Field | Required | Type | Notes |
| --- | --- | --- | --- |
| `provider_slug` | Yes | string | Must match the provider slug registered with the exchange. |
| `endpoint_url` | Optional (checked on poll) | string | Canonical HTTPS dispatch endpoint URL. When polled, a missing or mismatched `endpoint_url` fails validation. |
| `supported_dialects` | No | string[] | Supported API dialects (for example `["openai", "anthropic"]`). |
| `contact` | No | string | Operator contact string (email or URL). |
| `bid_pubkeys` | No | array of `{ kid, pubkey_b64 }` | **Strictly informational only.** The exchange never creates, restores, rotates, or overrides registered signing keys from `provider.json`. |
| `metadata` | No | object | Arbitrary provider metadata object. |

Example:

```json
{
  "provider_slug": "acme-gpu",
  "endpoint_url": "https://api.acme-gpu.example/v1",
  "supported_dialects": ["openai", "anthropic"],
  "contact": "ops@acme-gpu.example",
  "bid_pubkeys": [
    {
      "kid": "acme-pull-1",
      "pubkey_b64": "<32-byte-raw-ed25519-pubkey-unpadded-base64url>"
    }
  ],
  "metadata": {
    "region": "us-east"
  }
}
```

### Integrity Alerts

If `provider_slug` or `endpoint_url` does not match the values registered for the provider:

- The exchange emits a `slug_mismatch` or `endpoint_mismatch` alert.
- Pull polling is paused, live Pull offers are withdrawn, and the endpoint-bound pull credential is cleared until an operator unlocks the provider.

Always register or rotate Ed25519 bid signing keys through provider onboarding / key management, never by editing `bid_pubkeys` alone.

## 2. `offers.json` Signed Bid Manifest

- **Transport:** HTTPS `GET`
- **Maximum body size:** 2 MiB (`2097152` bytes)
- **Poll interval:** Every 30 seconds with ±20% jitter
- **Maximum bids per snapshot:** 500

`offers.json` MUST be a JSON object with exactly two top-level keys:

```json
{
  "seq_epoch": 1,
  "bids": [
    {
      "schema": "ce-bid/v1",
      "provider_id": "0194b8c2-1111-7000-8000-000000000001",
      "offer_id": "acme-gpu:example-model-v1-spot",
      "publisher_mode": "pull",
      "seq_epoch": 1,
      "revision": 1766202000000000,
      "...": "remaining BidV1 fields",
      "signing": {
        "kid": "acme-pull-1",
        "sig_b64": "<64-byte-ed25519-sig-unpadded-base64url>"
      }
    }
  ]
}
```

Validation rules for the outer envelope:

- `seq_epoch`: required safe integer `>= 1`.
- `bids`: required array of `BidV1` objects (`0 <= len <= 500`).
- **No unknown top-level fields.**
- Bare JSON arrays (`[...]`) and alternate wrappers such as `{"offers": [...]}` are rejected.

Validation rules across the bids in a snapshot:

- Every bid's `publisher_mode` MUST be `"pull"`.
- Every bid's `provider_id` MUST match the registered provider UUID.
- Every bid's `seq_epoch` MUST equal the top-level `seq_epoch`.
- Every bid's `offer_id` MUST start with `<provider_slug>:`.
- `offer_id` values MUST be unique within the snapshot.

See `ProviderManifest`, `ProviderManifestBidPubKey`, `OffersManifest`, and `BidV1` in [`openapi.yaml`](./openapi.yaml) for the machine-readable schema.

## 3. Monotonic `(seq_epoch, revision)` High-Water Mark

The exchange maintains a per-offer `(seq_epoch, revision)` high-water mark to reject replayed or stale snapshots:

- For a given `seq_epoch`, any bid with a lower `revision` than the recorded high-water mark is rejected.
- Submitting the same `revision` is only valid for identical content (same canonical bid hash) and does not extend `valid_until_ms`.
- Keep the host clock NTP-synced and no more than 60 seconds ahead of UTC.

**Recommended revision scheme:** derive `revision` from the UTC clock in microseconds so restarts never regress below the previously accepted high-water mark:

```js
const revision = Math.max(previousRevision + 1, Date.now() * 1000);
```

When you intentionally need to reset per-offer revisions, increment `seq_epoch` by 1 in both the manifest envelope and every bid.

## 4. Bid Format, Freshness, Promo Pricing, and Signing

### Identifiers

- `provider_id`: lowercase UUID (`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`).
- `offer_id`: `<slug>:<name>` in lowercase matching:
  `^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]:[a-z0-9][a-z0-9._-]{0,62}$`
  The same format applies to `promo.promo_id` and `promo.shared_quota_pool_id`.

### Freshness and Missed-Poll Grace Window

- `valid_for_ms` MUST be in `[5000, 3600000]` (5 seconds to 1 hour).
- `valid_until_ms = issued_at_ms + valid_for_ms` MUST not overflow and MUST be strictly greater than the exchange's current time when polled.
- On fetch or validation failures, the exchange applies a **3 missed-poll grace window** (~90 seconds at the default 30-second poll interval). Existing live offers remain active during the first 2 consecutive missed polls. On the 3rd missed poll, Pull offers are withdrawn and a `missed_polls_withdrawn` alert is emitted.

### Promo Zero-Pricing Requirement

When `supply_class` is `"promo"`:

- `promo` MUST be non-null with `sponsor: "provider"` and valid `promo_id`, `shared_quota_pool_id`, `total_requests_remaining`, `per_buyer_daily_requests`, and `quota_reset_at_ms`.
- All input, cache, output rates, and fixed fee MUST be `0`:
  - `pricing.input_micro_usd_per_mtok == 0`
  - `pricing.cache_read_micro_usd_per_mtok == 0`
  - `pricing.cache_write_short_micro_usd_per_mtok == 0`
  - `pricing.cache_write_long_micro_usd_per_mtok == 0`
  - `pricing.output_micro_usd_per_mtok == 0`
  - `pricing.fixed_fee_nanos == 0`
- Set `pricing.upstream_fee_bps_included` to `0` as well (matching `bid_promo` in [`../vectors/receipt-v1.json`](../vectors/receipt-v1.json)).

When `supply_class` is `"spot"` or `"fallback"`, `promo` MUST be `null`.

### Detached Ed25519 `ce-bid/v1` Signing

Each bid is signed using the exact canonical JSON (JCS) and strict unpadded base64url rules specified in [`receipt-verification.md`](./receipt-verification.md):

1. Remove the `signing` field from the bid object.
2. Serialize the remaining object with canonical JCS (UTF-16 code unit key order, safe non-negative integers only, no unpaired surrogates).
3. Sign with Ed25519 over:

   ```text
   message = UTF8("ce-bid/v1\n") || canonical_jcs_bytes
   ```

4. Attach `"signing": { "kid": "<registered-kid>", "sig_b64": "<64-byte-unpadded-base64url>" }`.

The signing key identified by `kid` must be registered for the provider with a key purpose that permits bids (`"bid"` or `"both"`), and must be valid at the poll timestamp.

## 5. On-Demand Refresh and Reference Tooling

- Providers can request an immediate poll via `POST /v1/control/providers/pull/refresh` (provider Bearer auth, rate-limited to 1 call per 10 seconds).
- Validate signature and JCS compatibility against the golden `ce-bid/v1` vectors (`bid_spot`, `bid_promo`, `bid_hosted`) in [`../vectors/receipt-v1.json`](../vectors/receipt-v1.json) by running:

  ```bash
  node vectors/verify_vectors.mjs
  ```

- See [`../examples/provider-pull-starter/README.md`](../examples/provider-pull-starter/README.md) for a zero-dependency Node.js 20+ reference manifest server, auto-pricing loop, and offline verifier.
