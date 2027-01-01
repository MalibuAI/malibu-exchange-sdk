# malibu-bench

Benchmark live [Malibu Exchange](https://exchange.malibu.tech) offers side by side and print a shareable terminal table, Markdown report, or JSON.

- **What it measures:** TTFT (first streamed output token), decode tok/s, total latency, output tokens, cost per run, and whether the detached Ed25519 receipt verifies offline against `GET /v1/exchange/.well-known/keys.json`.
- **Zero dependencies:** Node.js 20+ standard library only (`fetch`, `node:crypto`, `node:util`).
- **Safe by default:** the API key is read only from `MALIBU_API_KEY`, is never printed or written to the report, and a spend cap is always on unless you opt out: `--max-usd` defaults to **`$0.50`** and is enforced before every request.

## Quickstart: benchmark these offers yourself

First run? Start with the free tier, which costs nothing:

```bash
export MALIBU_API_KEY=<your-exchange-buyer-key>

# $0 offers only
node tools/malibu-bench/bin/malibu-bench.mjs \
  --model deepseek-v4.1-flash-1214 --runs 3 --free-only
```

Then compare paid offers under a small explicit cap:

```bash
node tools/malibu-bench/bin/malibu-bench.mjs \
  --model deepseek-v4.1-flash-1214 --runs 3 --max-usd 0.05 --format markdown
```

Without any spend flag the run is capped at `$0.50`. Raise it with
`--max-usd <usd>`; remove it only on purpose with `--no-cap` (alias
`--no-spend-cap`), which prints a warning.

`--base-url` defaults to `https://exchange.malibu.tech`.

### Options

| Option | Description |
| --- | --- |
| `--model <id>` | Model id to benchmark (required). |
| `--offer <id>` | Benchmark only this offer id (pinned per request with `X-CE-Pin-Offer`). |
| `--free-only` | Benchmark only ready offers with `is_free: true`. Combine with `--offer` only for a free offer. |
| `--runs <n>` | Requests per offer, or cold and warm pairs with `--check-cache` (default `3`). Prompts cycle through the suite across runs. |
| `--prompt <text>` | Repeatable: customise the prompt suite (default: 3 short prompts). |
| `--max-tokens <n>` | `max_tokens` per request (default `256`). |
| `--max-usd <usd>` | Hard spend cap checked before every request (default `0.50`); see below. |
| `--no-cap` | Run without a spend cap (alias `--no-spend-cap`). Cannot be combined with `--max-usd`. |
| `--check-cache` | Check prompt caching and its billing; see [below](#prompt-cache-check---check-cache). Cannot be combined with `--prompt`. |
| `--format <fmt>` | `table` (default), `markdown` or `json`. |
| `--timeout-ms <ms>` | Per-request timeout (default `60000`). |
| `--base-url <url>` | Exchange base URL (default `https://exchange.malibu.tech`). |
| `--describe` | Print a machine-readable JSON document (flags, types, required/default values, exit codes and output fields) and exit `0`. Needs no network access and no `MALIBU_API_KEY`. |
| `-h`, `--help` | Show help. |
| `--version` | Print the version. |

### Machine-readable CLI metadata (`--describe`)

`malibu-bench --describe` prints a single JSON document — `name`, `version`,
`description`, `usage`, `exitCodes`, `environment`, `options` (name, flag,
type, required, default and description; aliases and enums included),
`output.formats`, `output.fields` for the JSON report, `output.tableColumns` and
`output.cacheTableColumns` — and exits `0` without network access or `MALIBU_API_KEY`. Coding agents can
inspect it instead of scraping `--help`.

### Offer selection

1. `GET /v1/exchange/offers?model=<id>` fetches the live offers.
2. `--offer <id>` selects exactly that offer (error if missing; error if combined with `--free-only` and the offer is not free).
3. `--free-only` selects ready offers with `is_free: true`.
4. Otherwise all ready offers (`status_badge` not restricted) are benchmarked in API order.

### How a run works

For each run, the CLI:

1. Sends `POST /v1/chat/completions` with `stream: true`, `stream_options.include_usage: true`, and `X-CE-Pin-Offer: <offer_id>`.
2. Streams SSE chunks:
   - **TTFT** = time from request start to the first delta with `content`, `reasoning_content`, or `tool_calls`.
   - **Total** = time from request start to the end of the stream (`[DONE]` or EOF).
   - **Decode tok/s** = `(output tokens - 1) / (last token - first token)` seconds, where the last token is the last content or finish chunk. A run whose answer arrives in a single chunk has no decode rate and is left out of the average. Short answers give noisy rates, so use a longer `--prompt` to compare speed. Reasoning tokens that a provider counts but does not stream inflate the rate.
3. Reads `X-CE-Job-Id` from the response headers, fetches `GET /v1/exchange/receipts/{job_id}`, and verifies the receipt bundle offline (`spec/receipt-verification.md`: strict base64url, canonical JCS, Ed25519 signatures, key windows, `core_sha256` binding, split/display arithmetic, role isolation). The verified receipt's `core.job_id` must match the job id.
4. Uses the verified receipt for output tokens (`visible_output_tokens + reasoning_output_tokens`), prompt tokens, and cost (`buyer_debit_nanos`). If a receipt is missing or invalid the run still reports stream timings and falls back to stream `usage`, marks the receipt `missing`/`invalid`, and the CLI exits with code `1`.

### Prompt-cache check (`--check-cache`)

```bash
node tools/malibu-bench/bin/malibu-bench.mjs \
  --model deepseek-v4.1-flash-1214 --check-cache --runs 1 --max-tokens 16 --max-usd 0.05
```

Each run sends the same built-in prompt of more than 1,024 tokens twice: once cold, then once warm. Both requests carry one fresh random 256-bit `cache_salt`, so earlier runs do not fill the cache as long as the exchange forwards it. The salt and the completions are never printed, and the long prompt is shown as `(built-in cache-check prefix)`. Error messages about these requests are left out because they may quote the request; the report shows only the HTTP status and a plain error code. TTFT, latency and cost in the main table cover both requests.

```text
Prompt cache (cached/prompt tokens)
+---------------------+-------------+-------------+-----------+------------+-------------+
| Offer               | Cold cached | Warm cached | Hit ratio | Input $/1M | Cache check |
+---------------------+-------------+-------------+-----------+------------+-------------+
| acme-gpu:model-spot | 0/2000      | 1920/2000   | 96.0%     | $0.003726  | ok          |
+---------------------+-------------+-------------+-----------+------------+-------------+
```

- **Hit ratio** = `cached_tokens / prompt_tokens` of the warm requests, from the response `usage`. `prompt_tokens` already includes the cached tokens.
- **Input $/1M** = what the warm receipts charged for input and cached input, per 1M prompt tokens. This is the blended input price at the observed hit ratio. Output is left out because caching does not change it.

Each run gets one result. An offer shows its most serious one, in this order:

| Result | Meaning | Exit code |
| --- | --- | --- |
| `billing_mismatch` | The receipt charges something other than the advertised prices, its cached token count differs from the response, it charges more tokens than the response reported, or more visible output than `--max-tokens`. | `1` |
| `request_failed` | The cold or warm request failed. | `1` |
| `receipt_invalid` | A receipt arrived but is not valid JSON or did not verify. | `1` |
| `receipt_missing` | The receipt request failed, or the response had no job id. The run itself lists the receipt as `invalid` or `missing`. | `1` |
| `usage_invalid` | The response reported impossible token counts. | `1` |
| `usage_missing` | The response did not report `prompt_tokens_details.cached_tokens`. | `1` |
| `billing_not_comparable` | The charge cannot be fully compared, and no compared part was wrong: a charge that is waived, capped or not based on reported usage (for example `exchange_counted_fallback` or `buyer_cancel_partial`), a fee or cache write the offer does not advertise, a receipt for another offer, missing token counts, a missing price for something that was charged, or prices that changed during the run. | `1` |
| `warm_not_sent` | The spend cap was reached after the cold request. | `0` |
| `cold_already_cached` | Billing is correct, but the cold request already read from the cache. | `0` |
| `warm_not_cached` | Billing is correct, but the warm request read nothing from the cache. | `0` |
| `ok` | The cache was used and billed as advertised. | `0` |

**How billing is compared.** The check uses the token counts the receipt charged for (`clamped_*`) and compares input, cached input, output and the total (`buyer_debit_nanos`) with `input_all_in_micro_usd_per_mtok`, `cache_read_all_in_micro_usd_per_mtok` and `output_all_in_micro_usd_per_mtok`. The exchange charges from the seller's price before its fee, rounds each part down and rounds the fee up. An offer shows only the price with the fee, as a whole number. The check therefore allows a difference of 1 micro-USD per 1M tokens plus at most 3 nanos of rounding per part. A price of `0` allows no charge at all. When the charge cannot be fully compared, the total is not checked, and a charge that was reduced to the buyer's limit is only checked for being too high. After a mismatch the offer is fetched again; if new prices explain the charge, the result is `billing_not_comparable`.

**Limits.** Some providers count reasoning inside `completion_tokens` and others count it separately. The check accepts both, so it cannot detect a provider that counts the same reasoning twice. Visible output may not exceed `--max-tokens`, but reasoning may.

### `--max-usd` hard cap

Before each request the CLI estimates a conservative cost bound from the offer's `input_all_in_micro_usd_per_mtok` / `output_all_in_micro_usd_per_mtok`:

- prompt estimate = `ceil(prompt.length / 3) + 64` tokens;
- output max = `--max-tokens`;
- cost = `ceil(tokens * price / 1000)` nanos per component (`1 micro-USD per 1M tokens = 1/1000 nanos per token`);
- free offers (`0` / `0` pricing) estimate `0`.

If `spent + estimate > cap`, that request is **not sent**. With `--check-cache`, the cold request is sent only if the estimate for both requests fits, and input is estimated at the cache-read price when that is higher. `spent` tracks actual verified receipt `buyer_debit_nanos`; unverified receipts are accounted at their upfront estimate so the cap stays hard. If any selected offer lacks both price fields, the CLI fails closed before sending any request. The benchmark skips blocked offers and continues with cheaper/free ones; a clean cap stop exits `0` and prints the partial report with `Stopped: max-usd cap reached...`.

### Report formats

ASCII table (default):

```text
Malibu Exchange benchmark - model deepseek-v4.1-flash-1214 - 3 run(s)/offer - https://exchange.malibu.tech
+----------------------+---------+--------------+----------+---------+------------+----------+
| Offer                | TTFT ms | Decode tok/s | Total ms | Out tok | Cost (USD) | Receipts |
+----------------------+---------+--------------+----------+---------+------------+----------+
| acme-gpu:model-spot  | 142.3   | 88.4         | 612.0    | 38      | $0.0002373 | 3/3      |
+----------------------+---------+--------------+----------+---------+------------+----------+

Total cost: $0.0007119 | receipts verified: 3/3
```

- `--format markdown`: shareable Markdown header, metadata bullets and table.
- `--format json`: full JSON report including per-offer averages and per-run entries (`ttftMs`, `totalMs`, `decodeTps`, `promptTokens`, `completionTokens`, `costUsd`, `costNanos`, `receipt`, `receiptError`, `finishReason`, `error`).

### Exit codes

- `0` — completed (including a clean `--max-usd` stop); also `--help`, `--version` and `--describe`.
- `1` — runtime error (offers/keys fetch, unknown offer, missing pricing for `--max-usd`) or any failed run / unverified receipt / failed cache check.
- `2` — usage error (invalid/missing arguments, missing `MALIBU_API_KEY`).

## Tests

```bash
cd tools/malibu-bench
node --test test/*.test.mjs
```

Tests run fully offline against a local mock exchange (`test/mock-server.mjs`) with zero live API calls: every report format, offer selection, `X-CE-Pin-Offer` and auth headers, SSE timing metrics, receipt verification against golden vectors (`vectors/receipt-v1.json`), tampered receipts, revoked/expired keys, custom prompts, `--max-usd` refusal and mid-run stubbing, missing API key, `--describe` JSON/flag parity, every `--check-cache` result, and a spawned bin integration test. The test key is asserted absent from stdout/stderr.

## Source layout

- `bin/malibu-bench.mjs` — executable entry point.
- `src/cli.mjs` — argument parsing, usage text, exit codes.
- `src/bench.mjs` — offer selection, SSE runs, receipt verification orchestration, `--max-usd` accounting.
- `src/cache.mjs` — `--check-cache` prompt, billing comparison and results.
- `src/verify.mjs` — self-contained offline Ed25519 receipt verifier (mirrors the SDK verifiers).
- `src/sse.mjs` — incremental SSE parser.
- `src/format.mjs` — table, Markdown and JSON renderers.
- `test/mock-server.mjs`, `test/malibu-bench.test.mjs`, `test/check-cache.test.mjs` — local mock exchange and unit/integration tests.
