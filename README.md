# Malibu Exchange SDK & Specs

Public OpenAPI specification, Ed25519 receipt verification vectors, SDKs, CLIs, and coding-agent presets for [Malibu Exchange](https://exchange.malibu.tech).

Malibu Exchange is an open compute orderbook for AI inference. It exposes OpenAI-compatible (`/v1/chat/completions`, `/v1/models`) and Anthropic-compatible (`/v1/messages`) endpoints with live named provider pricing, measured latency and uptime, and Ed25519 signed receipts on every request.

## Repository Layout

- `spec/openapi.yaml` — OpenAPI 3.1 contract for `https://exchange.malibu.tech`.
- `spec/receipt-verification.md` — Detached Ed25519 signature and canonical JSON verification rules.
- `vectors/receipt-v1.json` — Public golden vectors covering bids (`ce-bid/v1`), receipts (`ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1`), and adjustments (`ce-receipt-adjustment/v1`).
- `vectors/verify_vectors.mjs` — Zero-dependency Node.js reference verifier for the golden vectors.
- `crates/malibu-exchange-rs` — Rust crate: offline Ed25519 receipt & bid verifier (default features, no `reqwest`), optional async HTTP client (`client` feature), and the `malibu-verify-receipt` CLI. See [`crates/malibu-exchange-rs/README.md`](crates/malibu-exchange-rs/README.md).
- `presets/` — Ready-to-use coding-agent setup guides and config files (Native Code, Claude Code, Codex, OpenCode, Cline, Roo Code, Goose, Aider, Continue, Qwen Code, Cursor). See [`presets/README.md`](presets/README.md).
- `packages/ts` — TypeScript SDK: offline Ed25519 receipt/bid verifier and typed HTTP client (zero heavy runtime dependencies, Node.js 20+). See [`packages/ts/README.md`](packages/ts/README.md).
- `packages/python` — Python SDK: typed models, offline Ed25519 receipt/bid verifier and stdlib HTTP client (`cryptography` only). See [`packages/python/README.md`](packages/python/README.md).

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

## TypeScript and Python SDKs

```bash
cd packages/ts && npm ci && npm test
cd packages/python && python -m pip install cryptography && PYTHONPATH=src python -m unittest discover -s tests -v
```

## Contributing

Check the open [Issues](https://github.com/MalibuAI/malibu-exchange-sdk/issues) for starter tasks (Rust SDK and offline receipt verifier, TypeScript/Python SDKs, `malibu-probe` local provider self-tester, and coding-agent presets). Submit a solid PR and get it merged to receive a free `$29` Malibu Unlimited Plan. See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

## License

[MIT](./LICENSE)
