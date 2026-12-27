import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  KeyRing,
  verifyAdjustments,
  verifyReceiptBundle,
  verifySignedBid,
  verifySignedBidStr,
} from "../dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const bundle = JSON.parse(fs.readFileSync(path.join(repoRoot, "vectors", "receipt-v1.json"), "utf8"));

const exchangeRing = KeyRing.fromRaw(bundle.keys.exchange_kid, bundle.keys.exchange_pub_b64, "receipt");
const providerRing = KeyRing.fromRaw(bundle.keys.provider_kid, bundle.keys.provider_pub_b64, "bid");

test("all golden signed bids verify (including embedded signing)", () => {
  const keys = ["bid_spot", "bid_promo", "bid_hosted"];
  for (const key of keys) {
    const verified = verifySignedBid(providerRing, bundle[key], 0);
    assert.equal(verified.bid.schema, "ce-bid/v1");
    assert.equal(verified.signing.kid, bundle.keys.provider_kid);
    assert.equal(verified.bid.offer_id, bundle[key].offer_id);
    assert.equal(verified.bid.model_id, bundle[key].model_id);
    assert.equal(verified.bid.firm_cap_enforced, bundle[key].firm_cap_enforced);
    assert.ok(verified.canonicalBytes.length > 0);
  }
  const fromString = verifySignedBidStr(providerRing, JSON.stringify(bundle.bid_spot), 0);
  assert.equal(fromString.bid.offer_id, bundle.bid_spot.offer_id);
});

test("all golden receipt bundles verify and keep the vector assertions", () => {
  const seenByName = new Map();
  for (const rc of bundle.receipts) {
    const verified = verifyReceiptBundle(exchangeRing, rc, 0);
    assert.equal(verified.buyer.core_sha256, verified.coreSha256);
    assert.equal(verified.provider.core_sha256, verified.coreSha256);
    assert.equal(verified.core.job_id.length, 36);
    seenByName.set(rc.name, verified);
  }

  assert.equal(seenByName.size, 8);
  assert.equal(seenByName.get("vector1_settled").core.charge.buyer_debit_nanos, 237300);
  assert.equal(seenByName.get("vector3_rounding").core.charge.buyer_debit_nanos, 238605);
  assert.equal(seenByName.get("vector3_rounding").buyer.buyer_price.fee_rounding_nanos, 2);
  assert.equal(seenByName.get("inclusive_reasoning_clamped").core.usage.clamped_reasoning_output_tokens, 1192);
  assert.equal(seenByName.get("additive_reasoning_clamped").core.usage.clamped_reasoning_output_tokens, 2048);
  assert.equal(seenByName.get("cap_held_overflow").core.charge.cap_held_nanos, 38605);
  assert.equal(seenByName.get("promo_zero").core.offer_id, "acme-gpu:example-model-v1-free");
  assert.equal(seenByName.get("promo_zero").core.charge.buyer_debit_nanos, 0);
  assert.equal(seenByName.get("waived_zero_cost").core.charge.funding_source, "WAIVED");
  assert.equal(seenByName.get("waived_zero_cost").core.split.input_nanos, 0);
  assert.equal(seenByName.get("exchange_funded_restart").core.charge.funding_source, "EXCHANGE_FUNDED");
  assert.equal(seenByName.get("exchange_funded_restart").core.charge.fee_nanos, 0);
});

test("all golden adjustment envelopes verify with distinct ids and expected directions", () => {
  const verified = verifyAdjustments(exchangeRing, bundle.adjustments, 0);
  assert.equal(verified.length, 3);
  const ids = new Set(verified.map((item) => item.adjustment.adjustment_id));
  const directions = verified.map((item) => item.adjustment.direction).sort();
  assert.equal(ids.size, 3);
  assert.deepEqual(directions, ["clawback_provider", "credit_buyer", "credit_provider"]);
});

test("KeyRing.fromJson accepts the wrapped and bare key document shapes", () => {
  const entry = {
    kid: bundle.keys.exchange_kid,
    purpose: "both",
    pubkey_b64: bundle.keys.exchange_pub_b64,
    status: "active",
    not_before_ms: 0,
    not_after_ms: null,
    revoked_at_ms: null,
    compromised_at_ms: null,
  };
  const wrapped = KeyRing.fromJson({ keys: [entry] });
  const bare = KeyRing.fromJson(JSON.stringify([entry]));
  assert.equal(wrapped.entries().length, 1);
  assert.equal(bare.get(bundle.keys.exchange_kid).kid, bundle.keys.exchange_kid);
  const verified = verifyAdjustments(wrapped, bundle.adjustments, 0);
  assert.equal(verified.length, 3);
});
