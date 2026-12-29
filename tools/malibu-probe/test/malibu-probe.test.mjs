import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { CLI_OPTION_NAMES, USAGE, VERSION } from "../src/cli.mjs";
import { apiRoot } from "../src/http.mjs";
import { SseParser } from "../src/sse.mjs";
import { startMockServer } from "./mock-server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "bin", "malibu-probe.mjs");
const TEST_KEY = "probe-test-key-xyz";
const MODEL = "test-model-1";

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.MALIBU_PROBE_API_KEY;
  delete env.OPENAI_API_KEY;
  return { ...env, ...extra };
}

function runProbe(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [bin, ...args],
      { env: cleanEnv(env), timeout: 15000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({ code: error ? error.code : 0, stdout, stderr });
      },
    );
  });
}

function parseRow(output, name) {
  const line = output.split("\n").find((candidate) => candidate.startsWith(`${name} `));
  assert.ok(line, `row for ${name} not found in output:\n${output}`);
  const match = line.match(/^(\S+)\s+(PASS|FAIL)\s+(\S+)\s+(\S+)\s+(.*)$/);
  assert.ok(match, `row for ${name} has unexpected shape: ${line}`);
  return {
    name: match[1],
    result: match[2],
    ttft: match[3],
    tokPerSec: match[4],
    details: match[5],
  };
}

test("happy path: all required checks plus --vision and --anthropic pass", async () => {
  const server = await startMockServer();
  try {
    const { code, stdout, stderr } = await runProbe([
      "--base-url",
      server.url,
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
      "--vision",
      "--anthropic",
      "--anthropic-auth",
      "both",
      "--timeout",
      "5000",
    ]);
    assert.equal(code, 0, stdout + stderr);
    assert.equal(stderr, "");
    assert.ok(stdout.includes("9 passed, 0 failed"), stdout);
    assert.ok(!stdout.includes(TEST_KEY), "API key must never be printed");

    const names = [
      "models",
      "chat.completion",
      "chat.stream",
      "tools",
      "tool_choice.none",
      "response_format.json",
      "reasoning_effort.none",
      "vision",
      "anthropic.messages",
    ];
    for (const name of names) {
      const row = parseRow(stdout, name);
      assert.equal(row.result, "PASS", `${name}: ${row.details}`);
    }

    const streamRow = parseRow(stdout, "chat.stream");
    assert.match(streamRow.ttft, /^\d+$/, `TTFT should be measured in ms, got ${streamRow.ttft}`);
    assert.match(streamRow.tokPerSec, /^\d+\.\d$/, `tok/s should be measured, got ${streamRow.tokPerSec}`);
    assert.ok(Number(streamRow.ttft) >= 1, `expected a measurable TTFT, got ${streamRow.ttft}`);
    assert.ok(Number(streamRow.tokPerSec) > 0);

    const chatRequests = server.state.requests.filter((r) => r.url === "/v1/chat/completions");
    const streamRequest = chatRequests.find((r) => r.body?.stream === true);
    assert.ok(streamRequest, "expected a streaming chat request");
    assert.equal(streamRequest.headers.authorization, `Bearer ${TEST_KEY}`);
    assert.equal(streamRequest.headers.accept, "text/event-stream");
    assert.deepEqual(streamRequest.body.stream_options, { include_usage: true });

    const modelsRequest = server.state.requests.find((r) => r.url === "/v1/models");
    assert.equal(modelsRequest.method, "GET");
    assert.equal(modelsRequest.headers.authorization, `Bearer ${TEST_KEY}`);

    const toolsRequest = chatRequests.find((r) => Array.isArray(r.body?.tools) && r.body.tool_choice === "auto");
    assert.ok(toolsRequest, "expected a tools request with tool_choice=auto");
    assert.equal(toolsRequest.body.tools[0].function.name, "get_weather");
    assert.deepEqual(toolsRequest.body.tools[0].function.parameters.required, ["city"]);

    const noneRequest = chatRequests.find((r) => r.body?.tool_choice === "none");
    assert.ok(noneRequest, "expected a tool_choice=none request");

    const formatRequest = chatRequests.find((r) => r.body?.response_format?.type === "json_object");
    assert.ok(formatRequest, "expected a response_format json_object request");

    const reasoningRequest = chatRequests.find((r) => r.body?.reasoning_effort === "none");
    assert.ok(reasoningRequest, "expected a reasoning_effort=none request");

    const visionRequest = chatRequests.find((r) => Array.isArray(r.body?.messages?.[0]?.content));
    assert.ok(visionRequest, "expected a vision request");
    const imagePart = visionRequest.body.messages[0].content.find((part) => part.type === "image_url");
    assert.ok(imagePart.image_url.url.startsWith("data:image/png;base64,"));

    const anthropicRequest = server.state.requests.find((r) => r.url === "/v1/messages");
    assert.equal(anthropicRequest.headers["anthropic-version"], "2023-06-01");
    assert.equal(anthropicRequest.headers["x-api-key"], TEST_KEY);
    assert.equal(anthropicRequest.headers.authorization, `Bearer ${TEST_KEY}`);
    assert.equal(anthropicRequest.body.max_tokens, 32);
  } finally {
    await server.close();
  }
});

