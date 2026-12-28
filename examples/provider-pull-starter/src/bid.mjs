import crypto from "node:crypto";

import { canonicalizeJCS, decodeStrictBase64Url, isPlainObject, isSafeUint } from "./jcs.mjs";

export const BID_SCHEMA = "ce-bid/v1";

export class BidError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BidError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new BidError(code, message);
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OFFER_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]:[a-z0-9][a-z0-9._-]{0,62}$/;
const SUPPLY_CLASSES = new Set(["promo", "spot", "fallback"]);
const PUBLISHER_MODES = new Set(["push", "pull", "hosted"]);
const DATA_COLLECTIONS = new Set(["allow", "deny"]);

const UNSIGNED_BID_FIELDS = [
  "schema",
  "provider_id",
  "offer_id",
  "model_id",
  "served_model",
  "metering_profile_id",
  "supply_class",
  "publisher_mode",
  "session_nonce",
  "seq_epoch",
  "revision",
  "issued_at_ms",
  "valid_for_ms",
  "pricing",
  "media_token_cost",
  "length_band",
  "supported_features",
  "reasoning_efforts",
  "precision",
  "region",
  "data_collection",
  "firm_cap_enforced",
  "service_class",
  "capacity",
  "promo",
];
const UNSIGNED_BID_KEYS = new Set(UNSIGNED_BID_FIELDS);

function checkKeys(obj, allowed, what) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      fail("invalid_bid", `${what} has unexpected field ${JSON.stringify(key)}`);
    }
  }
}

function checkString(obj, key, what) {
  const value = obj[key];
  if (typeof value !== "string") {
    fail("invalid_bid", `${what}.${key} must be a string`);
  }
  return value;
}

