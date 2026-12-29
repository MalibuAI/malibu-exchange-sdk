import crypto from "node:crypto";

import { describeError, readSse, requestJson, timeoutSignal } from "./http.mjs";

/** Tiny inline 1x1 red PNG used by the optional --vision check. */
export const PNG_1X1_RED_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const OPENAI_FINISH_REASONS = new Set(["stop", "length", "tool_calls", "content_filter", "function_call"]);

/** Long, cache-friendly prompt used by the optional --check-cache-report probe. */
export const CACHE_PROBE_PROMPT = [
  "You are verifying prompt-cache reporting on an OpenAI-compatible inference server.",
  "Read the following reference notes carefully, then reply with the single word OK.",
  "",
  "Reference notes:",
  "A prefix cache stores previously processed prompt tokens so a later request with the same",
  "leading tokens can skip recomputation. Servers that expose prompt-cache telemetry report",
  "the number of cached prompt tokens in usage details for every response, including zero",
  "when a request misses the cache. Cache salts isolate one tenant's cached prefixes from",
  "another's, so a request carrying a fresh random salt must not observe cached tokens",
  "from requests that used a different salt.",
].join("\n");

/** Fresh 256-bit cache_salt sequence: cold, hit, cold, hit, hit (when prefix caching is active). */
export const CACHE_SALT_SEQUENCE = ["A", "A", "B", "B", "A"];

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city.",
    parameters: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name" },
      },
      required: ["city"],
      additionalProperties: false,
    },
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function snippet(text, max = 120) {
  const collapsed = String(text).replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 3)}...` : collapsed;
}

function authHeaders(apiKey, extra = {}) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...extra,
  };
}

function httpFailure(response) {
  const body = response.text ? snippet(response.text, 100) : "";
  return `HTTP ${response.status}${body ? `: ${body}` : ""}`;
}

function usageTokens(json) {
  if (!isPlainObject(json) || !isPlainObject(json.usage)) {
    return null;
  }
  const { prompt_tokens: prompt, completion_tokens: completion } = json.usage;
  if (typeof prompt !== "number" || typeof completion !== "number") {
    return null;
  }
  return { prompt, completion };
}

function pass(name, details, extra = {}) {
  return { name, passed: true, details, ...extra };
}

function fail(name, details, extra = {}) {
  return { name, passed: false, details, ...extra };
}

function failure(name, error, timeoutMs) {
  return fail(name, `error: ${describeError(error, undefined, timeoutMs)}`);
}

async function guarded(name, timeoutMs, fn) {
  try {
    return await fn();
  } catch (error) {
    return failure(name, error, timeoutMs);
  }
}

async function checkModels(ctx) {
  return guarded("models", ctx.timeoutMs, async () => {
    const response = await requestJson({
      url: `${ctx.rootUrl}/models`,
      method: "GET",
      headers: authHeaders(ctx.apiKey),
      timeoutMs: ctx.timeoutMs,
    });
    if (!response.ok) {
      return fail("models", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json) || !Array.isArray(response.json.data)) {
      return fail("models", "response is not an OpenAI-style models list");
    }
    const ids = response.json.data
      .map((item) => (isPlainObject(item) && typeof item.id === "string" ? item.id : null))
      .filter((id) => id !== null);
    if (!ids.includes(ctx.model)) {
      return fail("models", `model ${ctx.model} not listed (${ids.length} model(s) returned)`);
    }
    return pass("models", `model listed (${ids.length} model(s))`);
  });
}

async function checkChatNonStream(ctx) {
  return guarded("chat.completion", ctx.timeoutMs, async () => {
    const response = await requestJson({
      url: `${ctx.rootUrl}/chat/completions`,
      method: "POST",
      headers: authHeaders(ctx.apiKey),
      timeoutMs: ctx.timeoutMs,
      body: {
        model: ctx.model,
        messages: [{ role: "user", content: "Reply with the single word OK." }],
        max_tokens: 16,
        stream: false,
      },
    });
    if (!response.ok) {
      return fail("chat.completion", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json)) {
      return fail("chat.completion", "response is not a JSON object");
    }
    const choice = Array.isArray(response.json.choices) ? response.json.choices[0] : undefined;
    const message = isPlainObject(choice) ? choice.message : undefined;
    if (!isPlainObject(message)) {
      return fail("chat.completion", "missing choices[0].message");
    }
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) {
      return fail("chat.completion", "empty assistant message content");
    }
    if (typeof choice.finish_reason !== "string" || !choice.finish_reason) {
      return fail("chat.completion", "missing finish_reason");
    }
    const tokens = usageTokens(response.json);
    const tokPerSec =
      tokens && tokens.completion > 0 && response.ms > 0
        ? tokens.completion / (response.ms / 1000)
        : undefined;
    return pass(
      "chat.completion",
      `finish_reason=${choice.finish_reason}; content=${JSON.stringify(snippet(content, 40))}`,
      { tokPerSec },
    );
  });
}

async function checkChatStream(ctx) {
  const name = "chat.stream";
  return guarded(name, ctx.timeoutMs, async () => {
    const { signal, cancel, timedOut } = timeoutSignal(ctx.timeoutMs);
    const started = performance.now();
    try {
      const response = await fetch(`${ctx.rootUrl}/chat/completions`, {
        method: "POST",
        headers: authHeaders(ctx.apiKey, { Accept: "text/event-stream" }),
        body: JSON.stringify({
          model: ctx.model,
          messages: [{ role: "user", content: "Count from 1 to 5, separated by commas." }],
          max_tokens: 32,
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal,
      });
      if (!response.ok) {
        const text = await response.text();
        return fail(name, httpFailure({ status: response.status, text }));
      }
      if (!response.body) {
        return fail(name, "streaming response has no body");
      }

      let chunkCount = 0;
      let contentChunkCount = 0;
      let firstContentMs;
      let finishReason;
      let finishReasonCount = 0;
      let contentAfterFinish = false;
      let usage;

      for await (const event of readSse(response.body)) {
        const data = event.data.trim();
        if (!data || data === "[DONE]") {
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch (error) {
          return fail(name, `invalid SSE JSON chunk: ${error.message}`);
        }
        if (!isPlainObject(parsed)) {
          return fail(name, "SSE chunk is not a JSON object");
        }
        chunkCount += 1;
        if (isPlainObject(parsed.usage)) {
          usage = parsed.usage;
        }
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const choice = choices.length > 0 && isPlainObject(choices[0]) ? choices[0] : undefined;
        if (!choice) {
          continue;
        }
        const delta = isPlainObject(choice.delta) ? choice.delta : {};
        const hasContent =
          (typeof delta.content === "string" && delta.content.length > 0) ||
          (Array.isArray(delta.content) && delta.content.length > 0);
        if (hasContent) {
          if (firstContentMs === undefined) {
            firstContentMs = performance.now() - started;
          }
          if (finishReason !== undefined && finishReason !== null) {
            contentAfterFinish = true;
          }
          contentChunkCount += 1;
        }
        if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
          finishReason = choice.finish_reason;
          finishReasonCount += 1;
        }
      }

      const ended = performance.now();
      if (chunkCount === 0) {
        return fail(name, "no SSE chunks received");
      }
      if (contentChunkCount === 0) {
        return fail(name, "no incremental content deltas received");
      }
      if (finishReasonCount === 0) {
        return fail(name, "missing finish_reason");
      }
      if (finishReasonCount > 1) {
        return fail(name, `finish_reason appeared ${finishReasonCount} times`);
      }
      if (contentAfterFinish) {
        return fail(name, "content delta arrived after finish_reason");
      }
      if (!OPENAI_FINISH_REASONS.has(finishReason)) {
        return fail(name, `unexpected finish_reason ${JSON.stringify(finishReason)}`);
      }
      if (!isPlainObject(usage)) {
        return fail(name, "missing usage object (stream_options.include_usage)");
      }
      if (typeof usage.prompt_tokens !== "number" || typeof usage.completion_tokens !== "number") {
        return fail(name, "usage object is missing prompt_tokens or completion_tokens");
      }
      const decodeMs = ended - (firstContentMs === undefined ? started : firstContentMs + started);
      const tokPerSec =
        usage.completion_tokens > 0 && decodeMs > 0
          ? usage.completion_tokens / (decodeMs / 1000)
          : undefined;
      return pass(
        name,
        `${contentChunkCount} content chunk(s); finish_reason=${finishReason}; usage ${usage.prompt_tokens}/${usage.completion_tokens} tokens`,
        { ttftMs: firstContentMs, tokPerSec },
      );
    } catch (error) {
      if (timedOut()) {
        return fail(name, `error: timeout after ${ctx.timeoutMs} ms`);
      }
      return fail(name, `error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      cancel();
    }
  });
}

