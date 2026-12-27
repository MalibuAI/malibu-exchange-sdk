# Qwen Code

Qwen Code supports custom OpenAI-compatible providers through its
`modelProviders.openai` settings (or the simpler `OPENAI_*` environment
variables). Custom headers can be set per model with
`generationConfig.customHeaders`.

## Option A — settings file

Put [`settings.json`](settings.json) at `~/.qwen/settings.json` (or merge into
your existing file), export the key, and run `qwen`:

```bash
export MALIBU_API_KEY=<YOUR_MALIBU_API_KEY>
```

```json
{
  "modelProviders": {
    "openai": [
      {
        "id": "deepseek-v4.1-flash-1214",
        "name": "DeepSeek v4.1 Flash (Malibu free tier)",
        "envKey": "MALIBU_API_KEY",
        "baseUrl": "https://exchange.malibu.tech/v1",
        "generationConfig": {
          "customHeaders": {
            "X-CE-Free-Only": "true"
          }
        }
      }
    ]
  },
  "security": {
    "auth": {
      "selectedType": "openai"
    }
  },
  "model": {
    "name": "deepseek-v4.1-flash-1214"
  }
}
```

## Option B — environment variables

Qwen Code documents an environment-only OpenAI-compatible setup:

```bash
export OPENAI_API_KEY=<YOUR_MALIBU_API_KEY>
export OPENAI_BASE_URL=https://exchange.malibu.tech/v1
export OPENAI_MODEL=deepseek-v4.1-flash-1214
# No header support on this path; free-only cannot be forced.
qwen
```

This path has no place for `X-CE-Free-Only`; prefer Option A when you need the
header.

## Free daily tier

- Model: `deepseek-v4.1-flash-1214`.
- Header: `X-CE-Free-Only: true` via `generationConfig.customHeaders`.
- `429` means daily free quota exhausted or rate limited.

## Pin a paid offer

Use a second model entry or edit the existing one:

```json
{
  "id": "deepseek-v4-pro-0813",
  "name": "DeepSeek v4 Pro (pinned offer)",
  "envKey": "MALIBU_API_KEY",
  "baseUrl": "https://exchange.malibu.tech/v1",
  "generationConfig": {
    "customHeaders": {
      "X-CE-Pin-Offer": "malibu-fleet:deepseek-v4-pro-0813-spot"
    }
  }
}
```

Update `"model": {"name": "deepseek-v4-pro-0813"}` to select it. Offer ids come
from `GET https://exchange.malibu.tech/v1/exchange/offers` (field `offer_id`);
offers change over time. Do not combine both headers.

## Quirks

- **`baseUrl` includes `/v1`**: `https://exchange.malibu.tech/v1`.
- **Header field name is `customHeaders` under `generationConfig`**, not a
  top-level `headers` key.
- **OpenAI-compatible uses the chat completions wire API by default**;
  `wireApi: "responses"` would target `/responses`, which Malibu Exchange does
  not serve.
- **Unknown top-level request fields are dropped** and listed in the
  `X-CE-Ignored-Fields` response header.
