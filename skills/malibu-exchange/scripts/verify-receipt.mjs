#!/usr/bin/env node
// Offline Ed25519 receipt verifier for Malibu Exchange receipt bundles.
// Zero dependencies (Node.js 20+ built-ins only). Mirrors spec/receipt-verification.md.
//
// Usage: node verify-receipt.mjs <bundle.json | -> --keys <keys.json> [--ref-time-ms <ms>]
//
// Exit codes: 0 valid, 1 invalid receipt or unreadable JSON, 2 usage error.

import crypto from "node:crypto";
import fs from "node:fs";

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

class VerifyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "VerifyError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new VerifyError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeUint(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SAFE;
}

/** Strict unpadded RFC 4648 base64url decoding. */
export function decodeStrictBase64Url(value) {
  if (typeof value !== "string") {
    fail("base64url", "base64url value must be a string");
  }
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 45 ||
      c === 95;
    if (!ok) {
      fail("base64url", `invalid base64url character at offset ${i}`);
    }
  }
  if (value.length % 4 === 1) {
    fail("base64url", `invalid base64url length: ${value.length}`);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    fail("base64url", "non-canonical base64url trailing bits");
  }
  return decoded;
}

function assertNoLoneSurrogates(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        fail("json", "unpaired UTF-16 high surrogate in string");
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail("json", "unpaired UTF-16 low surrogate in string");
    }
  }
}

