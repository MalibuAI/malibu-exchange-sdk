# Aider

Aider can connect to any OpenAI-compatible endpoint using `OPENAI_API_BASE` and
the `openai/` model prefix.

## Configure

```bash
export OPENAI_API_BASE=https://exchange.malibu.tech/v1
export OPENAI_API_KEY=<YOUR_MALIBU_API_KEY>
aider --model openai/deepseek-v4.1-flash-1214
```

Or keep the non-secret settings in `.aider.conf.yml` (project or home
directory) and only the key in the environment / `.env`:

```yaml
model: openai/deepseek-v4.1-flash-1214
openai-api-base: https://exchange.malibu.tech/v1
```

```bash
export OPENAI_API_KEY=<YOUR_MALIBU_API_KEY>
aider
```

The `openai/` prefix is required so Aider routes the model through the
OpenAI-compatible base URL instead of looking it up as a native provider.

## Free daily tier and pinning

- Model: `deepseek-v4.1-flash-1214`
- Aider's documented options reference has **no custom-header option**, so
  `X-CE-Free-Only: true` and `X-CE-Pin-Offer` cannot be sent by Aider itself.
  `deepseek-v4.1-flash-1214` currently has `$0` promo offers and the exchange
  ranks the cheapest offer first, so free promo offers are used while
  available, but free-only is not enforced (if you need the header, use
  [Claude Code](../claude-code/README.md), [OpenCode](../opencode/README.md),
  [Goose](../goose/README.md), [Continue](../continue/README.md) or
  [Qwen Code](../qwen-code/README.md)).
- `429` on the free model means daily quota exhausted or rate limited.
- Paid models (e.g. `deepseek-v4-pro-0813`) work automatically against your
  account balance; for a specific provider offer you also need the
  `X-CE-Pin-Offer` header, which Aider does not expose. A local LiteLLM proxy
  configured with `extra_headers` is an option if you must pin an offer with
  Aider (`OPENAI_API_BASE=http://127.0.0.1:4000/v1`).

## Quirks

- **Base URL includes `/v1`**: `https://exchange.malibu.tech/v1`.
- **Model name needs `openai/` prefix**: `openai/deepseek-v4.1-flash-1214`.
- **Aider's YAML config only documents API-key fields for OpenAI/Anthropic**;
  keep `OPENAI_API_KEY` in the environment or `.env`, never commit it.
- **Unknown request fields are dropped** by the exchange and named in
  `X-CE-Ignored-Fields`; free-only is a header or an `exchange.session.free_only`
  body field, not a top-level field.
