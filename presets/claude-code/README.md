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

## Slash commands (`/malibu` and `/receipt`)

Two optional Claude Code commands wrap the helper scripts bundled with the
[`malibu-exchange` Agent Skill](../../skills/malibu-exchange/SKILL.md). The
helper passes the bearer token to `curl` through `-K -` stdin, so
`MALIBU_API_KEY` never appears in curl's process arguments.

### Install

1. Install the Agent Skill (places the helper under
   `~/.claude/skills/malibu-exchange/scripts/`):

   ```bash
   npx skills add MalibuAI/malibu-exchange-sdk --skill malibu-exchange -g -a claude-code -y
   ```

   Or copy both files manually from this repository:

   ```bash
   mkdir -p ~/.claude/skills/malibu-exchange ~/.claude/commands
   cp -R skills/malibu-exchange/scripts skills/malibu-exchange/SKILL.md ~/.claude/skills/malibu-exchange/
   cp presets/claude-code/commands/malibu.md presets/claude-code/commands/receipt.md ~/.claude/commands/
   ```

2. Export your buyer key before launching Claude Code. It is required only for
   `/malibu free ...` and `/receipt <job_id>`; public lookups and local receipt
   verification need no key:

   ```bash
   export MALIBU_API_KEY="<YOUR_MALIBU_API_KEY>"
   claude
   ```

   You can also add `"MALIBU_API_KEY": "<YOUR_MALIBU_API_KEY>"` to the `env`
   block in `~/.claude/settings.json`.

Requirements: `bash`, `curl` and Node.js 20+ (no npm packages).

### Usage

| Command | What it does |
| --- | --- |
| `/malibu` | Print helper usage |
| `/malibu models` | `GET /v1/models` (public) |
| `/malibu markets` | `GET /v1/exchange/markets` (public) |
| `/malibu offers deepseek-v4.1-flash-1214` | `GET /v1/exchange/offers?model=...` (public) |
| `/malibu promotions` | `GET /v1/exchange/promotions` (public free quota) |
| `/malibu demand` | `GET /v1/exchange/standing-demand` (public) |
| `/malibu verification <offer_id>` | Public offer verification receipt summary |
| `/malibu free deepseek-v4.1-flash-1214 Reply with OK` | Free-tier `POST /v1/chat/completions` with `X-CE-Free-Only: true` |
| `/receipt <job_id>` | Fetch `GET /v1/exchange/receipts/{job_id}` (bearer via stdin) and verify offline |
| `/receipt ./bundle.json --keys ./keys.json` | Verify a local receipt bundle offline |

The same helper can be used directly:

```bash
bash ~/.claude/skills/malibu-exchange/scripts/malibu.sh offers deepseek-v4.1-flash-1214
bash ~/.claude/skills/malibu-exchange/scripts/malibu.sh --help
```

See [`skills/malibu-exchange/SKILL.md`](../../skills/malibu-exchange/SKILL.md)
for the helper commands, the free-tier rules and the offline verification
checks.
