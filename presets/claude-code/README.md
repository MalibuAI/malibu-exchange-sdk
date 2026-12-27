# Claude Code

Claude Code speaks the Anthropic Messages API, which Malibu Exchange serves at
`POST /v1/messages` (plus `POST /v1/messages/count_tokens` for token counting).

## Configure

Add the `env` block from [`settings.json`](settings.json) to your global
`~/.claude/settings.json` (or merge the keys into an existing file). Keep the
API key in an environment variable instead of the file when you can:

```bash
export ANTHROPIC_BASE_URL=https://exchange.malibu.tech
export ANTHROPIC_AUTH_TOKEN=<YOUR_MALIBU_API_KEY>   # sent as "Authorization: Bearer <token>"
export ANTHROPIC_MODEL=deepseek-v4.1-flash-1214
export ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-v4.1-flash-1214
export ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-v4.1-flash-1214
export ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-v4.1-flash-1214
export ANTHROPIC_CUSTOM_HEADERS="X-CE-Free-Only: true"
claude
```

`settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://exchange.malibu.tech",
    "ANTHROPIC_AUTH_TOKEN": "<YOUR_MALIBU_API_KEY>",
    "ANTHROPIC_MODEL": "deepseek-v4.1-flash-1214",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-v4.1-flash-1214",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-v4.1-flash-1214",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-v4.1-flash-1214",
    "ANTHROPIC_CUSTOM_HEADERS": "X-CE-Free-Only: true"
  }
}
```

## Free daily tier

- Model: `deepseek-v4.1-flash-1214`
- Header: `X-CE-Free-Only: true`, sent through `ANTHROPIC_CUSTOM_HEADERS`
  (requires Claude Code v2.1.227 or later).
- When the daily quota is exhausted or the exchange rate-limits you, requests
  return `429`.

## Pin a paid offer

Remove `X-CE-Free-Only` and set the pin header instead. Multiple custom
headers are newline-separated (`Name: Value`):

```bash
export ANTHROPIC_CUSTOM_HEADERS="X-CE-Pin-Offer: malibu-fleet:deepseek-v4-pro-0813-spot"
export ANTHROPIC_MODEL=deepseek-v4-pro-0813
```

Or inside `settings.json` use a JSON string with `\n`: `"X-CE-Free-Only: true\nX-CE-Tag: claude-code"`.
Offer ids come from `GET https://exchange.malibu.tech/v1/exchange/offers`
(field `offer_id`); offers change over time.

## Quirks

- **No `/v1` in the base URL.** Claude Code appends `/v1/messages`, so
  `ANTHROPIC_BASE_URL` must be `https://exchange.malibu.tech`. Setting it to
  `.../v1` would request `/v1/v1/messages`.
- **`ANTHROPIC_AUTH_TOKEN` vs `ANTHROPIC_API_KEY`.** `ANTHROPIC_AUTH_TOKEN`
  becomes `Authorization: Bearer <token>` and is the gateway-style credential;
  `ANTHROPIC_API_KEY` is sent as `x-api-key`. Malibu accepts both on
  `/v1/messages`; use `ANTHROPIC_AUTH_TOKEN` when routing through a gateway and
  unset `ANTHROPIC_API_KEY` if you have an Anthropic subscription key set
  (Claude Code prefers a set `ANTHROPIC_API_KEY` over subscription login).
- **Map all model aliases.** Claude Code resolves `haiku` for background
  tasks and `sonnet`/`opus` for the picker; leaving them at Claude model ids
  makes the exchange answer `503 no eligible offer` (those models are not
  listed on the exchange). Setting `ANTHROPIC_DEFAULT_HAIKU_MODEL`,
  `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_OPUS_MODEL` to
  `deepseek-v4.1-flash-1214` keeps every request on the exchange model.
- **Custom headers need v2.1.227+.** Older builds ignore
  `ANTHROPIC_CUSTOM_HEADERS`; update with `claude update` if the free-only
  header does not take effect. Header values with characters HTTP headers
  cannot carry fail the request with an explicit error.
- **Request body fields.** Claude Code sends `tools`, `thinking`,
  `cache_control`, `metadata`, `temperature`, etc.; `/v1/messages` accepts the
  documented Anthropic fields and drops unknown top-level fields, listing them
  in the `X-CE-Ignored-Fields` response header.
- **Native Code / other ADEs.** Any tool that launches the Claude Code CLI
  (including Native Code's **Claude Code** provider) inherits this
  configuration, because Claude Code reads `~/.claude/settings.json` itself.
