---
name: malibu-exchange
description: Query Malibu Exchange public markets, offers and models, test the free daily tier with X-CE-Free-Only true, and verify Ed25519 receipts offline. Use when working with exchange.malibu.tech, the Malibu Exchange API, live offer pricing, or receipt verification.
---

# Malibu Exchange

[Malibu Exchange](https://exchange.malibu.tech) is an open compute orderbook for AI inference. It exposes OpenAI-compatible (`/v1/chat/completions`, `/v1/models`) and Anthropic-compatible (`/v1/messages`) endpoints with live named provider pricing and Ed25519-signed receipts on every request.

## When to use

- Look up live models, markets, offers, standing demand, promotions or offer verification.
- Test an endpoint or the capped daily free tier on the model `deepseek-v4.1-flash-1214` (`X-CE-Free-Only: true`).
- Fetch a job receipt and verify its detached Ed25519 envelopes offline.

## Helper scripts

This skill bundles two zero-dependency scripts (paths relative to this `SKILL.md`):

| Script | Purpose |
| --- | --- |
| `scripts/malibu.sh` | Public lookups, free-tier chat and receipt fetch. Uses `bash`, `curl` and Node.js 20+. Passes `MALIBU_API_KEY` to curl only through `curl -K -` on stdin, never in process argv. |
| `scripts/verify-receipt.mjs` | Offline Ed25519 receipt verifier using only Node.js 20+ built-ins. |

Environment:

- `MALIBU_API_KEY` — buyer API key from <https://exchange.malibu.tech>. Required only for inference and `GET /v1/exchange/receipts/{job_id}`. Never print it, echo it, or pass it as a command-line argument.
- `MALIBU_BASE_URL` — optional base URL override (default `https://exchange.malibu.tech`).

## 1. Public market and offer lookup (no API key)

```bash
bash scripts/malibu.sh models                     # GET /v1/models
bash scripts/malibu.sh markets                    # GET /v1/exchange/markets
bash scripts/malibu.sh offers                     # GET /v1/exchange/offers
bash scripts/malibu.sh offers deepseek-v4.1-flash-1214
bash scripts/malibu.sh promotions                 # GET /v1/exchange/promotions (free quota)
bash scripts/malibu.sh demand                     # GET /v1/exchange/standing-demand
bash scripts/malibu.sh verification <offer_id>    # GET /v1/exchange/offers/{offer_id}/verification
bash scripts/malibu.sh keys                       # GET /v1/exchange/.well-known/keys.json
```

`GET /v1/models` and the `/v1/exchange/*` reads above are public; they need no API key. Models, offers and quotas change over time: always fetch them instead of hardcoding ids, prices or remaining requests.

Raw curl equivalent:

```bash
curl -sS https://exchange.malibu.tech/v1/models
curl -sS "https://exchange.malibu.tech/v1/exchange/offers?model=deepseek-v4.1-flash-1214"
```

## 2. Free-tier testing (`X-CE-Free-Only: true`)

The capped daily free tier uses model `deepseek-v4.1-flash-1214` and must be selected with the header `X-CE-Free-Only: true` (only the exact values `true` or `false` are accepted; anything else is `400`). Only `$0` promo offers serve free-only requests; exhausted quota or rate limiting returns `429`.

```bash
export MALIBU_API_KEY="<your-buyer-key>"
bash scripts/malibu.sh free deepseek-v4.1-flash-1214 "Reply with the single word OK."
```

`malibu.sh free` sends `X-CE-Free-Only: true` to `POST /v1/chat/completions` and hands the bearer token to curl through stdin. Raw curl without the key in argv:

```bash
printf 'header = "Authorization: Bearer %s"\n' "$MALIBU_API_KEY" |
  curl -sS -K - https://exchange.malibu.tech/v1/chat/completions \
    -H 'Content-Type: application/json' \
    -H 'X-CE-Free-Only: true' \
    --data-binary '{"model":"deepseek-v4.1-flash-1214","messages":[{"role":"user","content":"Reply OK"}],"max_tokens":16,"stream":false}'
```

Notes:

- Body equivalent: top-level `"exchange": {"session": {"free_only": true}}` on `/v1/chat/completions` and `/v1/messages`. A top-level `free_only` field is ignored and reported in `X-CE-Ignored-Fields`.
- Paid models / pinned offers: do not combine with `X-CE-Free-Only: true`; remove the header and pin an offer with `X-CE-Pin-Offer: <offer_id>` from `/v1/exchange/offers`.
- Quota is dynamic: read `GET /v1/exchange/promotions` and `has_free` in `GET /v1/exchange/markets`; do not hardcode remaining requests.
- Other request headers: `X-CE-Tag` (up to 64 chars, carried on the receipt), `X-CE-Explain: true`, `Idempotency-Key` and `X-PAYMENT` (x402).
- Responses include `X-CE-Job-Id`, `X-CE-Buyer-Limit-Nanos`, `X-CE-Effective-Max-Tokens`, `X-CE-Remaining-Balance-Nanos` and `X-CE-Ignored-Fields`.

## 3. Offline Ed25519 receipt verification

Every successful inference response carries `X-CE-Job-Id`. Fetch the detached receipt bundle and verify it offline against the public key ring:

```bash
# Fetch by job id (bearer token via curl -K - stdin) and verify offline
export MALIBU_API_KEY="<your-buyer-key>"
bash scripts/malibu.sh receipt <job_id>

# Verify a local bundle with a local key ring (fully offline, no network)
bash scripts/malibu.sh verify ./bundle.json --keys ./keys.json

# Or call the verifier directly (JSON summary; exit 0 valid, 1 invalid, 2 usage)
node scripts/verify-receipt.mjs ./bundle.json --keys ./keys.json
```

Public key ring: `GET https://exchange.malibu.tech/v1/exchange/.well-known/keys.json` (no key required, or `bash scripts/malibu.sh keys`).

The verifier checks, following `spec/receipt-verification.md`:

- strict unpadded base64url (`raw_jcs_b64`, `sig_b64`, `pubkey_b64`) and canonical JCS bytes (sorted keys, safe non-negative integers, no `exchange_sig`);
- Ed25519 signatures over `schema + "\n" + raw_jcs_bytes` for `ce-receipt-core/v1`, `ce-receipt-buyer/v1` and `ce-receipt-provider/v1`;
- key id lookup, purpose (`receipt` or `both`), and validity windows (`not_before_ms`, `not_after_ms`, `revoked_at_ms`, `compromised_at_ms`);
- `core_sha256` binding in both buyer and provider envelopes;
- split sum equals `charge.raw_supplier_nanos`; display sum plus `fee_rounding_nanos` equals `buyer_price.total_nanos` and `charge.buyer_debit_nanos`, which must not exceed `buyer.authorized_nanos`;
- role isolation: core payload has no `buyer_account_id`/`tag`; buyer payload has no provider-only fields.

A valid result prints JSON with `valid`, `job_id`, `model_id`, `offer_id`, `provider_slug`, token counts, `buyer_debit_nanos` and `core_sha256`. Failures print `{"valid":false,"code":"...","error":"..."}`.

## More tooling in this repository

- `tools/malibu-probe` — provider compatibility self-tester. `--describe` prints machine-readable CLI metadata; `--check-cache-report` checks that every response reports in-bounds `cached_tokens` and that fresh `cache_salt` values isolate the prompt cache.
- `tools/malibu-bench` — benchmark live offers side by side (TTFT, decode tok/s, latency, cost, `--max-usd` cap) and verify receipts; `--describe` prints CLI metadata.
- `mcp/malibu-exchange-mcp` — read-only MCP server exposing markets, offers, standing demand, verification receipts and `verify_receipt`.
- SDKs: `crates/malibu-exchange-rs`, `packages/ts`, `packages/python`, `packages/go`.

## Rules

- Never print, log or place API keys in process argv. Read `MALIBU_API_KEY` from the environment and use the helper's `curl -K -` stdin pattern for authenticated requests.
- Keep command output bounded when exploring; do not dump huge JSON bodies into the conversation.
- Never hardcode quotas, offer ids or prices; fetch `/v1/exchange/markets`, `/v1/exchange/offers` and `/v1/exchange/promotions`.