test("API key from environment, default x-api-key auth and bearer auth for --anthropic", async () => {
  const server = await startMockServer();
  try {
    const fromEnv = await runProbe(
      ["--base-url", `${server.url}/v1`, "--model", MODEL, "--anthropic"],
      { env: { MALIBU_PROBE_API_KEY: TEST_KEY } },
    );
    assert.equal(fromEnv.code, 0, fromEnv.stdout + fromEnv.stderr);
    assert.ok(fromEnv.stdout.includes("8 passed, 0 failed"), fromEnv.stdout);
    assert.ok(!fromEnv.stdout.includes(TEST_KEY));
    assert.equal(
      fromEnv.stdout.split("\n").some((line) => line.startsWith("vision ")),
      false,
      "vision should not run without --vision",
    );
    let anthropicRequest = server.state.requests.filter((r) => r.url === "/v1/messages").at(-1);
    assert.equal(anthropicRequest.headers["x-api-key"], TEST_KEY);
    assert.equal(anthropicRequest.headers.authorization, undefined);
    assert.equal(anthropicRequest.headers["anthropic-version"], "2023-06-01");

    const fromOpenAiEnv = await runProbe(
      ["--base-url", server.url, "--model", MODEL],
      { env: { OPENAI_API_KEY: TEST_KEY } },
    );
    assert.equal(fromOpenAiEnv.code, 0, fromOpenAiEnv.stdout + fromOpenAiEnv.stderr);
    assert.ok(fromOpenAiEnv.stdout.includes("7 passed, 0 failed"));

    const bearer = await runProbe([
      "--base-url",
      server.url,
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
      "--anthropic",
      "--anthropic-auth",
      "bearer",
    ]);
    assert.equal(bearer.code, 0, bearer.stdout + bearer.stderr);
    anthropicRequest = server.state.requests.filter((r) => r.url === "/v1/messages").at(-1);
    assert.equal(anthropicRequest.headers.authorization, `Bearer ${TEST_KEY}`);
    assert.equal(anthropicRequest.headers["x-api-key"], undefined);
  } finally {
    await server.close();
  }
});

