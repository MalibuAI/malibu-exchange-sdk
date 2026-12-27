import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ApiError,
  MalibuClient,
  MalibuError,
  SseDecoder,
  verifyReceiptBundle,
} from "../dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const vectors = JSON.parse(fs.readFileSync(path.join(repoRoot, "vectors", "receipt-v1.json"), "utf8"));

async function startServer(handler) {
  const requests = [];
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
    requests.push(record);
    await handler(record, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function jsonResponse(res, status, payload, headers = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
}

const sampleReceipt = vectors.receipts.find((rc) => rc.name === "vector1_settled");
const sampleChat = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1766202000,
  model: "example-model-v1",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "OK" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
};

const servers = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

test("publicKeys falls back to .well-known/keys.json on 404 and builds a verifying KeyRing", async () => {
  const ring = await (async () => {
    const server = await startServer((record, res) => {
      if (record.url === "/v1/exchange/public-keys") {
        jsonResponse(res, 404, { error: { code: "not_found", message: "no such route" } });
        return;
      }
      if (record.url === "/v1/exchange/.well-known/keys.json") {
        jsonResponse(res, 200, {
          keys: [
            {
              kid: vectors.keys.exchange_kid,
              purpose: "both",
              pubkey_b64: vectors.keys.exchange_pub_b64,
              not_before_ms: 0,
              not_after_ms: null,
              revoked_at_ms: null,
              compromised_at_ms: null,
              status: "active",
            },
          ],
        });
        return;
      }
      jsonResponse(res, 500, { error: { message: "unexpected path" } });
    });
    servers.push(server);
    const client = MalibuClient.anonymous({ baseUrl: server.url });
    const keys = await client.publicKeys();
    assert.equal(keys.length, 1);
    assert.equal(keys[0].kid, vectors.keys.exchange_kid);
    assert.deepEqual(server.requests.map((r) => r.url), [
      "/v1/exchange/public-keys",
      "/v1/exchange/.well-known/keys.json",
    ]);
    return client.keyRing();
  })();

  const verified = verifyReceiptBundle(ring, sampleReceipt, 0);
  assert.equal(verified.core.offer_id, "acme-gpu:example-model-v1-spot");
});

test("publicKeys uses /v1/exchange/public-keys directly when available", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.url, "/v1/exchange/public-keys");
    jsonResponse(res, 200, {
      keys: [{ kid: "live-1", purpose: "receipt", pubkey_b64: vectors.keys.exchange_pub_b64, status: "active" }],
    });
  });
  servers.push(server);
  const client = MalibuClient.anonymous({ baseUrl: server.url });
  const keys = await client.publicKeys();
  assert.equal(keys[0].kid, "live-1");
  assert.equal(server.requests.length, 1);
});

test("markets returns typed summaries", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.url, "/v1/exchange/markets");
    jsonResponse(res, 200, [
      { model_id: "example-model-v1", best_price_micro_usd_per_mtok: 40000, offer_count: 2, has_free: true },
    ]);
  });
  servers.push(server);
  const client = MalibuClient.anonymous({ baseUrl: server.url });
  const markets = await client.markets();
  assert.equal(markets.length, 1);
  assert.equal(markets[0].model_id, "example-model-v1");
  assert.equal(markets[0].has_free, true);
});

