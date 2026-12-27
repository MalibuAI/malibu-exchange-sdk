# Cline

Cline (VS Code extension) can use Malibu Exchange through its **OpenAI
Compatible** provider.

## Configure

1. Open the Cline settings panel (gear icon ⚙️).
2. Set **API Provider** to **OpenAI Compatible**.
3. **Base URL:** `https://exchange.malibu.tech/v1`
4. **API Key:** your Malibu buyer key (sign in at
   <https://exchange.malibu.tech> to create one).
5. **Model ID:** `deepseek-v4.1-flash-1214`
6. Save and use **Verify** / send a test message.

Cline will call `POST https://exchange.malibu.tech/v1/chat/completions`
(streaming) and read models from `GET https://exchange.malibu.tech/v1/models`.

Optional model configuration values can be read from the live offers
endpoint:

```bash
curl -sS https://exchange.malibu.tech/v1/models
curl -sS https://exchange.malibu.tech/v1/exchange/offers \
  | jq '.[] | select(.model_id=="deepseek-v4.1-flash-1214") | {offer_id, max_context_tokens, max_output_tokens}'
```

## Free daily tier

- Model: `deepseek-v4.1-flash-1214`
- The documented OpenAI Compatible settings panel has **no custom-headers
  field**, so `X-CE-Free-Only: true` cannot be sent from the extension UI.
  Without the header the exchange still ranks the cheapest offer first;
  `deepseek-v4.1-flash-1214` has `$0` promo offers, so you are normally served
  by the free promo while one is available, but free-only is not enforced.
- To force the free tier, use a client that sends the header
  ([Claude Code](../claude-code/README.md), [OpenCode](../opencode/README.md),
  [Roo Code](../roo-code/README.md), [Goose](../goose/README.md),
  [Continue](../continue/README.md), [Qwen Code](../qwen-code/README.md)) or
  the Cline CLI/enterprise configuration paths that support custom headers
  (custom headers in the Cline CLI are not covered by this preset).
- `429` means daily free quota exhausted or rate limited.

## Pin a paid offer

`X-CE-Pin-Offer` is also a header. Clients that cannot set headers cannot pin
an offer; to use paid models with automatic cheapest-offer routing, put the
paid model id from `/v1/models` (for example `deepseek-v4-pro-0813`) into
**Model ID** and make sure your account has balance or a plan. If you need a
specific provider offer, switch to a client that supports custom headers and
set `X-CE-Pin-Offer: <offer_id>` (offer ids from `/v1/exchange/offers`).

## Quirks

- **Base URL includes `/v1`** for OpenAI-compatible clients. Cline appends
  `/chat/completions`.
- **Model ID must match `/v1/models` exactly**; unknown model ids fail with
  `503` (no eligible offer).
- **Unknown request fields are dropped** by the exchange and listed in the
  `X-CE-Ignored-Fields` response header.
- **Headers vs body:** entry for `free_only` belongs under the top-level
  `exchange` object in a raw request, not at the top level; Cline has no UI for
  extra body fields either, so use the header-capable presets for free-only.
- **Native tool calling:** Cline sends standard OpenAI `tools`; Malibu's
  `/v1/chat/completions` accepts tools and bills tool calls as output tokens.
