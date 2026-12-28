# Mode B Pull provider starter kit

Reference starter kit for independent GPU hosters and inference market makers who want to publish **signed `ce-bid/v1` Pull offers** on [Malibu Exchange](https://exchange.malibu.tech) and automatically stay competitive against live standing buy orders — never quoting below their cost floors.

It contains:

- a **minimal HTTPS manifest server** that serves `GET /offers.json` with the latest signed bids;
- an **auto-pricing loop** that polls `GET /v1/exchange/standing-demand` and `GET /v1/exchange/offers?model=<id>`, computes floor-safe quotes, signs `ce-bid/v1` offers with Ed25519 and atomically rewrites the manifest;
- an **offline bid verifier** (`verify-bid`, `verify-vectors`) implementing strict base64url, canonical JCS, Ed25519 and the `BidV1` / `OffersManifest` shapes from `spec/openapi.yaml` and [`spec/pull-manifest.md`](../../spec/pull-manifest.md);
- this README, a placeholder-only config template (`config.example.json`), and fully offline tests.

Node.js 20+ standard library only — zero dependencies.

## Files

```text
config.example.json          Placeholder-only config template (copy to config.json and edit)
bin/provider-pull-starter.mjs  CLI entry point
src/keys.mjs                 Ed25519 key generation / loading
src/jcs.mjs                  Strict base64url + canonical JCS serialization
src/bid.mjs                  ce-bid/v1 validation, signing, offline verification
src/pricing.mjs              Floor-safe quote math + auto-pricing loop + atomic manifest writer
src/manifest-server.mjs      Minimal HTTPS/HTTP manifest server (/offers.json, /healthz)
src/cli.mjs                  generate-key, serve, price, verify-bid, verify-vectors
test/starter.test.mjs        Offline tests (vectors, JCS, signing, pricing, server, CLI)
```

Secrets and runtime output are git-ignored (`.secrets/`, `data/`, `*.pem`, `*.key`).

## Quickstart

### 1. Generate a dedicated Ed25519 signing key locally (never commit it)

```bash
cd examples/provider-pull-starter
node bin/provider-pull-starter.mjs generate-key \
  --out ./.secrets/provider-signing-key.pem \
  --kid myorg-pull-1
```

Output:

```text
Generated Ed25519 signing key: /abs/path/.secrets/provider-signing-key.pem
kid: myorg-pull-1
pubkey_b64: <32-byte raw public key, unpadded base64url>
Keep the private key local (mode 0600); .secrets/ is git-ignored.
```

The command writes a PKCS#8 PEM private key locally (mode `0600`, refuses to overwrite an existing file unless `--force`) and only prints the **public** key. Keep the private key on the host that runs the pricing loop; never commit it or send it to anyone.

### 2. Register the provider and the signing public key

1. **Register the provider** (per `spec/openapi.yaml`, `POST /v1/control/providers/register`): send `{ "slug", "display_name", "payout_chain", "payout_address", "settlement_mode" }` using the wallet sign-in challenge described by the spec. The signed-in provider console exposes `signing_keys` in `GET /v1/control/providers/me`.
2. **Register the bid signing public key** — `kid` and `pubkey_b64` printed by `generate-key` — in the provider console / with Exchange onboarding before pulling offers. The spec does not define a separate key-upload endpoint; verify in `GET /v1/control/providers/me` that `signing_keys` lists your `kid` with the same `pubkey_b64`.
3. **Configure the pull manifest URL** of your deployment (HTTPS, for example `https://provider.example.com/offers.json`) during pull onboarding. Exchange polls this URL and can be refreshed on demand with `POST /v1/control/providers/pull/refresh` (provider Bearer auth, rate-limited to 1 per 10 seconds; returns `{ refreshed, offer_count }`).

Only the public key leaves your host. Anyone can verify your bids offline.

### 3. Configure and run

```bash
cp config.example.json config.json
# edit config.json: replace every <placeholder> and point TLS/keys/manifest paths where you want
node bin/provider-pull-starter.mjs price --config ./config.json --once   # one signed manifest
node bin/provider-pull-starter.mjs price --config ./config.json          # auto-pricing loop
node bin/provider-pull-starter.mjs serve --config ./config.json          # HTTPS manifest server
```

Run `price` (systemd service, container, etc.) and `serve` on the same HTTPS host, or mount `data/offers.json` into whatever web server you already run — `serve` is only the minimal reference. Publishing is self-checking: every generated bid is verified before the manifest is atomically replaced, and `serve` re-reads the file on every `GET /offers.json`.

### 4. Verify signatures against `vectors/receipt-v1.json` and your manifest

```bash
# Golden vector parity: verifies bid_spot, bid_promo and bid_hosted from vectors/receipt-v1.json
node bin/provider-pull-starter.mjs verify-vectors

# Verify your own manifest offline with the registered public key
node bin/provider-pull-starter.mjs verify-bid \
  --manifest ./data/offers.json \
  --pubkey <pubkey_b64> \
  --kid myorg-pull-1 \
  --ref-time-ms 1730000000000
```

`verify-bid` requires the strict `{"seq_epoch": N, "bids": [...]}` manifest object shape (integer `seq_epoch >= 1`, `bids` array, no unknown top-level keys; bare JSON arrays are rejected) and checks strict unpadded base64url, canonical JCS serialization, Ed25519 over `"ce-bid/v1\n" || canonical_jcs_bytes` (with `signing` removed), the embedded `signing` object, and the full `BidV1` shape from `spec/openapi.yaml` (including `publisher_mode: "pull"`, required pricing fields, `valid_for_ms` between 5s and 1h, etc.). Key validity windows (`not_before_ms`, `not_after_ms`, `revoked_at_ms`, `compromised_at_ms`, `status`) are enforced against `--ref-time-ms` when present.

See [`spec/pull-manifest.md`](../../spec/pull-manifest.md) for the full `provider.json` and `offers.json` contract, monotonic `(seq_epoch, revision)` rules, and `supply_class: "promo"` zero-pricing requirements.

## Manifest served by `serve`

`GET /offers.json` returns `200 application/json` with `Cache-Control: no-store`:

```json
{
  "seq_epoch": 1,
  "bids": [
    {
      "schema": "ce-bid/v1",
      "provider_id": "...",
      "offer_id": "myorg:model-a-spot",
      "publisher_mode": "pull",
      "...": "all BidV1 fields ...",
      "signing": { "kid": "myorg-pull-1", "sig_b64": "<unpadded base64url Ed25519>" }
    }
  ]
}
```

- `GET /healthz` → `{ "ok": true }`.
- If the manifest file does not exist yet → `503 { "error": "manifest_not_ready" }`; invalid JSON → `500 { "error": "manifest_invalid_json" }`.
- Non-GET on `/offers.json` → `405`; unknown path → `404`.
- **HTTPS is required** when `server.tls.cert_path` / `server.tls.key_path` are configured (the server uses Node `https.createServer`). Starting without TLS is refused unless `server.allow_insecure_http: true`, which is meant for local testing only.

## Auto-pricing loop

Each iteration (`poll_interval_ms`, default 30s):

1. `GET /v1/exchange/standing-demand` (public). Active targets for each configured `model_id` give a demand ceiling: the highest `max_blended_micro_usd_per_mtok` among active targets for that model (`active: false` disables ceilings).
2. `GET /v1/exchange/offers?model=<model_id>` (public). Offers belonging to your own provider (`provider_slug == provider.slug` or any configured `offer_id`) are ignored; the remaining offers are competitors.
3. For each configured offer, compute quotes per component (`input`, `cache_read`, `output`):

   ```text
   candidate = undercut(cheapest competitor price, undercut_bps)   if a competitor exposes it
               else cost floor
   if demand ceiling exists: candidate = min(candidate, ceiling)
   quote = max(cost floor, candidate)
   ```

   where `undercut(price, bps) = floor(price * (10000 - bps) / 10000)` in exact integer math.
   `cache_write_short` and `cache_write_long` mirror the `input` quote.

4. **Promo offers are always zero-priced.** When `supply_class` is `"promo"`, all input, cache, output rates, `fixed_fee_nanos`, and `upstream_fee_bps_included` are forced to `0` regardless of configured floors, fees, competitors, or demand ceilings.
5. **Cost floors are inviolable** for non-promo offers (`spot`, `fallback`): `input >= floors.min_input`, `cache_read >= floors.min_cache_read`, `output >= floors.min_output`. If the floor makes it impossible to meet a demand ceiling, the quote stays at the floor and a `note` is emitted (`cost floor prevents meeting demand ceiling ...`).
6. The quote is signed as a `ce-bid/v1` with `publisher_mode: "pull"`, a per-process random `session_nonce`, `seq_epoch` from config, a per-offer `revision` taken from the clock in microseconds (so it keeps increasing across restarts; the exchange rejects a lower revision for the same `seq_epoch`; keep the host clock NTP-synced and no more than 60 s ahead), `issued_at_ms = now`, `valid_for_ms` from config (5s–3600s) and the configured offer metadata.
7. Every signed bid is self-verified, then `{ "seq_epoch": <provider.seq_epoch>, "bids": [...] }` is written atomically (temp file + rename) to `provider.manifest_path`.

The loop does not need API keys: standing-demand, offers, keys and vectors are public.

## Configuration reference (`config.example.json`)

The template contains **placeholder values only** — no real keys, no real endpoints:

| Section | Field | Meaning |
| --- | --- | --- |
| `provider` | `provider_id` | UUID returned by provider registration. |
| | `slug` | Your provider slug (matches `provider_slug` on public offers). |
| | `kid` | Key id you registered for `pubkey_b64`. |
| | `signing_key_path` | Path to the Ed25519 PEM private key (relative to `config.json` or absolute). |
| | `manifest_path` | Where the pricing loop writes `offers.json` (relative to `config.json` or absolute). |
| | `seq_epoch` | Session epoch, `>= 1` (default `1`). Raise it by exactly 1 when you need to reset revisions. |
| `exchange` | `base_url` | Exchange API root; replace the placeholder with the real exchange URL. |
| `server` | `host`, `port` | Listen address of `serve`. |
| | `tls.cert_path`, `tls.key_path` | PEM certificate + key for HTTPS (required unless `allow_insecure_http: true`). |
| | `allow_insecure_http` | Local testing only; `false` in the template. |
| `pricing_loop` | `poll_interval_ms` | Delay between pricing iterations. |
| | `undercut_bps` | How far below the cheapest competitor price to quote (0–10000 bps); floors still apply. |
| | `valid_for_ms` | Bid validity window (5000–3600000 ms). |
| `offers[]` | `offer_id`, `model_id`, `served_model`, `metering_profile_id`, `supply_class`, `region`, `precision`, `data_collection`, `firm_cap_enforced` | Offer metadata copied into the signed bid. `publisher_mode` is always `"pull"`. |
| | `floors` | `min_input`, `min_cache_read`, `min_output` in micro-USD per million tokens — the cost floors. |
| | `fixed_fee_nanos`, `upstream_fee_bps_included` | Pricing fields copied into the bid. |
| | `media_token_cost`, `length_band`, `supported_features`, `reasoning_efforts`, `service_class`, `capacity` | BidV1 capability fields. |
| | `promo` (optional) | `null` (default) or provider promo terms. |

Relative paths in `config.json` resolve relative to the config file directory.

## CLI reference

| Command | Description |
| --- | --- |
| `generate-key --out <file> [--kid <kid>] [--force]` | Generate a local Ed25519 signing key, print `kid` + `pubkey_b64`. |
| `price --config <file> [--once]` | Run one pricing iteration (`--once`, prints a summary) or the loop forever. |
| `serve --config <file>` | Start the manifest server (`/offers.json`, `/healthz`). |
| `verify-bid --manifest <file> --pubkey <b64> [--kid <kid>] [--ref-time-ms <ms>]` | Verify all signed bids in a manifest offline. |
| `verify-vectors [--vectors <path>]` | Verify `vectors/receipt-v1.json` bids (`bid_spot`, `bid_promo`, `bid_hosted`) with the starter verifier. |
| `--help`, `--version` | Usage / version. |

Exit codes: `0` ok, `1` runtime or verification error, `2` usage error.

## Security notes

- Use a **dedicated** Ed25519 key for bid signing; never reuse wallet keys or the exchange API credentials.
- The private key PEM lives on your host only (`.secrets/`, mode `0600`, git-ignored). Only `kid` + `pubkey_b64` are shared.
- TLS cert/key files are referenced by path only and are git-ignored (`*.pem`, `*.key`).
- `config.example.json` deliberately uses `https://exchange.example.invalid` and `<...>` placeholders; replace them locally, never commit real endpoints or secrets.
- Keep `valid_for_ms` short enough that stale manifests are ignored, and make sure `price` runs at least as often as `valid_for_ms`.

## Tests

```bash
cd examples/provider-pull-starter
node --test test/*.test.mjs
```

All tests are offline (local mock exchange, zero live API calls):

- canonical JCS UTF-16 key ordering + unsafe number rejection, strict base64url rejection cases;
- offline verification of every golden `ce-bid/v1` vector in `vectors/receipt-v1.json` and tampering/expiry/purpose/schema failures;
- `signBid` round-trip, `BidV1` schema validation, key file overwrite protection;
- `computeQuote` floor invariants (competitor undercut, demand ceiling cap, impossible ceiling stays at floors, free competitor never drives below floors);
- `priceOnce` signed manifest output, own-offer exclusion, atomic updates, revision/session-nonce continuity, floor clamping when the market drops below floors;
- `price --once` and `verify-bid` and `verify-vectors` CLI flows and generated-key checks;
- manifest server `503` before first manifest, `200` with fresh valid signed offers, `/healthz`, `404`/`405`, and TLS-required failures;
- `config.example.json` placeholder-only checks.
