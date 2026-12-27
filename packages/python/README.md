# malibu-exchange-sdk (Python)

Typed Python SDK and **offline Ed25519 receipt verifier** for [Malibu Exchange](https://exchange.malibu.tech).

- Only runtime dependency: [`cryptography`](https://cryptography.io/) (for Ed25519 verification). HTTP helpers use the standard library (`urllib`).
- Offline verifier: bids (`ce-bid/v1`), receipt bundles (`ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1`) and adjustments (`ce-receipt-adjustment/v1`) per [`spec/receipt-verification.md`](../../spec/receipt-verification.md).
- HTTP helpers for `GET /v1/exchange/public-keys` (with `.well-known/keys.json` fallback), `GET /v1/exchange/markets`, `POST /v1/chat/completions`, `POST /v1/messages` (Anthropic-compatible) and SSE streaming, with `X-CE-Free-Only`, `X-CE-Pin-Offer`, `X-CE-Tag`, `Idempotency-Key`, `X-PAYMENT`, `X-CE-Explain`, `anthropic-version`/`anthropic-beta`.

## Quickstart (10 lines)

```python
import os
from malibu_exchange import Client, RequestOptions, verify_receipt_bundle

client = Client(os.environ["MALIBU_API_KEY"])
reply = client.chat_completion(
    {"model": "deepseek-v4.1-flash-1214", "messages": [{"role": "user", "content": "ping"}]},
    RequestOptions(free_only=True),
)
ring = client.key_ring()
print(reply["choices"][0]["message"]["content"], len(ring.entries))
# Offline: verified = verify_receipt_bundle(ring, receipt_bundle, ref_time_ms)
```

## Install / test in this repository

```bash
cd packages/python
python -m pip install cryptography
PYTHONPATH=src python -m unittest discover -s tests -v
# or: pip install -e ".[dev]" && pytest
```

The package is not published on PyPI; install it from the repository path (`pip install ./packages/python`) or set `PYTHONPATH=packages/python/src`.

## Offline receipt verification

```python
from malibu_exchange import KeyRing, verify_receipt_bundle, verify_adjustments, verify_signed_bid

ring = client.key_ring()  # or KeyRing(client.public_keys()) / KeyRing.from_json(keys_json)
receipt = verify_receipt_bundle(ring, receipt_bundle, ref_time_ms)
adjustments = verify_adjustments(ring, adjustment_envelopes, ref_time_ms)
bid = verify_signed_bid(provider_ring, bid_json, ref_time_ms)
```

`verify_receipt_bundle` verifies the three detached envelopes, `buyer`/`provider` `core_sha256` binding, split/display/total/buyer-debit arithmetic, `total <= authorized`, and role isolation. `KeyRing` enforces key validity windows (`not_before_ms`, `not_after_ms`, `revoked_at_ms`, `compromised_at_ms`, `status == "compromised"`) and key purposes (`bid`, `receipt`, `both`).

All verifier failures raise `MalibuError` with a machine-readable `.code`: `base64url`, `json`, `utf8`, `not_object`, `forbidden_exchange_sig`, `non_canonical_jcs`, `unsafe_number`, `schema_mismatch`, `invalid_envelope`, `unknown_key`, `key_not_usable`, `invalid_key`, `bad_signature`, `invalid_payload`, `missing_provider_envelope`, `core_sha256_mismatch`, `arithmetic_check`, `role_isolation`, `invalid_bid`, `http`, `api`.

## Client

```python
from malibu_exchange import Client, RequestOptions

client = Client(
    api_key="<YOUR_MALIBU_API_KEY>",  # optional for public endpoints
    base_url="https://exchange.malibu.tech",  # default
    default_options=RequestOptions(free_only=True),  # overridable per call
    timeout=60.0,
)

markets = client.markets()
keys = client.public_keys()  # falls back to .well-known/keys.json on 404
meta, body = client.chat_completion_with_meta(request, RequestOptions(pin_offer="provider:model-spot"))
meta, stream = client.chat_completion_stream(request)
with stream:
    for chunk in stream.chat_chunks():
        print(chunk["choices"][0]["delta"])

reply = client.messages(
    {"model": "deepseek-v4.1-flash-1214", "max_tokens": 256, "messages": [{"role": "user", "content": "hi"}]},
    RequestOptions(free_only=True, anthropic_beta="prompt-caching-2024-07-31"),
)
meta, stream = client.messages_stream(messages_request)
for event in stream.message_events():
    print(event.event, event.data)
```

`RequestOptions` fields: `pin_offer` (`X-CE-Pin-Offer`), `free_only` (`X-CE-Free-Only: true|false`), `tag` (`X-CE-Tag`), `idempotency_key` (`Idempotency-Key`), `payment` (`X-PAYMENT`), `explain` (`X-CE-Explain: true`), `anthropic_version`, `anthropic_beta`. Do not combine `pin_offer` with `free_only=True`.

`ResponseMeta` exposes `job_id`, `buyer_limit_nanos`, `effective_max_tokens`, `remaining_balance_nanos` and `ignored_fields`. Non-2xx responses raise `ApiError` (`status`, `api_code`, `body`).

## Notes

- Strict unpadded base64url, canonical JCS (UTF-16 key order, safe non-negative integers only, no lone surrogates) and role isolation match the Rust crate (`crates/malibu-exchange-rs`) and `vectors/verify_vectors.mjs`.
- `MessagesRequest` requires `max_tokens` (Anthropic-style endpoint).
- Bids verified with `verify_signed_bid` use the `bid` key purpose; receipts and adjustments use `receipt`.
- Typed request/response shapes live in `malibu_exchange.types` (`TypedDict` models); verified payloads are validated dicts with runtime checks.
