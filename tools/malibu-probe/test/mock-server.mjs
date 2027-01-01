import http from "node:http";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res, status, payload, headers = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function errorBody(code, message) {
  return { error: { code, message } };
}

function chatCompletion(model, message, finishReason = "stop", usage = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1766202000,
    model,
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finishReason }],
    usage,
  };
}

/** A valid Anthropic event stream: a thinking block, then text or a tool call in two parts. */
function anthropicEvents(body, toolInput) {
  const tool = Array.isArray(body.tools);
  const json = JSON.stringify(toolInput);
  const block = tool ? { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } : { type: "text", text: "" };
  const parts = tool
    ? [json.slice(0, 4), json.slice(4)].map((partial_json) => ({ type: "input_json_delta", partial_json }))
    : ["1, 2", ", 3"].map((text) => ({ type: "text_delta", text }));
  const usage = { input_tokens: 9, output_tokens: 1, cache_creation_input_tokens: null, cache_read_input_tokens: 0 };
  return [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], usage } },
    { type: "ping" },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hm." } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: block },
    ...parts.map((delta) => ({ type: "content_block_delta", index: 1, delta })),
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 12 } },
    { type: "message_stop" },
  ].map((data) => ({ event: data.type, data }));
}

/**
 * Local mock provider for malibu-probe tests.
 * Exposes `url`, `state.scenario` and `state.requests`.
 */