async function checkTools(ctx) {
  return guarded("tools", ctx.timeoutMs, async () => {
    const response = await requestJson({
      url: `${ctx.rootUrl}/chat/completions`,
      method: "POST",
      headers: authHeaders(ctx.apiKey),
      timeoutMs: ctx.timeoutMs,
      body: {
        model: ctx.model,
        messages: [
          {
            role: "user",
            content: "Call the get_weather tool for Paris. Use the tool; do not answer without calling it.",
          },
        ],
        tools: [WEATHER_TOOL],
        tool_choice: "auto",
        max_tokens: 64,
        stream: false,
      },
    });
    if (!response.ok) {
      return fail("tools", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json)) {
      return fail("tools", "response is not a JSON object");
    }
    const choice = Array.isArray(response.json.choices) ? response.json.choices[0] : undefined;
    const message = isPlainObject(choice) ? choice.message : undefined;
    if (!isPlainObject(message)) {
      return fail("tools", "missing choices[0].message");
    }
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (toolCalls.length === 0) {
      return fail("tools", "response did not return tool_calls for the offered tool");
    }
    const call = toolCalls[0];
    const fn = isPlainObject(call) && isPlainObject(call.function) ? call.function : undefined;
    if (!fn) {
      return fail("tools", "tool_calls[0].function is missing");
    }
    if (fn.name !== "get_weather") {
      return fail("tools", `unexpected tool name ${JSON.stringify(fn.name)}`);
    }
    if (typeof fn.arguments !== "string") {
      return fail("tools", "tool call arguments is not a string");
    }
    let parsedArgs;
    try {
      parsedArgs = JSON.parse(fn.arguments);
    } catch (error) {
      return fail("tools", `tool arguments are not valid JSON: ${error.message}`);
    }
    if (!isPlainObject(parsedArgs)) {
      return fail("tools", "tool arguments must be a JSON object");
    }
    const tokens = usageTokens(response.json);
    const tokPerSec =
      tokens && tokens.completion > 0 && response.ms > 0
        ? tokens.completion / (response.ms / 1000)
        : undefined;
    return pass("tools", `get_weather arguments=${snippet(fn.arguments, 60)}`, { tokPerSec });
  });
}

