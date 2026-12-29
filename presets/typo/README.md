# Typo

[Typo](https://github.com/TheFreeIntelligenceCompany/typo) is a standalone
terminal coding-agent harness (Rust, Pi-compatible). It can talk to any
OpenAI-compatible endpoint through `/provider custom`.

## Install

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/TheFreeIntelligenceCompany/typo/main/install.sh | sh

# Windows (PowerShell)
irm https://raw.githubusercontent.com/TheFreeIntelligenceCompany/typo/main/install.ps1 | iex
```

Alternatives from the Typo docs: `brew install TheFreeIntelligenceCompany/tap/free-typo-code`
or `npm i -g free-typo-code`. The command is `typo`.

## Configure with `/provider custom`

1. Start `typo` and run:

   ```text
   /provider custom
   ```

2. Enter the Malibu Exchange base URL:

   ```text
   https://exchange.malibu.tech/v1
   ```

   Typo finds the model list at `<base URL>/models` by itself.
   `GET https://exchange.malibu.tech/v1/models` is **publicly readable**
   (no API key), so model discovery works before authenticating:

   ```bash
   curl -sS https://exchange.malibu.tech/v1/models
   ```

3. Paste your Malibu buyer API key when prompted (create one after signing in
   at <https://exchange.malibu.tech>). A key is still required for inference
   requests; public model discovery does not need one. The masked key field
   accepts a plain key or a `Bearer` header value.
4. Pick `deepseek-v4.1-flash-1214` (the capped daily free-tier model) or any
   other model id listed by `/v1/models`.

`/provider custom` stores the provider in
`~/.typo/agent/models.json` and the key in `~/.typo/agent/auth.json`. The
wizard sets no custom request headers.

## Optional: explicit headers via `models.json`

To send `X-CE-Free-Only: true` (enforced free tier) or `X-CE-Pin-Offer`
(pin a paid provider offer), edit your `models.json` (see Typo's
`docs/CONFIGURATION.md` → *Custom Providers (`models.json`)*, or
`typo guide models`) and add a `headers` block to the provider, for example:

```json
{
  "providers": {
    "malibu": {
      "baseUrl": "https://exchange.malibu.tech/v1",
      "api": "openai-completions",
      "apiKey": "$MALIBU_API_KEY",
      "compat": { "requiresStringContent": true },
      "headers": {
        "X-CE-Free-Only": "true"
      },
      "models": [
        {
          "id": "deepseek-v4.1-flash-1214",
          "name": "DeepSeek v4.1 Flash 1214 (Malibu Exchange free tier)"
        }
      ]
    }
  }
}
```

- `$MALIBU_API_KEY` reads the key from the environment
  (`export MALIBU_API_KEY=<YOUR_MALIBU_API_KEY>`); never put the literal key
  in `models.json`.
- Remove the `X-CE-Free-Only` header for paid models; instead pin a paid
  offer with `"X-CE-Pin-Offer": "<offer_id>"` (offer ids come from
  `GET /v1/exchange/offers`). Do not combine both headers.
- Typo resolves header values that start with `$` as environment variables
  and `!` as commands; see the Typo configuration reference for header
  precedence (provider → settings → model entry).
- Typo tracks running cost only when a model entry defines `cost` (USD per
  million tokens); exchange prices vary per offer, so leaving it unset shows
  `cost unknown` in the footer.

## Free daily tier

- Model: `deepseek-v4.1-flash-1214`
- Header: `X-CE-Free-Only: true` (body equivalent:
  `"exchange": {"session": {"free_only": true}}`).
- Only `$0` promo offers serve free-only requests; exhausted quota or rate
  limiting returns `429`.
- Quota is dynamic: read `GET /v1/exchange/promotions` and `has_free` from
  `GET /v1/exchange/markets` instead of hardcoding limits.

## Quirks

- **Base URL includes `/v1`**: `https://exchange.malibu.tech/v1`
  (OpenAI Chat Completions; Typo appends `/chat/completions`).
- **No Responses API**: Malibu Exchange serves `/v1/chat/completions` and
  Anthropic `/v1/messages`, not `/v1/responses`. Use `"api": "openai-completions"`
  (or `anthropic-messages` with base URL `https://exchange.malibu.tech`).
- **`/provider custom` sends no `X-CE-*` headers**; without the header the
  exchange ranks the cheapest offer first, so the `$0` promo is normally used
  while available, but free-only is not enforced.
- **Unknown top-level request fields are dropped** by the exchange and listed
  in the `X-CE-Ignored-Fields` response header.
- You can verify your endpoint locally with
  [`tools/malibu-probe`](../../tools/malibu-probe/README.md) (
  `--check-cache-report` checks `cached_tokens` reporting).
