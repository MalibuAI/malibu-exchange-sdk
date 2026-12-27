import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ADJUSTMENT_SCHEMA,
  BUYER_SCHEMA,
  CORE_SCHEMA,
  KeyRing,
  MalibuError,
  PROVIDER_SCHEMA,
  canonicalizeJCS,
  decodeStrict,
  encodeUnpadded,
  parseCanonicalObject,
  sha256Hex,
  verifyAdjustment,
  verifyAdjustments,
  verifyDetachedEnvelope,
  verifyReceiptBundle,
  verifySignedBid,
} from "../dist/index.js";
import {
  makeDetachedEnvelope,
  makeKeyPair,
  makeSignedBid,
  signRaw,
} from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const bundle = JSON.parse(fs.readFileSync(path.join(repoRoot, "vectors", "receipt-v1.json"), "utf8"));
const fixtureExchangeRing = KeyRing.fromRaw(
  bundle.keys.exchange_kid,
  bundle.keys.exchange_pub_b64,
  "receipt",
);

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof MalibuError, `expected MalibuError, got ${error}`);
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

function rawPayload(envelope) {
  return decodeStrict(envelope.raw_jcs_b64);
}

function parsedPayload(envelope) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawPayload(envelope)));
}

const sampleReceipt = bundle.receipts.find((rc) => rc.name === "vector1_settled");
const sampleAdjustment = bundle.adjustments[0];

test("base64url strict decoding rejects padding, bad alphabet, bad length and trailing bits", () => {
  assert.deepEqual(Array.from(decodeStrict("AA")), [0]);
  assert.deepEqual(Array.from(decodeStrict("AAA")), [0, 0]);
  assert.deepEqual(Array.from(decodeStrict("-_8")), [0xfb, 0xff]);
  assert.equal(encodeUnpadded(new Uint8Array([0xfb, 0xff])), "-_8");
  assert.equal(encodeUnpadded(new Uint8Array([0])), "AA");

  for (const bad of ["AA==", "AAA=", "A+AA", "A/AA", "AA A", "AA\n", "AAAAA", "AB", "AAB"]) {
    expectCode(() => decodeStrict(bad), "base64url");
  }
});

test("canonical JCS sorts by UTF-16 code unit order and enforces safe integers", () => {
  const value = {
    z: [null, 0, 9007199254740991, "ok/é"],
    a: "line\n\"quoted\"\\\u0001\b\f\r\t",
    é: true,
    b: 1,
  };
  assert.equal(
    canonicalizeJCS(value),
    '{"a":"line\\n\\"quoted\\"\\\\\\u0001\\b\\f\\r\\t","b":1,"z":[null,0,9007199254740991,"ok/é"],"é":true}',
  );
  // U+1F600 is a surrogate pair (0xD83D 0xDE00), which sorts before U+E000 in UTF-16 order.
  assert.equal(canonicalizeJCS({ "\u{1f600}": 2, "\u{e000}": 1 }), '{"😀":2,"\ue000":1}');

  for (const unsafe of [-1, 1.5, 9007199254740992, Number.POSITIVE_INFINITY]) {
    expectCode(() => canonicalizeJCS({ a: unsafe }), "unsafe_number");
  }
  expectCode(() => canonicalizeJCS({ a: "\ud800" }), "json");
});

test("parseCanonicalObject rejects non-canonical bytes, exchange_sig and non-object roots", () => {
  const encode = (text) => new TextEncoder().encode(text);
  assert.deepEqual(parseCanonicalObject(encode('{"a":1,"b":"x"}')), { a: 1, b: "x" });

  expectCode(() => parseCanonicalObject(encode('{"a": 1}')), "non_canonical_jcs");
  expectCode(() => parseCanonicalObject(encode('{"b":1,"a":2}')), "non_canonical_jcs");
  expectCode(() => parseCanonicalObject(encode('{"a":1,"a":1}')), "non_canonical_jcs");
  expectCode(() => parseCanonicalObject(encode('{"a":1.0}')), "non_canonical_jcs");
  expectCode(() => parseCanonicalObject(encode('{"exchange_sig":"x"}')), "forbidden_exchange_sig");
  expectCode(() => parseCanonicalObject(encode("[1,2]")), "not_object");
  expectCode(() => parseCanonicalObject(encode('{"a":"\\ud800"}')), "json");
  expectCode(() => parseCanonicalObject(new Uint8Array([0xff, 0xfe])), "utf8");
});

