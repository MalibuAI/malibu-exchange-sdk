# Native Code

[Native Code](https://github.com/eSagraAI/native-code) is a native ADE that
reuses the agent CLIs you already have installed (Claude Code, Codex, OpenCode,
…) and can also run **custom engines** from `<data>/engines.json`.

There are two ways to point Native Code at Malibu Exchange.

## Option A — custom OpenAI-compatible engine (chat only)

Native Code's custom `openai` engine talks to `POST /v1/chat/completions` with
`stream: true` and reads the model list from `GET /v1/models`.

1. Save your Malibu key in Native Code's **Vault** (for example as
   `malibu-exchange`). Literal keys are rejected in `engines.json`; `api_key`
   must be a `vault:<entry>` reference.
2. Open **Settings → Providers → Custom engines → Add engine** (or edit
   `<data>/engines.json`, the same directory as `native-code.db`; on Windows
   release builds that is `%APPDATA%\ai.esagra.nativecode`, and
   `$NATIVE_CODE_DATA_DIR` overrides it).
3. Use the example [`engines.json`](engines.json):

```json
{
  "version": 1,
  "engines": [
    {
      "id": "malibu-exchange",
      "name": "Malibu Exchange",
      "type": "openai",
      "base_url": "https://exchange.malibu.tech/v1",
      "model": "deepseek-v4.1-flash-1214",
      "api_key": "vault:malibu-exchange"
    }
  ]
}
```

4. In the provider list, pick the `custom:malibu-exchange` harness and the
   `deepseek-v4.1-flash-1214` model. `Test connection` probes `GET /v1/models`.

### Limitations of the custom engine transport

Per Native Code's `docs/PROVIDERS.md`:

- The OpenAI-compatible transport is **chat only**: no tools, MCP, permissions
  or file editing. If the server requests `tool_calls`, the turn fails with an
  explicit error.
- `engines.json` has **no field for custom request headers**, so you cannot
  send `X-CE-Free-Only: true` or `X-CE-Pin-Offer` from this transport.
  `deepseek-v4.1-flash-1214` has `$0` promo offers and the exchange ranks the
  cheapest offer first while one is available, but free-only is not forced.
  Paid models use the account balance tied to the API key.
- Custom engines are not offered in remote projects, the mobile selector or
  Bot automations/subsessions.

## Option B — full coding agent through the underlying CLI (recommended)

For a real coding agent (tools, file edits, MCP), configure the CLI that
Native Code runs and select that provider in Native Code:

- **Claude Code** (Anthropic `/v1/messages`, supports headers):
  follow [`../claude-code/README.md`](../claude-code/README.md). Claude Code
  reads its own `~/.claude/settings.json`, so Native Code's **Claude Code**
  provider uses the Malibu endpoint and `X-CE-Free-Only: true` automatically.
- **OpenCode** (OpenAI `/v1/chat/completions`, supports headers):
  follow [`../opencode/README.md`](../opencode/README.md). Native Code's
  **OpenCode** provider picks up `opencode.json`.

These routes give full agent behaviour (tools, editing, session resume) and
custom headers. They are the recommended way to use Malibu Exchange inside
Native Code.

## Free daily tier and pinning

- **Free tier:** model `deepseek-v4.1-flash-1214` with header
  `X-CE-Free-Only: true` (or body `exchange.session.free_only: true`).
  - Option B (Claude Code underneath): put `X-CE-Free-Only: true` in
    `ANTHROPIC_CUSTOM_HEADERS` (see [`../claude-code/README.md`](../claude-code/README.md)).
  - Option B (OpenCode underneath): put `"X-CE-Free-Only": "true"` in the
    provider `headers` (see [`../opencode/README.md`](../opencode/README.md)).
  - Option A (`engines.json`): no header field exists, so `X-CE-Free-Only`
    cannot be sent; the exchange still ranks `$0` promo offers first for
    `deepseek-v4.1-flash-1214` while one is available.
- **Pin a paid offer:** send `X-CE-Pin-Offer: <offer_id>` when the underlying
  CLI supports custom headers (Option B: Claude Code
  `ANTHROPIC_CUSTOM_HEADERS="X-CE-Pin-Offer: <offer_id>"`, or OpenCode provider
  `headers`). Offer ids come from
  `GET https://exchange.malibu.tech/v1/exchange/offers` (field `offer_id`;
  example live id `malibu-fleet:deepseek-v4-pro-0813-spot`, offers change).
  Option A cannot pin an offer because `engines.json` has no headers field.
  Do not combine `X-CE-Pin-Offer` with `X-CE-Free-Only: true`.

## Quirks

- `base_url` must be the API root (`https://exchange.malibu.tech/v1`), not
  `/models` or `/chat/completions`.
- The exchange has no `/v1/responses`; Codex CLI still needs the bridge
  described in [`../codex/README.md`](../codex/README.md) even inside Native
  Code.
- Unknown top-level request fields are dropped by the exchange and listed in
  `X-CE-Ignored-Fields`.
