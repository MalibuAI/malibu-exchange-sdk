import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createServer as createMcpServer } from "../dist/mcp/malibu-exchange-mcp/src/server.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const binPath = path.join(here, "../bin/malibu-exchange-mcp.mjs");
const vectors = JSON.parse(fs.readFileSync(path.join(repoRoot, "vectors", "receipt-v1.json"), "utf8"));

const keysDocument = {
  keys: [
    {
      kid: vectors.keys.exchange_kid,
      purpose: "receipt",
      pubkey_b64: vectors.keys.exchange_pub_b64,
      not_before_ms: 0,
      not_after_ms: null,
      revoked_at_ms: null,
      compromised_at_ms: null,
      status: "active",
    },
  ],
};

const marketsFixture = [
  {
    model_id: "deepseek-v4.1-flash-1214",
    offer_count: 2,
    has_free: true,
    best_price_micro_usd_per_mtok: 0,
  },
];

const offerId = "acme-gpu:example-model-v1-free";
const offersFixture = [
  {
    offer_id: offerId,
    provider_slug: "acme-gpu",
    display_name: "Acme GPU",
    trust_tier: "verified",
    status_badge: "ready",
    model_id: "deepseek-v4.1-flash-1214",
    valid_until_ms: 4102444800000,
    is_free: true,
    input_all_in_micro_usd_per_mtok: 0,
    ttft_p50_ms: 120,
    tps_p50: 95,
  },
];

const standingDemandFixture = {
  active: true,
  headline: "Daily coding demand",
  targets: [
    {
      model_id: "deepseek-v4.1-flash-1214",
      max_blended_micro_usd_per_mtok: 250000,
      top_k: 3,
      mix_id: "coding",
      daily_budget_micro_usd: 5000000,
    },
  ],
};

const verificationFixture = {
  receipt_id: "0194b8c2-2222-7000-8000-000000000101",
  offer_id: offerId,
  model_id: "deepseek-v4.1-flash-1214",
  trigger: "admission",
  l1_fingerprint_status: "pass",
  l1_logprobs_status: "pass",
  l2_status: "pass",
  l2_leak_verdict: "clean",
  l3_status: "pass",
  l4_verified: ["logits"],
  l4_stripped: ["logprobs"],
  overall_verdict: "PASS",
  created_at_ms: 1700000000000,
};

let mockServer;
let mockBaseUrl;
const requests = [];
let keyDocumentFetches = 0;

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

before(async () => {
  mockServer = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/v1/exchange/markets") {
      sendJson(res, 200, marketsFixture);
      return;
    }
    if (url.pathname === "/v1/exchange/offers") {
      const model = url.searchParams.get("model");
      if (model !== "deepseek-v4.1-flash-1214") {
        sendJson(res, 400, { error: { message: "unknown or missing model" } });
        return;
      }
      sendJson(res, 200, offersFixture);
      return;
    }
    if (url.pathname === "/v1/exchange/standing-demand") {
      sendJson(res, 200, standingDemandFixture);
      return;
    }
    if (url.pathname === "/v1/exchange/.well-known/keys.json") {
      keyDocumentFetches += 1;
      sendJson(res, 200, keysDocument);
      return;
    }
    const match = url.pathname.match(/^\/v1\/exchange\/offers\/([^/]+)\/verification$/);
    if (match) {
      const decoded = decodeURIComponent(match[1]);
      if (decoded === offerId) {
        sendJson(res, 200, verificationFixture);
      } else {
        sendJson(res, 404, { error: { message: "offer or verification receipt not found" } });
      }
      return;
    }
    sendJson(res, 404, { error: { message: `unknown route ${url.pathname}` } });
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address();
  mockBaseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise((resolve) => mockServer.close(resolve));
});

function rpcRequest(id, method, params) {
  const message = { jsonrpc: "2.0", id, method };
  if (params !== undefined) message.params = params;
  return message;
}

async function callTool(server, name, args) {
  const response = await server.handleMessage(
    rpcRequest(1, "tools/call", { name, arguments: args }),
  );
  assert.ok(response !== null);
  assert.ok("result" in response, `expected result, got ${JSON.stringify(response)}`);
  return response.result;
}