test("tampered signatures, bad base64url, schema mismatch and unknown keys are rejected", () => {
  const env = sampleReceipt.core_env;

  // Tamper one byte of the signature and re-encode canonically.
  const sigBytes = decodeStrict(env.sig_b64);
  sigBytes[0] ^= 0x01;
  const tampered = { ...env, sig_b64: encodeUnpadded(sigBytes) };
  expectCode(() => verifyDetachedEnvelope(fixtureExchangeRing, tampered, CORE_SCHEMA, 0), "bad_signature");

  // Padding, illegal character and invalid length in the signature encoding.
  expectCode(
    () => verifyDetachedEnvelope(fixtureExchangeRing, { ...env, sig_b64: `${env.sig_b64}=` }, CORE_SCHEMA, 0),
    "base64url",
  );
  expectCode(
    () => verifyDetachedEnvelope(fixtureExchangeRing, { ...env, sig_b64: `${env.sig_b64}+` }, CORE_SCHEMA, 0),
    "base64url",
  );
  expectCode(
    () => verifyDetachedEnvelope(fixtureExchangeRing, { ...env, sig_b64: env.sig_b64.slice(0, 5) }, CORE_SCHEMA, 0),
    "base64url",
  );

  // Non-canonical trailing bits: same first 4 bits of the final sextet, non-zero low bits.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const lastChar = env.sig_b64.at(-1);
  const lastIndex = alphabet.indexOf(lastChar);
  const tweakedIndex = (lastIndex & 0b111100) | ((lastIndex & 0b11) === 0 ? 1 : 0);
  const nonCanonicalSig = env.sig_b64.slice(0, -1) + alphabet[tweakedIndex];
  assert.notEqual(nonCanonicalSig, env.sig_b64);
  expectCode(
    () => verifyDetachedEnvelope(fixtureExchangeRing, { ...env, sig_b64: nonCanonicalSig }, CORE_SCHEMA, 0),
    "base64url",
  );

  // Wrong signature length.
  expectCode(
    () =>
      verifyDetachedEnvelope(
        fixtureExchangeRing,
        { ...env, sig_b64: encodeUnpadded(new Uint8Array(32)) },
        CORE_SCHEMA,
        0,
      ),
    "invalid_envelope",
  );

  // Schema mismatch and empty kid.
  expectCode(() => verifyDetachedEnvelope(fixtureExchangeRing, env, BUYER_SCHEMA, 0), "schema_mismatch");
  expectCode(() => verifyDetachedEnvelope(fixtureExchangeRing, { ...env, kid: "" }, CORE_SCHEMA, 0), "invalid_envelope");
  expectCode(() => verifyDetachedEnvelope(fixtureExchangeRing, { ...env, kid: "nope" }, CORE_SCHEMA, 0), "unknown_key");
  expectCode(() => verifyDetachedEnvelope(fixtureExchangeRing, { schema: "x" }, CORE_SCHEMA, 0), "invalid_envelope");
});

