import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BID_SCHEMA,
  parseManifest,
  signBid,
  validateUnsignedBid,
  verifySignedBid,
} from "../src/bid.mjs";
import { main } from "../src/cli.mjs";
import { validateConfig } from "../src/config.mjs";
import { drain } from "../src/drain.mjs";
import {
  canonicalizeJCS,
  decodeStrictBase64Url,
  isSafeUint,
} from "../src/jcs.mjs";
import {
  generateSigningKey,
  loadSigningKey,
  publicKeyB64FromPrivateKey,
  writeSigningKeyFile,
} from "../src/keys.mjs";
import { startManifestServer } from "../src/manifest-server.mjs";
import {
  computeQuote,
  createPricingState,
  priceOnce,
  runPricingLoop,
  undercutPrice,
} from "../src/pricing.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const vectorsPath = path.join(repoRoot, "vectors", "receipt-v1.json");
const PROVIDER_ID = "0194b8c2-1111-7000-8000-000000000001";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "malibu-pull-starter-"));
}

function makeUnsignedBid(overrides = {}) {
  return {
    schema: BID_SCHEMA,
    provider_id: PROVIDER_ID,
    offer_id: "myorg:model-a-spot",
    model_id: "model-a",
    served_model: "model-a",
    metering_profile_id: "mp-model-a",
    supply_class: "spot",
    publisher_mode: "pull",
    session_nonce: "00112233445566778899aabbccddeeff",
    seq_epoch: 1,
    revision: 1,
    issued_at_ms: 1700000000000,
    valid_for_ms: 300000,
    pricing: {
      input_micro_usd_per_mtok: 10000,
      cache_read_micro_usd_per_mtok: 2000,
      cache_write_short_micro_usd_per_mtok: 10000,
      cache_write_long_micro_usd_per_mtok: 10000,
      output_micro_usd_per_mtok: 40000,
      fixed_fee_nanos: 0,
      upstream_fee_bps_included: 0,
    },
    media_token_cost: { image_max_tokens_per_item: 4096 },
    length_band: { min_prompt_tokens: 0, max_prompt_tokens: 131072, max_output_tokens: 32768 },
    supported_features: ["chat.completions", "streaming"],
    reasoning_efforts: ["low", "high"],
    precision: "fp8",
    region: "us-east",
    data_collection: "deny",
    firm_cap_enforced: true,
    service_class: { ttft_ms: 2500, completion_ms: 30000, tps_target: 120 },
    capacity: { max_concurrent_streams: 32, max_tps: 3840 },
    promo: null,
    ...overrides,
  };
}

function makeOfferConfig(overrides = {}) {
  return {
    offer_id: "myorg:model-a-spot",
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
    supported_features: ["chat.completions", "streaming"],
    reasoning_efforts: ["low", "high"],
    service_class: { ttft_ms: 2500, completion_ms: 30000, tps_target: 120 },
    capacity: { max_concurrent_streams: 32, max_tps: 3840 },
    ...overrides,
  };
}

function makeConfig(baseUrl, keyPath, manifestPath, overrides = {}) {
  return validateConfig({
    provider: {
      provider_id: PROVIDER_ID,
      slug: "myorg",
      kid: "myorg-pull-1",
      signing_key_path: keyPath,
      manifest_path: manifestPath,
      seq_epoch: 1,
    },
    exchange: { base_url: baseUrl },
    server: { host: "127.0.0.1", port: 0, tls: null, allow_insecure_http: true },
    pricing_loop: { poll_interval_ms: 1000, undercut_bps: 250, valid_for_ms: 300000 },
    offers: [makeOfferConfig()],
    ...overrides,
  });
}

