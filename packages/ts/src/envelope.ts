import { verify as ed25519Verify } from "node:crypto";

import { decodeStrict } from "./base64url.js";
import { MalibuError } from "./errors.js";
import { isPlainObject, parseCanonicalObject } from "./jcs.js";
import type { KeyRing } from "./keys.js";

/** A detached Ed25519-signed JSON envelope (OpenAPI `DetachedEnvelope`). */
export interface DetachedEnvelope {
  /** Envelope schema, e.g. `ce-receipt-core/v1`. */
  schema: string;
  /** Key identifier of the exchange key that signed it. */
  kid: string;
  /** Unpadded base64url of the exact canonical JCS bytes that were signed. */
  raw_jcs_b64: string;
  /** Unpadded base64url of the 64-byte Ed25519 signature. */
  sig_b64: string;
}

/** Result of a verified detached envelope. */
export interface VerifiedEnvelope {
  /** The exact signed canonical JCS bytes. */
  rawBytes: Uint8Array;
  /** The parsed canonical JSON object. */
  parsed: Record<string, unknown>;
}

export function normalizeEnvelope(raw: unknown): DetachedEnvelope {
  if (!isPlainObject(raw)) {
    throw new MalibuError("invalid_envelope", "envelope must be an object");
  }
  const { schema, kid, raw_jcs_b64, sig_b64 } = raw;
  if (
    typeof schema !== "string" ||
    typeof kid !== "string" ||
    typeof raw_jcs_b64 !== "string" ||
    typeof sig_b64 !== "string"
  ) {
    throw new MalibuError(
      "invalid_envelope",
      "envelope must have string schema, kid, raw_jcs_b64 and sig_b64",
    );
  }
  return { schema, kid, raw_jcs_b64, sig_b64 };
}

/**
 * Verify a detached envelope against `ring` at `refTimeMs`.
 *
 * Order of checks (spec sections 2 and 3):
 * 1. `schema` equals `expectedSchema`
 * 2. strict unpadded base64url decoding of payload and signature
 * 3. Ed25519 signature over `schema + "\n" || raw_jcs_bytes`, checked before
 *    parsing the JSON
 * 4. strict UTF-8, JSON object root, no `exchange_sig`, safe numbers and a
 *    byte-for-byte canonical JCS roundtrip
 */
export function verifyDetachedEnvelope(
  ring: KeyRing,
  envelope: unknown,
  expectedSchema: string,
  refTimeMs: number = Date.now(),
): VerifiedEnvelope {
  const env = normalizeEnvelope(envelope);
  if (env.schema !== expectedSchema) {
    throw new MalibuError(
      "schema_mismatch",
      `schema mismatch: expected ${expectedSchema}, got ${env.schema}`,
    );
  }
  if (env.kid.length === 0) {
    throw new MalibuError("invalid_envelope", "empty kid");
  }

  const rawBytes = decodeStrict(env.raw_jcs_b64);
  const sigBytes = decodeStrict(env.sig_b64);
  if (sigBytes.length !== 64) {
    throw new MalibuError("invalid_envelope", `signature must be 64 bytes, got ${sigBytes.length}`);
  }

  const verifyingKey = ring.verifyingKeyFor(env.kid, "receipt", refTimeMs);
  const message = Buffer.concat([
    Buffer.from(`${env.schema}\n`, "utf8"),
    Buffer.from(rawBytes),
  ]);

  let valid: boolean;
  try {
    valid = ed25519Verify(null, message, verifyingKey, Buffer.from(sigBytes));
  } catch (error) {
    throw new MalibuError(
      "invalid_key",
      `invalid public key ${env.kid}: ${(error as Error).message}`,
    );
  }
  if (!valid) {
    throw new MalibuError(
      "bad_signature",
      `signature verification failed for ${env.schema} with ${env.kid}`,
    );
  }

  const parsed = parseCanonicalObject(rawBytes);
  return { rawBytes, parsed };
}
