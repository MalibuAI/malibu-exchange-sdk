import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { estimateRunCostNanos, formatUsdNanos, parseUsdToNanos } from "../src/bench.mjs";
import { CLI_OPTION_NAMES, DEFAULT_MAX_USD, USAGE, VERSION, main, parseCliArgs } from "../src/cli.mjs";
import { verifyReceiptBundle } from "../src/verify.mjs";
import { TEST_API_KEY, TEST_MODEL, startMockExchange } from "./mock-server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

test("offline verifier matches golden vectors and rejects tampering", () => {
  const vectors = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "vectors", "receipt-v1.json"), "utf8"),
  );
  const keys = {
    keys: [
      {
        kid: vectors.keys.exchange_kid,
        purpose: "receipt",
        pubkey_b64: vectors.keys.exchange_pub_b64,
        status: "active",
        not_before_ms: 0,
        not_after_ms: null,
        revoked_at_ms: null,
        compromised_at_ms: null,
      },
    ],
  };
  for (const receipt of vectors.receipts) {
    const verified = verifyReceiptBundle(keys, receipt, 0);
    assert.match(verified.coreSha256, /^[0-9a-f]{64}$/);
    assert.equal(verified.buyer.core_sha256, verified.coreSha256);
    assert.equal(verified.provider.core_sha256, verified.coreSha256);
  }

  const tampered = structuredClone(vectors.receipts[0]);
  const sig = tampered.core_env.sig_b64;
  tampered.core_env.sig_b64 = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
  assert.throws(
    () => verifyReceiptBundle(keys, tampered, 0),
    (error) => error.code === "bad_signature",
  );

  const expired = { keys: [{ ...keys.keys[0], not_after_ms: 5 }] };
  assert.throws(
    () => verifyReceiptBundle(expired, vectors.receipts[0], 10),
    (error) => error.code === "key_not_usable",
  );

  const wrongPurpose = { keys: [{ ...keys.keys[0], purpose: "bid" }] };
  assert.throws(
    () => verifyReceiptBundle(wrongPurpose, vectors.receipts[0], 0),
    (error) => error.code === "key_not_usable",
  );

  const arithmeticallyBroken = structuredClone(vectors.receipts[0]);
  delete arithmeticallyBroken.provider_env;
  assert.throws(
    () => verifyReceiptBundle(keys, arithmeticallyBroken, 0),
    (error) => error.code === "missing_provider_envelope",
  );
});

test("estimateRunCostNanos fails closed when pricing is missing and handles free offers", () => {
  assert.throws(
    () => estimateRunCostNanos({ offer_id: "x" }, "hi", 16),
    /cannot enforce --max-usd/,
  );
  assert.equal(
    estimateRunCostNanos(
      { offer_id: "free", input_all_in_micro_usd_per_mtok: 0, output_all_in_micro_usd_per_mtok: 0 },
      "hi",
      16,
    ),
    0n,
  );
  assert.equal(parseUsdToNanos("0.005"), 5_000_000n);
  assert.equal(formatUsdNanos(237300n), "$0.0002373");
  assert.equal(formatUsdNanos(0n), "$0.00");
});