async function checkToolChoiceNone(ctx) {
  return guarded("tool_choice.none", ctx.timeoutMs, async () => {
    const response = await requestJson({
      url: `${ctx.rootUrl}/chat/completions`,
      method: "POST",
      headers: authHeaders(ctx.apiKey),
      timeoutMs: ctx.timeoutMs,
      body: {
        model: ctx.model,
        messages: [{ role: "user", content: "Use the get_weather tool to check the weather in Paris." }],
        tools: [WEATHER_TOOL],
        tool_choice: "none",
        max_tokens: 32,
        stream: false,
      },
    });
    if (!response.ok) {
      return fail("tool_choice.none", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json)) {
      return fail("tool_choice.none", "response is not a JSON object");
    }
    const choice = Array.isArray(response.json.choices) ? response.json.choices[0] : undefined;
    const message = isPlainObject(choice) ? choice.message : undefined;
    if (!isPlainObject(message)) {
      return fail("tool_choice.none", "missing choices[0].message");
    }
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (toolCalls.length > 0) {
      return fail("tool_choice.none", `tool_choice=none returned ${toolCalls.length} tool_call(s)`);
    }
    return pass("tool_choice.none", "no tool_calls returned");
  });
}

async function checkResponseFormat(ctx) {
  return guarded("response_format.json", ctx.timeoutMs, async () => {
    const response = await requestJson({
      url: `${ctx.rootUrl}/chat/completions`,
      method: "POST",
      headers: authHeaders(ctx.apiKey),
      timeoutMs: ctx.timeoutMs,
      body: {
        model: ctx.model,
        messages: [
          {
            role: "user",
            content: 'Reply with a JSON object of the form {"ok":true} and nothing else.',
          },
        ],
        response_format: { type: "json_object" },
        max_tokens: 32,
        stream: false,
      },
    });
    if (!response.ok) {
      return fail("response_format.json", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json)) {
      return fail("response_format.json", "response is not a JSON object");
    }
    const choice = Array.isArray(response.json.choices) ? response.json.choices[0] : undefined;
    const message = isPlainObject(choice) ? choice.message : undefined;
    const content =
      isPlainObject(message) && typeof message.content === "string" ? message.content.trim() : "";
    if (!content) {
      return fail("response_format.json", "empty assistant message content");
    }
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      return fail("response_format.json", `content is not valid JSON: ${snippet(content, 80)}`);
    }
    if (!isPlainObject(parsed)) {
      return fail("response_format.json", `content is JSON but not an object: ${snippet(content, 60)}`);
    }
    return pass("response_format.json", `valid JSON object: ${snippet(content, 60)}`);
  });
}

