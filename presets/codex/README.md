# Codex CLI

**Codex CLI cannot call Malibu Exchange directly.** Codex only speaks the
OpenAI Responses API (`wire_api = "responses"` is the only supported value in
Codex's config reference), and Malibu Exchange serves OpenAI **Chat
Completions** (`/v1/chat/completions`) and Anthropic Messages (`/v1/messages`),
not `/v1/responses`.

The supported route is a local [LiteLLM](https://docs.litellm.ai/) proxy that
bridges `/v1/responses` to `/v1/chat/completions` (`custom_openai/…`
deployments are bridged by default — LiteLLM converts `input` to messages and
converts the chat completion back to a Responses object).

## Step 1 — run the bridge

[`litellm-config.yaml`](litellm-config.yaml):

```yaml
model_list:
  - model_name: deepseek-v4.1-flash-1214
    litellm_params:
      # custom_openai/ never uses a native Responses API; LiteLLM bridges
      # /v1/responses through {api_base}/chat/completions.
      model: custom_openai/deepseek-v4.1-flash-1214
      api_base: https://exchange.malibu.tech/v1
      # Replace the placeholder, or point LiteLLM at an environment variable
      # with its os.environ/NAME syntax.
      api_key: <YOUR_MALIBU_API_KEY>
      extra_headers:
        X-CE-Free-Only: "true"
  - model_name: deepseek-v4-pro-0813
    litellm_params:
      model: custom_openai/deepseek-v4-pro-0813
      api_base: https://exchange.malibu.tech/v1
      api_key: <YOUR_MALIBU_API_KEY>
      extra_headers:
        # Example paid offer id from GET /v1/exchange/offers (offers change;
        # check the live list before relying on it).
        X-CE-Pin-Offer: "malibu-fleet:deepseek-v4-pro-0813-spot"

general_settings:
  # Replace with a local random string (or use os.environ/LITELLM_MASTER_KEY)
  # and export the same value as LITELLM_MASTER_KEY for Codex.
  master_key: <YOUR_LOCAL_LITELLM_KEY>
```

Replace the placeholders in the YAML file with your Malibu key and a local
random string, or use LiteLLM's documented `os.environ/NAME` indirection to
read `MALIBU_API_KEY` and `LITELLM_MASTER_KEY` from the environment instead of
writing them in the file. Then:

```bash
pip install 'litellm[proxy]'
litellm --config litellm-config.yaml --port 4000
```

Only LiteLLM talks to the exchange; `/v1/chat/completions` requests from the
bridge carry `extra_headers` (`X-CE-Free-Only` / `X-CE-Pin-Offer`).

## Step 2 — point Codex at the bridge

Add [`config.toml`](config.toml) to **`~/.codex/config.toml`** (user level):

```toml
model = "deepseek-v4.1-flash-1214"
model_provider = "malibu"

[model_providers.malibu]
name = "Malibu Exchange (LiteLLM Responses bridge)"
base_url = "http://127.0.0.1:4000/v1"
env_key = "LITELLM_MASTER_KEY"
wire_api = "responses"
```

```bash
export LITELLM_MASTER_KEY=<same-local-string>
codex
```

(Codex reads `LITELLM_MASTER_KEY` because `env_key` is set in
`[model_providers.malibu]`; the same string must match `master_key` in the
LiteLLM config.)

Use `codex -m deepseek-v4-pro-0813` to pick the pinned paid model entry.

## Free tier and pinning

- Free tier: the first LiteLLM deployment sends `X-CE-Free-Only: true` for
  `deepseek-v4.1-flash-1214`.
- Paid pin: the second deployment sends `X-CE-Pin-Offer` for
  `deepseek-v4-pro-0813`. Replace the example offer id with a current one from
  `curl -sS https://exchange.malibu.tech/v1/exchange/offers`.
- Do not combine both headers on the same request.

## Quirks

- **Direct setup is impossible today.** `POST https://exchange.malibu.tech/v1/responses`
  is not served, while Codex's `wire_api` accepts only `responses`. A bridge
  is mandatory until the exchange exposes the Responses API.
- **Codex user-level config only.** Codex ignores `model_provider` and
  `model_providers` in project-scoped `.codex/config.toml` files (it prints a
  startup warning). Keep the provider table in `~/.codex/config.toml`.
- **Bridge approximations.** LiteLLM's bridged path approximates or drops
  Responses-only request fields, and tool use travels over chat completions;
  expect fewer guarantees than native Responses support. Codex works, but verify
  tool-heavy flows against your workflows.
- **Headers belong to LiteLLM.** Codex's `http_headers` send headers to the
  configured `base_url` (the local bridge), not to the exchange. Put the
  `X-CE-*` headers in `litellm_params.extra_headers` as shown.
- **Not end-to-end tested in this PR.** The chain follows Codex's documented
  wire API and LiteLLM's documented `/v1/responses` bridge; no live paid key
  was used for Codex tool flows. If you need a no-bridge setup today, use
  Claude Code or OpenCode presets.