test("signed non-canonical payloads are rejected after signature verification", () => {
  const { privateKey, pubkeyB64 } = makeKeyPair();
  const ring = KeyRing.fromRaw("test-k", pubkeyB64);
  const raw = (text) => new TextEncoder().encode(text);

  const cases = [
    ['{"b":1,"a":2}', "non_canonical_jcs"],
    ['{"a": 1}', "non_canonical_jcs"],
    ['{"a":1,"a":1}', "non_canonical_jcs"],
    ['{"a":1.0}', "non_canonical_jcs"],
    ['{"a":-1}', "unsafe_number"],
    ['{"a":9007199254740992}', "unsafe_number"],
    ['{"exchange_sig":"x"}', "forbidden_exchange_sig"],
    ["[1,2]", "not_object"],
    ['{"a":"\\ud800"}', "json"],
  ];
  for (const [text, code] of cases) {
    const env = signRaw(privateKey, "test-k", CORE_SCHEMA, raw(text));
    expectCode(() => verifyDetachedEnvelope(ring, env, CORE_SCHEMA, 0), code);
  }
  const invalidUtf8 = signRaw(privateKey, "test-k", CORE_SCHEMA, new Uint8Array([0xff, 0xfe]));
  expectCode(() => verifyDetachedEnvelope(ring, invalidUtf8, CORE_SCHEMA, 0), "utf8");
});

test("key validity windows, revoked/compromised keys, purpose and key length are enforced", () => {
  const { privateKey, pubkeyB64 } = makeKeyPair();
  const ringWith = (overrides) =>
    new KeyRing([
      {
        kid: "k1",
        purpose: "receipt",
        pubkey_b64: pubkeyB64,
        status: "active",
        not_before_ms: 100,
        not_after_ms: 200,
        revoked_at_ms: null,
        compromised_at_ms: null,
        ...overrides,
      },
    ]);
  const validEnv = signRaw(
    privateKey,
    "k1",
    CORE_SCHEMA,
    new TextEncoder().encode(canonicalizeJCS({ schema: CORE_SCHEMA })),
  );

  const windowRing = ringWith({});
  expectCode(() => verifyDetachedEnvelope(windowRing, validEnv, CORE_SCHEMA, 99), "key_not_usable");
  assert.doesNotThrow(() => verifyDetachedEnvelope(windowRing, validEnv, CORE_SCHEMA, 100));
  assert.doesNotThrow(() => verifyDetachedEnvelope(windowRing, validEnv, CORE_SCHEMA, 200));
  expectCode(() => verifyDetachedEnvelope(windowRing, validEnv, CORE_SCHEMA, 201), "key_not_usable");

  const revokedRing = ringWith({ revoked_at_ms: 150 });
  assert.doesNotThrow(() => verifyDetachedEnvelope(revokedRing, validEnv, CORE_SCHEMA, 149));
  expectCode(() => verifyDetachedEnvelope(revokedRing, validEnv, CORE_SCHEMA, 150), "key_not_usable");

  const compromisedStatus = ringWith({ status: "compromised" });
  expectCode(() => verifyDetachedEnvelope(compromisedStatus, validEnv, CORE_SCHEMA, 100), "key_not_usable");
  const compromisedAt = ringWith({ compromised_at_ms: 1000 });
  expectCode(() => verifyDetachedEnvelope(compromisedAt, validEnv, CORE_SCHEMA, 100), "key_not_usable");

  // Receipt verification requires a receipt-capable key; a bid-only key is rejected.
  const bidOnlyRing = ringWith({ purpose: "bid" });
  expectCode(() => verifyDetachedEnvelope(bidOnlyRing, validEnv, CORE_SCHEMA, 100), "key_not_usable");

  // Raw public keys must be exactly 32 bytes.
  const shortKeyRing = KeyRing.fromRaw("k1", encodeUnpadded(new Uint8Array(31)));
  expectCode(() => verifyDetachedEnvelope(shortKeyRing, validEnv, CORE_SCHEMA, 0), "invalid_key");

  // Bid verification requires a bid-capable key.
  const bidUnsigned = JSON.parse(JSON.stringify(bundle.bid_spot));
  delete bidUnsigned.signing;
  const signedByTestKey = makeSignedBid(privateKey, "k1", bidUnsigned);
  const receiptOnlyRing = ringWith({ purpose: "receipt", not_before_ms: 0, not_after_ms: null });
  expectCode(() => verifySignedBid(receiptOnlyRing, signedByTestKey, 0), "key_not_usable");
  assert.equal(verifySignedBid(ringWith({ purpose: "bid", not_before_ms: 0, not_after_ms: null }), signedByTestKey, 0).bid.schema, "ce-bid/v1");
});