function parseToolJson(result) {
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

test("initialize negotiates the protocol version and advertises the tools capability", async () => {
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const latest = await server.handleMessage(
    rpcRequest(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    }),
  );
  assert.equal(latest.result.protocolVersion, "2025-06-18");
  assert.deepEqual(latest.result.capabilities, { tools: {} });
  assert.equal(latest.result.serverInfo.name, "malibu-exchange-mcp");

  const older = await server.handleMessage(
    rpcRequest(2, "initialize", { protocolVersion: "2024-11-05" }),
  );
  assert.equal(older.result.protocolVersion, "2024-11-05");

  const unknown = await server.handleMessage(
    rpcRequest(3, "initialize", { protocolVersion: "1999-01-01" }),
  );
  assert.equal(unknown.result.protocolVersion, "2025-06-18");

  const notification = await server.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification, null);
});

test("tools/list exposes the five read-only tools with input schemas", async () => {
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const response = await server.handleMessage(rpcRequest(1, "tools/list"));
  const tools = response.result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["list_markets", "list_offers", "get_standing_demand", "get_verification", "verify_receipt"],
  );
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.length > 20);
  }
  const listOffers = tools.find((tool) => tool.name === "list_offers");
  assert.deepEqual(listOffers.inputSchema.required, ["model"]);
  const getVerification = tools.find((tool) => tool.name === "get_verification");
  assert.deepEqual(getVerification.inputSchema.required, ["offer_id"]);
  const verifyReceipt = tools.find((tool) => tool.name === "verify_receipt");
  assert.deepEqual(verifyReceipt.inputSchema.required, ["bundle_json"]);
});

test("list_markets returns public model summaries without credentials", async () => {
  requests.length = 0;
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const result = await callTool(server, "list_markets", {});
  assert.equal(result.isError, undefined);
  assert.deepEqual(parseToolJson(result), marketsFixture);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url, "/v1/exchange/markets");
  assert.equal(requests[0].headers.authorization, undefined);
});

test("list_offers sends the model query parameter and validates it", async () => {
  requests.length = 0;
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const result = await callTool(server, "list_offers", { model: "deepseek-v4.1-flash-1214" });
  assert.equal(result.isError, undefined);
  assert.deepEqual(parseToolJson(result), offersFixture);
  assert.equal(requests[0].url, "/v1/exchange/offers?model=deepseek-v4.1-flash-1214");

  const missing = await callTool(server, "list_offers", {});
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /model must be a non-empty string/);

  const unknownModel = await callTool(server, "list_offers", { model: "missing-model" });
  assert.equal(unknownModel.isError, true);
  assert.match(unknownModel.content[0].text, /HTTP 400/);
});

test("get_standing_demand returns the operator targets", async () => {
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const result = await callTool(server, "get_standing_demand", {});
  assert.equal(result.isError, undefined);
  assert.deepEqual(parseToolJson(result), standingDemandFixture);
});

