# Mode B Pull provider starter kit

Reference starter kit for independent GPU hosters and inference market makers who want to publish **signed `ce-bid/v1` Pull offers** on [Malibu Exchange](https://exchange.malibu.tech) and automatically stay competitive against live standing buy orders — never quoting below their cost floors.

It contains:

- a **minimal HTTPS manifest server** that serves `GET /offers.json` with the latest signed bids;
- an **auto-pricing loop** that polls `GET /v1/exchange/standing-demand` and `GET /v1/exchange/offers?model=<id>`, computes floor-safe quotes, signs `ce-bid/v1` offers with Ed25519 and atomically rewrites the manifest;
- an **offline bid verifier** (`verify-bid`, `verify-vectors`) implementing strict base64url, canonical JCS, Ed25519 and the `BidV1` / `OffersManifest` shapes from `spec/openapi.yaml` and [`spec/pull-manifest.md`](../../spec/pull-manifest.md);
- this README, a placeholder-only config template (`config.example.json`), and fully offline tests.

Node.js 20.3+ standard library only — zero dependencies.

## Files

```text
config.example.json          Placeholder-only config template (copy to config.json and edit)
bin/provider-pull-starter.mjs  CLI entry point
src/keys.mjs                 Ed25519 key generation / loading
src/jcs.mjs                  Strict base64url + canonical JCS serialization
src/bid.mjs                  ce-bid/v1 validation, signing, offline verification
src/pricing.mjs              Floor-safe quote math + auto-pricing loop + atomic manifest writer
src/backend-health.mjs       Backend preflight and health gate (withdraws and restores offers)
src/refresh.mjs              Rate-limited exchange refresh (pull/refresh)
src/schedule.mjs             Active-hours windows (UTC)
src/daily-cap.mjs            Daily request and token caps (UTC day)
src/atomic-file.mjs          Atomic file replacement
src/drain.mjs                Withdraw all offers on shutdown (empty manifest + optional refresh)
src/manifest-server.mjs      Minimal HTTPS/HTTP manifest server (/offers.json, /healthz)
src/cli.mjs                  generate-key, serve, price, verify-bid, verify-vectors
deploy/                      Dockerfile, Compose files and systemd units (see deploy/README.md)
test/starter.test.mjs        Offline tests (vectors, JCS, signing, pricing, server, CLI)
test/backend-health.test.mjs Offline tests (backend preflight, health gate, refresh limit)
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

`verify-bid` requires the strict `{"seq_epoch": N, "bids": [...]}` manifest object shape (integer `seq_epoch >= 1`, `bids` array, no unknown top-level keys; bare JSON arrays are rejected) and checks strict unpadded base64url, canonical JCS serialization, Ed25519 over `"ce-bid/v1\n" || canonical_jcs_bytes` (with `signing` removed), the embedded `signing` object, and the full `BidV1` shape from `spec/openapi.yaml` (including `publisher_mode: "pull"`, required pricing fields, `valid_for_ms` between 5s and 1h, etc.). While every offer is paused the manifest is empty, and `verify-bid` exits `1` with `manifest contains no offers`. Key validity windows (`not_before_ms`, `not_after_ms`, `revoked_at_ms`, `compromised_at_ms`, `status`) are enforced against `--ref-time-ms` when present.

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

Each iteration (`poll_interval_ms`, default 30s) runs the steps below. An exchange request that takes longer than 10 s fails the iteration: the current manifest stays in place and the next iteration tries again.

With a [daily cap](#daily-caps), the iteration first reads `GET /v1/exchange/stats?window=all` (public).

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

The loop does not need API keys: standing-demand, offers, stats, keys and vectors are public. Only the optional exchange refresh and backend checks below use credentials.

### Withdraw offers while their backend is down

Add a `backend` section to an offer, and `price` publishes that offer only while your inference server passes its checks:

```json
{
  "backend": {
    "engine": "vllm",
    "base_url": "https://backend.example.invalid",
    "api_key_env": "BACKEND_API_KEY",
    "require_cache_report": true
  }
}
```

| Check | Runs | Passes when |
| --- | --- | --- |
| Health | every `poll_interval_ms` | `GET <base_url><health_path>` answers 2xx within 10 s. A redirect fails. |
| Model | every `poll_interval_ms` | `GET <base_url>/v1/models` lists the offer's `served_model`, within 10 s. |
| Cache report (`require_cache_report: true`) | see below | The `cache.report` check of [`malibu-probe`](../../tools/malibu-probe/README.md) passes, with 30 s per completion. |

- **Start**: an offer stays out of the manifest until its first checks pass. Other offers are published at once.
- **Outage**: the first failed check removes the offer from the manifest immediately, even while exchange requests are failing. The other bids stay as signed.
- **Recovery**: the first passed check triggers a pricing iteration, which publishes the offer with a new bid and a higher `revision`. `seq_epoch` does not change.
- A slow or hung backend does not delay the other offers. The exception is `--once`: it waits for all checks, up to about 3 minutes with a hung cache-report check, then publishes the offers that passed.
- `price` prints the reason for each pause: `- myorg:model-a-spot paused: GET /health returned HTTP 503`.
- Offers with the same `backend` section and `served_model` share their checks.

**The cache-report check sends real completions, which a hosted backend may bill.** One check is up to five requests of about 130 prompt tokens and at most 8 output tokens. It runs at start, after an outage and once an hour, but never within 5 minutes of the previous check by the same process. An offer that recovers sooner returns on the previous result. The result of a check that an outage interrupts does not count: the offer stays out until a later check passes. After a failed check, the next one runs 5 minutes later. If a check fails for a published offer, it is repeated once before the offer is withdrawn. Every start of `price`, also with `--once`, runs it again, so avoid a frequent cron job or a fast restart loop.

The checks use `tools/malibu-probe` from this repository. If you copy the starter elsewhere and use `backend`, keep the relative path `../../tools/malibu-probe`.

### Exchange refresh

The exchange polls the manifest about every 30 seconds. To ask for an immediate poll when an offer is withdrawn or restored, and on shutdown, set `exchange.refresh_token_env` to the **name** of an environment variable that holds your provider token. `price` then calls `POST /v1/control/providers/pull/refresh`, at most once per 10 s. Changes inside that window share one call at the end of it. If a call fails, the scheduled poll still picks up the manifest. `price --once` sends no refresh.

### Active hours

`active_hours_utc` publishes offers only during set hours, for example while a GPU is not needed for your own work:

```json
{ "active_hours_utc": ["22:00-06:00", "12:00-13:30"] }
```

- Set it on `provider` for all offers, on an offer, or on both. **An offer's list replaces the provider's list**; the two are not combined.
- Times are `HH:MM` in UTC. The start is included and the end is not. A window whose end is before its start runs past midnight.
- For all day, leave the setting out. To keep one offer up all day under a provider schedule, give that offer `["00:00-24:00"]`.
- Outside its hours an offer is left out of the manifest, and `price` prints `- myorg:model-a-spot paused: outside active_hours_utc (22:00-06:00)`.
- **The change is not instant.** `price` applies it at the first iteration after the boundary, up to one `poll_interval_ms` late, and the exchange sees it at its next poll (30 s ± 20%). Withdrawing an offer needs no exchange request, so an exchange outage does not delay it. Requests that are already running are not interrupted.

### Daily caps

`max_daily_requests` and `max_daily_tokens` withdraw all offers once your provider has sold that much on a UTC day:

```json
{ "max_daily_requests": 5000, "max_daily_tokens": 200000000 }
```

Set one or both on `provider`. The first one reached applies to **all offers of the provider**. Caps per offer are not supported, because the exchange has no per-offer usage that a provider key can read.

- **The caps track public settled provider volume**: your `by_provider` row in `GET /v1/exchange/stats?window=all`. Free requests count; failed requests and jobs on unlisted or privately owned offers do not. Tokens are input, cached input and output together.
- The exchange reports all-time totals, so `price` adds up the increases it sees from the first reading after 00:00 UTC. Sales before that first reading are not counted, also on the day you turn a cap on.
- **Without a `by_provider` row there is no count, so a cap does nothing.** The exchange adds your row with your first request, and leaves out removed and payout-frozen providers.
- The count is kept in `<manifest_path>.daily-usage.json`, so a restart does not reset it. To restart today's count from zero, stop `price` and delete the file.
- **A cap is not exact.** Leave a margin: requests still sell until `price` reads the new total (`poll_interval_ms`, plus up to 30 s of exchange caching) and the exchange polls the manifest, and running requests finish.
- At the cap, each completed iteration prints `- myorg:model-a-spot paused: max_daily_requests reached (5003 of 5000), resumes after 00:00 UTC`.
- If the stats request fails, the iteration fails like for any other exchange request: published bids stay until `valid_for_ms` ends, and withdrawn offers stay withdrawn.

### Graceful shutdown

On `SIGTERM` or `SIGINT`, `price` stops quoting and atomically publishes `{ "seq_epoch": N, "bids": [] }`. Without this, the last signed bids stay valid for up to `valid_for_ms` after the node is gone. It then waits `drain_wait_ms` and exits `0`. A second signal exits `1` immediately.

- **Keep `serve` and the inference backend running until `price` exits.** The exchange has to fetch the empty manifest, and it can still route requests until it does.
- The default wait of 40 s covers one scheduled exchange poll (30 s ± 20%). Give the supervisor longer than that: Docker kills a container after 10 s by default, so set `stop_grace_period: 60s` in Compose or use `docker stop -t 60`.
- With `exchange.refresh_token_env` set, `price` also requests an [exchange refresh](#exchange-refresh). The rate limit and the 10 s timeout of that call can outlast a shorter `drain_wait_ms`.
- `--once` does not drain. On Windows only Ctrl+C triggers the drain, because Windows does not deliver `SIGTERM`.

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
| | `active_hours_utc` (optional) | UTC windows in which offers are published, for example `["22:00-06:00"]`. Default: always. |
| | `max_daily_requests`, `max_daily_tokens` (optional) | [Daily caps](#daily-caps) for the whole provider, `>= 1`. Default: no cap. |
| `exchange` | `base_url` | Exchange API root; replace the placeholder with the real exchange URL. |
| | `refresh_token_env` (optional) | Name of the environment variable holding the provider token for the [exchange refresh](#exchange-refresh). `price` refuses to start if it is named but unset or malformed. |
| `server` | `host`, `port` | Listen address of `serve`. |
| | `tls.cert_path`, `tls.key_path` | PEM certificate + key for HTTPS (required unless `allow_insecure_http: true`). |
| | `allow_insecure_http` | Local testing only; `false` in the template. |
| `pricing_loop` | `poll_interval_ms` | Delay between pricing iterations. |
| | `undercut_bps` | How far below the cheapest competitor price to quote (0–10000 bps); floors still apply. |
| | `valid_for_ms` | Bid validity window (5000–3600000 ms). |
| | `drain_wait_ms` (optional) | Wait after withdrawing offers on shutdown (0–3600000 ms, default 40000). |
| `offers[]` | `offer_id`, `model_id`, `served_model`, `metering_profile_id`, `supply_class`, `region`, `precision`, `data_collection`, `firm_cap_enforced` | Offer metadata copied into the signed bid. `publisher_mode` is always `"pull"`. |
| | `floors` | `min_input`, `min_cache_read`, `min_output` in micro-USD per million tokens — the cost floors. |
| | `fixed_fee_nanos`, `upstream_fee_bps_included` | Pricing fields copied into the bid. |
| | `media_token_cost`, `length_band`, `supported_features`, `reasoning_efforts`, `service_class`, `capacity` | BidV1 capability fields. |
| | `promo` (optional) | `null` (default) or provider promo terms. |
| | `backend` (optional) | Inference server that must be healthy for this offer to be published. Not part of the signed bid. |
| | `backend.engine` | `vllm`, `sglang` or `openai` (any OpenAI-compatible server). |
| | `backend.base_url` | Server root, without `/v1` and without credentials. |
| | `backend.api_key_env` (optional) | Name of the environment variable holding the backend API key, sent as a bearer token. Use `https` unless the backend is on a private network. `price` refuses to start if it is named but unset or malformed. |
| | `backend.health_path` (optional) | Health endpoint. Default `/health` for `vllm` and `sglang`; `openai` has none and relies on the model check. |
| | `backend.require_cache_report` (optional) | Also require the cache-report check (default `false`). |
| | `active_hours_utc` (optional) | Replaces `provider.active_hours_utc` for this offer. Not part of the signed bid. |

Relative paths in `config.json` resolve relative to the config file directory. `price` reads `config.json` only at startup, so restart it after an edit.

## CLI reference

| Command | Description |
| --- | --- |
| `generate-key --out <file> [--kid <kid>] [--force]` | Generate a local Ed25519 signing key, print `kid` + `pubkey_b64`. |
| `price --config <file> [--once]` | Run one pricing iteration (`--once`, prints a summary) or the loop until `SIGTERM`/`SIGINT`. |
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
- graceful shutdown: empty manifest even when stopped mid-request, refresh ordering, rejected refresh, drain wait, closed stdout, second signal (signal tests are skipped on Windows);
- backend health gate: failed preflight, outage and recovery, failing exchange, hung backend, cache-report schedule, leftover manifest, key redaction, prompt stop;
- exchange refresh: rate limit, trailing call, rejected call;
- active hours: window edges, windows across midnight, offer lists replacing the provider list, validation;
- daily caps: withdrawal, UTC reset, restart, cached and missing stats, failing exchange, damaged count file;
- active hours and daily caps together with the backend health gate;
- deploy templates: non-root image, no secrets, cache-report flags;
- `price --once` and `verify-bid` and `verify-vectors` CLI flows and generated-key checks;
- manifest server `503` before first manifest, `200` with fresh valid signed offers, `/healthz`, `404`/`405`, and TLS-required failures;
- `config.example.json` placeholder-only checks.