async function checkReasoningNone(ctx) {
  return guarded("reasoning_effort.none", ctx.timeoutMs, async () => {
    const response = await requestJson({
      url: `${ctx.rootUrl}/chat/completions`,
      method: "POST",
      headers: authHeaders(ctx.apiKey),
      timeoutMs: ctx.timeoutMs,
      body: {
        model: ctx.model,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        reasoning_effort: "none",
        max_tokens: 24,
        stream: false,
      },
    });
    if (!response.ok) {
      return fail("reasoning_effort.none", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json)) {
      return fail("reasoning_effort.none", "response is not a JSON object");
    }
    const choice = Array.isArray(response.json.choices) ? response.json.choices[0] : undefined;
    const message = isPlainObject(choice) ? choice.message : undefined;
    if (!isPlainObject(message)) {
      return fail("reasoning_effort.none", "missing choices[0].message");
    }
    const leaks = [];
    if (typeof message.reasoning_content === "string" && message.reasoning_content.trim()) {
      leaks.push("message.reasoning_content is non-empty");
    }
    if (typeof message.reasoning === "string" && message.reasoning.trim()) {
      leaks.push("message.reasoning is non-empty");
    }
    const content = typeof message.content === "string" ? message.content : "";
    if (!content.trim()) {
      return fail("reasoning_effort.none", "empty assistant message content");
    }
    if (/<\/?think>/i.test(content)) {
      leaks.push("content contains think tags");
    }
    const usage = isPlainObject(response.json.usage) ? response.json.usage : undefined;
    if (usage) {
      if (typeof usage.reasoning_tokens === "number" && usage.reasoning_tokens > 0) {
        leaks.push(`usage.reasoning_tokens=${usage.reasoning_tokens}`);
      }
      const details = isPlainObject(usage.completion_tokens_details)
        ? usage.completion_tokens_details
        : undefined;
      if (
        details &&
        typeof details.reasoning_tokens === "number" &&
        details.reasoning_tokens > 0
      ) {
        leaks.push(`usage.completion_tokens_details.reasoning_tokens=${details.reasoning_tokens}`);
      }
    }
    if (leaks.length > 0) {
      return fail("reasoning_effort.none", `reasoning leakage with reasoning_effort=none: ${leaks.join("; ")}`);
    }
    return pass("reasoning_effort.none", "no reasoning leakage");
  });
}

/**
 * Extract an explicit cached_tokens count from an OpenAI-style usage object.
 * Prefers the standard usage.prompt_tokens_details.cached_tokens field and
 * falls back to a flattened usage.cached_tokens field.
 */
