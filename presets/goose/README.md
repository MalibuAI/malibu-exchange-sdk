# Goose

Goose's built-in **OpenAI** provider supports OpenAI-compatible endpoints via
`OPENAI_HOST` + `OPENAI_BASE_PATH`, and custom headers via
`OPENAI_CUSTOM_HEADERS` (format `HEADER_A=VALUE_A,HEADER_B=VALUE_B`). Goose
also supports custom provider JSON files with a `headers` object.

## Option A — OpenAI provider with environment variables

```bash
export GOOSE_PROVIDER=openai
export GOOSE_MODEL=deepseek-v4.1-flash-1214
export OPENAI_API_KEY=<YOUR_MALIBU_API_KEY>
export OPENAI_HOST=https://exchange.malibu.tech
export OPENAI_BASE_PATH=v1/chat/completions
export OPENAI_CUSTOM_HEADERS="X-CE-Free-Only=true"
goose session
```

- `OPENAI_HOST` is the root without a trailing path.
- `OPENAI_BASE_PATH` defaults to `v1/chat/completions`; set it explicitly to
  avoid surprises. A `404` usually means this path is wrong.
- `OPENAI_CUSTOM_HEADERS` accepts comma-separated `NAME=VALUE` pairs.

Free tier: the header above sends `X-CE-Free-Only: true` and pins the model to
the `$0` promo tier on `deepseek-v4.1-flash-1214`. `429` means daily free quota
exhausted or rate limited.

Pin a paid offer:

```bash
export OPENAI_CUSTOM_HEADERS="X-CE-Pin-Offer=malibu-fleet:deepseek-v4-pro-0813-spot"
export GOOSE_MODEL=deepseek-v4-pro-0813
```

Offer ids come from `GET https://exchange.malibu.tech/v1/exchange/offers`
(field `offer_id`); offers change over time. Do not combine both headers.

## Option B — custom provider JSON (includes headers in Desktop and CLI)

Goose custom providers are JSON files in:

- macOS/Linux: `~/.config/goose/custom_providers/`
- Windows: `%APPDATA%\Block\goose\config\custom_providers\`

Save [`custom-provider.json`](custom-provider.json) as
`malibu_exchange.json`:

```json
{
  "name": "malibu_exchange",
  "engine": "openai",
  "display_name": "Malibu Exchange",
  "description": "Malibu Exchange OpenAI-compatible endpoint",
  "api_key_env": "MALIBU_API_KEY",
  "base_url": "https://exchange.malibu.tech/v1/chat/completions",
  "models": [
    {
      "name": "deepseek-v4.1-flash-1214"
    }
  ],
  "headers": {
    "X-CE-Free-Only": "true"
  },
  "supports_streaming": true,
  "requires_auth": true
}
```

Then provide the key and start Goose with the custom provider:

```bash
export MALIBU_API_KEY=<YOUR_MALIBU_API_KEY>
goose session start --provider malibu_exchange --model deepseek-v4.1-flash-1214
```

## Quirks

- **Custom provider `base_url` is the full endpoint**
  (`https://exchange.malibu.tech/v1/chat/completions`), unlike the OpenAI
  provider env vars where host and path are split. Goose's own docs show
  `https://api.company.com/v1/chat/completions` for custom provider files.
- **Custom headers in Desktop:** currently headers cannot be added through the
  Goose Desktop custom-provider form; create or edit the provider JSON file
  after creation (per Goose docs). The CLI's custom provider wizard does let
  you enter headers.
- **`OPENAI_CUSTOM_HEADERS` format is `NAME=VALUE`** (not `Name: Value` like
  Claude Code's `ANTHROPIC_CUSTOM_HEADERS`).
- **Headers vs body:** the header is the only reliable way to set free-only;
  the body equivalent is `"exchange": {"session": {"free_only": true}}`, and
  unknown top-level fields are dropped (listed in `X-CE-Ignored-Fields`).
- **Anthropic-compatible alternative:** Goose also supports Anthropic-compatible
  custom providers, but this preset uses the OpenAI-compatible path because
  Goose's OpenAI provider has first-class `OPENAI_CUSTOM_HEADERS` support.