export async function startMockServer() {
  const state = { requests: [], scenario: "happy" };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = null;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    state.requests.push(record);
    const scenario = state.scenario;

    if (scenario === "unauthorized") {
      const presented = req.headers.authorization || req.headers["x-api-key"] || "(none)";
      sendJson(res, 401, errorBody("unauthorized", `${state.errorPrefix ?? "invalid api key"}: ${presented}`));
      return;
    }

    if (req.method === "GET" && req.url === "/v1/models") {
      if (!req.headers.authorization || !req.headers.authorization.startsWith("Bearer ")) {
        sendJson(res, 401, errorBody("unauthorized", "missing bearer token"));
        return;
      }
      const data =
        scenario === "missing_model"
          ? [{ id: "test-model-2", object: "model" }]
          : [
              { id: "test-model-1", object: "model" },
              { id: "test-model-2", object: "model" },
            ];
      sendJson(res, 200, { object: "list", data });
      return;
    }

    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (!req.headers.authorization || !req.headers.authorization.startsWith("Bearer ")) {
        sendJson(res, 401, errorBody("unauthorized", "missing bearer token"));
        return;
      }
      const model = body?.model ?? "unknown-model";

      if (body?.cache_salt !== undefined) {
        if (state.cacheScenario !== scenario) {
          state.cacheScenario = scenario;
          state.cacheSeen = new Set();
          state.cacheCount = 0;
        }
        const salt = body.cache_salt;
        const repeat = state.cacheSeen.has(salt);
        const anySeen = state.cacheSeen.size > 0;
        state.cacheSeen.add(salt);
        state.cacheCount += 1;
        let cached = repeat ? 16 : 0;
        if (scenario === "cache_cross_salt_leak") {
          cached = anySeen ? 16 : 0;
        } else if (scenario === "cache_partial_hits") {
          cached = repeat && state.cacheCount !== 2 ? 16 : 0;
        }
        const usage = { prompt_tokens: 24, completion_tokens: 2, total_tokens: 26 };
        if (scenario === "cache_out_of_bounds") {
          usage.prompt_tokens_details = { cached_tokens: 25 };
        } else if (scenario === "cache_flat_field") {
          usage.cached_tokens = cached;
        } else if (scenario !== "cache_omitted") {
          usage.prompt_tokens_details = { cached_tokens: cached };
        }
        sendJson(
          res,
          200,
          chatCompletion(model, { content: "cache-probe-completion-sentinel" }, "stop", usage),
        );
        return;
      }

      if (body?.stream === true) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "x-ce-job-id": "probe-mock-job",
        });
        const roleChunk = {
          id: "chatcmpl-stream",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        };
        const contentA = {
          id: "chatcmpl-stream",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: { content: "1, " }, finish_reason: null }],
        };
        const contentB = {
          id: "chatcmpl-stream",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: { content: "2" }, finish_reason: null }],
        };
        const finishChunk = {
          id: "chatcmpl-stream",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        };
        const usageChunk = {
          id: "chatcmpl-stream",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
        };
        const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        send(roleChunk);
        await sleep(10);
        send(contentA);
        send(contentB);
        if (scenario === "no_finish_reason") {
          send(usageChunk);
        } else if (scenario === "content_after_finish") {
          send(finishChunk);
          send(contentB);
          send(usageChunk);
        } else if (scenario === "no_usage") {
          send(finishChunk);
        } else {
          send(finishChunk);
          send(usageChunk);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (Array.isArray(body?.tools) && body?.tool_choice === "none") {
        if (scenario === "tool_choice_none_violation") {
          sendJson(
            res,
            200,
            chatCompletion(
              model,
              {
                content: null,
                tool_calls: [
                  {
                    id: "call_none_1",
                    type: "function",
                    function: { name: "get_weather", arguments: '{"city":"Paris"}' },
                  },
                ],
              },
              "tool_calls",
            ),
          );
          return;
        }
        sendJson(res, 200, chatCompletion(model, { content: "Tools are disabled." }));
        return;
      }

      if (Array.isArray(body?.tools)) {
        const args = scenario === "bad_tool_args" ? "{not json" : '{"city":"Paris"}';
        sendJson(
          res,
          200,
          chatCompletion(
            model,
            {
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "get_weather", arguments: args },
                },
              ],
            },
            "tool_calls",
          ),
        );
        return;
      }

      if (body?.response_format?.type === "json_object") {
        const content = scenario === "non_json_content" ? 'Sure! {"ok":true}' : '{"ok":true}';
        sendJson(res, 200, chatCompletion(model, { content }));
        return;
      }

      if (body?.reasoning_effort === "none") {
        if (scenario === "reasoning_leak") {
          sendJson(
            res,
            200,
            chatCompletion(model, {
              content: "<think>Let me reason about this.</think>OK",
              reasoning_content: "Let me reason about this.",
            }),
          );
          return;
        }
        if (scenario === "reasoning_usage_leak") {
          sendJson(
            res,
            200,
            chatCompletion(
              model,
              { content: "OK" },
              "stop",
              {
                prompt_tokens: 5,
                completion_tokens: 10,
                total_tokens: 15,
                completion_tokens_details: { reasoning_tokens: 7 },
              },
            ),
          );
          return;
        }
        sendJson(res, 200, chatCompletion(model, { content: "OK" }));
        return;
      }

      const firstMessage = Array.isArray(body?.messages) ? body.messages[0] : undefined;
      if (Array.isArray(firstMessage?.content)) {
        if (scenario === "vision_fail") {
          sendJson(res, 400, errorBody("unsupported_image", "image input is not supported"));
          return;
        }
        sendJson(res, 200, chatCompletion(model, { content: "red" }));
        return;
      }

      sendJson(res, 200, chatCompletion(model, { content: "OK" }));
      return;
    }

    if (req.method === "POST" && req.url === "/v1/messages") {
      if (!req.headers["anthropic-version"]) {
        sendJson(res, 400, errorBody("invalid_request", "missing anthropic-version header"));
        return;
      }
      if (!req.headers["x-api-key"] && !req.headers.authorization) {
        sendJson(res, 401, errorBody("unauthorized", "missing credentials"));
        return;
      }
      if (scenario === "anthropic_fail") {
        sendJson(res, 500, errorBody("server_error", "anthropic endpoint unavailable"));
        return;
      }
      const toolInput = state.toolInput ?? { city: "Paris" };
      if (body?.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = anthropicEvents(body, toolInput);
        for (const { event, data } of state.editStream ? state.editStream(events, body) : events) {
          res.write(`${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
          await sleep(1);
        }
        res.end();
        return;
      }
      if (body?.tools) {
        sendJson(res, 200, {
          id: "msg_mock",
          type: "message",
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: toolInput }],
          stop_reason: "tool_use",
          usage: { input_tokens: 8, output_tokens: 2 },
          ...state.toolReply,
        });
        return;
      }
      sendJson(res, 200, {
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model: body?.model ?? "unknown-model",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 8, output_tokens: 2, ...state.messageUsage },
      });
      return;
    }

    sendJson(res, 404, errorBody("not_found", `unexpected route ${req.method} ${req.url}`));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