async function startMockExchange() {
  const state = {
    hang: false,
    onHang: () => {},
    onRefresh: () => 200,
    demand: {
      active: true,
      headline: "test demand",
      targets: [
        {
          model_id: "model-a",
          max_blended_micro_usd_per_mtok: 50000,
          top_k: 3,
          mix_id: "coding",
          daily_budget_micro_usd: 1000000,
        },
      ],
    },
    offers: [
      {
        offer_id: "myorg:model-a-spot",
        provider_slug: "myorg",
        model_id: "model-a",
        status_badge: "ready",
        is_free: false,
        input_all_in_micro_usd_per_mtok: 10000,
        cache_read_all_in_micro_usd_per_mtok: 1000,
        output_all_in_micro_usd_per_mtok: 40000,
      },
      {
        offer_id: "other:model-a-spot",
        provider_slug: "other",
        model_id: "model-a",
        status_badge: "ready",
        is_free: false,
        input_all_in_micro_usd_per_mtok: 40000,
        cache_read_all_in_micro_usd_per_mtok: 2000,
        output_all_in_micro_usd_per_mtok: 160000,
      },
    ],
  };
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ path: url.pathname, search: url.search });
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/v1/control/providers/pull/refresh") {
      res.statusCode = state.onRefresh(req);
      res.end(JSON.stringify({ refreshed: res.statusCode === 200, offer_count: 0 }));
      return;
    }
    if (state.hang) {
      state.onHang();
      return;
    }
    if (url.pathname === "/v1/exchange/standing-demand") {
      res.end(JSON.stringify(state.demand));
      return;
    }
    if (url.pathname === "/v1/exchange/stats" && url.search === "?window=all") {
      res.end(JSON.stringify(state.stats));
      return;
    }
    if (url.pathname === "/v1/exchange/offers") {
      res.end(JSON.stringify(state.offers));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function writeTestKey(dir, kid = "myorg-pull-1") {
  const { privateKeyPem, publicKeyB64 } = generateSigningKey();
  const keyPath = path.join(dir, ".secrets", "provider-signing-key.pem");
  writeSigningKeyFile(keyPath, privateKeyPem);
  const privateKey = loadSigningKey(keyPath);
  return { keyPath, privateKey, publicKeyB64, kid };
}

test("canonical JCS and strict base64url helpers", () => {
  const canonical = canonicalizeJCS({ "\uE000": 1, "\u{1F600}": 2 });
  assert.equal(canonical, '{"\u{1F600}":2,"\uE000":1}');
  assert.equal(
    canonicalizeJCS({ b: [true, null, "x"], a: 0 }),
    '{"a":0,"b":[true,null,"x"]}',
  );
  assert.throws(() => canonicalizeJCS({ a: 1.5 }), (error) => error.code === "unsafe_number");
  assert.throws(() => canonicalizeJCS({ a: -1 }), (error) => error.code === "unsafe_number");
  assert.throws(
    () => canonicalizeJCS({ a: Number.MAX_SAFE_INTEGER + 1 }),
    (error) => error.code === "unsafe_number",
  );
  assert.equal(isSafeUint(0), true);
  assert.equal(isSafeUint(Number.MAX_SAFE_INTEGER), true);
  assert.equal(isSafeUint(1.5), false);

  for (const invalid of ["AA==", "AAA=", "a+b", "a/b", "A", "AAAAA", "AA A", "AB", "="]) {
    assert.throws(
      () => decodeStrictBase64Url(invalid),
      (error) => error.code === "base64url",
      `expected ${JSON.stringify(invalid)} to be rejected`,
    );
  }
  for (const valid of ["", "AA", "AAA", "AAAA", "AQ", "_w", "-_8"]) {
    const decoded = decodeStrictBase64Url(valid);
    assert.equal(decoded.toString("base64url"), valid);
  }
});

test("verifies golden vector bids and rejects tampering or unusable keys", () => {
  const vectors = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
  const key = {
    kid: vectors.keys.provider_kid,
    pubkey_b64: vectors.keys.provider_pub_b64,
    purpose: "bid",
  };
  const verified = verifySignedBid(key, vectors.bid_spot, 0);
  assert.equal(verified.bid.schema, "ce-bid/v1");
  assert.equal(verified.bid.publisher_mode, "push");
  assert.equal(verified.bid.offer_id, "acme-gpu:example-model-v1-spot");
  assert.equal(verified.signing.kid, vectors.keys.provider_kid);
  assert.ok(verified.canonicalBytes.length > 0);
  for (const name of ["bid_promo", "bid_hosted"]) {
    assert.equal(verifySignedBid(key, vectors[name], 0).bid.schema, "ce-bid/v1");
  }

  const tampered = structuredClone(vectors.bid_spot);
  const sig = tampered.signing.sig_b64;
  tampered.signing.sig_b64 = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
  assert.throws(
    () => verifySignedBid(key, tampered, 0),
    (error) => error.code === "bad_signature",
  );

  const wrongKid = { ...key, kid: "other-kid" };
  assert.throws(
    () => verifySignedBid(wrongKid, vectors.bid_spot, 0),
    (error) => error.code === "unknown_key",
  );

  const expired = { ...key, not_after_ms: 5 };
  assert.throws(
    () => verifySignedBid(expired, vectors.bid_spot, 10),
    (error) => error.code === "key_not_usable",
  );

  const wrongPurpose = { ...key, purpose: "receipt" };
  assert.throws(
    () => verifySignedBid(wrongPurpose, vectors.bid_spot, 0),
    (error) => error.code === "key_not_usable",
  );

  const wrongSchema = structuredClone(vectors.bid_spot);
  wrongSchema.schema = "ce-bid/v2";
  assert.throws(
    () => verifySignedBid(key, wrongSchema, 0),
    (error) => error.code === "schema_mismatch",
  );

  const withExchangeSig = structuredClone(vectors.bid_spot);
  withExchangeSig.exchange_sig = "abc";
  assert.throws(
    () => verifySignedBid(key, withExchangeSig, 0),
    (error) => error.code === "forbidden_exchange_sig",
  );
});

test("signBid produces valid signed bids and validation rejects schema violations", () => {
  const dir = tempDir();
  const kid = "test-kid";
  try {
    const generated = generateSigningKey();
    const publicKeyB64 = generated.publicKeyB64;
    const keyPath = path.join(dir, "key.pem");
    writeSigningKeyFile(keyPath, generated.privateKeyPem);
    const privateKey = loadSigningKey(keyPath);
    const key = { kid, pubkey_b64: publicKeyB64, purpose: "bid" };
    const parentKey = { kid, pubkey_b64: publicKeyB64, purpose: "receipt" };

    const signed = signBid(privateKey, kid, makeUnsignedBid());
    const verified = verifySignedBid(key, signed, 0);
    assert.equal(verified.bid.offer_id, "myorg:model-a-spot");
    assert.equal(verified.bid.pricing.input_micro_usd_per_mtok, 10000);
    assert.equal(verified.signing.kid, kid);

    const tampered = structuredClone(signed);
    tampered.pricing.output_micro_usd_per_mtok += 1;
    assert.throws(
      () => verifySignedBid(key, tampered, 0),
      (error) => error.code === "bad_signature",
    );

    assert.throws(
      () => validateUnsignedBid(makeUnsignedBid({ revision: 0 })),
      (error) => error.code === "invalid_bid",
    );
    assert.throws(
      () => validateUnsignedBid(makeUnsignedBid({ valid_for_ms: 1000 })),
      (error) => error.code === "invalid_bid",
    );
    assert.throws(
      () => validateUnsignedBid(makeUnsignedBid({ provider_id: "not-a-uuid" })),
      (error) => error.code === "invalid_bid",
    );
    assert.throws(
      () => validateUnsignedBid(makeUnsignedBid({ unexpected: true })),
      (error) => error.code === "invalid_bid",
    );
    const badPricing = structuredClone(makeUnsignedBid());
    delete badPricing.pricing.output_micro_usd_per_mtok;
    assert.throws(
      () => validateUnsignedBid(badPricing),
      (error) => error.code === "invalid_bid",
    );

    assert.equal(publicKeyB64FromPrivateKey(privateKey), publicKeyB64);
    assert.throws(
      () => verifySignedBid(parentKey, signed, 0),
      (error) => error.code === "key_not_usable",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeSigningKeyFile refuses overwrite without force", () => {
  const dir = tempDir();
  try {
    const keyPath = path.join(dir, "key.pem");
    const first = generateSigningKey();
    writeSigningKeyFile(keyPath, first.privateKeyPem);
    assert.throws(() => writeSigningKeyFile(keyPath, first.privateKeyPem), /EEXIST/);
    const second = generateSigningKey();
    writeSigningKeyFile(keyPath, second.privateKeyPem, { force: true });
    assert.equal(fs.readFileSync(keyPath, "utf8"), second.privateKeyPem);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("computeQuote never drops below cost floors and follows market/demand bounds", () => {
  const floors = { min_input: 10000, min_cache_read: 2000, min_output: 40000 };
  const competitors = [
    {
      input_all_in_micro_usd_per_mtok: 40000,
      cache_read_all_in_micro_usd_per_mtok: 2000,
      output_all_in_micro_usd_per_mtok: 160000,
    },
  ];
  assert.equal(undercutPrice(40000, 250), 39000);

  const atFloor = computeQuote({ floors, competitors: [], demandCeiling: null, undercutBps: 250 });
  assert.equal(atFloor.input_micro_usd_per_mtok, 10000);
  assert.equal(atFloor.cache_read_micro_usd_per_mtok, 2000);
  assert.equal(atFloor.output_micro_usd_per_mtok, 40000);
  assert.equal(atFloor.cache_write_short_micro_usd_per_mtok, 10000);
  assert.equal(atFloor.cache_write_long_micro_usd_per_mtok, 10000);
  assert.deepEqual(atFloor.notes, []);

  const undercut = computeQuote({ floors, competitors, demandCeiling: null, undercutBps: 250 });
  assert.equal(undercut.input_micro_usd_per_mtok, 39000);
  assert.equal(undercut.cache_read_micro_usd_per_mtok, 2000);
  assert.equal(undercut.output_micro_usd_per_mtok, 156000);
  assert.equal(undercut.cache_write_short_micro_usd_per_mtok, 39000);
  assert.equal(undercut.cache_write_long_micro_usd_per_mtok, 39000);

  const capped = computeQuote({ floors, competitors, demandCeiling: 50000, undercutBps: 250 });
  assert.equal(capped.input_micro_usd_per_mtok, 39000);
  assert.equal(capped.output_micro_usd_per_mtok, 50000);
  assert.equal(capped.cache_read_micro_usd_per_mtok, 2000);
  assert.deepEqual(capped.notes, []);

  const impossible = computeQuote({ floors, competitors, demandCeiling: 5000, undercutBps: 250 });
  assert.equal(impossible.input_micro_usd_per_mtok, 10000);
  assert.equal(impossible.cache_read_micro_usd_per_mtok, 2000);
  assert.equal(impossible.output_micro_usd_per_mtok, 40000);
  assert.equal(impossible.notes.length, 1);
  assert.match(impossible.notes[0], /cost floor prevents meeting demand ceiling/);

  const freeCompetitor = computeQuote({
    floors,
    competitors: [
      {
        input_all_in_micro_usd_per_mtok: 0,
        cache_read_all_in_micro_usd_per_mtok: 0,
        output_all_in_micro_usd_per_mtok: 0,
      },
    ],
    demandCeiling: null,
    undercutBps: 250,
  });
  assert.equal(freeCompetitor.input_micro_usd_per_mtok, 10000);
  assert.equal(freeCompetitor.cache_read_micro_usd_per_mtok, 2000);
  assert.equal(freeCompetitor.output_micro_usd_per_mtok, 40000);
});

test("priceOnce signs floor-safe pull bids and updates revisions atomically", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { keyPath, privateKey, publicKeyB64 } = writeTestKey(dir);
  const manifestPath = path.join(dir, "data", "offers.json");
  const config = makeConfig(mock.baseUrl, keyPath, manifestPath);
  const state = createPricingState();

  const issuedAt = 1700000000000;
  const result = await priceOnce({
    config,
    signingKeyPath: keyPath,
    manifestPath,
    state,
    now: () => issuedAt,
  });
  assert.equal(result.offer_count, 1);
  assert.equal(result.offers[0].offer_id, "myorg:model-a-spot");
  assert.equal(result.offers[0].competitor_count, 1, "own offer must be excluded");
  assert.equal(result.offers[0].demand_ceiling_micro_usd_per_mtok, 50000);
  assert.equal(result.offers[0].pricing.input_micro_usd_per_mtok, 39000);
  assert.equal(result.offers[0].pricing.cache_read_micro_usd_per_mtok, 2000);
  assert.equal(result.offers[0].pricing.output_micro_usd_per_mtok, 50000);
  assert.equal(result.offers[0].pricing.cache_write_short_micro_usd_per_mtok, 39000);
  assert.equal(result.offers[0].pricing.cache_write_long_micro_usd_per_mtok, 39000);
  assert.deepEqual(result.offers[0].notes, []);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.deepEqual(Object.keys(manifest).sort(), ["bids", "seq_epoch"]);
  assert.equal(manifest.seq_epoch, 1);
  const offers = parseManifest(manifest);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].seq_epoch, manifest.seq_epoch);
  const key = { kid: "myorg-pull-1", purpose: "bid", pubkey_b64: publicKeyB64 };
  const verified = verifySignedBid(key, offers[0], issuedAt);
  assert.equal(verified.bid.publisher_mode, "pull");
  assert.equal(verified.bid.provider_id, PROVIDER_ID);
  assert.equal(verified.bid.revision, issuedAt * 1000);
  assert.equal(verified.bid.issued_at_ms, issuedAt);
  assert.equal(verified.bid.valid_for_ms, 300000);
  assert.equal(verified.bid.session_nonce, state.sessionNonce);
  assert.equal(verified.bid.seq_epoch, 1);
  assert.equal(verified.bid.pricing.input_micro_usd_per_mtok, 39000);
  assert.equal(verified.bid.pricing.output_micro_usd_per_mtok, 50000);
  assert.equal(verified.bid.pricing.cache_read_micro_usd_per_mtok, 2000);
  assert.equal(verified.bid.pricing.cache_write_short_micro_usd_per_mtok, 39000);
  assert.equal(verified.bid.pricing.cache_write_long_micro_usd_per_mtok, 39000);
  assert.equal(verified.bid.promo, null);
  assert.equal(publicKeyB64FromPrivateKey(privateKey), publicKeyB64);

  // Second iteration: revision increments, same session nonce, manifest replaced.
  const issuedAt2 = issuedAt + 5000;
  await priceOnce({
    config,
    signingKeyPath: keyPath,
    manifestPath,
    state,
    now: () => issuedAt2,
  });
  const offers2 = parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  const verified2 = verifySignedBid(key, offers2[0], issuedAt2);
  assert.equal(verified2.bid.revision, issuedAt2 * 1000);
  assert.equal(verified2.bid.issued_at_ms, issuedAt2);
  assert.equal(verified2.bid.session_nonce, state.sessionNonce);

  // Market drops below the cost floor: quotes clamp to floors, never below.
  mock.state.offers = [];
  mock.state.demand = {
    active: true,
    headline: "low demand",
    targets: [
      {
        model_id: "model-a",
        max_blended_micro_usd_per_mtok: 5000,
        top_k: 3,
        mix_id: "coding",
        daily_budget_micro_usd: 1000000,
      },
    ],
  };
  const issuedAt3 = issuedAt2 + 5000;
  const lowered = await priceOnce({
    config,
    signingKeyPath: keyPath,
    manifestPath,
    state,
    now: () => issuedAt3,
  });
  assert.equal(lowered.offers[0].pricing.input_micro_usd_per_mtok, 10000);
  assert.equal(lowered.offers[0].pricing.cache_read_micro_usd_per_mtok, 2000);
  assert.equal(lowered.offers[0].pricing.output_micro_usd_per_mtok, 40000);
  assert.equal(lowered.offers[0].notes.length, 1);
  const offers3 = parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  const verified3 = verifySignedBid(key, offers3[0], issuedAt3);
  assert.equal(verified3.bid.revision, issuedAt3 * 1000);

  // A restarted process (fresh state) still publishes a higher revision.
  const issuedAt4 = issuedAt3 + 1000;
  await priceOnce({ config, signingKeyPath: keyPath, manifestPath, state: createPricingState(), now: () => issuedAt4 });
  const offers4 = parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  assert.ok(offers4[0].revision > verified3.bid.revision);
  assert.ok(verified3.bid.pricing.input_micro_usd_per_mtok >= config.offers[0].floors.min_input);
  assert.ok(verified3.bid.pricing.cache_read_micro_usd_per_mtok >= config.offers[0].floors.min_cache_read);
  assert.ok(verified3.bid.pricing.output_micro_usd_per_mtok >= config.offers[0].floors.min_output);
});

for (const stall of ["before the headers", "inside the body"]) {
  test(`the pricing loop recovers from a request that stalls ${stall}`, { timeout: 15000 }, async (t) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { keyPath } = writeTestKey(dir);
    const manifestPath = path.join(dir, "offers.json");
    let requests = 0;
    const server = http.createServer((req, res) => {
      requests += 1;
      if (requests === 1) {
        if (stall === "inside the body") res.write("{");
        return;
      }
      res.end(req.url.includes("standing-demand") ? '{"active":false,"targets":[]}' : "[]");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const config = makeConfig(`http://127.0.0.1:${server.address().port}`, keyPath, manifestPath);
    const errors = [];
    const result = await runPricingLoop(
      { config, signingKeyPath: keyPath, manifestPath, requestTimeoutMs: 200 },
      { iterations: 2, intervalMs: 0, onError: (error) => errors.push(error) },
    );
    assert.equal(errors.length, 1);
    assert.match(errors[0].name, /^(TimeoutError|AbortError)$/);
    assert.equal(result.offer_count, 1);
    assert.equal(parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8"))).length, 1);
  });
}

test("price --once CLI resolves relative config paths and writes a verifiable manifest", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { privateKeyPem, publicKeyB64 } = generateSigningKey();
  const relativeKey = "./.secrets/provider-signing-key.pem";
  writeSigningKeyFile(path.join(dir, relativeKey), privateKeyPem);
  const config = {
    provider: {
      provider_id: PROVIDER_ID,
      slug: "myorg",
      kid: "myorg-pull-1",
      signing_key_path: relativeKey,
      manifest_path: "./data/offers.json",
      seq_epoch: 1,
    },
    exchange: { base_url: mock.baseUrl },
    server: { host: "127.0.0.1", port: 0, tls: null, allow_insecure_http: true },
    pricing_loop: { poll_interval_ms: 1000, undercut_bps: 250, valid_for_ms: 300000 },
    offers: [makeOfferConfig()],
  };
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  const result = await main(["price", "--config", configPath, "--once"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /Wrote .*offers\.json/);
  assert.match(result.stdout, /myorg:model-a-spot revision=\d+/);

  const manifestPath = path.join(dir, "data", "offers.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const offers = parseManifest(manifest);
  assert.equal(offers.length, 1);
  const verified = verifySignedBid(
    { kid: "myorg-pull-1", purpose: "bid", pubkey_b64: publicKeyB64 },
    offers[0],
    offers[0].issued_at_ms + 1,
  );
  assert.equal(verified.bid.offer_id, "myorg:model-a-spot");
});

test("manifest server serves fresh signed offers over HTTP (local mode) and requires TLS otherwise", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { keyPath, privateKey, publicKeyB64 } = writeTestKey(dir);
  const manifestPath = path.join(dir, "data", "offers.json");
  const config = makeConfig(mock.baseUrl, keyPath, manifestPath);

  const started = await startManifestServer({ config, manifestPath, port: 0 });
  t.after(() => started.close());
  const base = `http://127.0.0.1:${started.port}`;

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const notReady = await fetch(`${base}/offers.json`);
  assert.equal(notReady.status, 503);
  assert.deepEqual(await notReady.json(), { error: "manifest_not_ready" });

  const missing = await fetch(`${base}/nope`);
  assert.equal(missing.status, 404);
  const methodNotAllowed = await fetch(`${base}/offers.json`, { method: "POST" });
  assert.equal(methodNotAllowed.status, 405);

  const signed = signBid(privateKey, "myorg-pull-1", makeUnsignedBid({ issued_at_ms: 1700000000000 }));
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ seq_epoch: 1, bids: [signed] }, null, 2));

  const response = await fetch(`${base}/offers.json`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  const offers = parseManifest(body);
  assert.equal(offers.length, 1);
  const verified = verifySignedBid(
    { kid: "myorg-pull-1", purpose: "bid", pubkey_b64: publicKeyB64 },
    offers[0],
    1700000000000,
  );
  assert.equal(verified.bid.offer_id, "myorg:model-a-spot");

  const insecureConfig = structuredClone(config);
  insecureConfig.server.allow_insecure_http = false;
  insecureConfig.server.tls = null;
  assert.throws(
    () => startManifestServer({ config: insecureConfig, manifestPath, port: 0 }),
    /TLS is required/,
  );
  assert.throws(
    () => validateConfig(insecureConfig),
    /server\.tls\.cert_path and server\.tls\.key_path are required/,
  );

  const missingTlsConfig = structuredClone(config);
  missingTlsConfig.server.allow_insecure_http = false;
  missingTlsConfig.server.tls = {
    cert_path: path.join(dir, "missing-cert.pem"),
    key_path: path.join(dir, "missing-key.pem"),
  };
  assert.throws(
    () => startManifestServer({ config: missingTlsConfig, manifestPath, port: 0 }),
    /cannot read TLS cert\/key/,
  );
});

test("generate-key and verify-bid CLI flow", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, ".secrets", "provider-signing-key.pem");
  const generated = await main(["generate-key", "--out", keyPath, "--kid", "myorg-pull-1"]);
  assert.equal(generated.exitCode, 0, generated.stderr);
  assert.match(generated.stdout, /kid: myorg-pull-1/);
  const match = generated.stdout.match(/pubkey_b64: ([A-Za-z0-9_-]+)/);
  assert.ok(match, "missing pubkey_b64 in output");
  assert.equal(decodeStrictBase64Url(match[1]).length, 32);
  const pem = fs.readFileSync(keyPath, "utf8");
  assert.ok(pem.startsWith("-----BEGIN"));
  assert.ok(pem.includes("PRIVATE" + " KEY"));
  assert.ok(!generated.stdout.includes("BEGIN PRIVATE"));

  const exists = await main(["generate-key", "--out", keyPath]);
  assert.equal(exists.exitCode, 1);
  assert.match(exists.stderr, /already exists/);

  const privateKey = loadSigningKey(keyPath);
  const signed = signBid(privateKey, "myorg-pull-1", makeUnsignedBid({ issued_at_ms: 1700000000000 }));
  const manifestPath = path.join(dir, "offers.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ seq_epoch: 1, bids: [signed] }, null, 2));

  const verified = await main([
    "verify-bid",
    "--manifest",
    manifestPath,
    "--pubkey",
    match[1],
    "--kid",
    "myorg-pull-1",
    "--ref-time-ms",
    "1700000000001",
  ]);
  assert.equal(verified.exitCode, 0, verified.stderr);
  assert.match(verified.stdout, /OK offer=myorg:model-a-spot/);
  assert.match(verified.stdout, /Verified 1 bid\(s\)/);

  const wrongKid = await main([
    "verify-bid",
    "--manifest",
    manifestPath,
    "--pubkey",
    match[1],
    "--kid",
    "someone-else",
  ]);
  assert.equal(wrongKid.exitCode, 1);
  assert.match(wrongKid.stderr, /unknown_key/);

  const tampered = structuredClone(signed);
  const sig = tampered.signing.sig_b64;
  tampered.signing.sig_b64 = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
  const tamperedPath = path.join(dir, "tampered.json");
  fs.writeFileSync(tamperedPath, JSON.stringify({ seq_epoch: 1, bids: [tampered] }));
  const rejected = await main([
    "verify-bid",
    "--manifest",
    tamperedPath,
    "--pubkey",
    match[1],
    "--kid",
    "myorg-pull-1",
  ]);
  assert.equal(rejected.exitCode, 1);
  assert.match(rejected.stderr, /bad_signature/);

  // Reject bare JSON arrays, alternate wrappers, invalid seq_epoch, and unknown top-level keys.
  const bareListPath = path.join(dir, "bare-list.json");
  fs.writeFileSync(bareListPath, JSON.stringify([signed]));
  const bareRes = await main([
    "verify-bid",
    "--manifest",
    bareListPath,
    "--pubkey",
    match[1],
    "--kid",
    "myorg-pull-1",
  ]);
  assert.equal(bareRes.exitCode, 1);
  assert.match(bareRes.stderr, /invalid_payload/);

  const unknownKeyPath = path.join(dir, "unknown-key.json");
  fs.writeFileSync(unknownKeyPath, JSON.stringify({ seq_epoch: 1, bids: [signed], extra: true }));
  const unknownKeyRes = await main([
    "verify-bid",
    "--manifest",
    unknownKeyPath,
    "--pubkey",
    match[1],
    "--kid",
    "myorg-pull-1",
  ]);
  assert.equal(unknownKeyRes.exitCode, 1);
  assert.match(unknownKeyRes.stderr, /unexpected top-level field "extra"/);

  const badEpochPath = path.join(dir, "bad-epoch.json");
  fs.writeFileSync(badEpochPath, JSON.stringify({ seq_epoch: 0, bids: [signed] }));
  const badEpochRes = await main([
    "verify-bid",
    "--manifest",
    badEpochPath,
    "--pubkey",
    match[1],
    "--kid",
    "myorg-pull-1",
  ]);
  assert.equal(badEpochRes.exitCode, 1);
  assert.match(badEpochRes.stderr, /seq_epoch must be an integer >= 1/);

  assert.throws(() => parseManifest([signed]), (error) => error.code === "invalid_payload");
  assert.throws(
    () => parseManifest({ offers: [signed] }),
    (error) => error.code === "invalid_payload",
  );
  assert.throws(
    () => parseManifest({ seq_epoch: 1, bids: [signed], foo: "bar" }),
    (error) => error.code === "invalid_payload",
  );
  assert.throws(
    () => parseManifest({ seq_epoch: 0, bids: [] }),
    (error) => error.code === "invalid_payload",
  );
  assert.throws(
    () => parseManifest({ bids: [signed] }),
    (error) => error.code === "invalid_payload",
  );
});

test("verify-bid accepts a public key that starts with a dash", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let generated;
  do {
    generated = generateSigningKey();
  } while (!generated.publicKeyB64.startsWith("-"));
  const keyPath = path.join(dir, "key.pem");
  writeSigningKeyFile(keyPath, generated.privateKeyPem);
  const signed = signBid(loadSigningKey(keyPath), "myorg-pull-1", makeUnsignedBid());
  const manifestPath = path.join(dir, "offers.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ seq_epoch: 1, bids: [signed] }));

  const verified = await main([
    "verify-bid",
    "--manifest",
    manifestPath,
    "--pubkey",
    generated.publicKeyB64,
    "--ref-time-ms",
    "1700000000001",
  ]);
  assert.equal(verified.exitCode, 0, verified.stderr);

  const missingValue = await main(["verify-bid", "--pubkey", "--manifest", manifestPath]);
  assert.equal(missingValue.exitCode, 2);
});

test("priceOnce enforces zero pricing across all rate and fee fields for promo offers", async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { keyPath, publicKeyB64 } = writeTestKey(dir);
  const manifestPath = path.join(dir, "data", "offers.json");
  const promoTerms = {
    sponsor: "provider",
    promo_id: "myorg:daily-free",
    shared_quota_pool_id: "myorg:pool-a",
    total_requests_remaining: 100,
    per_buyer_daily_requests: 10,
    quota_reset_at_ms: 1700086400000,
  };
  const config = makeConfig(mock.baseUrl, keyPath, manifestPath, {
    offers: [
      makeOfferConfig({
        offer_id: "myorg:model-a-promo",
        supply_class: "promo",
        floors: { min_input: 15000, min_cache_read: 3000, min_output: 60000 },
        fixed_fee_nanos: 500,
        upstream_fee_bps_included: 250,
        promo: promoTerms,
      }),
    ],
  });
  const issuedAt = 1700000000000;
  const result = await priceOnce({
    config,
    signingKeyPath: keyPath,
    manifestPath,
    state: createPricingState(),
    now: () => issuedAt,
  });
  assert.equal(result.offer_count, 1);
  assert.deepEqual(result.offers[0].pricing, {
    input_micro_usd_per_mtok: 0,
    cache_read_micro_usd_per_mtok: 0,
    cache_write_short_micro_usd_per_mtok: 0,
    cache_write_long_micro_usd_per_mtok: 0,
    output_micro_usd_per_mtok: 0,
  });
  assert.equal(result.offers[0].notes.length, 1);
  assert.match(result.offers[0].notes[0], /promo offer pricing forced to 0/);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const offers = parseManifest(manifest);
  const verified = verifySignedBid(
    { kid: "myorg-pull-1", purpose: "bid", pubkey_b64: publicKeyB64 },
    offers[0],
    issuedAt,
  );
  assert.equal(verified.bid.supply_class, "promo");
  assert.deepEqual(verified.bid.promo, promoTerms);
  assert.deepEqual(verified.bid.pricing, {
    input_micro_usd_per_mtok: 0,
    cache_read_micro_usd_per_mtok: 0,
    cache_write_short_micro_usd_per_mtok: 0,
    cache_write_long_micro_usd_per_mtok: 0,
    output_micro_usd_per_mtok: 0,
    fixed_fee_nanos: 0,
    upstream_fee_bps_included: 0,
  });
});

const REFRESH_TOKEN = "test-refresh-token";

function readBids(manifestPath) {
  return parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
}

test("stopping mid-iteration drains the manifest without waiting for the exchange", { timeout: 5000 }, async (t) => {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { keyPath } = writeTestKey(dir);
  const manifestPath = path.join(dir, "offers.json");
  const config = makeConfig(mock.baseUrl, keyPath, manifestPath, {
    pricing_loop: { poll_interval_ms: 100, undercut_bps: 250, valid_for_ms: 300000, drain_wait_ms: 0 },
  });
  const stop = new AbortController();
  const hung = new Promise((resolve) => {
    mock.state.onHang = resolve;
  });
  const errors = [];
  const loop = runPricingLoop(
    { config, signingKeyPath: keyPath, manifestPath },
    {
      signal: stop.signal,
      onIteration: () => {
        mock.state.hang = true;
      },
      onError: (error) => errors.push(error),
    },
  );
  await hung;
  assert.equal(readBids(manifestPath).length, 1);

  stop.abort();
  await loop;
  await drain({ config, manifestPath, log: () => {} });
  assert.deepEqual(readBids(manifestPath), []);
  assert.deepEqual(errors, [], "a requested stop is not a pricing failure");
});

test("drain waits drain_wait_ms before returning", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifestPath = path.join(dir, "offers.json");
  const config = makeConfig("http://127.0.0.1:1", "key.pem", manifestPath, {
    pricing_loop: { poll_interval_ms: 100, undercut_bps: 250, valid_for_ms: 300000, drain_wait_ms: 200 },
  });
  const startedAt = performance.now();
  await drain({ config, manifestPath, log: () => {} });
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed >= 190, `returned after ${elapsed} ms`);
});

