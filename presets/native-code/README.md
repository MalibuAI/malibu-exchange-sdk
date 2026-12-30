# Native Code

[Native Code](https://github.com/eSagraAI/native-code) is a native ADE (macOS
12.3+ Apple Silicon and Intel since `v0.9.1`, Windows, and Linux) that reuses
the agent CLIs you have installed (`claude`, `codex`, `opencode`, `omp`, `pi`,
`hermes`, and others) and can also run **custom engines** from
`<data>/engines.json`.

There are three ways to point Native Code at Malibu Exchange, depending on
whether you need a coding agent with tools and `X-CE-*` headers.

## Option A — Native Code + `omp` (recommended coding-agent route)

Native Code launches the installed agent CLIs and discovers the harness `omp`
and its models. `omp` supports custom providers with custom headers on both
`openai-completions` and `anthropic-messages` APIs, so Native Code inherits
Malibu Exchange models with `X-CE-Free-Only` / `X-CE-Pin-Offer` support.

Create `~/.omp/agent/models.yml` (Windows:
`%USERPROFILE%\.omp\agent\models.yml`) from [`omp-models.yml`](omp-models.yml):

```yaml
providers:
  malibu-exchange:
    baseUrl: https://exchange.malibu.tech/v1
    # Environment variable name holding the Malibu key (folded YAML scalar).
    apiKey: >-
      MALIBU_EXCHANGE_API_KEY
    api: openai-completions
    headers:
      X-CE-Free-Only: "true"
      # X-CE-Pin-Offer: "<offer_id>"   # only to pin a paid provider offer
    models:
      - id: deepseek-v4.1-flash-1214
        name: DeepSeek V4.1 Flash 1214 (Malibu Exchange)
        reasoning: true
        input: [text, image]
        contextWindow: 1048576
        maxTokens: 131072
```

1. Export the key in the environment Native Code runs with:
   `MALIBU_EXCHANGE_API_KEY=<YOUR_MALIBU_API_KEY>`. `apiKey` is the **name of
   the environment variable**, not the key itself.
2. Install/select `omp` in Native Code (**Settings → Providers** manages the
   CLI on Windows).
3. Pick `malibu-exchange/deepseek-v4.1-flash-1214` in the model picker.

Notes:

- `apiKey`/`headers` belong to `omp`'s CLI configuration, not Native Code's;
  Native Code only inherits the harness and its model catalog.
- This YAML was validated by loading it with `omp 19.8.14` (`omp models find`,
  dummy key); no authenticated request was sent to the exchange in this PR.
- For the Anthropic Messages endpoint, `omp` supports `api: anthropic-messages`
  with `auth: apiKey`; see `docs/models.md` in `can1357/oh-my-pi` for the exact
  fields and use `baseUrl: https://exchange.malibu.tech`.

## Option B — Native Code + Claude Code / OpenCode CLI

For a full coding agent you can instead configure the underlying CLI and
select that provider in Native Code:

- **Claude Code** (Anthropic `/v1/messages`, custom headers via
  `ANTHROPIC_CUSTOM_HEADERS`): follow
  [`../claude-code/README.md`](../claude-code/README.md). Claude Code reads its
  own `~/.claude/settings.json`, so Native Code's **Claude Code** provider uses
  the Malibu endpoint and `X-CE-Free-Only: true` automatically.
- **OpenCode** (OpenAI `/v1/chat/completions`, custom headers via provider
  `headers`): follow [`../opencode/README.md`](../opencode/README.md). Native
  Code's **OpenCode** provider picks up `opencode.json`.
- **macOS CLI support:** `hermes` (ACP, including
  [`malibu-integrations/hermes-malibu`](https://github.com/malibu-integrations/hermes-malibu)
  and its standalone `malibu_delegate` tool), `pi` (RPC), `omp` (RPC), `claude`,
  `codex` (with the bridge in [`../codex/README.md`](../codex/README.md)), and
  `opencode` all run inside Native Code on macOS.

## Option C — custom OpenAI-compatible engine (chat only, no headers)

Native Code's custom `openai` engine talks to `POST /v1/chat/completions` with
`stream: true` and reads the model list from `GET /v1/models`.

1. Save your Malibu key in Native Code's **Vault** (for example as
   `malibu-exchange`). Literal keys are rejected in `engines.json`; `api_key`
   must be a `vault:<entry>` reference.