test("get_verification URL-encodes the offer id and surfaces 404s as tool errors", async () => {
  requests.length = 0;
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const result = await callTool(server, "get_verification", { offer_id: offerId });
  assert.equal(result.isError, undefined);
  assert.deepEqual(parseToolJson(result), verificationFixture);
  assert.equal(
    requests[0].url,
    `/v1/exchange/offers/${encodeURIComponent(offerId)}/verification`,
  );

  const missing = await callTool(server, "get_verification", { offer_id: "nope:missing" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /HTTP 404/);
});

test("verify_receipt verifies every golden receipt bundle offline with a supplied key ring", async () => {
  requests.length = 0;
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const expected = {
    vector1_settled: "237300",
    vector3_rounding: "238605",
  };
  for (const receipt of vectors.receipts) {
    const result = await callTool(server, "verify_receipt", {
      bundle_json: receipt,
      keys_json: keysDocument,
      ref_time_ms: 0,
    });
    assert.equal(result.isError, undefined, `unexpected error for ${receipt.name}: ${result.content[0].text}`);
    const verified = parseToolJson(result);
    assert.equal(verified.valid, true);
    assert.match(verified.core_sha256, /^[0-9a-f]{64}$/);
    assert.equal(verified.buyer.core_sha256, verified.core_sha256);
    assert.equal(verified.provider.core_sha256, verified.core_sha256);
    assert.equal(typeof verified.core.offer_id, "string");
    assert.equal(typeof verified.core.charge.buyer_debit_nanos, "number");
    if (receipt.name in expected) {
      assert.equal(verified.core.charge.buyer_debit_nanos, Number(expected[receipt.name]));
    }
  }
  assert.equal(requests.length, 0, "offline verification must not perform HTTP requests");
});

test("verify_receipt accepts JSON strings for bundle and keys", async () => {
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const result = await callTool(server, "verify_receipt", {
    bundle_json: JSON.stringify(vectors.receipts[0]),
    keys_json: JSON.stringify(keysDocument),
  });
  assert.equal(result.isError, undefined);
  assert.equal(parseToolJson(result).valid, true);
});

test("verify_receipt rejects tampered signatures and revoked keys", async () => {
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const bundle = structuredClone(vectors.receipts[0]);
  const sig = bundle.core_env.sig_b64;
  bundle.core_env.sig_b64 = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
  const tampered = await callTool(server, "verify_receipt", {
    bundle_json: bundle,
    keys_json: keysDocument,
    ref_time_ms: 0,
  });
  assert.equal(tampered.isError, true);
  const tamperedBody = parseToolJson(tampered);
  assert.equal(tamperedBody.valid, false);
  assert.equal(tamperedBody.code, "bad_signature");

  const revokedKeys = {
    keys: [
      {
        ...keysDocument.keys[0],
        revoked_at_ms: 5000,
      },
    ],
  };
  const revoked = await callTool(server, "verify_receipt", {
    bundle_json: vectors.receipts[0],
    keys_json: revokedKeys,
    ref_time_ms: 6000,
  });
  assert.equal(revoked.isError, true);
  const revokedBody = parseToolJson(revoked);
  assert.equal(revokedBody.valid, false);
  assert.equal(revokedBody.code, "key_not_usable");

  const notJson = await callTool(server, "verify_receipt", { bundle_json: "{not json" });
  assert.equal(notJson.isError, true);
  assert.equal(parseToolJson(notJson).code, "json");

  const missing = await callTool(server, "verify_receipt", {});
  assert.equal(missing.isError, true);
  assert.equal(parseToolJson(missing).valid, false);
});

test("verify_receipt fetches the well-known key ring when keys_json is omitted", async () => {
  keyDocumentFetches = 0;
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const result = await callTool(server, "verify_receipt", {
    bundle_json: vectors.receipts[2],
    ref_time_ms: 0,
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(parseToolJson(result).valid, true);
  assert.equal(keyDocumentFetches, 1);
});

test("unknown tools and malformed requests produce JSON-RPC errors", async () => {
  const server = createMcpServer({ baseUrl: mockBaseUrl });
  const unknownTool = await server.handleMessage(
    rpcRequest(9, "tools/call", { name: "delete_everything", arguments: {} }),
  );
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool/);

  const unknownMethod = await server.handleMessage(rpcRequest(10, "resources/read", {}));
  assert.equal(unknownMethod.error.code, -32601);

  const invalidRequest = await server.handleMessage("not an object");
  assert.equal(invalidRequest.error.code, -32600);
});

test("stdio transport serves initialize, tools/list and tools/call as newline-delimited JSON-RPC", async () => {
  const child = spawn(process.execPath, [binPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MALIBU_EXCHANGE_BASE_URL: mockBaseUrl },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const responses = [];
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => {
    responses.push(JSON.parse(line));
  });

  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send(
    rpcRequest(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stdio-test", version: "1.0" },
    }),
  );
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send(rpcRequest(2, "tools/list"));
  send(rpcRequest(3, "tools/call", { name: "list_markets", arguments: {} }));
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_offers", arguments: { model: "deepseek-v4.1-flash-1214" } } });
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server did not exit in time; stderr=${stderr}`));
    }, 10000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  assert.equal(exitCode, 0, `stderr=${stderr}`);
  assert.equal(responses.length, 4, `unexpected responses: ${JSON.stringify(responses)}`);
  const byId = new Map(responses.map((response) => [response.id, response]));
  assert.equal(byId.get(1).result.protocolVersion, "2025-06-18");
  assert.equal(byId.get(2).result.tools.length, 5);
  assert.deepEqual(parseToolJson(byId.get(3).result), marketsFixture);
  assert.deepEqual(parseToolJson(byId.get(4).result), offersFixture);
});