test("price refuses to start on an unset or malformed refresh token without printing it", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig("http://127.0.0.1:1", "key.pem", "offers.json", {
    exchange: { base_url: "http://127.0.0.1:1", refresh_token_env: "MALIBU_TEST_BAD_TOKEN" },
  });
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  t.after(() => delete process.env.MALIBU_TEST_BAD_TOKEN);
  for (const value of [undefined, "secret-a\nsecret-b"]) {
    if (value !== undefined) process.env.MALIBU_TEST_BAD_TOKEN = value;
    const result = await main(["price", "--config", configPath]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /MALIBU_TEST_BAD_TOKEN/);
    assert.ok(!result.stderr.includes("secret-"));
  }
});

// Windows terminates the child without delivering SIGTERM to its handler.
const signalTest = { skip: process.platform === "win32", timeout: 15000 };

async function startPriceProcess(t, drainWaitMs) {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { keyPath } = writeTestKey(dir);
  const manifestPath = path.join(dir, "offers.json");
  const config = makeConfig(mock.baseUrl, keyPath, manifestPath, {
    exchange: { base_url: mock.baseUrl, refresh_token_env: "MALIBU_TEST_REFRESH_TOKEN" },
    pricing_loop: {
      poll_interval_ms: 60000,
      undercut_bps: 250,
      valid_for_ms: 300000,
      drain_wait_ms: drainWaitMs,
    },
  });
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const child = spawn(
    process.execPath,
    [path.resolve(here, "../bin/provider-pull-starter.mjs"), "price", "--config", configPath],
    { env: { ...process.env, MALIBU_TEST_REFRESH_TOKEN: REFRESH_TOKEN } },
  );
  t.after(() => child.kill("SIGKILL"));
  const proc = { mock, manifestPath, child, output: "", exited: once(child, "close") };
  const waiters = [];
  const onData = (chunk) => {
    proc.output += chunk;
    for (const check of waiters) check();
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  proc.outputMatches = (pattern) =>
    new Promise((resolve) => {
      const check = () => pattern.test(proc.output) && resolve();
      waiters.push(check);
      check();
    });
  await proc.outputMatches(/Wrote /);
  assert.equal(readBids(manifestPath).length, 1);
  return proc;
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`${signal} publishes an empty manifest, then refreshes, then exits 0`, signalTest, async (t) => {
    const proc = await startPriceProcess(t, 50);
    const refreshes = [];
    proc.mock.state.onRefresh = (req) => {
      refreshes.push({
        method: req.method,
        authorization: req.headers.authorization,
        bids: readBids(proc.manifestPath),
      });
      return 200;
    };
    proc.child.kill(signal);
    assert.deepEqual(await proc.exited, [0, null]);
    assert.deepEqual(readBids(proc.manifestPath), []);
    assert.deepEqual(refreshes, [
      { method: "POST", authorization: `Bearer ${REFRESH_TOKEN}`, bids: [] },
    ]);
    assert.ok(!proc.output.includes(REFRESH_TOKEN));
  });
}

