import { MalibuError } from "./errors.js";

/** Largest integer exactly representable in a JCS payload (`2^53 - 1`). */
export const MAX_SAFE_INTEGER = 9_007_199_254_740_991;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

/** True for plain JSON-like objects (not arrays, null, Date, Map...). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function assertNoLoneSurrogates(value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new MalibuError("json", "unpaired UTF-16 high surrogate in string");
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new MalibuError("json", "unpaired UTF-16 low surrogate in string");
    }
  }
}

/**
 * Canonicalize a JSON value as JCS (RFC 8785 subset used by the exchange):
 * keys sorted by UTF-16 code unit order, no whitespace, safe non-negative
 * integers only, no unpaired UTF-16 surrogates.
 */
export function canonicalizeJCS(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > MAX_SAFE_INTEGER) {
      throw new MalibuError("unsafe_number", `unsafe number in signed payload: ${String(value)}`);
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
    const members = keys.map((key) => `${canonicalizeJCS(key)}:${canonicalizeJCS(value[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new MalibuError("json", `unsupported value type in signed payload: ${typeof value}`);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function diffSummary(raw: Uint8Array, canonical: Uint8Array): string {
  const limit = Math.min(raw.length, canonical.length);
  for (let i = 0; i < limit; i += 1) {
    if (raw[i] !== canonical[i]) {
      return `bytes differ at offset ${i} (signed ${raw.length} bytes, canonical ${canonical.length} bytes)`;
    }
  }
  return `length mismatch (signed ${raw.length} bytes, canonical ${canonical.length} bytes)`;
}

/**
 * Parse signed bytes as a canonical JCS JSON object.
 *
 * Rejects invalid UTF-8, non-object roots, root `exchange_sig`, non-safe
 * numbers, lone surrogates, and bytes that do not re-serialize canonically.
 */
export function parseCanonicalObject(raw: Uint8Array): Record<string, unknown> {
  let text: string;
  try {
    text = utf8Fatal.decode(raw);
  } catch {
    throw new MalibuError("utf8", "signed payload is not valid UTF-8");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new MalibuError("json", `invalid JSON: ${(error as Error).message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new MalibuError("not_object", "signed payload must be a JSON object");
  }
  if (Object.hasOwn(parsed, "exchange_sig")) {
    throw new MalibuError("forbidden_exchange_sig", "exchange_sig is forbidden inside the signed payload");
  }

  const canonical = canonicalizeJCS(parsed);
  const canonicalBytes = new TextEncoder().encode(canonical);
  if (!bytesEqual(canonicalBytes, raw)) {
    throw new MalibuError(
      "non_canonical_jcs",
      `signed payload is not canonical JCS: ${diffSummary(raw, canonicalBytes)}`,
    );
  }
  return parsed;
}
