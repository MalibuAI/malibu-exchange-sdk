/** Strict base64url and canonical JCS helpers for signed ce-bid/v1 manifests. */

export class JcsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "JcsError";
    this.code = code;
  }
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export function isSafeUint(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SAFE;
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(code, message) {
  throw new JcsError(code, message);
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

/**
 * Canonical JCS serialization: keys sorted by UTF-16 code unit order
 * (Array.prototype.sort default), no whitespace, safe non-negative integers
 * only, no unpaired surrogates.
 */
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