test("a rejected refresh does not block the drain", signalTest, async (t) => {
  const proc = await startPriceProcess(t, 50);
  proc.mock.state.onRefresh = () => 429;
  proc.child.kill("SIGTERM");
  assert.deepEqual(await proc.exited, [0, null]);
  assert.deepEqual(readBids(proc.manifestPath), []);
  assert.match(proc.output, /refresh failed \(HTTP 429\)/);
  assert.ok(!proc.output.includes(REFRESH_TOKEN));
});

test("a closed stdout does not cut the drain short", signalTest, async (t) => {
  const proc = await startPriceProcess(t, 300);
  proc.child.stdout.destroy();
  const signalledAt = performance.now();
  proc.child.kill("SIGTERM");
  assert.deepEqual(await proc.exited, [0, null]);
  assert.ok(performance.now() - signalledAt >= 290);
  assert.deepEqual(readBids(proc.manifestPath), []);
});

test("a second signal skips the drain wait", signalTest, async (t) => {
  const proc = await startPriceProcess(t, 60000);
  proc.child.kill("SIGTERM");
  await proc.outputMatches(/Drained /);
  proc.child.kill("SIGTERM");
  assert.deepEqual(await proc.exited, [1, null]);
  assert.deepEqual(readBids(proc.manifestPath), []);
});

