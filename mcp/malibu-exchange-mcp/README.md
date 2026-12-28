# malibu-exchange-mcp

Lightweight, **read-only** [Model Context Protocol](https://modelcontextprotocol.io) server for [Malibu Exchange](https://exchange.malibu.tech). Coding agents (Claude Code, Native Code, Cursor, OpenCode, Claude Desktop…) can inspect live supply, standing demand, verification receipts, and verify Ed25519 receipt bundles offline directly from chat.

- **No API keys, wallet keys, or private data.** Only public `GET` endpoints are called; no `Authorization` header is ever sent.
- **Zero runtime dependencies.** Node.js 20+ standard library only; the stdin/stdout transport speaks newline-delimited JSON-RPC 2.0 (MCP stdio).
- **Offline verification.** `verify_receipt` reuses the TypeScript SDK verifier (`packages/ts/src`, compiled together with the server) and implements `spec/receipt-verification.md`.

## Tools

| Tool | Arguments | Upstream call | Returns |
| --- | --- | --- | --- |
| `list_markets` | — | `GET /v1/exchange/markets` | Active models, offer counts, free availability, best all-in price. |
| `list_offers` | `model` (string, required) | `GET /v1/exchange/offers?model=<model>` | Named live offers: provider quotes, measured TTFT/tps, uptime, caps, capabilities. |
| `get_standing_demand` | — | `GET /v1/exchange/standing-demand` | Active daily buy-order targets and ceilings. |
| `get_verification` | `offer_id` (string, required) | `GET /v1/exchange/offers/{offer_id}/verification` | Sanitized L1/L2/L3/L4/cache-maturity verification receipt summary. |
| `verify_receipt` | `bundle_json` (string or object, required), `keys_json` (optional), `ref_time_ms` (optional integer) | `GET /v1/exchange/.well-known/keys.json` when `keys_json` is omitted | Verifies a `ce-receipt-{core,buyer,provider}/v1` bundle offline: strict base64url, canonical JCS, Ed25519 signatures, key validity windows, `core_sha256` binding, split/display arithmetic, role isolation. |

All tool results are returned as pretty-printed JSON text. Tool failures come back as MCP tool errors (`isError: true`); `verify_receipt` failures include `{"valid": false, "code": "...", "error": "..."}`.

## Build

Requires Node.js 20+ (developed and tested on Node 22/24).

```bash
cd mcp/malibu-exchange-mcp
npm install
npm run build     # compiles the server + packages/ts verifier into dist/
npm test          # mock HTTP server + golden vector tests (no network)
```

The server entry point is `bin/malibu-exchange-mcp.mjs`; run it with `node` after building. Set `MALIBU_EXCHANGE_BASE_URL` to point at another deployment (defaults to `https://exchange.malibu.tech`).

## Setup

Replace `/absolute/path/to` with the absolute path to this checkout.

### Claude Code

```bash
claude mcp add malibu-exchange -- node /absolute/path/to/mcp/malibu-exchange-mcp/bin/malibu-exchange-mcp.mjs
```

Or add it to a project `.mcp.json`:

```json
{
  "mcpServers": {
    "malibu-exchange": {
      "command": "node",
      "args": ["/absolute/path/to/mcp/malibu-exchange-mcp/bin/malibu-exchange-mcp.mjs"]
    }
  }
}
```

### Native Code

**Settings → MCP → Add server** (stdio transport):

| Field | Value |
| --- | --- |
| Name | `malibu-exchange` |
| Transport | `stdio` |
| Command | `node` |
| Arguments | `/absolute/path/to/mcp/malibu-exchange-mcp/bin/malibu-exchange-mcp.mjs` |
| Environment | `{}` (optional `MALIBU_EXCHANGE_BASE_URL` for another deployment) |

Or, from a Native Code Bot/Operator turn, `native-code.exe app mcp.add --input mcp.json` with:

```json
{
  "name": "malibu-exchange",
  "server": {
    "name": "malibu-exchange",
    "description": "Malibu Exchange live markets, offers, standing demand, verification receipts, and offline receipt verification",
    "transport": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/mcp/malibu-exchange-mcp/bin/malibu-exchange-mcp.mjs"]
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json` or `<project>/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "malibu-exchange": {
      "command": "node",
      "args": ["/absolute/path/to/mcp/malibu-exchange-mcp/bin/malibu-exchange-mcp.mjs"]
    }
  }
}
```

### Other MCP clients

Claude Desktop, OpenCode, Cline and others accept the same `mcpServers` shape (Claude Desktop: `claude_desktop_config.json`). Use the same `command` and `args`.

## Example prompts

- "List the active Malibu Exchange models and their best all-in prices."
- "Compare live offers for `deepseek-v4.1-flash-1214` (TTFT, tps, uptime, free quota)."
- "What standing demand targets are active right now?"
- "Show the verification verdict for offer `acme-gpu:example-model-v1-free`."
- "Verify this receipt bundle offline and tell me the total buyer debit."

## Verification details

`verify_receipt` accepts either a single bundle object/string with `core_env`, `buyer_env`, and `provider_env` (the shape stored per settled request and in `vectors/receipt-v1.json#receipts[]`). Pass `keys_json` (a `{"keys": [...]}` document or bare key-entry array) to verify completely offline; omit it to fetch the live key ring from `/v1/exchange/.well-known/keys.json`. `ref_time_ms` overrides the reference clock used for `not_before_ms` / `not_after_ms` / `revoked_at_ms` / `compromised_at_ms` checks (defaults to now).

## Development notes

- `src/http.ts` — minimal unauthenticated GET JSON helper (no auth headers).
- `src/tools.ts` — the five tool implementations and JSON Schemas.
- `src/server.ts` — MCP JSON-RPC 2.0 dispatcher (`initialize`, `ping`, `tools/list`, `tools/call`).
- `src/main.ts` — stdio transport (newline-delimited JSON-RPC on stdin/stdout).
- `test/server.test.mjs` — unit tests against a local mock HTTP server, golden receipt vectors (`vectors/receipt-v1.json`), negative tamper/revocation/JCS cases, and a spawned stdio integration test.
- `tsconfig.json` includes `packages/ts/src` so `npm run build` bundles the shared Ed25519 verifier into `dist/packages/ts/src`; no runtime dependency on npm is needed.
