# Continue

Continue's YAML config (`~/.continue/config.yaml`) supports OpenAI-compatible
models through `provider: openai` plus `apiBase`, and custom request headers
through `requestOptions.headers`.

## Configure

Copy [`config.yaml`](config.yaml) into `~/.continue/config.yaml` (merge with
your existing models list if you already have one) and replace the placeholder
key:

```yaml
name: Malibu Exchange
version: 0.0.1
schema: v1
models:
  - name: DeepSeek v4.1 Flash (Malibu free tier)
    provider: openai
    model: deepseek-v4.1-flash-1214
    apiBase: https://exchange.malibu.tech/v1
    apiKey: <YOUR_MALIBU_API_KEY>
    roles:
      - chat
      - edit
      - apply
    requestOptions:
      headers:
        X-CE-Free-Only: "true"
```

Never commit a real key; prefer a local file or a secret reference supported by
your Continue version.

## Free daily tier

- `provider: openai`, `model: deepseek-v4.1-flash-1214`.
- `requestOptions.headers.X-CE-Free-Only: "true"` forces `$0` promo offers.
- `429` means daily free quota exhausted or rate limited.
- Remove the header to let paid offers serve the model when you have balance.

## Pin a paid offer

Replace the header and model:

```yaml
  - name: DeepSeek v4 Pro (pinned)
    provider: openai
    model: deepseek-v4-pro-0813
    apiBase: https://exchange.malibu.tech/v1
    apiKey: <YOUR_MALIBU_API_KEY>
    roles:
      - chat
      - edit
      - apply
    requestOptions:
      headers:
        X-CE-Pin-Offer: "malibu-fleet:deepseek-v4-pro-0813-spot"
```

Offer ids come from `GET https://exchange.malibu.tech/v1/exchange/offers`
(field `offer_id`); offers change over time. Do not combine both headers.

## Quirks

- **`apiBase` includes `/v1`**: `https://exchange.malibu.tech/v1`.
- **`requestOptions.headers`** comes from Continue's config schema and is the
  only supported header path; top-level header keys are ignored.
- **Model id must match `/v1/models`** (`deepseek-v4.1-flash-1214`,
  `deepseek-v4-pro-0813`, …).
- **Unknown top-level request fields are dropped** by the exchange and listed
  in the `X-CE-Ignored-Fields` response header.