/** Offer "night" and offer "plain", priced at an injected UTC time of day on 2026-01-15. */
async function startScheduledOffers(t, { offerHours, providerHours } = {}) {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { keyPath } = writeTestKey(dir);
  const manifestPath = path.join(dir, "offers.json");
  const night = makeOfferConfig({ offer_id: "myorg:night" });
  if (offerHours) night.active_hours_utc = offerHours;
  const config = makeConfig(mock.baseUrl, keyPath, manifestPath, {
    offers: [night, makeOfferConfig({ offer_id: "myorg:plain" })],
  });
  if (providerHours) config.provider.active_hours_utc = providerHours;
  validateConfig(config);
  const input = { config, signingKeyPath: keyPath, manifestPath, state: createPricingState() };
  let nowMs;
  const priceAt = async (time, overrides) => {
    nowMs = Date.parse(`2026-01-15T${time}Z`);
    const result = await priceOnce({ ...input, now: () => nowMs, ...overrides });
    assert.deepEqual(result.paused.map((offer) => offer.offer_id), ["myorg:night", "myorg:plain"].filter(
      (id) => !readBids(manifestPath).some((bid) => bid.offer_id === id),
    ));
    return { result, published: readBids(manifestPath).map((bid) => bid.offer_id.slice("myorg:".length)) };
  };
  return { config, mock, manifestPath, priceAt };
}

