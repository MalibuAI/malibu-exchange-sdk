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
  --vision --check-anthropic --anthropic-auth bearer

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
| `--anthropic` | Run the optional Anthropic `POST /v1/messages` check (`anthropic.messages` only). |
| `--check-anthropic` | Run [all Anthropic checks](#anthropic-dialect---check-anthropic): plain, streaming and tool calls. |
| `--anthropic-auth <mode>` | Auth header for `/v1/messages`: `x-api-key` (default), `bearer`, or `both`. Always sends `anthropic-version: 2023-06-01`. |
| `--check-cache-report` | Also run the optional `cache.report` prompt-cache reporting check (five calls with fresh 256-bit `cache_salt` values in order A, A, B, B, A). |
| `--timeout <ms>` | Per-request timeout (default `60000`). Applies to regular and streaming requests. |
| `--describe` | Print a machine-readable JSON document (flags, types, required/default values, exit codes, checks and output fields) and exit `0`. Needs no network access and no API key. |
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
| `anthropic.messages` | optional (`--anthropic` or `--check-anthropic`) | `POST /v1/messages` returns an Anthropic message with text content and token usage. |
| `anthropic.stream` | optional (`--check-anthropic`) | Streaming `POST /v1/messages` sends its events in the documented order, with text and token usage. |
| `anthropic.tools` | optional (`--check-anthropic`) | A tool call returns a `tool_use` block with an `id`, a `name` and the required input, and `stop_reason: "tool_use"`. |
| `anthropic.tools.stream` | optional (`--check-anthropic`) | The same tool call as a stream, whose `input_json_delta` parts join into valid JSON. |
| `cache.report` | optional (`--check-cache-report`) | Five identical `POST /v1/chat/completions` calls with fresh 256-bit `cache_salt` values in order A, A, B, B, A. Requires an explicit, in-bounds `cached_tokens` on every response (`usage.prompt_tokens_details.cached_tokens`, or flattened `usage.cached_tokens`). Fails if a response omits the field, reports an out-of-bounds value (`> prompt_tokens`), leaks a cache hit onto a fresh salt, or misses an expected hit on a repeat call while prefix caching is active. Never prints raw salts or completion text. |

### Cache-report probing (`--check-cache-report`)

vLLM and SGLang omit cached prompt token details unless launched with
`--enable-prompt-tokens-details` (vLLM) or `--enable-cache-report` (SGLang).
When that telemetry is omitted, cache hits silently report as uncached input
and overbill buyers. `--check-cache-report` adds the optional `cache.report`
check:

1. Generates two fresh random 256-bit salts (`crypto.randomBytes(32)`, base64url) and sends five identical `POST /v1/chat/completions` calls (`stream: false`, same model, messages and `max_tokens`) with top-level `cache_salt` in the order **A, A, B, B, A**.
2. Requires an explicit integer `cached_tokens` on every response — including `0` on misses — from `usage.prompt_tokens_details.cached_tokens` (falling back to a flattened `usage.cached_tokens`), and that it lies between `0` and `usage.prompt_tokens`.
3. Fails if call 1 or call 3 (first use of a fresh salt) reports a hit (cross-salt cache leak), or if prefix caching is active (any repeat call hits) and calls 2, 4 or 5 misses its expected cache hit.
4. If every repeat call reports `0`, the check still passes with a "prefix caching not observed" note; the explicit field is required on all five responses.
5. Raw salts and completion text are never printed: the Details column only shows the numeric `cached_tokens` sequence.

### Anthropic dialect (`--check-anthropic`)

Clients such as Claude Code stream from `/v1/messages`, so a server can pass `--anthropic` and still not work with them. `--check-anthropic` sends four requests. The two streams must follow the [documented event flow](https://platform.claude.com/docs/en/build-with-claude/streaming#event-types):

1. `message_start` comes first and holds an assistant message with a `content` array and a `usage` object.
2. Each content block has a `content_block_start` with the next `index`, its `content_block_delta` events, and a `content_block_stop`. Blocks may overlap, because some gateways close parallel tool calls together.
3. `message_delta` gives the `stop_reason` and a `usage` object, and `message_stop` ends the stream.
4. Each of these events has an `event:` name equal to the `type` in its data. Anthropic SDKs skip events without one.
5. Across those two `usage` objects, `input_tokens` and `output_tokens` are both present. They and the cache fields (`cache_read_input_tokens`, `cache_creation_input_tokens`), when present, are non-negative integers.

`ping`, unknown events and a final `data: [DONE]` are accepted. An `error` event fails the check. The streams and the tool call allow up to 1024 output tokens, so that models can think first. A failure says `cut off by max_tokens` when that was not enough.

The tool checks use `tool_choice: {"type":"auto"}`, so they also fail when the model answers without calling the tool. The required OpenAI checks still run.

### Machine-readable CLI metadata (`--describe`)

`malibu-probe --describe` prints a single JSON document — `name`, `version`,
`description`, `usage`, `exitCodes`, `environment`, `options` (name, flag,
type, required, default, description and `enum`/`short` where relevant),
`checks` and `output` fields — and exits `0` without network access or an API
key. Coding agents can read it instead of scraping `--help`.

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

The suite starts a local mock provider (`test/mock-server.mjs`) and exercises the CLI end to end (pass path, each individual failure mode, unauthorized responses with key redaction, timeout/usage errors, `--vision`, `--anthropic` auth modes, `--check-anthropic` with valid, unusual and broken streams and tool calls, `--check-cache-report` pass/omitted/out-of-bounds/cross-salt/partial-hit/flat-field cases, and `--describe` JSON/flag parity) without any external credentials.

## Notes

- `GET /v1/models`, `POST /v1/chat/completions` and (optional) `POST /v1/messages` are resolved relative to the normalized `/v1` API root.
- Non-2xx responses fail the corresponding check with `HTTP <status>` and a truncated body excerpt.
- Request bodies follow the OpenAI chat-completions wire format; `tools` uses `tool_choice: "auto"` for the tool check and `"none"` for the compliance check.
- The API key is injected into headers only and is redacted from the rendered table.
- `--check-cache-report` sends `cache_salt` as a top-level field of the chat-completions request body; raw salts and completion content are never printed.
