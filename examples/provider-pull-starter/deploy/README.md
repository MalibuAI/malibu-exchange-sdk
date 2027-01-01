# Deploy the pull starter

Templates for running `serve` and `price` under Docker Compose or systemd. They contain placeholders only.

| File | Use it when |
| --- | --- |
| `docker-compose.vllm.yml` | You want vLLM in the same stack (NVIDIA GPU). |
| `docker-compose.sglang.yml` | You want SGLang in the same stack (NVIDIA GPU). |
| `docker-compose.openai.yml` | An OpenAI-compatible server already runs elsewhere. |
| `malibu-pull-serve.service`, `malibu-pull-price.service` | You run without Docker. |

First create the key, register it and write `config.json` as described in the [starter README](../README.md#quickstart). The paths in `config.example.json` work unchanged in the container.

## Docker Compose

Run these commands from `examples/provider-pull-starter`. For another engine, change the file name.

1. Create `deploy/.env` (git-ignored) and run `chmod 600 deploy/.env`:

   ```bash
   # vLLM and SGLang only
   MODEL=<hugging-face-model-id>
   TOOL_CALL_PARSER=<parser-for-this-model>
   # vLLM and SGLang: a random key you generate. Otherwise only if a backend section needs your server's key
   ENGINE_API_KEY=<engine-key>
   # Gated models only; otherwise delete this line
   HF_TOKEN=<hugging-face-token>
   # Only if exchange.refresh_token_env is "MALIBU_PROVIDER_TOKEN"
   MALIBU_PROVIDER_TOKEN=<provider-token>
   ```

2. Let the container user (uid 1000) read the key files. The Compose files mount them one by one under the names used in `config.example.json`, so that `serve` cannot read the signing key; if you use other names, change the mounts too:

   ```bash
   sudo chown -R 1000:1000 .secrets config.json
   ```

3. With vLLM or SGLang, start the engine alone, wait for the model to load, then [check it](#engine-flags):

   ```bash
   docker compose -f deploy/docker-compose.vllm.yml up -d engine
   docker compose -f deploy/docker-compose.vllm.yml logs -f engine
   ```

4. Start the rest. This command waits until the engine is healthy before it starts `price`. If the engine takes more than 30 minutes, the command fails; run it again once the engine is up:

   ```bash
   docker compose -f deploy/docker-compose.vllm.yml up -d --build
   ```

- To withdraw an offer while its engine is down, add a [`backend`](../README.md#withdraw-offers-while-their-backend-is-down) section to it. With the vLLM file, use `"base_url": "http://engine:8000"`; with SGLang, `"http://engine:30000"`; and with the OpenAI file, your server's URL. The Compose files pass only `ENGINE_API_KEY` to `price`, so if the engine needs a key, use `"api_key_env": "ENGINE_API_KEY"`.
- `served_model` in `config.json` must equal `MODEL`, because the engine serves the model under that name.
- `serve` publishes port 8443 with the TLS files from `config.json`.
- The engine listens on `127.0.0.1` only (vLLM on 8000, SGLang on 30000). The exchange sends requests to your registered HTTPS `endpoint_url`, so put your own TLS reverse proxy in front of it. **Forward only `/v1/`:** the vLLM API key does not protect every other path, and `/invocations` runs inference without a key.
- `docker compose -f deploy/docker-compose.vllm.yml stop` stops `price` first and gives it 60 s to withdraw the offers. Raise `stop_grace_period` if you raise `drain_wait_ms`.
- **Before you reboot the host or restart Docker, run that `stop` command, and afterwards run `up -d`.** Docker itself ignores the order: it stops all containers at once, so the exchange may miss the withdrawal, and it starts `price` while the model is still loading. Without a `backend` section, `price` then publishes offers that the engine cannot serve yet, and a crashed engine stays on offer until it is back.
- The manifest is in the `manifest` volume. To verify it, run `docker compose -f deploy/docker-compose.vllm.yml exec price node bin/provider-pull-starter.mjs verify-bid --manifest data/offers.json --pubkey <pubkey_b64>`.
- SGLang takes its API key on the command line, so other users on the host can see it with `ps`.

## Engine flags

These flags are needed to pass `malibu-probe --check-cache-report`. They were checked against vLLM 0.36.0 and SGLang 1.0.1.

| Purpose | vLLM | SGLang |
| --- | --- | --- |
| Prefix caching | `--enable-prefix-caching` (on by default) | On by default; do not pass `--disable-radix-cache` |
| Report `cached_tokens` in `usage` | `--enable-prompt-tokens-details` | `--enable-cache-report` |
| Tool calls | `--enable-auto-tool-choice --tool-call-parser <parser>` | `--tool-call-parser <parser>` |

The tool parser depends on the model: see the [vLLM list](https://docs.vllm.ai/en/latest/features/tool_calling.html) or `python3 -m sglang.launch_server --help`. A reasoning model also needs `--reasoning-parser <parser>` on either engine.

Check the engine from the repository root before you publish offers (SGLang listens on port 30000):

```bash
MALIBU_PROBE_API_KEY=<engine-key> node tools/malibu-probe/bin/malibu-probe.mjs \
  --base-url http://127.0.0.1:8000 --model <served-model-id> --check-cache-report
```

## systemd

The units expect Node.js 20.3+ at `/usr/bin/node` and the starter, with its `config.json`, in `/opt/malibu-pull-starter`. From `examples/provider-pull-starter`:

```bash
sudo useradd --system --shell /usr/sbin/nologin malibu-pull
sudo mkdir -p /opt/malibu-pull-starter/data
sudo cp -r package.json bin src config.json .secrets /opt/malibu-pull-starter/
sudo chown -R malibu-pull: /opt/malibu-pull-starter/data /opt/malibu-pull-starter/.secrets /opt/malibu-pull-starter/config.json
sudo cp deploy/malibu-pull-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now malibu-pull-serve malibu-pull-price
```

If you use `exchange.refresh_token_env`, put `MALIBU_PROVIDER_TOKEN=<provider-token>` in `/etc/malibu-pull-starter.env` with mode `0600`. At shutdown systemd stops `price` before `serve`, so the exchange can still fetch the empty manifest. `TimeoutStopSec` must stay longer than `drain_wait_ms`.

If the engine runs as a systemd unit on the same host, run `sudo systemctl edit malibu-pull-price` and add `After=<engine>.service` under `[Unit]`, so that the engine also outlives `price` at shutdown. `After=` waits for the engine unit to start, not for the model to load, so after a reboot `price` can publish offers before the engine can serve them. To avoid that, add a [`backend`](../README.md#withdraw-offers-while-their-backend-is-down) section to the offers. It needs `malibu-probe` at the path that the starter loads it from:

```bash
sudo mkdir -p /tools
sudo cp -r ../../tools/malibu-probe /tools/
```

If the engine needs a key, also put the variable named in `backend.api_key_env` in `/etc/malibu-pull-starter.env`. Without it, `price` does not start.