for (const { name, hours, open, closed } of [
  {
    name: "a daytime window",
    hours: ["09:30-17:00"],
    open: ["09:30:00.000", "16:59:59.999"],
    closed: ["09:29:59.999", "17:00:00.000", "00:00:00.000"],
  },
  {
    name: "a window across midnight",
    hours: ["22:00-06:00"],
    open: ["22:00:00.000", "23:59:59.999", "00:00:00.000", "05:59:59.999"],
    closed: ["21:59:59.999", "06:00:00.000", "12:00:00.000"],
  },
  {
    name: "several windows",
    hours: ["01:00-02:00", "20:00-24:00"],
    open: ["01:30:00.000", "20:00:00.000", "23:59:59.999"],
    closed: ["00:00:00.000", "02:00:00.000", "19:59:59.999"],
  },
]) {
  test(`active_hours_utc publishes an offer only inside ${name}`, async (t) => {
    const { priceAt } = await startScheduledOffers(t, { offerHours: hours });
    for (const time of open) assert.deepEqual((await priceAt(time)).published, ["night", "plain"], time);
    for (const time of closed) {
      const { result, published } = await priceAt(time);
      assert.deepEqual(published, ["plain"], time);
      assert.deepEqual(result.paused, [
        { offer_id: "myorg:night", reason: `outside active_hours_utc (${hours.join(", ")})` },
      ]);
    }
  });
}

test("an offer's active_hours_utc replaces the provider's", async (t) => {
  const { priceAt } = await startScheduledOffers(t, {
    providerHours: ["08:00-12:00"],
    offerHours: ["11:00-20:00"],
  });
  assert.deepEqual((await priceAt("09:00:00")).published, ["plain"]);
  assert.deepEqual((await priceAt("11:30:00")).published, ["night", "plain"]);
  assert.deepEqual((await priceAt("15:00:00")).published, ["night"]);
  assert.deepEqual((await priceAt("21:00:00")).published, []);
});

test("00:00-24:00 keeps one offer up all day under a provider schedule", async (t) => {
  const { priceAt } = await startScheduledOffers(t, {
    providerHours: ["08:00-12:00"],
    offerHours: ["00:00-24:00"],
  });
  for (const time of ["00:00:00", "13:00:00", "23:59:59"]) {
    assert.deepEqual((await priceAt(time)).published, ["night"]);
  }
});

test("a scheduled offer returns with a higher revision and an unchanged bid format", async (t) => {
  const { manifestPath, mock, priceAt } = await startScheduledOffers(t, { providerHours: ["22:00-06:00"] });
  await priceAt("05:59:00");
  const [before] = readBids(manifestPath);
  assert.ok(!("active_hours_utc" in before));
  mock.requests.length = 0;
  await priceAt("06:00:00");
  assert.deepEqual(readBids(manifestPath), []);
  assert.ok(mock.requests.every((request) => request.path !== "/v1/exchange/offers"));
  await priceAt("22:00:00");
  const [after] = readBids(manifestPath);
  assert.equal(after.seq_epoch, before.seq_epoch);
  assert.ok(after.revision > before.revision);
  assert.deepEqual(after.pricing, before.pricing);
});

/** A fetch that answers 500 for every URL containing `part`. */
const failingFetch = (part) => async (url, init) =>
  url.includes(part) ? new Response("{}", { status: 500 }) : fetch(url, init);

for (const { name, part } of [
  { name: "the exchange is down", part: "/v1/exchange/" },
  { name: "only another model's offers fail", part: "model=model-b" },
]) {
  test(`an offer is withdrawn at the end of its hours when ${name}`, async (t) => {
    const { config, manifestPath, priceAt } = await startScheduledOffers(t, { offerHours: ["22:00-06:00"] });
    config.offers[1].model_id = "model-b";
    await priceAt("05:59:00");
    const before = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    config.provider.seq_epoch = before.seq_epoch + 1;
    await assert.rejects(priceAt("06:00:00", { fetchImpl: failingFetch(part) }), /HTTP 500/);
    const kept = { seq_epoch: before.seq_epoch, bids: [before.bids[1]] };
    assert.equal(fs.readFileSync(manifestPath, "utf8"), `${JSON.stringify(kept, null, 2)}\n`);
  });
}

test("a failed iteration leaves the manifest alone when no published offer has closed", async (t) => {
  const { config, manifestPath, priceAt } = await startScheduledOffers(t, { offerHours: ["22:00-06:00"] });
  const down = { fetchImpl: failingFetch("/v1/exchange/") };
  await assert.rejects(priceAt("12:00:00", down));
  assert.deepEqual(readBids(manifestPath), [], "a missing manifest becomes an empty one");
  const unchangedAfterFailureAt = async (time) => {
    const before = fs.statSync(manifestPath, { bigint: true });
    await assert.rejects(priceAt(time, down));
    const after = fs.statSync(manifestPath, { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs], time);
  };
  await priceAt("05:58:00");
  await unchangedAfterFailureAt("05:59:00");
  await priceAt("06:00:00");
  await unchangedAfterFailureAt("06:01:00");
  delete config.offers[0].active_hours_utc;
  await priceAt("06:02:00");
  await unchangedAfterFailureAt("06:03:00");
});

test("a damaged manifest does not stop a scheduled offer from being repriced", async (t) => {
  const { manifestPath, priceAt } = await startScheduledOffers(t, { offerHours: ["22:00-06:00"] });
  for (const damaged of ["", "{", "null", "{}", '{"seq_epoch":1,"bids":[null]}']) {
    fs.writeFileSync(manifestPath, damaged);
    assert.deepEqual((await priceAt("12:00:00")).published, ["plain"], damaged);
  }
});

