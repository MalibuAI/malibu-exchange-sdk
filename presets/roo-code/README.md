# Roo Code

Roo Code can use Malibu Exchange through its **OpenAI Compatible** provider.

## Configure

1. Open the Roo Code settings panel.
2. Set **API Provider** to **OpenAI Compatible**.
3. **Base URL:** `https://exchange.malibu.tech/v1`
4. **API Key:** your Malibu buyer key (sign in at
   <https://exchange.malibu.tech> to create one).
5. **Model ID:** `deepseek-v4.1-flash-1214`
6. Set the **Custom Headers** field to:

```json
{
  "X-CE-Free-Only": "true"
}
```

Roo Code stores OpenAI Compatible custom headers as `openAiHeaders` in its
provider settings.

## Free daily tier

- Model: `deepseek-v4.1-flash-1214`
- Custom header: `X-CE-Free-Only: true`
- `429` means daily free quota exhausted or rate limited.
- To leave the free tier, remove the header (paid offers then serve the
  configured model if your account has balance).

## Pin a paid offer

Replace the Custom Headers JSON and switch the model id:

```json
{
  "X-CE-Pin-Offer": "malibu-fleet:deepseek-v4-pro-0813-spot"
}
```

Model ID: `deepseek-v4-pro-0813`. Do not combine `X-CE-Pin-Offer` with
`X-CE-Free-Only`. Offer ids come from
`GET https://exchange.malibu.tech/v1/exchange/offers` (field `offer_id`);
offers change over time.

To send more than one `X-CE-*` header, list both in the same JSON object, e.g.
`{"X-CE-Pin-Offer": "<offer_id>", "X-CE-Tag": "roo-code"}`.

## Quirks

- **Base URL includes `/v1`**: `https://exchange.malibu.tech/v1`.
- **Custom headers persistence bug:** some Roo Code versions fail to save the
  OpenAI Compatible headers (RooCodeInc/Roo-Code#3412 reported against
  v3.16.3). If `X-CE-Free-Only` does not take effect after reopening settings,
  update Roo Code or use [Claude Code](../claude-code/README.md) /
  [OpenCode](../opencode/README.md), whose header paths are stable.
- **Roo uses native tool calling exclusively** (OpenAI tools schema). Malibu's
  `/v1/chat/completions` accepts `tools`; tool calls are charged as output
  tokens.
- **Model ID must match `/v1/models` exactly.**
- **Unknown top-level request fields are dropped** and listed in the response
  header `X-CE-Ignored-Fields`.