test("benchmarks all ready offers, pins each request and verifies receipts", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const result = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--runs", "2", "--max-tokens", "16"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  // No spend flag given: the safe default cap applies and is announced.
  assert.match(result.stderr, /spend capped at \$0\.50 by default/);
  assert.ok(!result.stdout.includes(TEST_API_KEY), "API key leaked to stdout");
  assert.match(result.stdout, /offer-cheap/);
  assert.match(result.stdout, /offer-free/);
  assert.doesNotMatch(result.stdout, /offer-restricted/);
  assert.match(result.stdout, /receipts verified: 4\/4/);
  assert.match(result.stdout, /Total cost: \$0\.0004746/);

  const chatRequests = mock.requests.filter((request) => request.path === "/v1/chat/completions");
  assert.equal(chatRequests.length, 4);
  for (const request of chatRequests) {
    assert.equal(request.headers.authorization, `Bearer ${TEST_API_KEY}`);
    assert.ok(["offer-cheap", "offer-free"].includes(request.headers["x-ce-pin-offer"]));
    assert.equal(request.headers.accept, "text/event-stream");
    const body = JSON.parse(request.body);
    assert.equal(body.model, TEST_MODEL);
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 16);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].role, "user");
  }
  const receiptRequests = mock.requests.filter((request) =>
    request.path.startsWith("/v1/exchange/receipts/"),
  );
  assert.equal(receiptRequests.length, 4);
  assert.equal(
    mock.requests.filter((request) => request.path === "/v1/exchange/.well-known/keys.json").length,
    1,
  );
});

test("json report contains metrics, usage and costs", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const result = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--runs", "1", "--format", "json"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.model, TEST_MODEL);
  assert.equal(report.runsPerOffer, 1);
  assert.equal(report.offers.length, 2);
  const cheap = report.offers.find((offer) => offer.offerId === "offer-cheap");
  const free = report.offers.find((offer) => offer.offerId === "offer-free");
  assert.ok(cheap && free);
  assert.equal(cheap.costNanos, "237300");
  assert.ok(Math.abs(cheap.costUsd - 0.0002373) < 1e-12);
  assert.equal(free.costNanos, "0");
  assert.equal(free.costUsd, 0);
  for (const offer of [cheap, free]) {
    assert.equal(offer.receiptsVerified, 1);
    assert.equal(offer.runsSent, 1);
    assert.equal(offer.runsCompleted, 1);
    assert.ok(offer.ttftMsAvg > 0);
    assert.ok(offer.decodeTpsAvg > 0);
    assert.ok(offer.totalMsAvg >= offer.ttftMsAvg);
    assert.equal(offer.outputTokens, 4);
    const run = offer.runs[0];
    assert.equal(run.ok, true);
    assert.equal(run.receipt, "verified");
    assert.equal(run.promptTokens, 12);
    assert.equal(run.completionTokens, 4);
    assert.equal(run.finishReason, "stop");
  }
  assert.equal(report.totalCostNanos, "237300");
  assert.ok(Math.abs(report.totalCostUsd - 0.0002373) < 1e-12);
});

test("--offer and --free-only select offers and validate combinations", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());

  const single = await main(
    [
      "--base-url",
      mock.baseUrl,
      "--model",
      TEST_MODEL,
      "--offer",
      "offer-cheap",
      "--runs",
      "1",
      "--format",
      "json",
    ],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(single.exitCode, 0, single.stderr);
  const report = JSON.parse(single.stdout);
  assert.deepEqual(
    report.offers.map((offer) => offer.offerId),
    ["offer-cheap"],
  );
  assert.equal(mock.requests.filter((request) => request.path === "/v1/chat/completions").length, 1);

  const unknown = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--offer", "nope"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.stderr, /not found/);
  assert.equal(mock.requests.filter((request) => request.path === "/v1/chat/completions").length, 1);

  const nonFree = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--offer", "offer-cheap", "--free-only"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(nonFree.exitCode, 1);
  assert.match(nonFree.stderr, /not a free offer/);

  const freeOnly = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--free-only", "--runs", "1", "--format", "json"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(freeOnly.exitCode, 0, freeOnly.stderr);
  const freeReport = JSON.parse(freeOnly.stdout);
  assert.deepEqual(
    freeReport.offers.map((offer) => offer.offerId),
    ["offer-free"],
  );
});