test("each failing check is reported as FAIL and exits non-zero", async () => {
  const server = await startMockServer();
  const cases = [
    {
      scenario: "no_finish_reason",
      check: "chat.stream",
      detail: /finish_reason/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "no_usage",
      check: "chat.stream",
      detail: /usage/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "content_after_finish",
      check: "chat.stream",
      detail: /after finish_reason/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "bad_tool_args",
      check: "tools",
      detail: /not valid JSON/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "tool_choice_none_violation",
      check: "tool_choice.none",
      detail: /tool_choice=none returned 1 tool_call/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "non_json_content",
      check: "response_format.json",
      detail: /not valid JSON/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "reasoning_leak",
      check: "reasoning_effort.none",
      detail: /leakage.*reasoning_content/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "reasoning_usage_leak",
      check: "reasoning_effort.none",
      detail: /reasoning_tokens=7/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "missing_model",
      check: "models",
      detail: /not listed/,
      args: [],
      summary: "6 passed, 1 failed",
    },
    {
      scenario: "vision_fail",
      check: "vision",
      detail: /HTTP 400/,
      args: ["--vision"],
      summary: "7 passed, 1 failed",
    },
    {
      scenario: "anthropic_fail",
      check: "anthropic.messages",
      detail: /HTTP 500/,
      args: ["--anthropic"],
      summary: "7 passed, 1 failed",
    },
  ];

  try {
    for (const testCase of cases) {
      server.state.scenario = testCase.scenario;
      const result = await runProbe([
        "--base-url",
        server.url,
        "--model",
        MODEL,
        "--api-key",
        TEST_KEY,
        ...testCase.args,
      ]);
      assert.equal(result.code, 1, `${testCase.scenario}: expected exit 1\n${result.stdout}`);
      assert.equal(result.stderr, "");
      assert.ok(
        result.stdout.includes(testCase.summary),
        `${testCase.scenario}: expected "${testCase.summary}" in\n${result.stdout}`,
      );
      const row = parseRow(result.stdout, testCase.check);
      assert.equal(row.result, "FAIL", `${testCase.scenario}: ${row.details}`);
      assert.match(row.details, testCase.detail, `${testCase.scenario}: details=${row.details}`);
      assert.ok(!result.stdout.includes(TEST_KEY));
    }
  } finally {
    await server.close();
  }
});

test("unauthorized responses fail every check, exit non-zero and redact the API key", async () => {
  const server = await startMockServer();
  try {
    server.state.scenario = "unauthorized";
    const { code, stdout, stderr } = await runProbe([
      "--base-url",
      server.url,
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
    ]);
    assert.equal(code, 1);
    assert.equal(stderr, "");
    assert.ok(!stdout.includes(TEST_KEY), `API key leaked in output:\n${stdout}`);
    assert.ok(stdout.includes("***"), "expected the echoed key to be redacted with ***");
    assert.ok(stdout.includes("0 passed, 7 failed"), stdout);
    const row = parseRow(stdout, "chat.completion");
    assert.equal(row.result, "FAIL");
    assert.match(row.details, /HTTP 401/);
  } finally {
    await server.close();
  }
});

test("usage errors exit 2 and --help exits 0", async () => {
  const server = await startMockServer();
  try {
    const noModel = await runProbe(["--base-url", server.url, "--api-key", TEST_KEY]);
    assert.equal(noModel.code, 2);
    assert.equal(noModel.stdout, "");
    assert.match(noModel.stderr, /--model is required/);

    const noBaseUrl = await runProbe(["--model", MODEL, "--api-key", TEST_KEY]);
    assert.equal(noBaseUrl.code, 2);
    assert.match(noBaseUrl.stderr, /--base-url is required/);

    const noKey = await runProbe(["--base-url", server.url, "--model", MODEL]);
    assert.equal(noKey.code, 2);
    assert.match(noKey.stderr, /missing API key/);

    const badTimeout = await runProbe([
      "--base-url",
      server.url,
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
      "--timeout",
      "0",
    ]);
    assert.equal(badTimeout.code, 2);
    assert.match(badTimeout.stderr, /--timeout/);

    const badAuth = await runProbe([
      "--base-url",
      server.url,
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
      "--anthropic",
      "--anthropic-auth",
      "magic",
    ]);
    assert.equal(badAuth.code, 2);
    assert.match(badAuth.stderr, /--anthropic-auth/);

    const badUrl = await runProbe([
      "--base-url",
      "not a url",
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
    ]);
    assert.equal(badUrl.code, 2);
    assert.match(badUrl.stderr, /invalid --base-url/);

    const unknownOption = await runProbe(["--nope"]);
    assert.equal(unknownOption.code, 2);

    const help = await runProbe(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^malibu-probe/);
    assert.match(help.stdout, /--base-url/);
    assert.match(help.stdout, /--anthropic/);
  } finally {
    await server.close();
  }
});

