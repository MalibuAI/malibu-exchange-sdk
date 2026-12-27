# Cursor

Cursor's chat uses the OpenAI-compatible protocol when you override the OpenAI
base URL.

## Configure

1. Open **Cursor Settings → Models → API Keys**.
2. Paste your Malibu buyer key into **OpenAI API Key**.
3. Enable **Override OpenAI Base URL** and enter:
   `https://exchange.malibu.tech/v1`
4. Click **Verify** if shown.
5. Under models, add the model id `deepseek-v4.1-flash-1214` (the exact id from
   `GET https://exchange.malibu.tech/v1/models`).

Cursor then sends chat requests to
`https://exchange.malibu.tech/v1/chat/completions` with your Bearer key.

## Free daily tier

- Model: `deepseek-v4.1-flash-1214`.
- Cursor has **no UI for custom request headers**, so it cannot send
  `X-CE-Free-Only: true` (or `X-CE-Pin-Offer`). Without the header the
  exchange ranks the cheapest offer first; `deepseek-v4.1-flash-1214` has `$0`
  promo offers, so the free promo is normally used while available, but
  free-only is not enforced.
- For enforced free-only, use a client with custom headers
  ([Claude Code](../claude-code/README.md), [OpenCode](../opencode/README.md),
  [Goose](../goose/README.md), [Continue](../continue/README.md),
  [Qwen Code](../qwen-code/README.md), [Roo Code](../roo-code/README.md)).
- `429` on the free model means daily quota exhausted or rate limited.

## Paid models

Add a paid model id from `/v1/models` (for example `deepseek-v4-pro-0813`) as a
custom model; billing uses the balance of the API key. Pinning a specific
provider offer needs the `X-CE-Pin-Offer` header, which Cursor cannot set.

## Quirks

- **Base URL includes `/v1`**: `https://exchange.malibu.tech/v1`.
- **Override OpenAI Base URL is not visible in every Cursor build/plan.**
  Recent builds have moved or hidden the setting for some plans; if your
  **Models → API Keys** page has no override field, use another preset.
- **Some Cursor features ignore BYOK/base URLs** (Tab completions, Cloud
  Agents, Automations and the CLI can use Cursor's own models). BYOK override
  applies to local chat/Composer model calls, not every feature.
- **Model ids must match `/v1/models` exactly.**
- **Unknown top-level request fields are dropped** by the exchange and listed
  in the `X-CE-Ignored-Fields` response header.