test("markdown report and custom repeated prompts", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const result = await main(
    [
      "--base-url",
      mock.baseUrl,
      "--model",
      TEST_MODEL,
      "--offer",
      "offer-free",
      "--runs",
      "3",
      "--format",
      "markdown",
      "--prompt",
      "first prompt",
      "--prompt",
      "second prompt",
    ],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^# Malibu Exchange benchmark/);
  assert.match(result.stdout, /\| Offer \| TTFT \(ms\) \| Decode tok\/s \|/);
  assert.match(result.stdout, /\| offer-free \|/);
  assert.ok(!result.stdout.includes(TEST_API_KEY));
  const chats = mock.requests.filter((request) => request.path === "/v1/chat/completions");
  const sentPrompts = chats.map((request) => JSON.parse(request.body).messages[0].content);
  assert.deepEqual(sentPrompts, ["first prompt", "second prompt", "first prompt"]);
});

test("--max-usd refuses requests before sending when the estimate exceeds the cap", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const result = await main(
    [
      "--base-url",
      mock.baseUrl,
      "--model",
      TEST_MODEL,
      "--offer",
      "offer-cheap",
      "--runs",
      "3",
      "--max-usd",
      "0.000001",
      "--format",
      "json",
    ],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(mock.requests.filter((request) => request.path === "/v1/chat/completions").length, 0);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.offers, []);
  assert.match(report.stoppedReason, /max-usd cap reached/);

  // Free offers (estimate 0) still run while the paid offer is skipped.
  const mixed = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--runs", "1", "--max-usd", "0.000001", "--format", "json"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(mixed.exitCode, 0, mixed.stderr);
  const mixedReport = JSON.parse(mixed.stdout);
  assert.deepEqual(
    mixedReport.offers.map((offer) => offer.offerId),
    ["offer-free"],
  );
  assert.match(mixedReport.stoppedReason, /max-usd cap reached/);
});

test("--max-usd stops mid-run using actual verified receipt spend", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const result = await main(
    [
      "--base-url",
      mock.baseUrl,
      "--model",
      TEST_MODEL,
      "--offer",
      "offer-cheap",
      "--runs",
      "3",
      "--max-usd",
      "0.000240",
      "--format",
      "json",
    ],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(mock.requests.filter((request) => request.path === "/v1/chat/completions").length, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.offers[0].runsSent, 1);
  assert.match(report.stoppedReason, /max-usd cap reached/);
});

test("tampered receipts are reported as invalid and exit code is 1", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  mock.setTamperReceipt(true);
  const result = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--offer", "offer-free", "--runs", "1", "--format", "json"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /1 unverified receipt/);
  const report = JSON.parse(result.stdout);
  const run = report.offers[0].runs[0];
  assert.equal(run.ok, true);
  assert.equal(run.receipt, "invalid");
  assert.match(run.receiptError, /bad_signature/);
  assert.equal(run.costNanos, null);
  assert.equal(run.promptTokens, 12);
  assert.equal(run.completionTokens, 4);
  assert.equal(report.offers[0].receiptsVerified, 0);
  assert.ok(!result.stderr.includes(TEST_API_KEY));
  assert.ok(!result.stdout.includes(TEST_API_KEY));
});

test("missing API key is a usage error and sends no requests", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const result = await main(["--base-url", mock.baseUrl, "--model", TEST_MODEL], {});
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /missing API key: set MALIBU_API_KEY/);
  assert.equal(mock.requests.length, 0);
});

test("help, version and invalid arguments", async () => {
  const help = await main(["--help"], {});
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /Usage:/);
  const version = await main(["--version"], {});
  assert.equal(version.exitCode, 0);
  assert.equal(version.stdout.trim(), "0.1.0");
  const bad = await main(["--model", TEST_MODEL, "--runs", "0"], {
    MALIBU_API_KEY: TEST_API_KEY,
  });
  assert.equal(bad.exitCode, 2);
  assert.match(bad.stderr, /invalid --runs/);
});