test("--describe prints JSON metadata without network or API key and matches the CLI flags", async () => {
  const result = await runProbe(["--describe"], { env: {} });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.name, "malibu-probe");
  assert.equal(doc.version, VERSION);
  assert.equal(typeof doc.description, "string");
  assert.deepEqual(Object.keys(doc.exitCodes).sort(), ["0", "1", "2"]);

  const names = doc.options.map((option) => option.name);
  assert.deepEqual([...names].sort(), [...CLI_OPTION_NAMES].sort());
  for (const option of doc.options) {
    assert.ok(option.flag.startsWith("--"), option.name);
    assert.equal(typeof option.type, "string", option.name);
    assert.equal(typeof option.required, "boolean", option.name);
    assert.ok(Object.hasOwn(option, "default"), `${option.name} must document a default`);
    assert.ok(USAGE.includes(option.flag), `USAGE is missing ${option.flag}`);
  }
  assert.equal(doc.options.find((option) => option.name === "base-url").required, true);
  assert.equal(doc.options.find((option) => option.name === "anthropic-auth").default, "x-api-key");
  assert.equal(doc.options.find((option) => option.name === "check-cache-report").type, "boolean");

  assert.equal(doc.checks.required.length, 7);
  assert.ok(doc.checks.optional.some((check) => check.flag === "--check-cache-report"));
  assert.ok(doc.checks.optional.some((check) => check.flag === "--vision"));
  assert.equal(doc.output.format, "text");
  assert.ok(Array.isArray(doc.output.fields) && doc.output.fields.length >= 5);
});

test("--check-cache-report validates cached_tokens across fresh 256-bit cache salts", async () => {
  const server = await startMockServer();
  try {
    const { code, stdout, stderr } = await runProbe([
      "--base-url",
      server.url,
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
      "--check-cache-report",
    ]);
    assert.equal(code, 0, stdout + stderr);
    assert.equal(stderr, "");
    assert.ok(stdout.includes("8 passed, 0 failed"), stdout);
    assert.ok(stdout.includes("Checks   : 8 (7 required + cache.report optional)"), stdout);

    const row = parseRow(stdout, "cache.report");
    assert.equal(row.result, "PASS", row.details);
    assert.match(row.details, /cached_tokens=\[0,16,0,16,16\]/);
    assert.match(row.details, /cache hits on repeat calls 2, 4 and 5/);

    const cacheRequests = server.state.requests.filter(
      (request) => request.url === "/v1/chat/completions" && request.body?.cache_salt !== undefined,
    );
    assert.equal(cacheRequests.length, 5);
    const salts = cacheRequests.map((request) => request.body.cache_salt);
    for (const salt of salts) {
      assert.match(salt, /^[A-Za-z0-9_-]+$/);
      assert.equal(Buffer.from(salt, "base64url").length, 32, "cache_salt must be 256 bits");
    }
    assert.equal(salts[0], salts[1]);
    assert.equal(salts[2], salts[3]);
    assert.equal(salts[4], salts[0]);
    assert.notEqual(salts[0], salts[2]);

    const firstBody = cacheRequests[0].body;
    for (const request of cacheRequests) {
      assert.equal(request.headers.authorization, `Bearer ${TEST_KEY}`);
      assert.equal(request.body.model, firstBody.model);
      assert.equal(request.body.stream, false);
      assert.equal(request.body.max_tokens, firstBody.max_tokens);
      assert.deepEqual(request.body.messages, firstBody.messages);
      assert.ok(request.body.messages[0].content.length > 100);
    }

    for (const salt of new Set(salts)) {
      assert.ok(!stdout.includes(salt), "raw cache_salt must never be printed");
    }
    assert.ok(
      !stdout.includes("cache-probe-completion-sentinel"),
      "completion text must never be printed",
    );
    assert.ok(!stdout.includes(TEST_KEY));
  } finally {
    await server.close();
  }
});