export function extractCachedTokens(usage) {
  if (!isPlainObject(usage)) {
    return { present: false };
  }
  const details = usage.prompt_tokens_details;
  if (isPlainObject(details) && Object.hasOwn(details, "cached_tokens")) {
    return { present: true, value: details.cached_tokens, path: "usage.prompt_tokens_details.cached_tokens" };
  }
  if (Object.hasOwn(usage, "cached_tokens")) {
    return { present: true, value: usage.cached_tokens, path: "usage.cached_tokens" };
  }
  return { present: false };
}

async function checkCacheReport(ctx) {
  const name = "cache.report";
  return guarded(name, ctx.timeoutMs, async () => {
    const saltA = crypto.randomBytes(32).toString("base64url");
    const saltB = crypto.randomBytes(32).toString("base64url");
    const salts = { A: saltA, B: saltB };
    const calls = [];

    for (let index = 0; index < CACHE_SALT_SEQUENCE.length; index += 1) {
      const response = await requestJson({
        url: `${ctx.rootUrl}/chat/completions`,
        method: "POST",
        headers: authHeaders(ctx.apiKey),
        timeoutMs: ctx.timeoutMs,
        body: {
          model: ctx.model,
          messages: [{ role: "user", content: CACHE_PROBE_PROMPT }],
          max_tokens: 8,
          stream: false,
          cache_salt: salts[CACHE_SALT_SEQUENCE[index]],
        },
      });
      const label = `call ${index + 1}`;
      if (!response.ok) {
        return fail(name, `${label}: ${httpFailure(response)}`);
      }
      if (response.jsonError || !isPlainObject(response.json)) {
        return fail(name, `${label}: response is not a JSON object`);
      }
      const usage = isPlainObject(response.json.usage) ? response.json.usage : undefined;
      if (!usage) {
        return fail(name, `${label}: missing usage object`);
      }
      const promptTokens = usage.prompt_tokens;
      if (!Number.isInteger(promptTokens) || promptTokens < 0) {
        return fail(name, `${label}: usage.prompt_tokens is missing or not a non-negative integer`);
      }
      const cached = extractCachedTokens(usage);
      if (!cached.present) {
        return fail(name, `${label}: response omitted cached_tokens (usage.prompt_tokens_details.cached_tokens)`);
      }
      if (!Number.isInteger(cached.value) || cached.value < 0) {
        return fail(
          name,
          `${label}: cached_tokens ${JSON.stringify(cached.value)} is not a non-negative integer`,
        );
      }
      if (cached.value > promptTokens) {
        return fail(
          name,
          `${label}: cached_tokens ${cached.value} is out of bounds for prompt_tokens ${promptTokens}`,
        );
      }
      calls.push(cached.value);
    }

    if (calls[0] > 0) {
      return fail(
        name,
        `cache salt isolation failed: call 1 (fresh salt A) reported cached_tokens=${calls[0]}`,
      );
    }
    if (calls[2] > 0) {
      return fail(
        name,
        `cross-salt cache leak: call 3 (fresh salt B) reported cached_tokens=${calls[2]}`,
      );
    }

    const repeatCalls = [
      [1, "call 2 (salt A repeat)"],
      [3, "call 4 (salt B repeat)"],
      [4, "call 5 (salt A repeat)"],
    ];
    const hits = repeatCalls.map(([index]) => calls[index] > 0);
    if (hits.some(Boolean)) {
      const missing = repeatCalls
        .filter((_, position) => !hits[position])
        .map(([index]) => `call ${index + 1}`);
      if (missing.length > 0) {
        return fail(
          name,
          `prefix caching active but expected cache hit missing on ${missing.join(", ")}; cached_tokens=[${calls.join(",")}]`,
        );
      }
      return pass(
        name,
        `cached_tokens=[${calls.join(",")}]; cache hits on repeat calls 2, 4 and 5; salts redacted`,
      );
    }
    return pass(
      name,
      `cached_tokens=[${calls.join(",")}]; explicit field on every call; prefix caching not observed; salts redacted`,
    );
  });
}