test("--describe returns JSON metadata without network or API key and matches the CLI flags", async () => {
  const result = await main(["--describe"], {});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, "");
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.name, "malibu-bench");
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
  assert.equal(doc.options.find((option) => option.name === "model").required, true);
  assert.equal(doc.options.find((option) => option.name === "max-usd").default, DEFAULT_MAX_USD);
  assert.equal(doc.options.find((option) => option.name === "no-spend-cap").aliasOf, "no-cap");

  assert.deepEqual(doc.output.formats, ["table", "markdown", "json"]);
  const fieldNames = doc.output.fields.map((field) => field.name);
  for (const expected of ["model", "offers", "totalCostNanos", "totalCostUsd", "stoppedReason"]) {
    assert.ok(fieldNames.includes(expected), `output fields missing ${expected}`);
  }
  assert.ok(Array.isArray(doc.output.tableColumns) && doc.output.tableColumns.length > 0);
});

test("bin script prints the table, hides the API key and exits 0", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const bin = path.resolve(here, "../bin/malibu-bench.mjs");
  const child = spawn(
    process.execPath,
    [bin, "--base-url", mock.baseUrl, "--model", TEST_MODEL, "--offer", "offer-cheap", "--runs", "1"],
    { env: { ...process.env, MALIBU_API_KEY: TEST_API_KEY } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Malibu Exchange benchmark/);
  assert.match(stdout, /offer-cheap/);
  assert.ok(!stdout.includes(TEST_API_KEY));
});

test("spend cap defaults to $0.50 and can be overridden or removed explicitly", () => {
  const env = { MALIBU_API_KEY: TEST_API_KEY };
  const base = ["--model", TEST_MODEL];

  const byDefault = parseCliArgs(base, env).ctx;
  assert.equal(DEFAULT_MAX_USD, "0.50");
  assert.equal(byDefault.maxUsdNanos, 500_000_000n);
  assert.equal(byDefault.capSource, "default");

  const explicit = parseCliArgs([...base, "--max-usd", "0.05"], env).ctx;
  assert.equal(explicit.maxUsdNanos, 50_000_000n);
  assert.equal(explicit.capSource, "flag");

  const raised = parseCliArgs([...base, "--max-usd", "5"], env).ctx;
  assert.equal(raised.maxUsdNanos, 5_000_000_000n);

  for (const flag of ["--no-cap", "--no-spend-cap"]) {
    const uncapped = parseCliArgs([...base, flag], env).ctx;
    assert.equal(uncapped.maxUsdNanos, null, flag);
    assert.equal(uncapped.capSource, "none", flag);
  }

  const freeOnly = parseCliArgs([...base, "--free-only"], env).ctx;
  assert.equal(freeOnly.freeOnly, true);
  assert.equal(freeOnly.maxUsdNanos, 500_000_000n, "--free-only keeps the default cap as a backstop");

  assert.throws(() => parseCliArgs([...base, "--no-cap", "--max-usd", "1"], env), /mutually exclusive/);
});

test("default cap is enforced end to end and reported in JSON", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const result = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--runs", "1", "--max-tokens", "16", "--format", "json"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.maxUsd, "0.5");
  assert.match(result.stderr, /--no-cap to remove it/);
});

test("--no-cap runs uncapped with a warning; --free-only only touches $0 offers", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const uncapped = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--runs", "1", "--no-cap", "--format", "json"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(uncapped.exitCode, 0, uncapped.stderr);
  assert.equal(JSON.parse(uncapped.stdout).maxUsd, null);
  assert.match(uncapped.stderr, /no spend cap/);

  mock.requests.length = 0;
  const free = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--runs", "1", "--free-only", "--format", "json"],
    { MALIBU_API_KEY: TEST_API_KEY },
  );
  assert.equal(free.exitCode, 0, free.stderr);
  const pins = mock.requests
    .filter((request) => request.path === "/v1/chat/completions")
    .map((request) => request.headers["x-ce-pin-offer"]);
  assert.ok(pins.length > 0);
  assert.ok(pins.every((pin) => pin === "offer-free"), `unexpected pins ${pins}`);
});