2. Open **Settings → Providers → Custom engines → Add engine** (or edit
   `engines.json`):
   - macOS installed build: `~/Library/Application Support/ai.esagra.nativecode/engines.json`
   - macOS development build: `~/Library/Application Support/Native Code Development/engines.json`
   - Windows installed build: `%APPDATA%\ai.esagra.nativecode\engines.json`
   - Windows development build: `%LOCALAPPDATA%\Native Code Development\engines.json`
   - Override (any OS): `$NATIVE_CODE_DATA_DIR/engines.json` (`%NATIVE_CODE_DATA_DIR%\engines.json` on Windows)

   This is the same directory as `native-code.db`; it is not
   `<data>/sandbox/providers.json` (that file is only for sandboxes).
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

Per Native Code's `docs/PROVIDERS.md` and its maintainers:

- **No custom headers and no extra body fields.** For OpenAI engines the
  transport sends only `Content-Type: application/json`,
  `Accept: text/event-stream` and, when `api_key` is set,
  `Authorization: Bearer …`. `engines.json` has no `headers` or `env` field;
  the request body is fixed to `model`/`stream`/`messages`. So this route
  **cannot send `X-CE-Free-Only: true` nor `X-CE-Pin-Offer`**, and cannot use
  the body equivalent `exchange.session.free_only: true` either.
  `deepseek-v4.1-flash-1214` currently has `$0` promo offers and the exchange
  ranks the cheapest offer first, so free promo offers are normally used while
  available, but free-only is not enforced.
- **No Anthropic-compatible custom engine type.** Custom engines are only
  `openai` or `acp`; there is no native `/v1/messages` transport.
- **Chat only.** No tools, MCP, permissions or file editing; if the server
  returns `tool_calls`, the turn fails with an explicit error. Not a full
  coding agent.
- **Strict schema.** Unknown fields in `engines.json` are rejected
  (`deny_unknown_fields`), and `base_url` must be the API root
  (`https://exchange.malibu.tech/v1`, not `/models` or `/chat/completions`).
- Custom engines are not offered in remote projects, the mobile selector or
  Bot automations/subsessions.

## Free daily tier and pinning

- **Free tier:** model `deepseek-v4.1-flash-1214` with header
  `X-CE-Free-Only: true` (only `$0` promo offers serve the request; `429` when
  the daily quota is exhausted). The body equivalent is
  `exchange.session.free_only: true`.
  - Option A (`omp`): header already set in `omp-models.yml`.
  - Option B (Claude Code): `ANTHROPIC_CUSTOM_HEADERS="X-CE-Free-Only: true"`.
  - Option B (OpenCode): `"headers": {"X-CE-Free-Only": "true"}`.
  - Option C (`engines.json`): cannot send the header (see limitations).
- **Pin a paid offer:** send `X-CE-Pin-Offer: <offer_id>`.
  - Option A: uncomment/replace `X-CE-Pin-Offer` in the `omp` `headers` block
    and switch the model id to the paid model (for example
    `deepseek-v4-pro-0813`).
  - Option B: Claude Code `ANTHROPIC_CUSTOM_HEADERS`, or OpenCode provider
    `headers`.
  - Offer ids come from `GET https://exchange.malibu.tech/v1/exchange/offers`
    (field `offer_id`; example live id
    `malibu-fleet:deepseek-v4-pro-0813-spot`, offers change). Do not combine
    `X-CE-Pin-Offer` with `X-CE-Free-Only: true`.
- **Quota is dynamic.** Do not hardcode remaining requests: read the current
  promo and counts from `GET https://exchange.malibu.tech/v1/exchange/promotions`
  and `has_free` from `GET https://exchange.malibu.tech/v1/exchange/markets`.

## Quirks

- The exchange has no `/v1/responses`; Codex CLI still needs the bridge
  described in [`../codex/README.md`](../codex/README.md) even inside Native
  Code.
- Unknown top-level request fields are dropped by the exchange and listed in
  `X-CE-Ignored-Fields`.