function reSignReceipt({ core, buyer, provider }, privateKey, kid = "k1") {
  const coreRaw = new TextEncoder().encode(canonicalizeJCS(core));
  const coreEnv = signRaw(privateKey, kid, CORE_SCHEMA, coreRaw);
  const coreSha = sha256Hex(coreRaw);
  const buyerEnv = makeDetachedEnvelope(privateKey, kid, BUYER_SCHEMA, { ...buyer, core_sha256: coreSha });
  const providerEnv = makeDetachedEnvelope(privateKey, kid, PROVIDER_SCHEMA, { ...provider, core_sha256: coreSha });
  return { core_env: coreEnv, buyer_env: buyerEnv, provider_env: providerEnv };
}

test("receipt bundle binding, role isolation and arithmetic checks reject tampering", () => {
  const { privateKey, pubkeyB64 } = makeKeyPair();
  const ring = KeyRing.fromRaw("k1", pubkeyB64);
  const base = {
    core: parsedPayload(sampleReceipt.core_env),
    buyer: parsedPayload(sampleReceipt.buyer_env),
    provider: parsedPayload(sampleReceipt.provider_env),
  };
  // Sanity check: the synthetic key re-signing the real payloads verifies.
  const validSynthetic = reSignReceipt(base, privateKey);
  const verifiedSynthetic = verifyReceiptBundle(ring, validSynthetic, 0);
  assert.equal(verifiedSynthetic.core.offer_id, base.core.offer_id);

  // Missing provider envelope.
  expectCode(
    () => verifyReceiptBundle(ring, { core_env: validSynthetic.core_env, buyer_env: validSynthetic.buyer_env }, 0),
    "missing_provider_envelope",
  );

  // Role isolation on raw payloads.
  const coreWithBuyerField = reSignReceipt(
    {
      core: { ...base.core, buyer_account_id: "acct-1" },
      buyer: base.buyer,
      provider: base.provider,
    },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, coreWithBuyerField, 0), "role_isolation");

  const coreWithTag = reSignReceipt(
    { core: { ...base.core, tag: "t" }, buyer: base.buyer, provider: base.provider },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, coreWithTag, 0), "role_isolation");

  const buyerWithUpstream = reSignReceipt(
    {
      core: base.core,
      buyer: { ...base.buyer, upstream_offer_id: "up" },
      provider: base.provider,
    },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, buyerWithUpstream, 0), "role_isolation");

  // core_sha256 binding: buyer points at a different core hash.
  const badCoreSha = makeDetachedEnvelope(privateKey, "k1", BUYER_SCHEMA, {
    ...base.buyer,
    core_sha256: "0".repeat(64),
  });
  expectCode(
    () =>
      verifyReceiptBundle(
        ring,
        { ...validSynthetic, buyer_env: badCoreSha },
        0,
      ),
    "core_sha256_mismatch",
  );

  // Split sum mismatch.
  const splitMismatch = reSignReceipt(
    {
      core: { ...base.core, split: { ...base.core.split, input_nanos: base.core.split.input_nanos + 1 } },
      buyer: base.buyer,
      provider: base.provider,
    },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, splitMismatch, 0), "arithmetic_check");

  // Display sum + rounding mismatch.
  const displayMismatch = reSignReceipt(
    {
      core: base.core,
      buyer: {
        ...base.buyer,
        buyer_price: {
          ...base.buyer.buyer_price,
          fee_rounding_nanos: base.buyer.buyer_price.fee_rounding_nanos + 1,
        },
      },
      provider: base.provider,
    },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, displayMismatch, 0), "arithmetic_check");

  // Buyer debit mismatch.
  const debitMismatch = reSignReceipt(
    {
      core: { ...base.core, charge: { ...base.core.charge, buyer_debit_nanos: base.core.charge.buyer_debit_nanos + 1 } },
      buyer: base.buyer,
      provider: base.provider,
    },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, debitMismatch, 0), "arithmetic_check");

  // Total exceeds authorized amount.
  const overAuthorized = reSignReceipt(
    {
      core: base.core,
      buyer: { ...base.buyer, authorized_nanos: base.buyer.buyer_price.total_nanos - 1 },
      provider: base.provider,
    },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, overAuthorized, 0), "arithmetic_check");

  // Missing required payload field.
  const missingField = reSignReceipt(
    {
      core: (() => {
        const clone = { ...base.core };
        delete clone.offer_id;
        return clone;
      })(),
      buyer: base.buyer,
      provider: base.provider,
    },
    privateKey,
  );
  expectCode(() => verifyReceiptBundle(ring, missingField, 0), "invalid_payload");
});

