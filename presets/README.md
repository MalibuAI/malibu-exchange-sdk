# Coding-agent presets for Malibu Exchange

Copy-pasteable configuration for pointing coding agents at
[Malibu Exchange](https://exchange.malibu.tech).

- [Exchange basics](#exchange-basics) — endpoints, auth, headers, free tier, pinning an offer
- [Compatibility matrix](#compatibility-matrix) — which clients can send `X-CE-*` headers
- [Presets](#presets) — one folder per client
- [MCP presets](mcp/README.md) — zero-key `malibu-exchange-mcp` configs for Claude Code, Claude Desktop, Cursor, OpenCode, Codex CLI, Cline and Native Code

Every snippet follows the client's official documentation and the
`spec/openapi.yaml` contract in this repository. No real API keys are
included: replace `<YOUR_MALIBU_API_KEY>` (or use the environment variable the
preset names).

## Exchange basics

| Thing | Value |
| --- | --- |
| OpenAI-compatible base URL | `https://exchange.malibu.tech/v1` (`POST /v1/chat/completions`, `GET /v1/models`) |
| Anthropic-compatible base URL | `https://exchange.malibu.tech` (`POST /v1/messages`, `POST /v1/messages/count_tokens`) |
| Auth | `Authorization: Bearer <key>` (`x-api-key: <key>` is also accepted on `/v1/messages`) |
| API keys | Sign in at <https://exchange.malibu.tech> to create a buyer API key |
| Live models | `curl -sS https://exchange.malibu.tech/v1/models` |
| Live offers | `curl -sS https://exchange.malibu.tech/v1/exchange/offers` |
| Live promotions (free quota) | `curl -sS https://exchange.malibu.tech/v1/exchange/promotions` |

`/v1/models` and `/v1/exchange/markets` are public; inference endpoints require
a key (401 without one while x402 is off). The exchange does **not** serve the
OpenAI Responses API (`/v1/responses`); it serves OpenAI **Chat Completions**
and Anthropic **Messages**.

### Free daily tier

The capped daily free tier uses model `deepseek-v4.1-flash-1214` and must be
selected with the header:

```
X-CE-Free-Only: true
```

- Only `$0` promo offers can serve the request. Any value other than `true` or
  `false` is refused with `400`.
- Equivalent body field: `"exchange": {"session": {"free_only": true}}`
  (OpenAI `/v1/chat/completions` and Anthropic `/v1/messages`).
- Exhausted quota or rate limiting returns `429`.
- Quota is dynamic; do not hardcode remaining requests. Read the current promo
  and remaining counts from `GET /v1/exchange/promotions`, and `has_free` from
  `GET /v1/exchange/markets`.
- Currently `deepseek-v4.1-flash-1214` is the only model with `has_free: true`
  in `/v1/exchange/markets`; check that endpoint for the live picture.

### Pinning a paid offer

To pin a specific provider offer on paid models, read the offer id from
`/v1/exchange/offers` (field `offer_id`) and send:

```
X-CE-Pin-Offer: <offer_id>
```

Example live id: `malibu-fleet:deepseek-v4-pro-0813-spot` (offers change; always
fetch the current list). Do not combine `X-CE-Pin-Offer` with
`X-CE-Free-Only: true` — a paid pinned offer cannot be served by free-only
requests. A pinned offer that does not exist returns `404` on `/v1/messages`
(or no eligible offer, `503`).

### Other request and response headers

| Header | Effect |
| --- | --- |
| `X-CE-Pin-Offer: <offer_id>` | Route to this provider offer |
| `X-CE-Free-Only: true` \| `false` | Only `$0` promo offers (free tier) |
| `X-CE-Tag: <value>` | Up to 64 characters, carried on the receipt |
| `X-CE-Explain: true` | Exchange explanation on receipts/markets |
| `Idempotency-Key: <key>` | Idempotent retries (`409` on conflict/replay) |
| `X-PAYMENT: <x402>` | Stateless x402 payment |

Successful inference responses include `X-CE-Job-Id`,
`X-CE-Buyer-Limit-Nanos`, `X-CE-Effective-Max-Tokens`,
`X-CE-Remaining-Balance-Nanos` and `X-CE-Ignored-Fields`.

### Client quirks (headers vs body fields)

- **Headers are the portable switch.** Most clients only let you add headers,
  not arbitrary JSON body fields. `X-CE-Free-Only` and `X-CE-Pin-Offer` are
  headers; the body equivalent exists only under the top-level `exchange`
  object (`"exchange": {"session": {"free_only": true}}`), never as top-level
  `free_only` or `pin_offer` fields.
- **Unknown top-level body fields are dropped.** The exchange forwards only
  fields it knows; everything else is named in `X-CE-Ignored-Fields`. A
  `free_only: true` placed at the top level of the JSON body is a no-op.
- **Base URL shape depends on the protocol.** OpenAI-compatible clients take
  `https://exchange.malibu.tech/v1` (they append `/chat/completions`);
  Anthropic-compatible clients such as Claude Code take
  `https://exchange.malibu.tech` without `/v1` (they append `/v1/messages`).
  Pointing an OpenAI client at `.../v1/chat/completions` as its base URL
  usually doubles the path.
- **Responses API is not supported.** Clients that only speak `/v1/responses`
  (Codex CLI) need a local bridge; see [codex/](codex/README.md).
- **Streaming** works on both inference endpoints (`"stream": true`, SSE with
  `data: ...` lines).

## Compatibility matrix

| Client | Protocol used | `X-CE-*` headers? | Preset |
| --- | --- | --- | --- |
| Native Code (custom engine) | OpenAI Chat Completions | No field in `engines.json` (chat-only engine) | [native-code/](native-code/README.md) |
| Native Code (`omp` provider) | OpenAI Chat Completions (`omp` also supports Anthropic Messages) | Yes — `headers` in `~/.omp/agent/models.yml` | [native-code/](native-code/README.md) |
| Native Code (Claude Code / OpenCode provider) | Underlying CLI config | Yes, via the CLI config | [claude-code/](claude-code/README.md), [opencode/](opencode/README.md) |
| Claude Code | Anthropic Messages | Yes — `ANTHROPIC_CUSTOM_HEADERS` (v2.1.227+) | [claude-code/](claude-code/README.md) |
| Codex CLI | Responses API via local bridge | At the bridge (`litellm_params.extra_headers`) | [codex/](codex/README.md) |
| OpenCode | OpenAI Chat Completions | Yes — provider `headers` | [opencode/](opencode/README.md) |
| Cline | OpenAI Chat Completions | No documented UI field (CLI / enterprise remote config only) | [cline/](cline/README.md) |
| Roo Code | OpenAI Chat Completions | Yes — custom headers (`openAiHeaders`) | [roo-code/](roo-code/README.md) |
| Goose | OpenAI Chat Completions | Yes — `OPENAI_CUSTOM_HEADERS` or provider file `headers` | [goose/](goose/README.md) |
| Aider | OpenAI Chat Completions | No header option documented | [aider/](aider/README.md) |
| Continue | OpenAI Chat Completions | Yes — `requestOptions.headers` | [continue/](continue/README.md) |
| Qwen Code | OpenAI Chat Completions | Yes — `generationConfig.customHeaders` | [qwen-code/](qwen-code/README.md) |
| Cursor | OpenAI Chat Completions | No | [cursor/](cursor/README.md) |
| BloodType | OpenAI Chat Completions | Yes — `headers` in `models.json` (the `/provider custom` wizard sends none) | [bloodtype/](bloodtype/README.md) |
| Typo | OpenAI Chat Completions | Yes — `headers` in `models.json` (the `/provider custom` wizard sends none) | [typo/](typo/README.md) |

Clients without custom-header support can still talk to
`deepseek-v4.1-flash-1214`; the exchange ranks the cheapest offer first, so a
`$0` promo offer is typically used while available, but free-only cannot be
forced from those clients.

## Presets

- [mcp/](mcp/README.md) — **no API key needed**: add the read-only `malibu-exchange-mcp` server (live markets, offers, verification receipts, offline receipt verification) to any MCP client
- [native-code/](native-code/README.md) — Native Code via `omp` (`models.yml`, recommended), Claude Code/OpenCode CLI, or custom engine (`engines.json`)
- [claude-code/](claude-code/README.md) — Claude Code (`settings.json`, plus `/malibu` and `/receipt` slash commands)
- [codex/](codex/README.md) — Codex CLI via a local LiteLLM Responses→Chat bridge
- [opencode/](opencode/README.md) — OpenCode (`opencode.json`)
- [cline/](cline/README.md) — Cline extension settings
- [roo-code/](roo-code/README.md) — Roo Code extension settings
- [goose/](goose/README.md) — Goose env vars or custom provider JSON
- [aider/](aider/README.md) — Aider `.aider.conf.yml` and environment
- [continue/](continue/README.md) — Continue `config.yaml`
- [qwen-code/](qwen-code/README.md) — Qwen Code `settings.json` / env vars
- [cursor/](cursor/README.md) — Cursor Override OpenAI Base URL
- [bloodtype/](bloodtype/README.md) — BloodType via `/provider custom` (+ optional `models.json` headers)
- [typo/](typo/README.md) — Typo via `/provider custom` (+ optional `models.json` headers)
- [skills/malibu-exchange/](../skills/malibu-exchange/SKILL.md) — **installable Agent Skill** for `skills.sh` / coding agents (public market/offer lookup, free-tier testing with `X-CE-Free-Only: true`, offline Ed25519 receipt verification); also backs the Claude Code `/malibu` and `/receipt` slash commands in [claude-code/](claude-code/README.md#slash-commands-malibu-and-receipt)
