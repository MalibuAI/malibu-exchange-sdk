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

async function startMockBackend(t) {
  const backend = { status: 200, model: makeOfferConfig().served_model, metrics: "", delayMs: 0, stall: null, paths: [], onRequest: () => {} };
  const server = http.createServer((req, res) => {
    backend.paths.push(req.url);
    backend.onRequest();
    if (backend.status === "refused") {
      req.socket.destroy();
      return;
    }
    if (backend.stall) {
      if (backend.stall === "body") res.write("vllm:");
      return;
    }
    res.statusCode = req.url === "/login" ? 200 : backend.status;
    if (res.statusCode === 302) res.setHeader("Location", "/login");
    const metrics = req.url === "/v1/models" ? JSON.stringify({ data: [{ id: backend.model }] }) : backend.metrics;
    setTimeout(() => res.end(metrics), backend.delayMs);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  backend.url = `http://127.0.0.1:${server.address().port}`;
  return backend;
}

/** Offer "gated" watches the mock backend; offer "plain" has no backend section. */
async function startGatedOffers(t, backendConfig = { engine: "vllm", pause_above_waiting_requests: 10 }) {
  const mock = await startMockExchange();
  t.after(() => mock.close());
  const backend = await startMockBackend(t);
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { keyPath, publicKeyB64 } = writeTestKey(dir);
  const manifestPath = path.join(dir, "offers.json");
  const config = makeConfig(mock.baseUrl, keyPath, manifestPath, {
    offers: [
      makeOfferConfig({ offer_id: "myorg:gated", backend: { base_url: backend.url, ...backendConfig } }),
      makeOfferConfig({ offer_id: "myorg:plain" }),
    ],
  });
  const input = {
    config,
    signingKeyPath: keyPath,
    manifestPath,
    state: createPricingState(),
    backendTimeoutMs: 200,
  };
  const published = () => readBids(manifestPath).map((bid) => bid.offer_id);
  /** Streams offered by "gated" after one iteration, or null while it is paused. */
  const streamsAfter = async (metrics) => {
    backend.metrics = metrics;
    await priceOnce(input);
    const gated = readBids(manifestPath).find((bid) => bid.offer_id === "myorg:gated");
    return gated ? gated.capacity.max_concurrent_streams : null;
  };
  return { backend, config, input, manifestPath, publicKeyB64, published, streamsAfter };
}

const waitingMetrics = (count) => `vllm:num_requests_waiting{engine="0",model_name="m"} ${count}.0\n`;

// Each limit is 10 waiting requests or 50% KV cache, so `load` 1 is exactly at the limit.
const loadCases = [
  {
    name: "vLLM waiting requests, busiest engine",
    backend: { engine: "vllm", pause_above_waiting_requests: 10 },
    metrics: (load) => `# HELP vllm:num_requests_waiting Number of requests waiting to be processed.
# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_running{engine="0",model_name="m"} 99.0
vllm:num_requests_waiting{engine="0",model_name="m"} 1.0
vllm:num_requests_waiting{engine="1",model_name="m"} ${load * 10}
vllm:num_requests_waiting_by_reason{engine="0",model_name="m",reason="capacity"} 99.0
`,
  },
  {
    name: "vLLM KV cache",
    backend: { engine: "vllm", pause_above_kv_cache_pct: 50 },
    metrics: (load) => `vllm:kv_cache_usage_perc{engine="0",model_name="odd} 99.0"} ${load * 0.5}\n`,
  },
  {
    name: "vLLM KV cache in 0.9.2 to 0.10.2, with a stale API server process",
    backend: { engine: "vllm", pause_above_kv_cache_pct: 50 },
    metrics: (load) => `vllm:gpu_cache_usage_perc{engine="0",model_name="m"} ${load * 0.5}
vllm:kv_cache_usage_perc{engine="0",model_name="m",pid="11"} 0.0
vllm:kv_cache_usage_perc{engine="0",model_name="m",pid="12"} 0.99
`,
  },
  {
    name: "SGLang queue with priority scheduling",
    backend: { engine: "sglang", pause_above_waiting_requests: 10 },
    metrics: (load) => `sglang:num_running_reqs{engine_type="unified",priority=""} 99.0
sglang:num_queue_reqs{engine_type="unified",priority=""} ${load * 10}
sglang:num_queue_reqs{engine_type="unified",priority="1"} ${load * 5}
sglang:num_queue_reqs{engine_type="unified",priority="2"} ${load * 5}
`,
  },
  {
    name: "SGLang KV cache",
    backend: { engine: "sglang", pause_above_kv_cache_pct: 50 },
    metrics: (load) => `sglang:token_usage{engine_type="unified"} ${load * 0.5}\n`,
  },
  {
    name: "the worse of two thresholds",
    backend: { engine: "vllm", pause_above_waiting_requests: 10, pause_above_kv_cache_pct: 50 },
    metrics: (load) => `vllm:num_requests_waiting 1.0\nvllm:kv_cache_usage_perc ${load * 0.5}\n`,
  },
];
for (const { name, backend: backendConfig, metrics } of loadCases) {
  test(`load scales an offer down, pauses it and resumes it: ${name}`, async (t) => {
    const { published, streamsAfter } = await startGatedOffers(t, backendConfig);
    const seen = [];
    for (const load of [0, 0.8, 0.9, 1, 1.1, 1, 0.9, 0.8, 0.9]) {
      seen.push(await streamsAfter(metrics(load)));
      assert.ok(published().includes("myorg:plain"));
    }
    // 32 streams are configured. The offer is paused from 1.1 until load is back at 0.8.
    assert.equal(seen[2] >= 15 && seen[2] <= 16, true, `half capacity at load 0.9, got ${seen[2]}`);
    assert.deepEqual(seen.toSpliced(2, 1).toSpliced(-1, 1), [32, 32, 1, null, null, null, 32]);
    assert.equal(seen.at(-1), seen[2]);
  });
}

test("load that hovers around the limit does not flap the offer", async (t) => {
  const { streamsAfter } = await startGatedOffers(t);
  const seen = [];
  for (const waiting of [11, 9, 11, 9, 11, 9, 8]) seen.push(await streamsAfter(waitingMetrics(waiting)));
  assert.deepEqual(seen, [null, null, null, null, null, null, 32]);
});

test("a limit of 0 pauses while anything waits", async (t) => {
  const { streamsAfter } = await startGatedOffers(t, { engine: "vllm", pause_above_waiting_requests: 0 });
  assert.equal(await streamsAfter(waitingMetrics(0)), 32);
  assert.equal(await streamsAfter(waitingMetrics(1)), null);
  assert.equal(await streamsAfter(waitingMetrics(0)), 32);
});

test("a scaled bid verifies and only max_concurrent_streams changes", async (t) => {
  const { config, input, manifestPath, publicKeyB64, streamsAfter } = await startGatedOffers(t);
  const configured = structuredClone(config);
  await streamsAfter(waitingMetrics(0));
  const [before] = readBids(manifestPath);
  assert.equal(await streamsAfter(waitingMetrics(9)), 16);
  const [scaled] = readBids(manifestPath);
  verifySignedBid({ kid: config.provider.kid, purpose: "bid", pubkey_b64: publicKeyB64 }, scaled, Date.now());
  assert.ok(!("backend" in scaled), "backend settings must stay out of the signed bid");
  assert.deepEqual(scaled.capacity, { max_concurrent_streams: 16, max_tps: 3840 });
  assert.deepEqual(scaled.pricing, before.pricing);
  assert.ok(scaled.revision > before.revision);
  assert.equal(scaled.seq_epoch, before.seq_epoch);
  assert.deepEqual(config, configured);
  const { offers } = await priceOnce(input);
  assert.match(offers[0].notes.at(-1), /lowered from 32 to 16: 9 requests waiting \(limit 10\)/);
});

test("scaled offers keep the floor and promo rules, and a revision that rises across a pause", async (t) => {
  const { config, manifestPath, streamsAfter } = await startGatedOffers(t);
  config.offers[1] = makeOfferConfig({
    offer_id: "myorg:promo",
    supply_class: "promo",
    capacity: { max_concurrent_streams: 0, max_tps: 0 },
    backend: config.offers[0].backend,
  });
  config.offers[0].floors = { min_input: 60000, min_cache_read: 60000, min_output: 60000 };
  assert.equal(await streamsAfter(waitingMetrics(9)), 16);
  const [spot, promo] = readBids(manifestPath);
  assert.equal(spot.pricing.input_micro_usd_per_mtok, 60000);
  assert.equal(spot.pricing.output_micro_usd_per_mtok, 60000);
  assert.ok(Object.values(promo.pricing).every((value) => value === 0));
  assert.equal(promo.capacity.max_concurrent_streams, 0, "scaling must not raise a configured 0");
  assert.equal(await streamsAfter(waitingMetrics(11)), null);
  assert.equal(await streamsAfter(waitingMetrics(0)), 32);
  assert.ok(readBids(manifestPath)[0].revision > spot.revision);
});

test("metrics that cannot be read pause the offer and say why", async (t) => {
  const { backend, input, published } = await startGatedOffers(t, {
    engine: "sglang",
    pause_above_waiting_requests: 10,
  });
  for (const [status, metrics, reason] of [
    ["refused", "", /GET \/metrics failed/],
    [302, "", /GET \/metrics returned HTTP 302/],
    [404, "", /HTTP 404.*engine.*--enable-metrics/],
    [200, "", /num_queue_reqs.*engine.*--enable-metrics/],
    [200, waitingMetrics(0), /num_queue_reqs/],
    [200, "sglang:num_queue_reqs NaN\n", /num_queue_reqs/],
  ]) {
    Object.assign(backend, { status, metrics });
    const { paused } = await priceOnce(input);
    assert.deepEqual(published(), ["myorg:plain"]);
    assert.equal(paused.length, 1);
    assert.equal(paused[0].offer_id, "myorg:gated");
    assert.match(paused[0].reason, reason);
  }
});

test("one failed read neither holds back a published offer nor releases a paused one", async (t) => {
  const { backend, streamsAfter } = await startGatedOffers(t);
  const failOnce = async () => {
    backend.status = 503;
    assert.equal(await streamsAfter(""), null);
    backend.status = 200;
  };
  assert.equal(await streamsAfter(waitingMetrics(9)), 16);
  await failOnce();
  assert.equal(await streamsAfter(waitingMetrics(9)), 16);
  assert.equal(await streamsAfter(waitingMetrics(11)), null);
  await failOnce();
  assert.equal(await streamsAfter(waitingMetrics(9)), null);
});

test("a slow read from a failed iteration cannot undo a later pause", async (t) => {
  const { backend, input, streamsAfter } = await startGatedOffers(t);
  Object.assign(backend, { metrics: waitingMetrics(0), delayMs: 100 });
  const reading = new Promise((resolve) => {
    backend.onRequest = resolve;
  });
  const fetchImpl = async () => {
    await reading;
    throw new Error("exchange down");
  };
  await assert.rejects(priceOnce({ ...input, fetchImpl }), /exchange down/);
  backend.delayMs = 0;
  assert.equal(await streamsAfter(waitingMetrics(20)), null);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await streamsAfter(waitingMetrics(9)), null);
});

test("metrics_path is joined to the server root and read once for all its offers", async (t) => {
  const { backend, config, input } = await startGatedOffers(t);
  backend.metrics = waitingMetrics(9);
  config.offers[0].backend.metrics_path = "/proxy/metrics";
  config.offers[0].backend.base_url += "/";
  config.offers[1].backend = {
    ...config.offers[0].backend,
    base_url: backend.url,
    pause_above_waiting_requests: 5,
  };
  const { offers, paused } = await priceOnce(input);
  assert.deepEqual(backend.paths, ["/proxy/metrics"]);
  assert.deepEqual(offers.map((offer) => offer.offer_id), ["myorg:gated"]);
  assert.deepEqual(paused, [{ offer_id: "myorg:plain", reason: "9 requests waiting (limit 5)" }]);
});

for (const stall of ["headers", "body"]) {
  test(`metrics that stall on the ${stall} pause only their own offer`, { timeout: 5000 }, async (t) => {
    const { backend, input, published } = await startGatedOffers(t);
    backend.stall = stall;
    const startedAt = performance.now();
    const { paused } = await priceOnce(input);
    assert.ok(performance.now() - startedAt < 2000);
    assert.deepEqual(published(), ["myorg:plain"]);
    assert.equal(paused.length, 1);
  });
}

test("stopping during a stalled metrics read ends the loop at once", { timeout: 5000 }, async (t) => {
  const { backend, config, input, manifestPath } = await startGatedOffers(t);
  config.offers.pop();
  backend.stall = "headers";
  const reading = new Promise((resolve) => {
    backend.onRequest = resolve;
  });
  const stop = new AbortController();
  const errors = [];
  const loop = runPricingLoop(
    { ...input, backendTimeoutMs: 60000 },
    { signal: stop.signal, onError: (error) => errors.push(error) },
  );
  await reading;
  // Let the exchange request finish, so that only the metrics read is left to stop.
  await new Promise((resolve) => setTimeout(resolve, 100));
  stop.abort();
  await loop;
  assert.deepEqual(errors, []);
  assert.ok(!fs.existsSync(manifestPath), "a stopped read must not publish");
});

test("price --once prints scaled and paused offers", async (t) => {
  const { backend, config } = await startGatedOffers(t);
  config.offers[1].backend = { ...config.offers[0].backend, pause_above_waiting_requests: 5 };
  backend.metrics = waitingMetrics(9);
  const configPath = path.join(path.dirname(config.provider.manifest_path), "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const child = spawn(process.execPath, [
    path.resolve(here, "../bin/provider-pull-starter.mjs"),
    "price",
    "--once",
    "--config",
    configPath,
  ]);
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  assert.deepEqual(await once(child, "close"), [0, null]);
  assert.match(stdout, /^- myorg:gated revision=.*\n(  note: .*\n)*  note: max_concurrent_streams lowered from 32 to 16/m);
  assert.match(stdout, /^- myorg:plain paused: 9 requests waiting \(limit 5\)/m);
});