/** Canonical JCS subset: sorted keys, safe non-negative integers, no whitespace. */
export function canonicalizeJCS(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!isSafeUint(value)) {
      fail("unsafe_number", `unsafe number in signed payload: ${String(value)}`);
    }
    return String(value);
  }
  if (typeof value === "string") {
    assertNoLoneSurrogates(value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJCS(item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${canonicalizeJCS(key)}:${canonicalizeJCS(value[key])}`).join(",")}}`;
  }
  fail("json", `unsupported value type in signed payload: ${typeof value}`);
}

/** Parse signed bytes as a canonical JCS JSON object. */
function parseCanonicalObject(rawBytes) {
  let text;
  try {
    text = utf8Fatal.decode(rawBytes);
  } catch {
    fail("utf8", "signed payload is not valid UTF-8");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail("json", `invalid JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed)) {
    fail("not_object", "signed payload must be a JSON object");
  }
  if (Object.hasOwn(parsed, "exchange_sig")) {
    fail("forbidden_exchange_sig", "exchange_sig is forbidden inside the signed payload");
  }
  const canonicalBytes = Buffer.from(canonicalizeJCS(parsed), "utf8");
  if (!canonicalBytes.equals(rawBytes)) {
    fail("non_canonical_jcs", "signed payload is not canonical JCS");
  }
  return parsed;
}

function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Accepts {"keys":[...]} or a bare array; returns a kid -> entry Map. */
function normalizeKeyRing(keysDocument) {
  let entries;
  if (Array.isArray(keysDocument)) {
    entries = keysDocument;
  } else if (isPlainObject(keysDocument) && Array.isArray(keysDocument.keys)) {
    entries = keysDocument.keys;
  } else {
    fail("json", 'expected a {"keys": [...]} object or a bare array');
  }
  const ring = new Map();
  entries.forEach((raw, index) => {
    const what = `keys[${index}]`;
    if (!isPlainObject(raw)) {
      fail("invalid_payload", `${what} must be an object`);
    }
    if (typeof raw.kid !== "string" || typeof raw.purpose !== "string" || typeof raw.pubkey_b64 !== "string") {
      fail("invalid_payload", `${what} must have string kid, purpose and pubkey_b64`);
    }
    for (const field of ["not_before_ms", "not_after_ms", "revoked_at_ms", "compromised_at_ms"]) {
      const fieldValue = raw[field];
      if (fieldValue !== undefined && fieldValue !== null && !isSafeUint(fieldValue)) {
        fail("invalid_payload", `${what}.${field} must be a non-negative safe integer or null`);
      }
    }
    if (raw.status !== undefined && raw.status !== null && typeof raw.status !== "string") {
      fail("invalid_payload", `${what}.status must be a string or null`);
    }
    if (!ring.has(raw.kid)) {
      ring.set(raw.kid, raw);
    }
  });
  return ring;
}

function verifyingKeyFor(ring, kid, purpose, refTimeMs) {
  const entry = ring.get(kid);
  if (entry === undefined) {
    fail("unknown_key", `unknown key id: ${kid}`);
  }
  if (entry.purpose !== "both" && entry.purpose !== purpose) {
    fail("key_not_usable", `key ${kid} purpose "${entry.purpose}" does not allow "${purpose}"`);
  }
  if (entry.status === "compromised" || (entry.compromised_at_ms !== undefined && entry.compromised_at_ms !== null)) {
    fail("key_not_usable", `key ${kid} is compromised`);
  }
  if (entry.not_before_ms !== undefined && entry.not_before_ms !== null && refTimeMs < entry.not_before_ms) {
    fail("key_not_usable", `key ${kid} is not valid before ${entry.not_before_ms} ms`);
  }
  if (entry.not_after_ms !== undefined && entry.not_after_ms !== null && refTimeMs > entry.not_after_ms) {
    fail("key_not_usable", `key ${kid} expired after ${entry.not_after_ms} ms`);
  }
  if (entry.revoked_at_ms !== undefined && entry.revoked_at_ms !== null && refTimeMs >= entry.revoked_at_ms) {
    fail("key_not_usable", `key ${kid} was revoked at ${entry.revoked_at_ms} ms`);
  }
  const raw = decodeStrictBase64Url(entry.pubkey_b64);
  if (raw.length !== 32) {
    fail("invalid_key", `key ${kid} must be 32 bytes, got ${raw.length}`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function normalizeEnvelope(raw) {
  if (!isPlainObject(raw)) {
    fail("invalid_envelope", "envelope must be an object");
  }
  const { schema, kid, raw_jcs_b64: rawJcsB64, sig_b64: sigB64 } = raw;
  if (
    typeof schema !== "string" ||
    typeof kid !== "string" ||
    typeof rawJcsB64 !== "string" ||
    typeof sigB64 !== "string"
  ) {
    fail("invalid_envelope", "envelope must have string schema, kid, raw_jcs_b64 and sig_b64");
  }
  return { schema, kid, rawJcsB64, sigB64 };
}

function verifyEnvelope(ring, envelope, expectedSchema, refTimeMs) {
  const env = normalizeEnvelope(envelope);
  if (env.schema !== expectedSchema) {
    fail("schema_mismatch", `schema mismatch: expected ${expectedSchema}, got ${env.schema}`);
  }
  if (env.kid.length === 0) {
    fail("invalid_envelope", "empty kid");
  }
  const rawBytes = decodeStrictBase64Url(env.rawJcsB64);
  const sigBytes = decodeStrictBase64Url(env.sigB64);
  if (sigBytes.length !== 64) {
    fail("invalid_envelope", `signature must be 64 bytes, got ${sigBytes.length}`);
  }
  const key = verifyingKeyFor(ring, env.kid, "receipt", refTimeMs);
  const message = Buffer.concat([Buffer.from(`${env.schema}\n`, "utf8"), rawBytes]);
  let ok = false;
  try {
    ok = crypto.verify(null, message, key, sigBytes);
  } catch (error) {
    fail("invalid_key", `invalid public key ${env.kid}: ${error.message}`);
  }
  if (!ok) {
    fail("bad_signature", `signature verification failed for ${env.schema} with ${env.kid}`);
  }
  const parsed = parseCanonicalObject(rawBytes);
  return { rawBytes, parsed };
}

function requireUint(obj, key, what) {
  const value = obj[key];
  if (!isSafeUint(value)) {
    fail("invalid_payload", `${what}.${key} must be a non-negative safe integer`);
  }
  return value;
}

function requireObject(obj, key, what) {
  const value = obj[key];
  if (!isPlainObject(value)) {
    fail("invalid_payload", `${what}.${key} must be a JSON object`);
  }
  return value;
}

function requireString(obj, key, what) {
  const value = obj[key];
  if (typeof value !== "string") {
    fail("invalid_payload", `${what}.${key} must be a string`);
  }
  return value;
}

function sumBig(values) {
  return values.reduce((total, value) => total + BigInt(value), 0n);
}

/**
 * Verify a receipt bundle (core_env, buyer_env, provider_env) against a
 * well-known key document at refTimeMs.
 */
export function verifyReceiptBundle(keysDocument, bundle, refTimeMs = Date.now()) {
  const ring = normalizeKeyRing(keysDocument);
  if (!isPlainObject(bundle)) {
    fail("invalid_payload", "receipt bundle must be an object");
  }
  if (bundle.provider_env === undefined || bundle.provider_env === null) {
    fail("missing_provider_envelope", "receipt bundle is missing provider_env");
  }
  const coreEnv = verifyEnvelope(ring, bundle.core_env, "ce-receipt-core/v1", refTimeMs);
  const buyerEnv = verifyEnvelope(ring, bundle.buyer_env, "ce-receipt-buyer/v1", refTimeMs);
  const providerEnv = verifyEnvelope(ring, bundle.provider_env, "ce-receipt-provider/v1", refTimeMs);

  for (const field of ["buyer_account_id", "tag"]) {
    if (Object.hasOwn(coreEnv.parsed, field)) {
      fail("role_isolation", `core payload must not contain "${field}"`);
    }
  }
  for (const field of ["upstream_offer_id", "sub_provider_slug", "upstream_fee_bps_included"]) {
    if (Object.hasOwn(buyerEnv.parsed, field)) {
      fail("role_isolation", `buyer payload must not contain "${field}"`);
    }
  }

  const core = coreEnv.parsed;
  const buyer = buyerEnv.parsed;
  const provider = providerEnv.parsed;
  requireString(core, "job_id", "core_env");
  const buyerCoreSha = requireString(buyer, "core_sha256", "buyer_env");
  const providerCoreSha = requireString(provider, "core_sha256", "provider_env");

  const coreSha256 = sha256Hex(coreEnv.rawBytes);
  if (buyerCoreSha !== coreSha256) {
    fail("core_sha256_mismatch", `buyer.core_sha256 ${buyerCoreSha} != sha256(core) ${coreSha256}`);
  }
  if (providerCoreSha !== coreSha256) {
    fail("core_sha256_mismatch", `provider.core_sha256 ${providerCoreSha} != sha256(core) ${coreSha256}`);
  }

  const usage = requireObject(core, "usage", "core_env");
  const split = requireObject(core, "split", "core_env");
  const charge = requireObject(core, "charge", "core_env");
  const buyerPrice = requireObject(buyer, "buyer_price", "buyer_env");

  const splitSum = sumBig([
    requireUint(split, "input_nanos", "core_env.split"),
    requireUint(split, "cache_read_nanos", "core_env.split"),
    requireUint(split, "cache_write_short_nanos", "core_env.split"),
    requireUint(split, "cache_write_long_nanos", "core_env.split"),
    requireUint(split, "output_nanos", "core_env.split"),
    requireUint(split, "fixed_fee_nanos", "core_env.split"),
  ]);
  const rawSupplier = requireUint(charge, "raw_supplier_nanos", "core_env.charge");
  if (splitSum !== BigInt(rawSupplier)) {
    fail("arithmetic_check", `split sum ${splitSum} != charge.raw_supplier_nanos ${rawSupplier}`);
  }

  const displayBase = sumBig([
    requireUint(buyerPrice, "input_display_nanos", "buyer_env.buyer_price"),
    requireUint(buyerPrice, "cache_read_display_nanos", "buyer_env.buyer_price"),
    requireUint(buyerPrice, "cache_write_short_display_nanos", "buyer_env.buyer_price"),
    requireUint(buyerPrice, "cache_write_long_display_nanos", "buyer_env.buyer_price"),
    requireUint(buyerPrice, "output_display_nanos", "buyer_env.buyer_price"),
    requireUint(buyerPrice, "fixed_fee_display_nanos", "buyer_env.buyer_price"),
  ]);
  const feeRounding = requireUint(buyerPrice, "fee_rounding_nanos", "buyer_env.buyer_price");
  const totalNanos = requireUint(buyerPrice, "total_nanos", "buyer_env.buyer_price");
  const buyerDebit = requireUint(charge, "buyer_debit_nanos", "core_env.charge");
  if (displayBase + BigInt(feeRounding) !== BigInt(totalNanos)) {
    fail(
      "arithmetic_check",
      `display sum + fee_rounding_nanos ${displayBase + BigInt(feeRounding)} != buyer_price.total_nanos ${totalNanos}`,
    );
  }
  if (totalNanos !== buyerDebit) {
    fail("arithmetic_check", `buyer_price.total_nanos ${totalNanos} != charge.buyer_debit_nanos ${buyerDebit}`);
  }
  const authorizedNanos = requireUint(buyer, "authorized_nanos", "buyer_env");
  if (totalNanos > authorizedNanos) {
    fail("arithmetic_check", `buyer_price.total_nanos ${totalNanos} > buyer.authorized_nanos ${authorizedNanos}`);
  }

  requireUint(usage, "prompt_tokens", "core_env.usage");
  requireUint(usage, "visible_output_tokens", "core_env.usage");
  requireUint(usage, "reasoning_output_tokens", "core_env.usage");

  return { core, buyer, provider, coreSha256 };
}

const USAGE = `verify-receipt — offline Ed25519 verifier for Malibu Exchange receipt bundles

Usage:
  node verify-receipt.mjs <bundle.json | -> --keys <keys.json> [--ref-time-ms <ms>]

Options:
  --keys <keys.json>      Public key ring ("keys" array) from GET /v1/exchange/.well-known/keys.json
  --ref-time-ms <ms>      Reference time for key validity windows (default: current time)
  -h, --help              Show this help

Prints a JSON summary; exit codes: 0 valid, 1 invalid receipt, 2 usage error.`;

class UsageError extends Error {}

function usageFail(message) {
  throw new UsageError(message);
}

function parseCliArgs(argv) {
  let bundlePath;
  let keysPath;
  let refTimeMs = Date.now();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    }
    if (arg === "--keys" || arg === "-k") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        usageFail("missing value for --keys");
      }
      keysPath = value;
      i += 1;
    } else if (arg === "--ref-time-ms") {
      const value = argv[i + 1];
      if (value === undefined || !/^\d+$/.test(value)) {
        usageFail("missing or invalid value for --ref-time-ms (expected non-negative integer milliseconds)");
      }
      refTimeMs = Number(value);
      i += 1;
    } else if (arg.startsWith("--")) {
      usageFail(`unknown option: ${arg}`);
    } else if (bundlePath === undefined) {
      bundlePath = arg;
    } else {
      usageFail(`unexpected argument: ${arg}`);
    }
  }
  if (bundlePath === undefined) {
    usageFail("bundle path is required (use - for stdin)");
  }
  if (keysPath === undefined) {
    usageFail("--keys <keys.json> is required for offline verification");
  }
  return { help: false, bundlePath, keysPath, refTimeMs };
}

function readJson(target) {
  const text = target === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(target, "utf8");
  return JSON.parse(text);
}

function main(argv) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`verify-receipt: ${error.message}\n\n${USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let bundle;
  let keysDocument;
  try {
    bundle = readJson(args.bundlePath);
    keysDocument = readJson(args.keysPath);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ valid: false, code: "invalid_input", error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`,
    );
    return 1;
  }
  try {
    const verified = verifyReceiptBundle(keysDocument, bundle, args.refTimeMs);
    const { core } = verified;
    process.stdout.write(
      `${JSON.stringify(
        {
          valid: true,
          job_id: core.job_id,
          model_id: core.model_id ?? null,
          offer_id: core.offer_id ?? null,
          provider_slug: core.provider_slug ?? null,
          prompt_tokens: core.usage.prompt_tokens,
          visible_output_tokens: core.usage.visible_output_tokens,
          reasoning_output_tokens: core.usage.reasoning_output_tokens,
          buyer_debit_nanos: core.charge.buyer_debit_nanos,
          core_sha256: verified.coreSha256,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof VerifyError) {
      process.stdout.write(
        `${JSON.stringify({ valid: false, code: error.code, error: error.message }, null, 2)}\n`,
      );
      return 1;
    }
    throw error;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ valid: false, code: "invalid_input", error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`,
  );
  process.exitCode = 1;
}
