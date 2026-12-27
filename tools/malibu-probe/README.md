# malibu-probe

Standalone local compatibility self-tester for OpenAI- and Anthropic-compatible inference endpoints. Run it against your own provider before listing it on [exchange.malibu.tech/list](https://exchange.malibu.tech/list).

- Zero runtime dependencies: Node.js 20+ built-ins (`fetch`, `node:http`, `node:util` `parseArgs`).
- No external credentials needed for the test-suite (tests run against a local mock HTTP server).

## Usage

```bash
# OpenAI-compatible provider
node tools/malibu-probe/bin/malibu-probe.mjs \
  --base-url https://api.example-provider.com \
  --model my-model \
  --api-key "$PROVIDER_API_KEY"

# Malibu Exchange (OpenAI-compatible + Anthropic-compatible endpoints)
node tools/malibu-probe/bin/malibu-probe.mjs \
  --base-url https://exchange.malibu.tech/v1 \
  --model deepseek-v4.1-flash-1214 \
  --api-key "$MALIBU_API_KEY" \
  --vision --anthropic --anthropic-auth bearer

# Anthropic-compatible gateway expecting x-api-key (default --anthropic-auth)
node tools/malibu-probe/bin/malibu-probe.mjs \
  --base-url https://api.anthropic.example --model claude-compatible \
  --anthropic --anthropic-auth x-api-key
```

Or via the package bin: `cd tools/malibu-probe && node ./bin/malibu-probe.mjs ...` (the package is not published to npm).

### Options

| Option | Description |
| --- | --- |
| `--base-url <url>` | Provider base URL. `https://host` or `https://host/v1` both work; `/v1` is appended when missing. |
| `--model <id>` | Model id to test; it must be listed by `GET /v1/models`. |
| `--api-key <key>` | API key. Alternatively set `MALIBU_PROBE_API_KEY` or `OPENAI_API_KEY`. The key is never printed (redacted as `***` if a server echoes it). |
| `--vision` | Run the optional vision check with a tiny inline base64 PNG. |
| `--anthropic` | Run the optional Anthropic `POST /v1/messages` check. |
| `--anthropic-auth <mode>` | Auth header for `/v1/messages`: `x-api-key` (default), `bearer`, or `both`. Always sends `anthropic-version: 2023-06-01`. |
| `--timeout <ms>` | Per-request timeout (default `60000`). Applies to regular and streaming requests. |
| `-h`, `--help` | Show help. |

Prefer environment variables over `--api-key` to keep keys out of shell history.

## Checks

| Check | Required | What it verifies |
| --- | --- | --- |
| `models` | yes | `GET /v1/models` succeeds, returns an OpenAI-style `{data:[...]}` list and includes the requested model. |
| `chat.completion` | yes | Non-streaming `POST /v1/chat/completions` returns a non-empty assistant message and a `finish_reason`. |
| `chat.stream` | yes | Streaming SSE with `stream_options.include_usage: true`: incremental content chunks, exactly one clean `finish_reason`, no content after it, and a `usage` object with `prompt_tokens`/`completion_tokens`. Reports TTFT (ms, first content delta) and approximate tok/s (`completion_tokens / decode time`). |
| `tools` | yes | Tool calling with an OpenAI `tools` schema (`get_weather` with a required `city`) returns `tool_calls` whose `function.arguments` is valid JSON. |
| `tool_choice.none` | yes | With `tool_choice: "none"` the response contains no `tool_calls`. |
| `response_format.json` | yes | `response_format: {"type":"json_object"}` returns message content that parses as a JSON object. |
| `reasoning_effort.none` | yes | `reasoning_effort: "none"` is accepted and produces no reasoning leakage (`reasoning_content`, `reasoning`, `<think>` tags or `reasoning_tokens > 0` in usage). |
| `vision` | optional (`--vision`) | A 1x1 inline base64 PNG sent as an `image_url` content part is accepted and answered. |
| `anthropic.messages` | optional (`--anthropic`) | `POST /v1/messages` returns an Anthropic message with text content and token usage. |

## Output

```
malibu-probe
Base URL : https://api.example-provider.com/v1
Model    : my-model
Checks   : 7 (7 required)

Check                  Result  TTFT (ms)  tok/s   Details
---------------------  ------  ---------  ------  ------------------------------------------------
models                 PASS    -          -       model listed (4 model(s))
chat.completion        PASS    -          182.4   finish_reason=stop; content="OK"
chat.stream            PASS    142        48.7    5 content chunk(s); finish_reason=stop; usage 12/24 tokens
tools                  PASS    -          91.0    get_weather arguments={"city":"Paris"}
tool_choice.none       PASS    -          -       no tool_calls returned
response_format.json   PASS    -          -       valid JSON object: {"ok":true}
reasoning_effort.none  PASS    -          -       no reasoning leakage

7 passed, 0 failed
```

- `TTFT (ms)` is measured for streaming checks (`-` for non-streaming requests).
- `tok/s` is approximate: `completion_tokens / (end - first token)` for streams and `completion_tokens / total time` for non-streaming responses.
- Exit code `0` when every executed check passes, `1` when any executed check fails (including optional checks you enabled), `2` on usage errors.

## Tests

```bash
cd tools/malibu-probe
node --test test/*.test.mjs   # or: npm test
```

The suite starts a local mock provider (`test/mock-server.mjs`) and exercises the CLI end to end (pass path, each individual failure mode, unauthorized responses with key redaction, timeout/usage errors, `--vision`, `--anthropic` auth modes) without any external credentials.

## Notes

- `GET /v1/models`, `POST /v1/chat/completions` and (optional) `POST /v1/messages` are resolved relative to the normalized `/v1` API root.
- Non-2xx responses fail the corresponding check with `HTTP <status>` and a truncated body excerpt.
- Request bodies follow the OpenAI chat-completions wire format; `tools` uses `tool_choice: "auto"` for the tool check and `"none"` for the compliance check.
- The API key is injected into headers only and is redacted from the rendered table.