function checkUint(obj, key, what, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = obj[key];
  if (!isSafeUint(value) || value < min || value > max) {
    fail("invalid_bid", `${what}.${key} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function checkBool(obj, key, what) {
  const value = obj[key];
  if (typeof value !== "boolean") {
    fail("invalid_bid", `${what}.${key} must be a boolean`);
  }
  return value;
}

function checkObject(obj, key, what) {
  const value = obj[key];
  if (!isPlainObject(value)) {
    fail("invalid_bid", `${what}.${key} must be a JSON object`);
  }
  return value;
}

function checkStringArray(obj, key, what) {
  const value = obj[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    fail("invalid_bid", `${what}.${key} must be an array of strings`);
  }
  return value;
}

/** Validate an unsigned bid against the spec/openapi.yaml BidV1 shape. */
export function validateUnsignedBid(unsigned) {
  if (!isPlainObject(unsigned)) {
    fail("invalid_payload", "signed bid must be a JSON object");
  }
  if (unsigned.schema !== BID_SCHEMA) {
    const got = typeof unsigned.schema === "string" ? unsigned.schema : typeof unsigned.schema;
    fail("schema_mismatch", `schema mismatch: expected ${BID_SCHEMA}, got ${got}`);
  }
  checkKeys(unsigned, UNSIGNED_BID_KEYS, "bid");
  for (const field of UNSIGNED_BID_FIELDS) {
    if (!(field in unsigned)) {
      fail("invalid_bid", `bid.${field} is required`);
    }
  }

  const providerId = checkString(unsigned, "provider_id", "bid");
  if (!UUID_RE.test(providerId)) {
    fail("invalid_bid", "bid.provider_id must be a lowercase UUID");
  }
  if (!OFFER_ID_RE.test(checkString(unsigned, "offer_id", "bid"))) {
    fail("invalid_bid", "bid.offer_id must be <slug>:<name> in lowercase (slug 3-32 chars of a-z, 0-9, -)");
  }
  checkString(unsigned, "model_id", "bid");
  checkString(unsigned, "served_model", "bid");
  checkString(unsigned, "metering_profile_id", "bid");
  if (!SUPPLY_CLASSES.has(unsigned.supply_class)) {
    fail("invalid_bid", "bid.supply_class must be promo, spot or fallback");
  }
  if (!PUBLISHER_MODES.has(unsigned.publisher_mode)) {
    fail("invalid_bid", "bid.publisher_mode must be push, pull or hosted");
  }
  checkString(unsigned, "session_nonce", "bid");
  checkUint(unsigned, "seq_epoch", "bid");
  checkUint(unsigned, "revision", "bid", { min: 1 });
  checkUint(unsigned, "issued_at_ms", "bid");
  checkUint(unsigned, "valid_for_ms", "bid", { min: 5000, max: 3600000 });

  const pricing = checkObject(unsigned, "pricing", "bid");
  checkKeys(
    pricing,
    new Set([
      "input_micro_usd_per_mtok",
      "cache_read_micro_usd_per_mtok",
      "cache_write_short_micro_usd_per_mtok",
      "cache_write_long_micro_usd_per_mtok",
      "output_micro_usd_per_mtok",
      "fixed_fee_nanos",
      "upstream_fee_bps_included",
    ]),
    "bid.pricing",
  );
  for (const field of [
    "input_micro_usd_per_mtok",
    "cache_read_micro_usd_per_mtok",
    "cache_write_short_micro_usd_per_mtok",
    "cache_write_long_micro_usd_per_mtok",
    "output_micro_usd_per_mtok",
    "fixed_fee_nanos",
  ]) {
    checkUint(pricing, field, "bid.pricing");
  }
  checkUint(pricing, "upstream_fee_bps_included", "bid.pricing", { max: 10000 });

  const media = checkObject(unsigned, "media_token_cost", "bid");
  checkKeys(media, new Set(["image_max_tokens_per_item"]), "bid.media_token_cost");
  checkUint(media, "image_max_tokens_per_item", "bid.media_token_cost");

  const band = checkObject(unsigned, "length_band", "bid");
  checkKeys(
    band,
    new Set(["min_prompt_tokens", "max_prompt_tokens", "max_output_tokens"]),
    "bid.length_band",
  );
  const minPrompt = checkUint(band, "min_prompt_tokens", "bid.length_band");
  const maxPrompt = checkUint(band, "max_prompt_tokens", "bid.length_band");
  checkUint(band, "max_output_tokens", "bid.length_band");
  if (minPrompt > maxPrompt) {
    fail("invalid_bid", "bid.length_band.min_prompt_tokens must be <= max_prompt_tokens");
  }

  checkStringArray(unsigned, "supported_features", "bid");
  checkStringArray(unsigned, "reasoning_efforts", "bid");
  checkString(unsigned, "precision", "bid");
  checkString(unsigned, "region", "bid");
  if (!DATA_COLLECTIONS.has(unsigned.data_collection)) {
    fail("invalid_bid", "bid.data_collection must be allow or deny");
  }
  checkBool(unsigned, "firm_cap_enforced", "bid");

  const service = checkObject(unsigned, "service_class", "bid");
  checkKeys(service, new Set(["ttft_ms", "completion_ms", "tps_target"]), "bid.service_class");
  checkUint(service, "ttft_ms", "bid.service_class");
  checkUint(service, "completion_ms", "bid.service_class");
  checkUint(service, "tps_target", "bid.service_class");

  const capacity = checkObject(unsigned, "capacity", "bid");
  checkKeys(capacity, new Set(["max_concurrent_streams", "max_tps"]), "bid.capacity");
  checkUint(capacity, "max_concurrent_streams", "bid.capacity");
  checkUint(capacity, "max_tps", "bid.capacity");

  if (unsigned.promo !== null) {
    if (!isPlainObject(unsigned.promo)) {
      fail("invalid_bid", "bid.promo must be an object or null");
    }
    const promo = unsigned.promo;
    checkKeys(
      promo,
      new Set([
        "sponsor",
        "promo_id",
        "shared_quota_pool_id",
        "total_requests_remaining",
        "per_buyer_daily_requests",
        "quota_reset_at_ms",
      ]),
      "bid.promo",
    );
    if (promo.sponsor !== "provider") {
      fail("invalid_bid", 'bid.promo.sponsor must be "provider"');
    }
    checkString(promo, "promo_id", "bid.promo");
    checkString(promo, "shared_quota_pool_id", "bid.promo");
    checkUint(promo, "total_requests_remaining", "bid.promo");
    checkUint(promo, "per_buyer_daily_requests", "bid.promo");
    checkUint(promo, "quota_reset_at_ms", "bid.promo");
  }

  return unsigned;
}

/** Canonical bytes of the unsigned bid (signing field excluded). */
export function canonicalUnsignedBid(unsigned) {
  validateUnsignedBid(unsigned);
  return Buffer.from(canonicalizeJCS(unsigned), "utf8");
}

/** Sign an unsigned bid and attach the embedded signing object. */
export function signBid(privateKey, kid, unsigned) {
  const canonical = canonicalUnsignedBid(unsigned);
  const message = Buffer.concat([Buffer.from(`${BID_SCHEMA}\n`, "utf8"), canonical]);
  const signature = crypto.sign(null, message, privateKey);
  return {
    ...unsigned,
    signing: { kid, sig_b64: signature.toString("base64url") },
  };
}

function checkKeyValidity(key, refTimeMs) {
  if (key.status === "compromised" || (key.compromised_at_ms !== undefined && key.compromised_at_ms !== null)) {
    fail("key_not_usable", "signing key is compromised");
  }
  if (key.not_before_ms !== undefined && key.not_before_ms !== null && refTimeMs < key.not_before_ms) {
    fail("key_not_usable", `signing key is not valid before ${key.not_before_ms} ms`);
  }
  if (key.not_after_ms !== undefined && key.not_after_ms !== null && refTimeMs > key.not_after_ms) {
    fail("key_not_usable", `signing key expired after ${key.not_after_ms} ms`);
  }
  if (key.revoked_at_ms !== undefined && key.revoked_at_ms !== null && refTimeMs >= key.revoked_at_ms) {
    fail("key_not_usable", `signing key was revoked at ${key.revoked_at_ms} ms`);
  }
}

/**
 * Verify an embedded signed ce-bid/v1 bid against a provider public key entry
 * ({ kid?, pubkey_b64, purpose?, status?, not_before_ms?, not_after_ms?,
 * revoked_at_ms?, compromised_at_ms? }) at refTimeMs.
 */
export function verifySignedBid(key, signedBid, refTimeMs = Date.now()) {
  if (!isPlainObject(signedBid)) {
    fail("invalid_payload", "signed bid must be a JSON object");
  }
  const signingRaw = signedBid.signing;
  if (!isPlainObject(signingRaw)) {
    fail("invalid_bid", "missing or invalid signing field");
  }
  checkKeys(signingRaw, new Set(["kid", "sig_b64"]), "bid.signing");
  const signingKid = signingRaw.kid;
  if (typeof signingKid !== "string" || signingKid.length === 0) {
    fail("invalid_bid", "empty signing.kid");
  }
  const signingSig = signingRaw.sig_b64;
  if (typeof signingSig !== "string") {
    fail("invalid_bid", "signing.sig_b64 must be a string");
  }
  if (Object.hasOwn(signedBid, "exchange_sig")) {
    fail("forbidden_exchange_sig", "exchange_sig is forbidden inside the signed payload");
  }
  const unsigned = {};
  for (const [field, value] of Object.entries(signedBid)) {
    if (field !== "signing") {
      unsigned[field] = value;
    }
  }
  if (unsigned.schema !== BID_SCHEMA) {
    const got = typeof unsigned.schema === "string" ? unsigned.schema : typeof unsigned.schema;
    fail("schema_mismatch", `schema mismatch: expected ${BID_SCHEMA}, got ${got}`);
  }
  const canonical = Buffer.from(canonicalizeJCS(unsigned), "utf8");
  const sigBytes = decodeStrictBase64Url(signingSig);
  if (sigBytes.length !== 64) {
    fail("invalid_bid", `signature must be 64 bytes, got ${sigBytes.length}`);
  }

  if (!isPlainObject(key)) {
    fail("invalid_payload", "public key entry must be an object");
  }
  if (key.kid !== undefined && key.kid !== signingKid) {
    fail("unknown_key", `unknown key id: ${signingKid}`);
  }
  if (key.purpose !== undefined && key.purpose !== "both" && key.purpose !== "bid") {
    fail("key_not_usable", `key purpose ${JSON.stringify(key.purpose)} does not allow "bid"`);
  }
  checkKeyValidity(key, refTimeMs);
  const rawPub = decodeStrictBase64Url(key.pubkey_b64);
  if (rawPub.length !== 32) {
    fail("invalid_key", `public key must be 32 bytes, got ${rawPub.length}`);
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
    format: "der",
    type: "spki",
  });
  const message = Buffer.concat([Buffer.from(`${BID_SCHEMA}\n`, "utf8"), canonical]);
  let valid = false;
  try {
    valid = crypto.verify(null, message, publicKey, sigBytes);
  } catch (error) {
    fail("invalid_key", `invalid public key: ${error.message}`);
  }
  if (!valid) {
    fail("bad_signature", `signature verification failed for ${BID_SCHEMA} with ${signingKid}`);
  }
  validateUnsignedBid(unsigned);
  return { bid: unsigned, signing: { kid: signingKid, sig_b64: signingSig }, canonicalBytes: canonical };
}

/** Extract signed bids from a strict Pull manifest object ({"seq_epoch":N,"bids":[...]}). */
export function parseManifest(manifest) {
  if (!isPlainObject(manifest)) {
    fail("invalid_payload", 'manifest must be a JSON object with shape {"seq_epoch": N, "bids": [...]}');
  }
  const allowedKeys = new Set(["seq_epoch", "bids"]);
  for (const key of Object.keys(manifest)) {
    if (!allowedKeys.has(key)) {
      fail("invalid_payload", `manifest has unexpected top-level field ${JSON.stringify(key)}`);
    }
  }
  if (!isSafeUint(manifest.seq_epoch) || manifest.seq_epoch < 1) {
    fail("invalid_payload", "manifest.seq_epoch must be an integer >= 1");
  }
  if (!Array.isArray(manifest.bids)) {
    fail("invalid_payload", "manifest.bids must be an array");
  }
  const offers = manifest.bids;
  if (offers.length > 500) {
    fail("invalid_payload", "manifest must contain at most 500 offers");
  }
  for (const signedBid of offers) {
    if (isPlainObject(signedBid) && signedBid.seq_epoch !== manifest.seq_epoch) {
      fail("invalid_payload", "every bid seq_epoch must equal the manifest seq_epoch");
    }
  }
  return offers;
}