test("chatCompletion sends auth, X-CE headers and exchange options and returns metadata", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.method, "POST");
    assert.equal(record.url, "/v1/chat/completions");
    jsonResponse(res, 200, sampleChat, {
      "x-ce-job-id": "job-123",
      "x-ce-buyer-limit-nanos": "5000000000",
      "x-ce-effective-max-tokens": "16",
      "x-ce-remaining-balance-nanos": "4999997617",
      "x-ce-ignored-fields": "temperature, foo",
    });
  });
  servers.push(server);

  const client = new MalibuClient({
    apiKey: "example-key-123",
    baseUrl: `${server.url}/`,
    defaultOptions: { freeOnly: true, tag: "ts-sdk" },
  });
  const { meta, body } = await client.chatCompletionWithMeta(
    {
      model: "example-model-v1",
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 16,
      exchange: { session: { free_only: true } },
    },
    { pinOffer: "offer-abc", freeOnly: false, idempotencyKey: "idem-1", explain: true },
  );

  assert.equal(body.choices[0].message.content, "OK");
  assert.equal(body.usage.total_tokens, 6);
  assert.equal(meta.jobId, "job-123");
  assert.equal(meta.buyerLimitNanos, "5000000000");
  assert.equal(meta.effectiveMaxTokens, "16");
  assert.equal(meta.remainingBalanceNanos, "4999997617");
  assert.deepEqual(meta.ignoredFields, ["temperature", "foo"]);

  const sent = server.requests[0];
  assert.equal(sent.headers.authorization, "Bearer example-key-123");
  assert.equal(sent.headers["x-ce-pin-offer"], "offer-abc");
  assert.equal(sent.headers["x-ce-free-only"], "false");
  assert.equal(sent.headers["x-ce-tag"], "ts-sdk");
  assert.equal(sent.headers["idempotency-key"], "idem-1");
  assert.equal(sent.headers["x-ce-explain"], "true");
  assert.equal(sent.headers.accept, "application/json");
  assert.equal(sent.headers["content-type"], "application/json");
  assert.deepEqual(sent.body, {
    model: "example-model-v1",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 16,
    exchange: { session: { free_only: true } },
  });
});

test("default freeOnly option is sent as X-CE-Free-Only: true when not overridden", async () => {
  const server = await startServer((record, res) => {
    jsonResponse(res, 200, sampleChat);
  });
  servers.push(server);
  const client = new MalibuClient({
    apiKey: "k",
    baseUrl: server.url,
    defaultOptions: { freeOnly: true },
  });
  await client.chatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] });
  assert.equal(server.requests[0].headers["x-ce-free-only"], "true");
  assert.equal(server.requests[0].headers["x-ce-pin-offer"], undefined);
});

test("messages sends Anthropic headers, X-CE headers and decodes the response", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.method, "POST");
    assert.equal(record.url, "/v1/messages");
    jsonResponse(
      res,
      200,
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "example-model-v1",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 9, output_tokens: 2 },
      },
      { "x-ce-job-id": "job-msg-1" },
    );
  });
  servers.push(server);

  const client = new MalibuClient({ apiKey: "example-key-456", baseUrl: server.url });
  const { meta, body } = await client.messagesWithMeta(
    {
      model: "example-model-v1",
      max_tokens: 32,
      messages: [{ role: "user", content: "Say OK" }],
    },
    { freeOnly: true, pinOffer: "offer-xyz", anthropicBeta: "prompt-caching-2024-07-31" },
  );

  assert.equal(meta.jobId, "job-msg-1");
  assert.equal(body.type, "message");
  assert.equal(body.content[0].text, "OK");
  assert.equal(body.usage.output_tokens, 2);

  const sent = server.requests[0];
  assert.equal(sent.headers.authorization, "Bearer example-key-456");
  assert.equal(sent.headers["anthropic-version"], "2023-06-01");
  assert.equal(sent.headers["anthropic-beta"], "prompt-caching-2024-07-31");
  assert.equal(sent.headers["x-ce-free-only"], "true");
  assert.equal(sent.headers["x-ce-pin-offer"], "offer-xyz");
  assert.equal(sent.body.max_tokens, 32);
  assert.equal(sent.body.stream, undefined);
});

test("chatCompletionStream parses SSE chunks split across network boundaries until [DONE]", async () => {
  const chunk1 = {
    id: "chatcmpl-s",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  };
  const chunk2 = {
    id: "chatcmpl-s",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }],
  };
  const chunk3 = {
    id: "chatcmpl-s",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  };
  const sse =
    `data: ${JSON.stringify(chunk1)}\n\n` +
    `: keep-alive\n\n` +
    `data: ${JSON.stringify(chunk2)}\n\n` +
    `data: ${JSON.stringify(chunk3)}\n\n` +
    `data: [DONE]\n\n`;

  const server = await startServer((record, res) => {
    assert.equal(record.body.stream, true);
    assert.equal(record.headers.accept, "text/event-stream");
    res.writeHead(200, { "content-type": "text/event-stream", "x-ce-job-id": "job-stream" });
    // Split inside the data JSON to exercise the incremental decoder.
    const parts = [sse.slice(0, 17), sse.slice(17, 73), sse.slice(73)];
    for (const part of parts) {
      res.write(part);
    }
    res.end();
  });
  servers.push(server);

  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });
  const { meta, events } = await client.chatCompletionStream({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 8,
  });
  assert.equal(meta.jobId, "job-stream");
  const received = [];
  for await (const chunk of events) {
    received.push(chunk);
  }
  assert.deepEqual(
    received.map((chunk) => chunk.id),
    ["chatcmpl-s", "chatcmpl-s", "chatcmpl-s"],
  );
  assert.equal(received[1].choices[0].delta.content, "Hel");
  assert.equal(received[2].choices[0].finish_reason, "stop");
  assert.equal(received[2].usage.completion_tokens, 2);
});

