# OpenCode

OpenCode 2.x custom providers are defined in `opencode.json` (project) or
`~/.config/opencode/opencode.json` (global) under the `providers` key.

## Configure

Copy [`opencode.json`](opencode.json) into your OpenCode config and export the
key:

```bash
export MALIBU_API_KEY=<YOUR_MALIBU_API_KEY>
opencode
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "malibu": {
      "name": "Malibu Exchange",
      "env": ["MALIBU_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://exchange.malibu.tech/v1"
      },
      "headers": {
        "X-CE-Free-Only": "true"
      },
      "models": {
        "deepseek-v4.1-flash-1214": {
          "name": "DeepSeek v4.1 Flash (free tier)"
        }
      }
    }
  }
}
```

Model references are `<provider-id>/<model-id>` — pick
`malibu/deepseek-v4.1-flash-1214` in `/models` or run:

```bash
opencode --model malibu/deepseek-v4.1-flash-1214
```

The custom provider uses the OpenAI-compatible runtime package, so OpenCode
talks to `https://exchange.malibu.tech/v1/chat/completions` and discovers
models from `https://exchange.malibu.tech/v1/models`.

## Free daily tier

- Model: `deepseek-v4.1-flash-1214`
- Header: `"X-CE-Free-Only": "true"` in the provider `headers` block.
- `429` means daily free quota exhausted or rate limited.
- Remove the `X-CE-Free-Only` header to let paid offers serve the request.

## Pin a paid offer

Replace the `headers` block and add the paid model:

```json
"headers": {
  "X-CE-Pin-Offer": "malibu-fleet:deepseek-v4-pro-0813-spot"
},
"models": {
  "deepseek-v4-pro-0813": {
    "name": "DeepSeek v4 Pro (pinned offer)"
  }
}
```

Offer ids come from `GET https://exchange.malibu.tech/v1/exchange/offers`
(field `offer_id`); offers change. OpenCode also accepts per-model
`headers` inside a model entry if you want different pins per model.

## Quirks

- **Use `providers`, not the legacy `provider` key** for OpenCode 2.x custom
  providers (the schema documented at opencode.ai/docs/providers). Older
  OpenCode builds that only understand `provider`/`npm` must be updated to
  OpenCode 2.x (2.6.7 is the version pinned in Native Code's runtime lock).
- `settings.baseURL` must include `/v1` (the OpenAI-compatible API root).
- `env` lists the environment variable that supplies the API key; never paste
  a key into `opencode.json`.
- Provider-level `headers` are sent on every request of that provider; keep
  `X-CE-Free-Only` only while you want the `$0` promo tier.