test("active_hours_utc is validated on the provider and on offers", () => {
  const configWith = (hours, level) => {
    const config = makeConfig("http://127.0.0.1:1", "key.pem", "offers.json");
    (level === "provider" ? config.provider : config.offers[0]).active_hours_utc = hours;
    return () => validateConfig(config);
  };
  for (const level of ["provider", "offers[0]"]) {
    for (const hours of [["00:00-24:00"], ["22:00-06:00"], ["23:59-00:00", "12:00-12:01"]]) {
      assert.doesNotThrow(configWith(hours, level));
    }
    for (const hours of [
      null,
      "09:00-17:00",
      [],
      [9],
      [["09:00-17:00"]],
      ["9:00-17:00"],
      ["09:00"],
      ["09:60-17:00"],
      ["24:00-06:00"],
      ["09:00-24:01"],
      ["09:00-17:00Z"],
      ["09:00-17:00\n"],
      ["09:00-09:00"],
      ["09:00-17:00", "bad"],
    ]) {
      assert.throws(configWith(hours, level), (error) => error.message.includes(`${level}.active_hours_utc`));
    }
  }
});

/** Two offers under a provider cap. `at(time, sold)` prices with the all-time totals `sold`; null leaves the row out. */
async function startCappedOffers(t, caps) {
  const { config, mock, manifestPath } = await startScheduledOffers(t);
  Object.assign(config.provider, caps);
  validateConfig(config);
  const at = async (time, sold, { generatedAt = time, ...overrides } = {}) => {
    const row = sold && { requests: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0, ...sold };
    mock.state.stats = {
      generated_at_ms: Date.parse(generatedAt),
      by_provider: [
        { provider_slug: "other", requests: 9e6, input_tokens: 9e9, cached_tokens: 9e9, output_tokens: 9e9 },
        ...(row ? [{ provider_slug: "myorg", ...row }] : []),
      ],
    };
    // A fresh state each time: the count must survive a restart.
    const input = { config, signingKeyPath: config.provider.signing_key_path, manifestPath, state: createPricingState() };
    const result = await priceOnce({ ...input, now: () => Date.parse(time), ...overrides });
    return { paused: result.paused, published: readBids(manifestPath).length };
  };
  return { at, config, manifestPath, mock, usagePath: `${manifestPath}.daily-usage.json` };
}

test("max_daily_requests withdraws every offer at the cap and resumes on the next UTC day", async (t) => {
  const { at, manifestPath } = await startCappedOffers(t, { max_daily_requests: 10 });
  assert.equal((await at("2026-01-15T08:00:00Z", { requests: 500 })).published, 2, "earlier sales do not count");
  assert.equal((await at("2026-01-15T09:00:00Z", { requests: 509 })).published, 2);
  const [before] = readBids(manifestPath);
  const reason = "max_daily_requests reached (12 of 10), resumes after 00:00 UTC";
  assert.deepEqual(await at("2026-01-15T10:00:00Z", { requests: 512 }), {
    published: 0,
    paused: [{ offer_id: "myorg:night", reason }, { offer_id: "myorg:plain", reason }],
  });
  assert.equal((await at("2026-01-15T23:59:59Z", { requests: 512 })).published, 0);
  assert.equal((await at("2026-01-16T00:00:00Z", { requests: 512 })).published, 2);
  const [after] = readBids(manifestPath);
  assert.ok(after.revision > before.revision);
  assert.ok(!Object.keys(after).some((key) => key.startsWith("max_daily")));
  assert.equal((await at("2026-01-16T01:00:00Z", { requests: 522 })).published, 0, "the new day has its own count");
});

test("max_daily_tokens counts input, cached and output tokens", async (t) => {
  const { at } = await startCappedOffers(t, { max_daily_requests: 1000, max_daily_tokens: 100 });
  await at("2026-01-15T08:00:00Z", { input_tokens: 5, cached_tokens: 5, output_tokens: 5 });
  assert.equal((await at("2026-01-15T09:00:00Z", { input_tokens: 25, cached_tokens: 75, output_tokens: 14 })).published, 2);
  const { paused, published } = await at("2026-01-15T10:00:00Z", { input_tokens: 25, cached_tokens: 75, output_tokens: 15 });
  assert.equal(published, 0);
  assert.match(paused[0].reason, /^max_daily_tokens reached \(100 of 100\)/);
});

test("a stats response cached before midnight does not reset the cap", async (t) => {
  const { at } = await startCappedOffers(t, { max_daily_requests: 10 });
  await at("2026-01-15T08:00:00Z", { requests: 0 });
  assert.equal((await at("2026-01-15T23:59:50Z", { requests: 10 })).published, 0);
  const cached = { generatedAt: "2026-01-15T23:59:50Z" };
  assert.equal((await at("2026-01-16T00:00:10Z", { requests: 10 }, cached)).published, 0);
  assert.equal((await at("2026-01-16T00:00:40Z", { requests: 11 })).published, 2);
  assert.equal((await at("2026-01-16T00:01:10Z", { requests: 10 }, cached)).published, 2, "an older response is ignored");
  assert.equal((await at("2026-01-16T02:00:00Z", { requests: 21 })).published, 0);
});

test("a provider row that is missing for a while changes no count", async (t) => {
  const { at } = await startCappedOffers(t, { max_daily_requests: 10 });
  assert.equal((await at("2026-01-15T08:00:00Z", null)).published, 2);
  assert.equal((await at("2026-01-15T08:30:00Z", { requests: 5000 })).published, 2, "the first row is the starting point");
  assert.equal((await at("2026-01-15T09:00:00Z", { requests: 5010 })).published, 0);
  assert.equal((await at("2026-01-15T10:00:00Z", null)).published, 0);
  assert.equal((await at("2026-01-16T00:00:00Z", null)).published, 2);
  assert.equal((await at("2026-01-16T01:00:00Z", { requests: 5019 })).published, 2, "yesterday's total is the baseline");
});

test("sales still count after the all-time total falls", async (t) => {
  const { at } = await startCappedOffers(t, { max_daily_requests: 10 });
  await at("2026-01-15T08:00:00Z", { requests: 5000 });
  await at("2026-01-15T09:00:00Z", { requests: 5004 });
  assert.equal((await at("2026-01-15T10:00:00Z", { requests: 3000 })).published, 2);
  assert.match((await at("2026-01-15T11:00:00Z", { requests: 3006 })).paused[0].reason, /\(10 of 10\)/);
});

test("a stats time far in the future is refused and does not block the next reset", async (t) => {
  const { at } = await startCappedOffers(t, { max_daily_requests: 10 });
  await at("2026-01-15T08:00:00Z", { requests: 0 });
  const future = { generatedAt: "2027-01-15T08:00:00Z" };
  await assert.rejects(at("2026-01-15T08:30:00Z", { requests: 0 }, future), /unexpected \/v1\/exchange\/stats response/);
  assert.equal((await at("2026-01-15T09:00:00Z", { requests: 10 })).published, 0);
  assert.equal((await at("2026-01-16T09:00:00Z", { requests: 10 })).published, 2);
});

test("at the cap, bids of offers that left the config are withdrawn too", async (t) => {
  const { at, config, manifestPath } = await startCappedOffers(t, { max_daily_requests: 10 });
  await at("2026-01-15T08:00:00Z", { requests: 0 });
  config.offers.pop();
  const noDemand = { fetchImpl: failingFetch("standing-demand") };
  await assert.rejects(at("2026-01-15T09:00:00Z", { requests: 10 }, noDemand), /HTTP 500/);
  assert.deepEqual(readBids(manifestPath), []);
});

