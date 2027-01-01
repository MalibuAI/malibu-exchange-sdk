# Malibu Exchange SDK & Specs

Public OpenAPI specification, Ed25519 receipt verification vectors, SDKs, CLIs, and coding-agent presets for [Malibu Exchange](https://exchange.malibu.tech).

Malibu Exchange is an open compute orderbook for AI inference. It exposes OpenAI-compatible (`/v1/chat/completions`, `/v1/models`) and Anthropic-compatible (`/v1/messages`) endpoints with live named provider pricing, measured latency and uptime, and Ed25519 signed receipts on every request.

## Repository Layout

- `spec/openapi.yaml` — OpenAPI 3.1 contract for `https://exchange.malibu.tech`.
- `spec/receipt-verification.md` — Detached Ed25519 signature and canonical JSON verification rules.
- `spec/pull-manifest.md` — Mode B Pull manifest contract (`provider.json`, `offers.json`, monotonic `(seq_epoch, revision)`, promo zero pricing, and `ce-bid/v1` signing).
- `vectors/receipt-v1.json` — Public golden vectors covering bids (`ce-bid/v1`), receipts (`ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1`), and adjustments (`ce-receipt-adjustment/v1`).
- `vectors/verify_vectors.mjs` — Zero-dependency Node.js reference verifier for the golden vectors.
- `crates/malibu-exchange-rs` — Rust crate: offline Ed25519 receipt & bid verifier (default features, no `reqwest`), optional async HTTP client (`client` feature), and the `malibu-verify-receipt` CLI. See [`crates/malibu-exchange-rs/README.md`](crates/malibu-exchange-rs/README.md).
-- `presets/` — Ready-to-use coding-agent setup guides and config files (Native Code, Claude Code, Codex, OpenCode, Cline, Roo Code, Goose, Aider, Continue, Qwen Code, Cursor, BloodType, Typo). See [`presets/README.md`](presets/README.md).
- `skills/malibu-exchange/` — Installable Agent Skill (`SKILL.md` + zero-dependency helper scripts): public market/offer lookup, free-tier testing (`X-CE-Free-Only: true`), and offline Ed25519 receipt verification. Install with `npx skills add MalibuAI/malibu-exchange-sdk`; it also backs the Claude Code `/malibu` and `/receipt` slash commands in [`presets/claude-code/`](presets/claude-code/README.md). See [`skills/malibu-exchange/SKILL.md`](skills/malibu-exchange/SKILL.md).
- `packages/ts` — TypeScript SDK: offline Ed25519 receipt/bid verifier and typed HTTP client (zero heavy runtime dependencies, Node.js 20+). See [`packages/ts/README.md`](packages/ts/README.md).
- `packages/python` — Python SDK: typed models, offline Ed25519 receipt/bid verifier and stdlib HTTP client (`cryptography` only). See [`packages/python/README.md`](packages/python/README.md).
- `packages/go` — Go module: offline Ed25519 receipt/bid verifier and stdlib `net/http` client (keys, markets, `/v1/chat/completions`, `/v1/messages`). See [`packages/go/README.md`](packages/go/README.md).
- `tools/malibu-probe` — Zero-dependency Node.js 20+ CLI to test any OpenAI- or Anthropic-compatible provider endpoint locally before listing on Malibu Exchange. See [`tools/malibu-probe/README.md`](tools/malibu-probe/README.md).
- `mcp/malibu-exchange-mcp` — Read-only MCP server (stdio) exposing live markets, offers, standing demand, verification receipts, and offline Ed25519 receipt verification to coding agents. See [`mcp/malibu-exchange-mcp/README.md`](mcp/malibu-exchange-mcp/README.md).
- `tools/malibu-bench` — Zero-dependency Node.js 20+ CLI to benchmark live offers side by side: TTFT, decode tok/s, latency, usage, cost, `--max-usd` cap and offline receipt verification (table, Markdown, JSON). See [`tools/malibu-bench/README.md`](tools/malibu-bench/README.md).
- `examples/provider-pull-starter` — Mode B Pull provider starter kit: minimal HTTPS manifest server for signed `ce-bid/v1` offers, auto-pricing loop with cost floors, active hours and daily caps, offline bid verifier, Docker/systemd templates and tests. See [`examples/provider-pull-starter/README.md`](examples/provider-pull-starter/README.md).

## Quickstart

Run the reference vector check locally (requires Node.js 20+):

```bash
node vectors/verify_vectors.mjs
```

Fetch live public verification keys from the exchange:

```bash
curl -sS https://exchange.malibu.tech/v1/exchange/.well-known/keys.json | jq .
```

List active markets and quotes:

```bash
curl -sS https://exchange.malibu.tech/v1/exchange/markets | jq .
```

You can test coding agents against the capped daily free tier on `deepseek-v4.1-flash-1214` by signing in at `https://exchange.malibu.tech` and sending `X-CE-Free-Only: true`.

## Rust SDK

```bash
cd crates/malibu-exchange-rs
cargo test                 # offline verifier, CLI and golden vectors
cargo test --all-features  # adds the optional HTTP client (mock server tests)
```

## TypeScript, Python and Go SDKs

```bash
cd packages/ts && npm ci && npm test
cd packages/python && python -m pip install cryptography && PYTHONPATH=src python -m unittest discover -s tests -v
cd packages/go && go vet ./... && go test ./...
```

## Provider Compatibility Self-Tester (`malibu-probe`)

```bash
MALIBU_PROBE_API_KEY="$PROVIDER_API_KEY" \
node tools/malibu-probe/bin/malibu-probe.mjs \
  --base-url https://api.example-provider.com/v1 \
  --model my-model
```

Add `--check-cache-report` to verify that every response reports in-bounds `cached_tokens` and that fresh `cache_salt` values isolate the prompt cache (guards against vLLM `--enable-prompt-tokens-details` / SGLang `--enable-cache-report` omissions).

## Offer Benchmark (`malibu-bench`)

Benchmark these offers yourself. Start with `--free-only` ($0 offers), then use an explicit `--max-usd`:

```bash
export MALIBU_API_KEY="<exchange-buyer-key>"
node tools/malibu-bench/bin/malibu-bench.mjs --model deepseek-v4.1-flash-1214 --runs 3 --free-only
node tools/malibu-bench/bin/malibu-bench.mjs --model deepseek-v4.1-flash-1214 --runs 3 --max-usd 0.05
```

Runs without a spend flag are capped at `$0.50`; `--no-cap` removes the cap explicitly.

Both `malibu-probe` and `malibu-bench` accept `--describe`, which prints a single JSON document describing supported flags, types, defaults, exit codes and output fields without network access or an API key.

## Agent Skill & Claude Code Slash Commands

Install the `malibu-exchange` Agent Skill (public market/offer lookup, free-tier testing with `X-CE-Free-Only: true`, and offline Ed25519 receipt verification):

```bash
npx skills add MalibuAI/malibu-exchange-sdk --skill malibu-exchange -g
```

Claude Code users can also install the bundled `/malibu` and `/receipt` slash commands; they call a helper script that passes bearer tokens to `curl -K -` through stdin so keys never appear in process argv. See [`presets/claude-code/README.md`](presets/claude-code/README.md) and [`skills/malibu-exchange/SKILL.md`](skills/malibu-exchange/SKILL.md).

## MCP Server for Coding Agents (`malibu-exchange-mcp`)

Zero-key, read-only MCP server: live markets, offers, standing demand, verification receipts and offline receipt verification from Claude Code, Claude Desktop, Cursor, OpenCode, Codex CLI, Cline and Native Code. Copy a config from [`presets/mcp/`](presets/mcp/README.md).

```bash
cd mcp/malibu-exchange-mcp && npm ci && npm run build
claude mcp add malibu-exchange -- node "$(pwd)/bin/malibu-exchange-mcp.mjs"
```

## Offline Receipt Verification in Go

```bash
cd packages/go
go run ./examples/verify -bundle receipt-bundle.json              # fetches public keys, verifies offline
go run ./examples/verify -bundle receipt-bundle.json -keys keys.json  # fully offline
```

## Mode B Pull Provider Starter Kit

```bash
cd examples/provider-pull-starter
node bin/provider-pull-starter.mjs generate-key --out ./.secrets/provider-signing-key.pem --kid myorg-pull-1
node bin/provider-pull-starter.mjs verify-vectors
node --test test/*.test.mjs
```

## Contributing

Check the open [Issues](https://github.com/MalibuAI/malibu-exchange-sdk/issues) for starter tasks and open improvements. Submit a solid PR and get it merged to receive a free `$29` Malibu Unlimited Plan. See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

## License

[MIT](./LICENSE)