test("adjustment verification rejects duplicates, wrong schema and tampering", () => {
  assert.doesNotThrow(() => verifyAdjustment(fixtureExchangeRing, sampleAdjustment, 0));
  expectCode(
    () => verifyAdjustments(fixtureExchangeRing, [sampleAdjustment, sampleAdjustment], 0),
    "invalid_payload",
  );
  expectCode(
    () => verifyAdjustment(fixtureExchangeRing, sampleReceipt.core_env, 0),
    "schema_mismatch",
  );
  expectCode(() => verifyAdjustment(fixtureExchangeRing, { ...sampleAdjustment, kid: "other" }, 0), "unknown_key");

  // Signed adjustment with an unexpected direction is still a valid envelope; missing fields are rejected.
  const { privateKey, pubkeyB64 } = makeKeyPair();
  const ring = KeyRing.fromRaw("k1", pubkeyB64);
  const payload = parsedPayload(sampleAdjustment);
  const missing = { ...payload };
  delete missing.direction;
  const env = makeDetachedEnvelope(privateKey, "k1", ADJUSTMENT_SCHEMA, missing);
  expectCode(() => verifyAdjustment(ring, env, 0), "invalid_payload");
});

test("bid verification rejects tampering, wrong schema and forbidden exchange_sig", () => {
  const unsigned = JSON.parse(JSON.stringify(bundle.bid_spot));
  delete unsigned.signing;
  const { privateKey, pubkeyB64 } = makeKeyPair();
  const ring = KeyRing.fromRaw("k1", pubkeyB64);

  const signed = makeSignedBid(privateKey, "k1", unsigned);
  assert.equal(verifySignedBid(ring, signed, 0).bid.offer_id, unsigned.offer_id);

  // Tampered bid body after signing.
  const tampered = { ...signed, offer_id: "other-offer" };
  expectCode(() => verifySignedBid(ring, tampered, 0), "bad_signature");

  // Missing signing object.
  const noSigning = { ...signed };
  delete noSigning.signing;
  expectCode(() => verifySignedBid(ring, noSigning, 0), "invalid_bid");

  // Wrong schema.
  const wrongSchema = makeSignedBid(privateKey, "k1", { ...unsigned, schema: "ce-bid/v2" });
  expectCode(() => verifySignedBid(ring, wrongSchema, 0), "schema_mismatch");

  // exchange_sig forbidden.
  const withExchangeSig = makeSignedBid(privateKey, "k1", { ...unsigned, exchange_sig: "x" });
  expectCode(() => verifySignedBid(ring, withExchangeSig, 0), "forbidden_exchange_sig");

  // Wrong signature length inside signing.
  const shortSig = { ...signed, signing: { kid: "k1", sig_b64: encodeUnpadded(new Uint8Array(10)) } };
  expectCode(() => verifySignedBid(ring, shortSig, 0), "invalid_bid");
});