test("messagesStream yields named events with parsed data", async () => {
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_s", role: "assistant", content: [] } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }],
    ["message_stop", { type: "message_stop" }],
  ];
  const sse = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

  const server = await startServer((record, res) => {
    assert.equal(record.body.stream, true);
    assert.equal(record.headers["anthropic-version"], "2023-06-01");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse);
    res.end();
  });
  servers.push(server);

  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });
  const { events: stream } = await client.messagesStream({
    model: "m",
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
  });
  const received = [];
  for await (const event of stream) {
    received.push(event);
  }
  assert.equal(received.length, 3);
  assert.equal(received[0].event, "message_start");
  assert.equal(received[0].data.type, "message_start");
  assert.equal(received[1].event, "content_block_delta");
  assert.equal(received[1].data.delta.text, "OK");
  assert.equal(received[2].event, "message_stop");
});

test("API errors are mapped to ApiError with status, code and body", async () => {
  const server = await startServer((record, res) => {
    if (record.url === "/v1/chat/completions") {
      if (record.headers.authorization === "Bearer bad") {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("upstream unavailable");
        return;
      }
      jsonResponse(res, 429, {
        error: { code: "free_tier_exhausted", message: "daily free quota exhausted" },
      });
      return;
    }
    jsonResponse(res, 404, { error: { message: "not found" } });
  });
  servers.push(server);
  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });

  await assert.rejects(
    () => client.chatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.ok(error instanceof MalibuError);
      assert.equal(error.code, "api");
      assert.equal(error.status, 429);
      assert.equal(error.apiCode, "free_tier_exhausted");
      assert.match(error.message, /daily free quota exhausted/);
      assert.match(error.body, /free_tier_exhausted/);
      return true;
    },
  );

  const plainClient = new MalibuClient({ apiKey: "bad", baseUrl: server.url });
  await assert.rejects(
    () => plainClient.chatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 502);
      assert.equal(error.apiCode, undefined);
      assert.match(error.message, /upstream unavailable/);
      return true;
    },
  );
});

test("transport failures surface as MalibuError with code http", async () => {
  const client = new MalibuClient({
    apiKey: "k",
    baseUrl: "http://127.0.0.1:1",
    fetch: async () => {
      throw new Error("connection refused");
    },
  });
  await assert.rejects(
    () => client.markets(),
    (error) => {
      assert.ok(error instanceof MalibuError);
      assert.equal(error.code, "http");
      assert.match(error.message, /connection refused/);
      return true;
    },
  );
});

test("SseDecoder handles comments, multiline data, CRLF and unterminated events", () => {
  const decoder = new SseDecoder();
  assert.deepEqual(decoder.push(": ping\r\n\r\ndata: line1\r\ndata: line2\r\nid: 7\r\n\r\n"), [
    { data: "line1\nline2", id: "7" },
  ]);
  // An event name without data lines is not dispatched.
  assert.deepEqual(decoder.push("event: ping\n\n"), []);
  // Event type applies to the following event; trailing CR waits for more input.
  assert.deepEqual(decoder.push("event: delta\r"), []);
  assert.deepEqual(decoder.push("\n"), []);
  assert.deepEqual(decoder.push("data: tail\r\n\r\n"), [
    { data: "tail", event: "delta", id: "7" },
  ]);
  assert.deepEqual(decoder.push("data: unterminated"), []);
  assert.deepEqual(decoder.finish(), [{ data: "unterminated", id: "7" }]);
});
