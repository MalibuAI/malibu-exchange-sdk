import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createBackendGate } from "../src/backend-health.mjs";
import { parseManifest, verifySignedBid } from "../src/bid.mjs";
import { validateConfig } from "../src/config.mjs";
import { drain } from "../src/drain.mjs";
import { generateSigningKey, writeSigningKeyFile } from "../src/keys.mjs";
import { runPricingLoop } from "../src/pricing.mjs";
import { createRefresher } from "../src/refresh.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, "../src/cli.mjs");
const API_KEY = "sk-test-backend-key-0123456789";
const REFRESH_TOKEN = "test-refresh-token";

async function until(condition, what, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting until ${what}`);
    await delay(5);
  }
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function startExchange(t) {
  const exchange = { down: false, sold: 0, refreshStatus: 200, refreshes: [], onRefresh: () => {} };
  exchange.url = await listen(t, (req, res) => {
    if (req.url === "/v1/control/providers/pull/refresh") {
      exchange.refreshes.push({ at: performance.now(), authorization: req.headers.authorization });
      exchange.onRefresh();
      res.statusCode = exchange.refreshStatus;
      res.end("{}");
      return;
    }
    if (exchange.down) res.statusCode = 500;
    if (req.url === "/v1/exchange/stats?window=all") {
      const row = { provider_slug: "myorg", requests: exchange.sold, input_tokens: 0, cached_tokens: 0, output_tokens: 0 };
      res.end(JSON.stringify({ generated_at_ms: Date.now(), by_provider: [row] }));
      return;
    }
    res.end(req.url.includes("standing-demand") ? '{"active":false,"targets":[]}' : "[]");
  });
  return exchange;
}

async function startBackend(t) {
  const backend = {
    health: 200,
    models: ["model-a"],
    cacheReport: true,
    cachedTokens: 0,
    failCompletions: 0,
    hang: null,
    hung: [],
    unauthorized: false,
    paths: [],
    authorization: new Set(),
  };
  backend.count = (suffix) => backend.paths.filter((p) => p.endsWith(suffix)).length;
  backend.release = () => backend.hung.splice(0).forEach((answer) => answer());
  backend.url = await listen(t, (req, res) => {
    backend.paths.push(req.url);
    backend.authorization.add(req.headers.authorization);
    if (backend.hang?.(req.url)) backend.hung.push(() => respond(req, res));
    else respond(req, res);
  });
  function respond(req, res) {
    if (backend.unauthorized) {
      res.statusCode = 401;
      res.end(`bad key ${req.headers.authorization} `.repeat(5));
      return;
    }
    if (req.url.endsWith("/models")) {
      res.end(JSON.stringify({ data: backend.models.map((id) => ({ id })) }));
      return;
    }
    if (req.url.endsWith("/chat/completions")) {
      if (backend.failCompletions > 0) {
        backend.failCompletions -= 1;
        res.statusCode = 500;
      }
      const usage = { prompt_tokens: 100, completion_tokens: 1 };
      if (backend.cacheReport) usage.prompt_tokens_details = { cached_tokens: backend.cachedTokens };
      res.end(JSON.stringify({ usage }));
      return;
    }
    res.statusCode = backend.health;
    if (backend.health === 302) res.setHeader("Location", "/login");
    if (req.url === "/login") res.statusCode = 200;
    res.end();
  }
  return backend;
}

function makeOffer(name, backend) {
  return {
    offer_id: `myorg:${name}`,
    model_id: "model-a",
    served_model: "model-a",
    metering_profile_id: "mp-model-a",
    supply_class: "spot",
    region: "us-east",
    precision: "fp8",
    data_collection: "deny",
    firm_cap_enforced: true,
    floors: { min_input: 10000, min_cache_read: 2000, min_output: 40000 },
    fixed_fee_nanos: 0,
    upstream_fee_bps_included: 0,
    media_token_cost: { image_max_tokens_per_item: 4096 },
    length_band: { min_prompt_tokens: 0, max_prompt_tokens: 131072, max_output_tokens: 32768 },
    supported_features: ["chat.completions"],
    reasoning_efforts: ["low"],
    service_class: { ttft_ms: 2500, completion_ms: 30000, tps_target: 120 },
    capacity: { max_concurrent_streams: 32, max_tps: 3840 },
    ...(backend !== undefined && { backend }),
  };
}

function makeConfig(dir, exchangeUrl, offers, overrides = {}) {
  return validateConfig({
    provider: {
      provider_id: "0194b8c2-1111-7000-8000-000000000001",
      slug: "myorg",
      kid: "myorg-pull-1",
      signing_key_path: path.join(dir, "key.pem"),
      manifest_path: path.join(dir, "offers.json"),
      seq_epoch: 3,
    },
    exchange: { base_url: exchangeUrl },
    server: { host: "127.0.0.1", port: 0, tls: null, allow_insecure_http: true },
    pricing_loop: { poll_interval_ms: 100, undercut_bps: 250, valid_for_ms: 300000, drain_wait_ms: 0 },
    offers,
    ...overrides,
  });
}

/** Offer "gated" depends on the mock backend; offer "plain" has no backend section. */
async function setup(t, backendConfig = {}) {
  const exchange = await startExchange(t);
  const backend = await startBackend(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "malibu-health-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { privateKeyPem, publicKeyB64 } = generateSigningKey();
  writeSigningKeyFile(path.join(dir, "key.pem"), privateKeyPem);
  const config = makeConfig(dir, exchange.url, [
    makeOffer("gated", { engine: "vllm", base_url: backend.url, ...backendConfig }),
    makeOffer("plain"),
  ]);
  const manifestPath = config.provider.manifest_path;
  const env = { dir, exchange, backend, config, manifestPath, logs: [], errors: [], iterations: [] };
  env.bids = () => (fs.existsSync(manifestPath) ? parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8"))) : []);
  env.published = () => env.bids().map((bid) => bid.offer_id.replace("myorg:", ""));
  env.bid = (name) => env.bids().find((bid) => bid.offer_id === `myorg:${name}`);
  env.verify = (bid) =>
    verifySignedBid({ kid: "myorg-pull-1", purpose: "bid", pubkey_b64: publicKeyB64 }, bid, Date.now());
  /** Run the real loop and monitor until the test ends or calls stop(). */
  env.start = async (gateOptions = {}, loopOptions = {}) => {
    const stop = new AbortController();
    const gate = await createBackendGate({
      config,
      manifestPath,
      log: (line) => env.logs.push(line),
      ...gateOptions,
    });
    const monitor = gate.watch(stop.signal);
    const loop = runPricingLoop(
      { config, signingKeyPath: config.provider.signing_key_path, manifestPath, publish: gate.publish },
      {
        signal: stop.signal,
        sleep: (ms) => gate.sleep(ms, stop.signal),
        onIteration: (result) => env.iterations.push(result),
        onError: (error) => env.errors.push(error),
        ...loopOptions,
      },
    );
    env.stop = async () => {
      stop.abort();
      await Promise.all([loop, monitor]);
    };
    t.after(env.stop);
  };
  return env;
}

const failures = {
  "a 503 from /health": [(b) => (b.health = 503), /GET \/health returned HTTP 503/],
  "a redirect from /health": [(b) => (b.health = 302), /GET \/health returned HTTP 302/],
  "a model that is not served": [(b) => (b.models = ["other"]), /model model-a not listed/],
  "usage without cached_tokens": [(b) => (b.cacheReport = false), /omitted cached_tokens/],
};
for (const [name, [breakBackend, reason]] of Object.entries(failures)) {
  test(`${name} blocks the first publish of that offer only`, async (t) => {
    const env = await setup(t, { require_cache_report: true });
    breakBackend(env.backend);
    await env.start();
    await until(() => env.iterations.length >= 3, "three iterations have run");
    assert.deepEqual(env.published(), ["plain"]);
    const last = env.iterations.at(-1);
    assert.equal(last.offer_count, 1);
    assert.deepEqual(last.offers.map((offer) => offer.offer_id), ["myorg:plain"]);
    assert.deepEqual(last.paused.map((offer) => offer.offer_id), ["myorg:gated"]);
    assert.match(last.paused[0].reason, reason);
  });
}

test("an outage withdraws the offer and recovery restores it with a higher revision", async (t) => {
  const env = await setup(t);
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  const before = env.bid("gated");
  assert.ok(!("backend" in before), "backend settings must stay out of the signed bid");

  env.backend.health = 503;
  await until(() => !env.published().includes("gated"), "the offer is withdrawn");
  assert.deepEqual(env.published(), ["plain"]);
  assert.equal(JSON.parse(fs.readFileSync(env.manifestPath, "utf8")).seq_epoch, 3);

  env.backend.health = 200;
  await until(() => env.published().includes("gated"), "the offer is restored");
  const after = env.bid("gated");
  env.verify(after);
  assert.equal(after.seq_epoch, before.seq_epoch);
  assert.ok(after.revision > before.revision);
  assert.ok(after.issued_at_ms > before.issued_at_ms);
  assert.equal(env.logs.filter((line) => /gated paused: GET/.test(line)).length, 1);
  assert.equal(env.backend.count("/chat/completions"), 0, "completions only run for require_cache_report");
});

test("an outage is withdrawn while the exchange is failing, and no old bid comes back", async (t) => {
  const env = await setup(t);
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  env.exchange.down = true;
  await until(() => env.errors.length > 0, "an iteration has failed");
  const plain = env.bid("plain");

  env.backend.health = 503;
  await until(() => env.published().length === 1, "the offer is withdrawn");
  assert.deepEqual(env.bid("plain"), plain, "the other bid is kept as signed");
  env.backend.health = 200;
  await until(() => env.logs.filter((line) => /gated: backend is healthy/.test(line)).length === 2, "the backend has recovered");
  const failed = env.errors.length;
  await until(() => env.errors.length > failed, "another iteration has failed");
  assert.deepEqual(env.published(), ["plain"]);

  env.exchange.down = false;
  await until(() => env.published().length === 2, "the offer is restored");
});

/** A one-minute window half a day away, so that the real clock is always outside it. */
function closedWindow() {
  const start = Date.now() + 12 * 3600 * 1000;
  return [start, start + 60000].map((ms) => new Date(ms).toISOString().slice(11, 16)).join("-");
}

test("an offer that closed during an exchange outage stays out when a backend fails", async (t) => {
  const env = await setup(t);
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  env.exchange.down = true;
  env.config.offers[1].active_hours_utc = [closedWindow()];
  await until(() => env.published().length === 1, "the closed offer is withdrawn");
  assert.deepEqual(env.published(), ["gated"]);
  env.backend.health = 503;
  await until(() => !env.published().includes("gated"), "the offer with the failed backend is withdrawn");
  assert.deepEqual(env.published(), [], "the gate must not write the closed offer back");
});

test("a closed offer stays out when a backend fails after the manifest was damaged", async (t) => {
  const env = await setup(t);
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  env.exchange.down = true;
  await until(() => env.errors.length > 0, "an iteration has failed");
  env.config.offers[1].active_hours_utc = [closedWindow()];
  fs.writeFileSync(env.manifestPath, "{");
  const failed = env.errors.length;
  await until(() => env.errors.length > failed + 1, "the closed offer has been withdrawn");
  env.backend.health = 503;
  await until(() => env.logs.some((line) => /gated paused: GET/.test(line)), "the backend is down");
  assert.deepEqual(env.published(), []);
});

test("a closed offer with a failed backend is listed as paused once", async (t) => {
  const env = await setup(t);
  env.backend.health = 503;
  env.config.offers[0].active_hours_utc = [closedWindow()];
  await env.start();
  await until(() => env.iterations.length >= 3, "three iterations have run");
  const { paused } = env.iterations.at(-1);
  assert.deepEqual(paused.map((offer) => offer.offer_id), ["myorg:gated"]);
  assert.match(paused[0].reason, /^outside active_hours_utc/);
});

test("a reached daily cap withdraws all offers, asks for a refresh and survives a backend recovery", async (t) => {
  const env = await setup(t);
  env.config.provider.max_daily_requests = 5;
  let refreshes = 0;
  await env.start({ refresh: () => (refreshes += 1) });
  await until(() => env.published().length === 2, "both offers are published");
  const before = refreshes;
  env.exchange.sold = 5;
  await until(() => env.published().length === 0, "all offers are withdrawn");
  await until(() => refreshes > before, "the exchange is asked to poll");
  env.backend.health = 503;
  await until(() => env.logs.some((line) => /gated paused: GET/.test(line)), "the backend is down");
  env.backend.health = 200;
  await until(() => env.logs.filter((line) => /backend is healthy/.test(line)).length === 2, "the backend has recovered");
  const count = env.iterations.length;
  await until(() => env.iterations.length > count + 1, "two more iterations have run");
  assert.deepEqual(env.published(), []);
  assert.deepEqual(env.errors, []);
});

test("recovery does not wait for the next pricing interval", async (t) => {
  const env = await setup(t);
  await env.start({}, { intervalMs: 60000 });
  await until(() => env.published().length === 2, "the preflight result is published", 3000);
});

test("a hung backend does not delay other offers, and stopping it is prompt and final", { timeout: 8000 }, async (t) => {
  const env = await setup(t);
  env.backend.hang = () => true;
  await env.start();
  await until(() => env.iterations.length >= 3, "the other offer has been repriced", 2000);
  assert.deepEqual(env.published(), ["plain"]);
  assert.match(env.iterations.at(-1).paused[0].reason, /preflight/);

  const startedAt = performance.now();
  await env.stop();
  assert.ok(performance.now() - startedAt < 1000);
  await drain({ config: env.config, manifestPath: env.manifestPath, log: () => {} });
  await delay(250);
  assert.deepEqual(env.bids(), []);
});

test("a backend that hangs mid-run is withdrawn after the check times out", async (t) => {
  const env = await setup(t);
  await env.start({ healthTimeoutMs: 100 });
  await until(() => env.published().length === 2, "both offers are published");
  env.backend.hang = () => true;
  await until(() => env.published().length === 1, "the offer is withdrawn");
});

test("stopping during a cache-report check sends no further completions", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  env.backend.hang = (url) => url.endsWith("/chat/completions");
  await env.start();
  await until(() => env.backend.count("/chat/completions") === 1, "the check has started");
  const startedAt = performance.now();
  await env.stop();
  assert.ok(performance.now() - startedAt < 1000);
  assert.equal(env.backend.count("/chat/completions"), 1);
});

test("cache-report checks run at start, after an outage and on their own slow schedule", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  const health = env.backend.count("/health");
  await until(() => env.backend.count("/health") > health + 3, "several health checks have run");
  assert.equal(env.backend.count("/chat/completions"), 5);
});

test("a flapping backend does not repeat the cache-report check", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start();
  for (let i = 0; i < 3; i += 1) {
    env.backend.health = 200;
    await until(() => env.published().length === 2, "the offer is published");
    env.backend.health = 503;
    await until(() => env.published().length === 1, "the offer is withdrawn");
  }
  assert.equal(env.backend.count("/chat/completions"), 5);
});

test("after an outage the offer waits for a cache-report check that is due", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start({ cacheRetryMs: 1 });
  await until(() => env.published().length === 2, "both offers are published");
  env.backend.health = 503;
  await until(() => env.published().length === 1, "the offer is withdrawn");
  env.backend.cacheReport = false;
  env.backend.health = 200;
  await until(() => env.logs.some((line) => /omitted cached_tokens/.test(line)), "the check has failed");
  assert.deepEqual(env.published(), ["plain"]);
  env.backend.cacheReport = true;
  await until(() => env.published().length === 2, "the offer is restored");
});

const hangCompletions = (url) => url.endsWith("/chat/completions");

/** While a cache-report check hangs: the backend goes down, returns, and then the check passes. */
async function interruptCheck(env) {
  env.backend.health = 503;
  await until(() => /HTTP 503/.test(env.logs.at(-1)), "the outage is noticed", 1500);
  assert.deepEqual(env.published(), ["plain"]);
  env.backend.health = 200;
  await until(() => /waiting for the cache-report check/.test(env.logs.at(-1)), "the backend is back");
  env.backend.hang = null;
  env.backend.release();
}

test("an outage during the first cache-report check voids its result", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  env.backend.hang = hangCompletions;
  await env.start({ cacheRetryMs: 400 });
  await until(() => env.backend.count("/chat/completions") === 1, "the check hangs");
  await interruptCheck(env);
  await until(() => env.published().length === 2, "the offer is published");
  assert.equal(env.backend.count("/chat/completions"), 10, "only a second, complete check counts");
});

test("an outage during the hourly cache-report check is noticed at once and voids the earlier pass", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start({ cacheRecheckMs: 400, cacheRetryMs: 400 });
  await until(() => env.published().length === 2, "both offers are published");
  env.backend.hang = hangCompletions;
  await until(() => env.backend.count("/chat/completions") === 6, "the hourly check hangs");
  await interruptCheck(env);
  await until(() => env.published().length === 2, "the offer is restored");
  assert.equal(env.backend.count("/chat/completions"), 15);
});

test("a second outage during the recovery check does not bring back an unverified offer", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start({ cacheRetryMs: 400 });
  await until(() => env.published().length === 2, "both offers are published");
  env.backend.health = 503;
  await until(() => env.published().length === 1, "the offer is withdrawn");
  await delay(400);
  env.backend.hang = hangCompletions;
  env.backend.health = 200;
  await until(() => env.backend.count("/chat/completions") === 6, "the recovery check hangs");
  await interruptCheck(env);
  env.backend.cacheReport = false;
  await until(() => env.logs.some((line) => /omitted cached_tokens/.test(line)), "the next check has failed");
  assert.equal(env.logs.filter((line) => /backend is healthy/.test(line)).length, 1, "the offer never came back");
  env.backend.cacheReport = true;
  await until(() => env.published().length === 2, "the offer is restored");
});

test("one failed completion does not withdraw a published offer", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start({ cacheRecheckMs: 200 });
  await until(() => env.published().length === 2, "both offers are published");
  env.backend.failCompletions = 1;
  const completions = env.backend.count("/chat/completions");
  await until(() => env.backend.count("/chat/completions") >= completions + 6, "the check has run again");
  assert.equal(env.backend.failCompletions, 0);
  assert.ok(!env.logs.some((line) => /paused: cache/.test(line)));
});

test("a bid left by an earlier run is withdrawn while the exchange is failing", async (t) => {
  const env = await setup(t);
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  await env.stop();

  env.exchange.down = true;
  env.backend.health = 503;
  let refreshes = 0;
  await env.start({ refresh: () => (refreshes += 1) });
  await until(() => env.published().length === 1, "the old bid is withdrawn");
  assert.deepEqual(env.published(), ["plain"]);
  assert.equal(refreshes, 1);
});

test("a manifest from another seq_epoch is not rewritten", async (t) => {
  const env = await setup(t);
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  await env.stop();
  const before = fs.readFileSync(env.manifestPath, "utf8");
  env.config.provider.seq_epoch = 4;
  env.exchange.down = true;
  env.backend.health = 503;
  await env.start();
  await until(() => env.errors.length >= 2, "iterations have failed");
  assert.equal(fs.readFileSync(env.manifestPath, "utf8"), before);
});

test("a failed periodic cache-report check withdraws, and its retry restores", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start({ cacheRecheckMs: 150, cacheRetryMs: 300 });
  await until(() => env.published().length === 2, "both offers are published");
  env.backend.cacheReport = false;
  await until(() => env.published().length === 1, "the offer is withdrawn");
  env.backend.cacheReport = true;
  await until(() => env.published().length === 2, "the offer is restored");
});

test("offers with the same backend and model share one check", async (t) => {
  const env = await setup(t, { require_cache_report: true });
  env.config.offers[1].backend = { ...env.config.offers[0].backend };
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  assert.equal(env.backend.count("/chat/completions"), 5);
});

test("engine openai is checked through /v1/models unless health_path is set", async (t) => {
  const env = await setup(t, { engine: "openai" });
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  assert.deepEqual([...new Set(env.backend.paths)], ["/v1/models"]);
  assert.deepEqual([...env.backend.authorization], [undefined]);
});

test("the backend key comes from the environment and is never logged or published", async (t) => {
  const env = await setup(t, { api_key_env: "MALIBU_TEST_BACKEND_KEY", require_cache_report: true });
  for (const value of [undefined, "secret-a\nsecret-b"]) {
    await assert.rejects(
      createBackendGate({
        config: env.config,
        manifestPath: env.manifestPath,
        env: { MALIBU_TEST_BACKEND_KEY: value },
        log: () => {},
      }),
      (error) => /offers\[0\]\.backend\.api_key_env/.test(error.message) &&
        !/secret-|MALIBU_TEST/.test(error.message),
    );
  }
  await env.start({ env: { MALIBU_TEST_BACKEND_KEY: API_KEY } });
  await until(() => env.published().length === 2, "both offers are published");
  assert.deepEqual([...env.backend.authorization], [`Bearer ${API_KEY}`]);
  const published = fs.readFileSync(env.manifestPath, "utf8");

  // This backend repeats the key in a long error body, so a cut-off body would hold part of it.
  env.backend.unauthorized = true;
  await until(() => env.published().length === 1, "the offer is withdrawn");
  env.config.offers[0].backend.engine = "openai";
  await env.stop();
  await env.start({ env: { MALIBU_TEST_BACKEND_KEY: API_KEY } });
  await until(() => env.logs.some((line) => /models.*HTTP 401/.test(line)), "the models check has failed");
  env.backend.unauthorized = false;
  env.backend.cachedTokens = `Bearer ${API_KEY}`;
  await until(() => env.logs.some((line) => /not a non-negative integer/.test(line)), "the cache report has failed");
  const output = env.logs.join("\n") + JSON.stringify(env.iterations) + published;
  assert.ok(!output.includes(API_KEY.slice(0, 8)));
});

async function startRefresher(t, minIntervalMs) {
  const exchange = await startExchange(t);
  const logs = [];
  const refresh = createRefresher({
    baseUrl: exchange.url,
    token: REFRESH_TOKEN,
    log: (line) => logs.push(line),
    minIntervalMs,
  });
  return { exchange, logs, refresh };
}

test("refresh calls keep their distance, and a burst ends in one trailing call", async (t) => {
  const { exchange, refresh } = await startRefresher(t, 300);
  await refresh();
  await Promise.all([refresh(), refresh(), refresh()]);
  await delay(400);
  assert.equal(exchange.refreshes.length, 2);
  assert.ok(exchange.refreshes[1].at - exchange.refreshes[0].at >= 295);
  assert.equal(exchange.refreshes[0].authorization, `Bearer ${REFRESH_TOKEN}`);
});

test("a change made while a refresh is in flight gets its own refresh", async (t) => {
  const { exchange, refresh } = await startRefresher(t, 50);
  let second;
  exchange.onRefresh = () => (second ??= refresh());
  await refresh();
  await second;
  assert.equal(exchange.refreshes.length, 2);
});

test("a rejected refresh is logged without the token and does not stop later ones", async (t) => {
  const { exchange, logs, refresh } = await startRefresher(t, 20);
  exchange.refreshStatus = 429;
  await refresh();
  exchange.refreshStatus = 200;
  await refresh();
  assert.match(logs[0], /refresh failed \(HTTP 429\)/);
  assert.match(logs[1], /refresh requested/);
  assert.ok(!logs.join().includes(REFRESH_TOKEN));
});

test("withdraw and restore each refresh the exchange after the manifest is written", async (t) => {
  const env = await setup(t);
  const seen = [];
  env.exchange.onRefresh = () => seen.push(env.published());
  const refresh = createRefresher({
    baseUrl: env.exchange.url,
    token: REFRESH_TOKEN,
    log: () => {},
    minIntervalMs: 20,
  });
  await env.start({ refresh });
  await until(() => env.published().length === 2, "both offers are published");
  // A start may refresh or not, depending on which came first: the first bids or the health result.
  await until(() => env.iterations.at(-1)?.offer_count === 2, "an iteration has published both offers");
  await refresh();
  const start = seen.length;
  const iterations = env.iterations.length;
  await until(() => env.iterations.length > iterations + 3, "more iterations have run");
  assert.equal(seen.length, start, "repricing alone does not refresh");

  env.backend.health = 503;
  await until(() => seen.length === start + 1, "the withdrawal is refreshed");
  env.backend.health = 200;
  await until(() => seen.length === start + 2, "the restore is refreshed");
  assert.deepEqual(seen.slice(start), [["plain"], ["gated", "plain"]]);
});

test("backend settings are validated", () => {
  const base = { engine: "vllm", base_url: "http://127.0.0.1:8000" };
  const configWith = (backend) => makeConfig(".", "http://127.0.0.1:1", [makeOffer("gated", backend)]);
  const readme = fs.readFileSync(path.resolve(here, "../README.md"), "utf8");
  const example = readme.match(/```json\s+(\{\s+"backend"[^`]+)```/)[1];
  for (const backend of [
    base,
    { ...base, engine: "sglang", health_path: "/ready", api_key_env: "KEY_1", require_cache_report: false },
    JSON.parse(example).backend,
  ]) {
    assert.doesNotThrow(() => configWith(backend));
  }
  for (const [backend, message] of [
    [null, /backend must be a JSON object/],
    [{ engine: "vllm" }, /backend\.base_url/],
    [{ base_url: base.base_url }, /backend\.engine/],
    [{ ...base, engine: "tgi" }, /backend\.engine/],
    [{ ...base, base_url: "ftp://127.0.0.1" }, /backend\.base_url must use http or https/],
    [{ ...base, base_url: "http://user:hunter2@127.0.0.1" }, /backend\.base_url must not contain/],
    [{ ...base, base_url: `${base.base_url}/?key=hunter2` }, /backend\.base_url must not contain/],
    [{ ...base, base_url: `${base.base_url}/v1/` }, /backend\.base_url must be the server root/],
    [{ ...base, health_path: "health" }, /backend\.health_path/],
    [{ ...base, health_path: "/health?token=hunter2" }, /backend\.health_path/],
    [{ ...base, api_key_env: "sk-hunter2" }, /backend\.api_key_env/],
    [{ ...base, require_cache_report: "yes" }, /backend\.require_cache_report must be a boolean/],
    [{ ...base, healthpath: "/health" }, /backend\.healthpath is not a recognised setting/],
  ]) {
    assert.throws(
      () => configWith(backend),
      (error) => message.test(error.message) && !error.message.includes("hunter2"),
    );
  }
});

/** Run the CLI in its own process; send() makes it handle SIGTERM, also on Windows. */
async function runCli(t, env, args, vars = {}) {
  const configPath = path.join(env.dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(env.config));
  const script = `
    process.once("message", () => { process.disconnect(); process.emit("SIGTERM"); });
    process.channel.unref();
    const { main } = await import(${JSON.stringify(pathToFileURL(cliPath).href)});
    const result = await main(${JSON.stringify(["price", "--config", configPath, ...args])});
    process.stdout.write(result.stdout + result.stderr);
    process.exitCode = result.exitCode;`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, ...vars },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  t.after(() => child.kill("SIGKILL"));
  const proc = { child, output: "", exited: once(child, "close") };
  child.stdout.on("data", (chunk) => (proc.output += chunk));
  child.stderr.on("data", (chunk) => (proc.output += chunk));
  return proc;
}

