import assert from "node:assert/strict";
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
import { computeQuote, createPricingState, priceOnce, undercutPrice } from "../src/pricing.mjs";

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
