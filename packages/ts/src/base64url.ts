import { MalibuError } from "./errors.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const VALUES = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i += 1) {
  VALUES[ALPHABET.charCodeAt(i)] = i;
}

/**
 * Decode an unpadded base64url string strictly (RFC 4648 section 5).
 *
 * Rejects padding (`=`), characters outside `[A-Za-z0-9_-]`, inputs where
 * `len % 4 == 1`, and non-canonical trailing bits.
 */
export function decodeStrict(input: string): Uint8Array {
  if (typeof input !== "string") {
    throw new MalibuError("base64url", "input must be a string");
  }
  if (input.includes("=")) {
    throw new MalibuError("base64url", "padding is not allowed");
  }
  if (input.length % 4 === 1) {
    throw new MalibuError("base64url", `invalid length ${input.length} (len % 4 == 1)`);
  }

  const out = new Uint8Array(Math.floor((input.length * 3) / 4));
  let accumulator = 0;
  let bits = 0;
  let offset = 0;

  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const value = code < 128 ? (VALUES[code] ?? -1) : -1;
    if (value < 0) {
      throw new MalibuError("base64url", `invalid character ${JSON.stringify(input[i])} in input`);
    }
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset] = (accumulator >> bits) & 0xff;
      offset += 1;
    }
  }

  if (bits > 0 && (accumulator & ((1 << bits) - 1)) !== 0) {
    throw new MalibuError("base64url", "non-canonical trailing bits");
  }

  const decoded = out.subarray(0, offset);
  // Defense in depth: the decoder above is already canonical, but keep the
  // roundtrip guarantee explicit.
  if (encodeUnpadded(decoded) !== input) {
    throw new MalibuError("base64url", "non-canonical trailing bits");
  }
  return decoded;
}

/** Encode bytes as unpadded base64url. */
export function encodeUnpadded(bytes: Uint8Array): string {
  let out = "";
  const full = bytes.length - (bytes.length % 3);

  for (let i = 0; i < full; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1]!;
    const c = bytes[i + 2]!;
    out += ALPHABET[a >> 2];
    out += ALPHABET[((a & 0x03) << 4) | (b >> 4)];
    out += ALPHABET[((b & 0x0f) << 2) | (c >> 6)];
    out += ALPHABET[c & 0x3f];
  }

  const remaining = bytes.length - full;
  if (remaining === 1) {
    const a = bytes[full]!;
    out += ALPHABET[a >> 2];
    out += ALPHABET[(a & 0x03) << 4];
  } else if (remaining === 2) {
    const a = bytes[full]!;
    const b = bytes[full + 1]!;
    out += ALPHABET[a >> 2];
    out += ALPHABET[((a & 0x03) << 4) | (b >> 4)];
    out += ALPHABET[(b & 0x0f) << 2];
  }
  return out;
}