test("price --once waits for the preflight, publishes the rest and says why", { timeout: 15000 }, async (t) => {
  const env = await setup(t);
  const healthy = await runCli(t, env, ["--once"]);
  assert.deepEqual(await healthy.exited, [0, null], healthy.output);
  assert.deepEqual(env.published(), ["gated", "plain"]);

  env.backend.health = 503;
  const broken = await runCli(t, env, ["--once"]);
  assert.deepEqual(await broken.exited, [0, null], broken.output);
  assert.deepEqual(env.published(), ["plain"]);
  assert.match(broken.output, /^- myorg:gated paused: GET \/health returned HTTP 503$/m);
});

test("price --once keeps a healthy bid of an earlier run when the exchange fails", { timeout: 15000 }, async (t) => {
  const env = await setup(t, { require_cache_report: true });
  await env.start();
  await until(() => env.published().length === 2, "both offers are published");
  await env.stop();

  env.config.offers[1].backend = { engine: "vllm", base_url: "http://127.0.0.1:1" };
  env.exchange.down = true;
  const proc = await runCli(t, env, ["--once"]);
  assert.deepEqual(await proc.exited, [1, null], proc.output);
  assert.deepEqual(env.published(), ["gated"]);
});

test("price --once without a backend leaves the manifest alone when the exchange fails", { timeout: 15000 }, async (t) => {
  const env = await setup(t);
  env.config.offers.shift();
  env.exchange.down = true;
  const manifest = '{"seq_epoch":3,"bids":[]}';
  fs.writeFileSync(env.manifestPath, manifest);
  const proc = await runCli(t, env, ["--once"]);
  assert.deepEqual(await proc.exited, [1, null], proc.output);
  assert.equal(fs.readFileSync(env.manifestPath, "utf8"), manifest);
});

test("price stops at once with a hung backend and leaves an empty manifest", { timeout: 15000 }, async (t) => {
  const env = await setup(t);
  env.backend.hang = () => true;
  env.config.exchange.refresh_token_env = "MALIBU_TEST_REFRESH_TOKEN";
  const proc = await runCli(t, env, [], { MALIBU_TEST_REFRESH_TOKEN: REFRESH_TOKEN });
  await until(() => env.published().length === 1, "the other offer is published", 10000);
  const signalledAt = performance.now();
  proc.child.send("stop");
  assert.deepEqual(await proc.exited, [0, null], proc.output);
  assert.ok(performance.now() - signalledAt < 3000);
  assert.deepEqual(env.bids(), []);
  assert.equal(env.exchange.refreshes.length, 1);
  assert.ok(!proc.output.includes(REFRESH_TOKEN));
});
