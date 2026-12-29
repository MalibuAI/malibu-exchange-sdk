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
| `--runs <n>` | Requests per offer (default `3`). Prompts cycle through the suite across runs. |
| `--prompt <text>` | Repeatable: customise the prompt suite (default: 3 short prompts). |
| `--max-tokens <n>` | `max_tokens` per request (default `256`). |
| `--max-usd <usd>` | Hard spend cap checked before every request (default `0.50`); see below. |
| `--no-cap` | Run without a spend cap (alias `--no-spend-cap`). Cannot be combined with `--max-usd`. |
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
`output.formats`, `output.fields` for the JSON report and `output.tableColumns`
— and exits `0` without network access or `MALIBU_API_KEY`. Coding agents can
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
   - **Decode tok/s** = output tokens / `(total - TTFT)` seconds.
3. Reads `X-CE-Job-Id` from the response headers, fetches `GET /v1/exchange/receipts/{job_id}`, and verifies the receipt bundle offline (`spec/receipt-verification.md`: strict base64url, canonical JCS, Ed25519 signatures, key windows, `core_sha256` binding, split/display arithmetic, role isolation). The verified receipt's `core.job_id` must match the job id.
4. Uses the verified receipt for output tokens (`visible_output_tokens + reasoning_output_tokens`), prompt tokens, and cost (`buyer_debit_nanos`). If a receipt is missing or invalid the run still reports stream timings and falls back to stream `usage`, marks the receipt `missing`/`invalid`, and the CLI exits with code `1`.

### `--max-usd` hard cap

Before each request the CLI estimates a conservative cost bound from the offer's `input_all_in_micro_usd_per_mtok` / `output_all_in_micro_usd_per_mtok`:

- prompt estimate = `ceil(prompt.length / 3) + 64` tokens;
- output max = `--max-tokens`;
- cost = `ceil(tokens * price / 1000)` nanos per component (`1 micro-USD per 1M tokens = 1/1000 nanos per token`);
- free offers (`0` / `0` pricing) estimate `0`.

If `spent + estimate > cap`, that request is **not sent**. `spent` tracks actual verified receipt `buyer_debit_nanos`; unverified receipts are accounted at their upfront estimate so the cap stays hard. If any selected offer lacks both price fields, the CLI fails closed before sending any request. The benchmark skips blocked offers and continues with cheaper/free ones; a clean cap stop exits `0` and prints the partial report with `Stopped: max-usd cap reached...`.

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
- `1` — runtime error (offers/keys fetch, unknown offer, missing pricing for `--max-usd`) or any failed run / unverified receipt.
- `2` — usage error (invalid/missing arguments, missing `MALIBU_API_KEY`).

## Tests

```bash
cd tools/malibu-bench
node --test test/*.test.mjs
```

Tests run fully offline against a local mock exchange (`test/mock-server.mjs`) with zero live API calls: every report format, offer selection, `X-CE-Pin-Offer` and auth headers, SSE timing metrics, receipt verification against golden vectors (`vectors/receipt-v1.json`), tampered receipts, revoked/expired keys, custom prompts, `--max-usd` refusal and mid-run stubbing, missing API key, `--describe` JSON/flag parity, and a spawned bin integration test. The test key is asserted absent from stdout/stderr.

## Source layout

- `bin/malibu-bench.mjs` — executable entry point.
- `src/cli.mjs` — argument parsing, usage text, exit codes.
- `src/bench.mjs` — offer selection, SSE runs, receipt verification orchestration, `--max-usd` accounting.
- `src/verify.mjs` — self-contained offline Ed25519 receipt verifier (mirrors the SDK verifiers).
- `src/sse.mjs` — incremental SSE parser.
- `src/format.mjs` — table, Markdown and JSON renderers.
- `test/mock-server.mjs`, `test/malibu-bench.test.mjs` — local mock exchange and unit/integration tests.