test("a reached cap is published when other exchange requests fail, and failing stats change nothing", async (t) => {
  const { at, manifestPath } = await startCappedOffers(t, { max_daily_requests: 10 });
  await at("2026-01-15T08:00:00Z", { requests: 0 });
  const before = fs.readFileSync(manifestPath, "utf8");
  const noStats = { fetchImpl: failingFetch("/v1/exchange/stats") };
  await assert.rejects(at("2026-01-15T09:00:00Z", { requests: 10 }, noStats), /stats failed with HTTP 500/);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), before);
  const noDemand = { fetchImpl: failingFetch("standing-demand") };
  await assert.rejects(at("2026-01-15T10:00:00Z", { requests: 10 }, noDemand), /HTTP 500/);
  assert.deepEqual(readBids(manifestPath), []);
  await assert.rejects(at("2026-01-16T00:00:00Z", { requests: 10 }, noStats), /HTTP 500/);
  assert.deepEqual(readBids(manifestPath), [], "offers stay withdrawn until the new day's total is known");
});

test("an offer stays closed outside its hours after the cap resets", async (t) => {
  const { at, config } = await startCappedOffers(t, { max_daily_requests: 10 });
  config.offers[0].active_hours_utc = ["08:00-12:00"];
  await at("2026-01-15T08:00:00Z", { requests: 0 });
  const capped = await at("2026-01-15T13:00:00Z", { requests: 10 });
  assert.deepEqual(capped.paused.map((offer) => offer.reason.split(" ")[0]), ["outside", "max_daily_requests"]);
  assert.equal((await at("2026-01-16T00:00:00Z", { requests: 10 })).published, 1);
});

test("a damaged daily count stops pricing, and another provider starts its own", async (t) => {
  const { at, config, manifestPath, usagePath } = await startCappedOffers(t, { max_daily_requests: 10 });
  await at("2026-01-15T08:00:00Z", { requests: 0 });
  const before = fs.readFileSync(manifestPath, "utf8");
  const saved = JSON.parse(fs.readFileSync(usagePath, "utf8"));
  for (const damaged of ["", "{", "null", "{}", JSON.stringify({ ...saved, used: { requests: 0 } })]) {
    fs.writeFileSync(usagePath, damaged);
    await assert.rejects(at("2026-01-15T09:00:00Z", { requests: 1 }), /daily-usage\.json is damaged; delete it/);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), before);
  }
  fs.writeFileSync(usagePath, JSON.stringify({ ...saved, source: `${config.exchange.base_url} another` }));
  config.exchange.base_url += "/";
  assert.equal((await at("2026-01-15T10:00:00Z", { requests: 700 })).published, 2);
  config.exchange.base_url = config.exchange.base_url.slice(0, -1);
  assert.equal((await at("2026-01-15T11:00:00Z", { requests: 710 })).published, 0, "a trailing slash is the same exchange");
});

test("unexpected stats fail the iteration", async (t) => {
  const { at } = await startCappedOffers(t, { max_daily_tokens: 10 });
  for (const sold of [{ requests: "1" }, { output_tokens: -1 }, { cached_tokens: null, input_tokens: 0.5 }]) {
    await assert.rejects(at("2026-01-15T08:00:00Z", sold), /unexpected \/v1\/exchange\/stats response/);
  }
});

test("daily caps are validated, and without one no stats are requested", async (t) => {
  const { at, config, mock, usagePath } = await startCappedOffers(t, {});
  await at("2026-01-15T08:00:00Z", { requests: 1 });
  assert.ok(mock.requests.every((request) => request.path !== "/v1/exchange/stats"));
  assert.ok(!fs.existsSync(usagePath));
  for (const key of ["max_daily_requests", "max_daily_tokens"]) {
    for (const value of [0, -1, 1.5, "10", null]) {
      const provider = { ...config.provider, [key]: value };
      assert.throws(() => validateConfig({ ...config, provider }), new RegExp(`provider\\.${key} must be an integer`));
    }
    const offers = [{ ...config.offers[0], [key]: 10 }];
    assert.throws(() => validateConfig({ ...config, offers }), /not a recognised setting/);
  }
});

test("price --once prints why an offer is out of the manifest", async (t) => {
  const { config } = await startScheduledOffers(t);
  // A one-minute window half a day away, so that the real clock is always outside it.
  const start = new Date(Date.now() + 12 * 3600 * 1000);
  const hhmm = (date) => date.toISOString().slice(11, 16);
  const hours = `${hhmm(start)}-${hhmm(new Date(start.getTime() + 60000))}`;
  config.offers[0].active_hours_utc = [hours];
  const configPath = path.join(path.dirname(config.provider.manifest_path), "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const result = await main(["price", "--once", "--config", configPath]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.stdout.includes(`- myorg:night paused: outside active_hours_utc (${hours})\n`));
  assert.match(result.stdout, /^- myorg:plain revision=/m);
});

test("deploy templates run as non-root, set the engine flags and keep the signing key from serve", () => {
  const read = (name) => fs.readFileSync(path.resolve(here, "../deploy", name), "utf8").replaceAll("\r\n", "\n");
  assert.match(read("Dockerfile"), /^USER node$/m);
  const flags = {
    vllm: ["--enable-prefix-caching", "--enable-prompt-tokens-details", "--enable-auto-tool-choice", "--tool-call-parser"],
    sglang: ["--enable-cache-report", "--tool-call-parser"],
    openai: [],
  };
  for (const [engine, required] of Object.entries(flags)) {
    const compose = read(`docker-compose.${engine}.yml`);
    for (const flag of required) assert.match(compose, new RegExp(`^ +- ${flag}\\b`, "m"), `${engine}: ${flag}`);
    const mounts = (service) =>
      [...compose.match(new RegExp(`^  ${service}:\n(?:    .*\n)+`, "m"))[0].matchAll(/^ +- (\S+:\/app\/\S+)$/gm)].map(
        (mount) => mount[1],
      );
    const secret = (name) => `../.secrets/${name}:/app/.secrets/${name}:ro`;
    const config = "../config.json:/app/config.json:ro";
    assert.deepEqual(mounts("serve"), [config, secret("tls-cert.pem"), secret("tls-key.pem"), "manifest:/app/data:ro"]);
    assert.deepEqual(mounts("price"), [config, secret("provider-signing-key.pem"), "manifest:/app/data"]);
    assert.equal(compose.match(/\.secrets/g).length, 6, "no other service or shared block may mount .secrets");
  }
});

test("verify-vectors CLI verifies the golden vectors", async () => {
  const result = await main(["verify-vectors"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /OK bid_spot offer=acme-gpu:example-model-v1-spot/);
  assert.match(result.stdout, /Verified 3 vector bid\(s\)/);
});

test("config.example.json uses placeholder values only and validates", () => {
  const raw = fs.readFileSync(path.resolve(here, "../config.example.json"), "utf8");
  assert.ok(!raw.includes("-----BEGIN"), "template must not contain private keys");
  assert.ok(!raw.includes("exchange.malibu.tech"), "template must not contain real endpoints");
  const config = JSON.parse(raw);
  assert.equal(new URL(config.exchange.base_url).hostname.endsWith(".invalid"), true);
  assert.match(config.provider.provider_id, /^<.*>$/);
  assert.match(config.provider.kid, /^<.*>$/);
  assert.match(config.provider.signing_key_path, /^\.\//);
  assert.match(config.offers[0].offer_id, /^<.*>$/);
  assert.equal(config.server.allow_insecure_http, false);
  assert.ok(config.server.tls.cert_path && config.server.tls.key_path);
  assert.doesNotThrow(() => validateConfig(config));
});

test("help, version and usage errors", async () => {
  const help = await main(["--help"]);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /provider-pull-starter/);
  assert.match(help.stdout, /generate-key/);
  const version = await main(["--version"]);
  assert.equal(version.exitCode, 0);
  assert.equal(version.stdout.trim(), "0.1.0");
  const unknown = await main(["nope"]);
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.stderr, /unknown command/);
  const missing = await main(["generate-key"]);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.stderr, /--out is required/);
});
