import { createPublicKey, type KeyObject } from "node:crypto";

import { decodeStrict } from "./base64url.js";
import { MalibuError } from "./errors.js";
import { isPlainObject } from "./jcs.js";
import {
  expectOptionalNumberField,
  expectOptionalStringField,
  expectStringField,
} from "./values.js";

/** SPKI DER prefix for an Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** What a key may be used to verify. */
export type KeyPurpose = "receipt" | "bid";

/** One entry of `/v1/exchange/.well-known/keys.json` (OpenAPI `PublicKeyEntry`). */
export interface PublicKeyEntry {
  kid: string;
  /** `"bid"`, `"receipt"` or `"both"`. */
  purpose: string;
  /** Unpadded base64url Ed25519 public key (32 bytes). */
  pubkey_b64: string;
  not_before_ms?: number | null;
  not_after_ms?: number | null;
  revoked_at_ms?: number | null;
  compromised_at_ms?: number | null;
  /** `"active"`, `"retired"` or `"compromised"`. */
  status?: string | null;
}

function normalizeEntry(raw: unknown, index: number): PublicKeyEntry {
  const what = `keys[${index}]`;
  if (!isPlainObject(raw)) {
    throw new MalibuError("json", `${what} must be an object`);
  }
  const entry: PublicKeyEntry = {
    kid: expectStringField(raw, "kid", what),
    purpose: expectStringField(raw, "purpose", what),
    pubkey_b64: expectStringField(raw, "pubkey_b64", what),
  };
  const optionalNumbers = [
    "not_before_ms",
    "not_after_ms",
    "revoked_at_ms",
    "compromised_at_ms",
  ] as const;
  for (const key of optionalNumbers) {
    const value = expectOptionalNumberField(raw, key, what);
    if (value !== undefined) {
      entry[key] = value;
    }
  }
  const status = expectOptionalStringField(raw, "status", what);
  if (status !== undefined) {
    entry.status = status;
  }
  return entry;
}

function purposeAllows(entryPurpose: string, requested: KeyPurpose): boolean {
  return (
    entryPurpose === "both" ||
    (entryPurpose === "receipt" && requested === "receipt") ||
    (entryPurpose === "bid" && requested === "bid")
  );
}

/** Check the key validity window against `refTimeMs` (spec section 4). */
export function checkKeyValidity(entry: PublicKeyEntry, refTimeMs: number): void {
  if (entry.status === "compromised" || entry.compromised_at_ms !== undefined && entry.compromised_at_ms !== null) {
    throw new MalibuError("key_not_usable", `key ${entry.kid} is compromised`);
  }
  if (entry.not_before_ms !== undefined && entry.not_before_ms !== null && refTimeMs < entry.not_before_ms) {
    throw new MalibuError(
      "key_not_usable",
      `key ${entry.kid} is not valid before ${entry.not_before_ms} ms (reference time ${refTimeMs} ms)`,
    );
  }
  if (entry.not_after_ms !== undefined && entry.not_after_ms !== null && refTimeMs > entry.not_after_ms) {
    throw new MalibuError(
      "key_not_usable",
      `key ${entry.kid} expired at ${entry.not_after_ms} ms (reference time ${refTimeMs} ms)`,
    );
  }
  if (entry.revoked_at_ms !== undefined && entry.revoked_at_ms !== null && refTimeMs >= entry.revoked_at_ms) {
    throw new MalibuError(
      "key_not_usable",
      `key ${entry.kid} was revoked at ${entry.revoked_at_ms} ms (reference time ${refTimeMs} ms)`,
    );
  }
}

/** Strictly decode a raw 32-byte Ed25519 public key and wrap it as a KeyObject. */
export function parseRawEd25519PublicKey(kid: string, pubkeyB64: string): KeyObject {
  const raw = decodeStrict(pubkeyB64);
  if (raw.length !== 32) {
    throw new MalibuError("invalid_key", `key ${kid} must be 32 bytes, got ${raw.length}`);
  }
  try {
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]),
      format: "der",
      type: "spki",
    });
  } catch (error) {
    throw new MalibuError("invalid_key", `invalid public key ${kid}: ${(error as Error).message}`);
  }
}

/** A set of public keys looked up by `kid`. */
export class KeyRing {
  private readonly keyEntries: PublicKeyEntry[];

  constructor(entries: PublicKeyEntry[]) {
    this.keyEntries = entries.map((entry, index) => normalizeEntry(entry, index));
  }

  /**
   * Parse a key ring from either `{"keys":[...]}` (the well-known document) or
   * a bare array of `PublicKeyEntry`.
   */
  static fromJson(input: string | unknown): KeyRing {
    let value: unknown = input;
    if (typeof input === "string") {
      try {
        value = JSON.parse(input) as unknown;
      } catch (error) {
        throw new MalibuError("json", `invalid key document JSON: ${(error as Error).message}`);
      }
    }
    let entries: unknown;
    if (Array.isArray(value)) {
      entries = value;
    } else if (isPlainObject(value) && Array.isArray(value.keys)) {
      entries = value.keys;
    } else {
      throw new MalibuError("json", 'expected a {"keys": [...]} object or a bare array');
    }
    return new KeyRing(entries as PublicKeyEntry[]);
  }

  /**
   * Build a key ring with one raw base64url Ed25519 key usable for both bids
   * and receipts, with no restrictive validity window (useful for fixtures).
   */
  static fromRaw(kid: string, pubkeyB64: string, purpose = "both"): KeyRing {
    return new KeyRing([
      {
        kid,
        purpose,
        pubkey_b64: pubkeyB64,
        not_before_ms: 0,
        not_after_ms: null,
        revoked_at_ms: null,
        compromised_at_ms: null,
        status: "active",
      },
    ]);
  }

  entries(): readonly PublicKeyEntry[] {
    return this.keyEntries;
  }

  get(kid: string): PublicKeyEntry | undefined {
    return this.keyEntries.find((entry) => entry.kid === kid);
  }

  /** Resolve a verifying key for `kid`, checking purpose and validity window. */
  verifyingKeyFor(kid: string, purpose: KeyPurpose, refTimeMs: number): KeyObject {
    const entry = this.get(kid);
    if (entry === undefined) {
      throw new MalibuError("unknown_key", `unknown key id: ${kid}`);
    }
    if (!purposeAllows(entry.purpose, purpose)) {
      throw new MalibuError(
        "key_not_usable",
        `key ${entry.kid} purpose "${entry.purpose}" does not allow "${purpose}"`,
      );
    }
    checkKeyValidity(entry, refTimeMs);
    return parseRawEd25519PublicKey(entry.kid, entry.pubkey_b64);
  }
}