async function checkVision(ctx) {
  return guarded("vision", ctx.timeoutMs, async () => {
    const response = await requestJson({
      url: `${ctx.rootUrl}/chat/completions`,
      method: "POST",
      headers: authHeaders(ctx.apiKey),
      timeoutMs: ctx.timeoutMs,
      body: {
        model: ctx.model,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is the dominant color of this image? Answer with one word." },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${PNG_1X1_RED_BASE64}` },
              },
            ],
          },
        ],
        max_tokens: 16,
        stream: false,
      },
    });
    if (!response.ok) {
      return fail("vision", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json)) {
      return fail("vision", "response is not a JSON object");
    }
    const choice = Array.isArray(response.json.choices) ? response.json.choices[0] : undefined;
    const message = isPlainObject(choice) ? choice.message : undefined;
    const content =
      isPlainObject(message) && typeof message.content === "string" ? message.content.trim() : "";
    if (!content) {
      return fail("vision", "empty assistant message content for the image input");
    }
    return pass("vision", `image accepted; answer=${snippet(content, 40)}`);
  });
}

async function checkAnthropic(ctx) {
  return guarded("anthropic.messages", ctx.timeoutMs, async () => {
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (ctx.anthropicAuth === "x-api-key" || ctx.anthropicAuth === "both") {
      headers["x-api-key"] = ctx.apiKey;
    }
    if (ctx.anthropicAuth === "bearer" || ctx.anthropicAuth === "both") {
      headers.Authorization = `Bearer ${ctx.apiKey}`;
    }
    const response = await requestJson({
      url: `${ctx.rootUrl}/messages`,
      method: "POST",
      headers,
      timeoutMs: ctx.timeoutMs,
      body: {
        model: ctx.model,
        max_tokens: 32,
        messages: [{ role: "user", content: "Reply with the single word OK." }],
      },
    });
    if (!response.ok) {
      return fail("anthropic.messages", httpFailure(response));
    }
    if (response.jsonError || !isPlainObject(response.json)) {
      return fail("anthropic.messages", "response is not a JSON object");
    }
    const body = response.json;
    if (body.type !== "message") {
      return fail("anthropic.messages", `unexpected type ${JSON.stringify(body.type)}`);
    }
    if (body.role !== "assistant") {
      return fail("anthropic.messages", `unexpected role ${JSON.stringify(body.role)}`);
    }
    const blocks = Array.isArray(body.content) ? body.content : [];
    const textBlock = blocks.find(
      (block) => isPlainObject(block) && block.type === "text" && typeof block.text === "string" && block.text.trim(),
    );
    if (!textBlock) {
      return fail("anthropic.messages", "content has no non-empty text block");
    }
    const usage = isPlainObject(body.usage) ? body.usage : undefined;
    if (
      !usage ||
      typeof usage.input_tokens !== "number" ||
      typeof usage.output_tokens !== "number"
    ) {
      return fail("anthropic.messages", "usage is missing input_tokens or output_tokens");
    }
    const tokPerSec =
      usage.output_tokens > 0 && response.ms > 0 ? usage.output_tokens / (response.ms / 1000) : undefined;
    return pass(
      "anthropic.messages",
      `type=message; ${blocks.length} content block(s); usage ${usage.input_tokens}/${usage.output_tokens} tokens`,
      { tokPerSec },
    );
  });
}

/** Run all required checks plus optional `--vision` / `--anthropic` checks. */
export async function runChecks(ctx) {
  const results = [];
  results.push(await checkModels(ctx));
  results.push(await checkChatNonStream(ctx));
  results.push(await checkChatStream(ctx));
  results.push(await checkTools(ctx));
  results.push(await checkToolChoiceNone(ctx));
  results.push(await checkResponseFormat(ctx));
  results.push(await checkReasoningNone(ctx));
  if (ctx.checkCacheReport) {
    results.push(await checkCacheReport(ctx));
  }
  if (ctx.vision) {
    results.push(await checkVision(ctx));
  }
  if (ctx.anthropic) {
    results.push(await checkAnthropic(ctx));
  }
  return results;
}