test("load limits are validated", () => {
  const configWith = (backend) =>
    makeConfig("http://127.0.0.1:1", "key.pem", "offers.json", { offers: [makeOfferConfig({ backend })] });
  const readme = fs.readFileSync(path.resolve(here, "../README.md"), "utf8");
  const example = readme.match(/```json\s+(\{\s+"backend"[^`]+"pause_above[^`]+)```/)[1];
  assert.doesNotThrow(() => configWith(JSON.parse(example).backend));
  const valid = { engine: "sglang", base_url: "http://127.0.0.1:8000", pause_above_waiting_requests: 0 };
  assert.doesNotThrow(() => configWith(valid));
  for (const [override, message] of [
    [{ metrics_path: "metrics" }, /backend\.metrics_path/],
    [{ metrics_path: "/metrics?token=hunter2" }, /backend\.metrics_path/],
    [{ engine: "openai" }, /backend can set pause_above_.* only for vllm and sglang/],
    [{ pause_above_waiting_requests: -1 }, /backend\.pause_above_waiting_requests/],
    [{ pause_above_kv_cache_pct: 0 }, /backend\.pause_above_kv_cache_pct/],
    [{ pause_above_kv_cache_pct: 100 }, /backend\.pause_above_kv_cache_pct/],
    [{ pause_above_waiting: 5 }, /backend\.pause_above_waiting is not a recognised setting/],
  ]) {
    assert.throws(
      () => configWith({ ...valid, ...override }),
      (error) => message.test(error.message) && !error.message.includes("hunter2"),
    );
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