test("--check-cache-report fails on omitted, out-of-bounds, leaked and missing cached_tokens", async () => {
  const server = await startMockServer();
  const cases = [
    {
      scenario: "cache_omitted",
      detail: /call 1: response omitted cached_tokens/,
    },
    {
      scenario: "cache_out_of_bounds",
      detail: /call 1: cached_tokens 25 is out of bounds for prompt_tokens 24/,
    },
    {
      scenario: "cache_cross_salt_leak",
      detail: /cross-salt cache leak: call 3/,
    },
    {
      scenario: "cache_partial_hits",
      detail: /expected cache hit missing on call 2/,
    },
  ];
  try {
    for (const testCase of cases) {
      server.state.scenario = testCase.scenario;
      const result = await runProbe([
        "--base-url",
        server.url,
        "--model",
        MODEL,
        "--api-key",
        TEST_KEY,
        "--check-cache-report",
      ]);
      assert.equal(result.code, 1, `${testCase.scenario}: expected exit 1\n${result.stdout}`);
      assert.equal(result.stderr, "");
      assert.ok(
        result.stdout.includes("7 passed, 1 failed"),
        `${testCase.scenario}: expected 7 passed, 1 failed in\n${result.stdout}`,
      );
      const row = parseRow(result.stdout, "cache.report");
      assert.equal(row.result, "FAIL", `${testCase.scenario}: ${row.details}`);
      assert.match(row.details, testCase.detail);

      const cacheRequests = server.state.requests.filter(
        (request) => request.url === "/v1/chat/completions" && request.body?.cache_salt !== undefined,
      );
      for (const request of cacheRequests) {
        assert.ok(!result.stdout.includes(request.body.cache_salt), "raw cache_salt leaked");
      }
      assert.ok(!result.stdout.includes("cache-probe-completion-sentinel"));
      assert.ok(!result.stdout.includes(TEST_KEY));
    }
  } finally {
    await server.close();
  }
});

test("--check-cache-report accepts a flattened usage.cached_tokens field", async () => {
  const server = await startMockServer();
  try {
    server.state.scenario = "cache_flat_field";
    const result = await runProbe([
      "--base-url",
      server.url,
      "--model",
      MODEL,
      "--api-key",
      TEST_KEY,
      "--check-cache-report",
    ]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const row = parseRow(result.stdout, "cache.report");
    assert.equal(row.result, "PASS", row.details);
  } finally {
    await server.close();
  }
});

test("apiRoot appends /v1 only when missing and rejects non-http URLs", () => {
  assert.equal(apiRoot("https://exchange.malibu.tech"), "https://exchange.malibu.tech/v1");
  assert.equal(apiRoot("https://exchange.malibu.tech/"), "https://exchange.malibu.tech/v1");
  assert.equal(apiRoot("https://exchange.malibu.tech/v1"), "https://exchange.malibu.tech/v1");
  assert.equal(apiRoot("https://exchange.malibu.tech/v1/"), "https://exchange.malibu.tech/v1");
  assert.equal(apiRoot("http://127.0.0.1:8080/api/"), "http://127.0.0.1:8080/api/v1");
  assert.throws(() => apiRoot("ftp://example.com"), /http/);
  assert.throws(() => apiRoot("not a url"), /invalid --base-url/);
});

test("SseParser handles comments, multiline data, CRLF and split chunks", () => {
  const parser = new SseParser();
  const first = parser.push(": ping\r\n\r\ndata: line1");
  assert.deepEqual(first, []);
  const second = parser.push("\r\ndata: line2\r\nid: 7\r\n\r\n");
  assert.equal(second.length, 1);
  assert.deepEqual(second[0], { data: "line1\nline2", id: "7" });

  // Event name without data is not dispatched; event name applies to the next event.
  assert.deepEqual(parser.push("event: ping\n\n"), []);
  assert.deepEqual(parser.push("event: delta\r"), []);
  assert.deepEqual(parser.push("\n"), []);
  assert.deepEqual(parser.push("data: tail\r\n\r\n"), [
    { data: "tail", event: "delta", id: "7" },
  ]);
  assert.deepEqual(parser.push("data: unterminated"), []);
  assert.deepEqual(parser.finish(), [{ data: "unterminated", id: "7" }]);
});
