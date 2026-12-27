import { verify as ed25519Verify } from "node:crypto";

import { decodeStrict } from "./base64url.js";
import { MalibuError } from "./errors.js";
import { canonicalizeJCS, isPlainObject } from "./jcs.js";
import type { KeyRing } from "./keys.js";
import {
  expectArray,
  expectBooleanField,
  expectNumberField,
  expectObject,
  expectObjectField,
  expectStringField,
} from "./values.js";

/** Per-million-token prices and fixed fee of a bid. */
export interface Pricing {
  input_micro_usd_per_mtok: number;
  cache_read_micro_usd_per_mtok: number;
  cache_write_short_micro_usd_per_mtok: number;
  cache_write_long_micro_usd_per_mtok: number;
  output_micro_usd_per_mtok: number;
  fixed_fee_nanos: number;
  upstream_fee_bps_included: number;
}

export interface MediaTokenCost {
  image_max_tokens_per_item: number;
}

export interface LengthBand {
  min_prompt_tokens: number;
  max_prompt_tokens: number;
  max_output_tokens: number;
}

export interface ServiceClass {
  ttft_ms: number;
  completion_ms: number;
  tps_target: number;
  [key: string]: unknown;
}

export interface Capacity {
  max_concurrent_streams: number;
  max_tps: number;
}

export interface PromoTerms {
  sponsor: string;
  promo_id: string;
  shared_quota_pool_id: string;
  total_requests_remaining: number;
  per_buyer_daily_requests: number;
  quota_reset_at_ms: number;
}

/** Unsigned body of a `ce-bid/v1` bid (OpenAPI `BidV1` without `signing`). */
export interface BidV1 {
  schema: string;
  provider_id: string;
  offer_id: string;
  model_id: string;
  served_model: string;
  metering_profile_id: string;
  supply_class: string;
  publisher_mode: string;
  session_nonce: string;
  seq_epoch: number;
  revision: number;
  issued_at_ms: number;
  valid_for_ms: number;
  pricing: Pricing;
  media_token_cost: MediaTokenCost;
  length_band: LengthBand;
  supported_features: string[];
  reasoning_efforts: string[];
  precision: string;
  region: string;
  data_collection: string;
  firm_cap_enforced: boolean;
  service_class: ServiceClass;
  capacity: Capacity;
  promo: PromoTerms | null;
}

/** Embedded signing object of a bid. */
export interface BidSigning {
  kid: string;
  sig_b64: string;
}

/** A verified `ce-bid/v1` bid. */
export interface VerifiedBid {
  bid: BidV1;
  signing: BidSigning;
  canonicalBytes: Uint8Array;
}

const BID_SCHEMA = "ce-bid/v1";

function decodeBid(unsigned: Record<string, unknown>): BidV1 {
  const what = "bid";
  const schema = expectStringField(unsigned, "schema", what);
  if (schema !== BID_SCHEMA) {
    throw new MalibuError("schema_mismatch", `schema mismatch: expected ${BID_SCHEMA}, got ${schema}`);
  }
  const pricingObj = expectObjectField(unsigned, "pricing", what);
  const pricing: Pricing = {
    input_micro_usd_per_mtok: expectNumberField(pricingObj, "input_micro_usd_per_mtok", "bid.pricing"),
    cache_read_micro_usd_per_mtok: expectNumberField(pricingObj, "cache_read_micro_usd_per_mtok", "bid.pricing"),
    cache_write_short_micro_usd_per_mtok: expectNumberField(pricingObj, "cache_write_short_micro_usd_per_mtok", "bid.pricing"),
    cache_write_long_micro_usd_per_mtok: expectNumberField(pricingObj, "cache_write_long_micro_usd_per_mtok", "bid.pricing"),
    output_micro_usd_per_mtok: expectNumberField(pricingObj, "output_micro_usd_per_mtok", "bid.pricing"),
    fixed_fee_nanos: expectNumberField(pricingObj, "fixed_fee_nanos", "bid.pricing"),
    upstream_fee_bps_included: expectNumberField(pricingObj, "upstream_fee_bps_included", "bid.pricing"),
  };

  const mediaObj = expectObjectField(unsigned, "media_token_cost", what);
  const media: MediaTokenCost = {
    image_max_tokens_per_item: expectNumberField(mediaObj, "image_max_tokens_per_item", "bid.media_token_cost"),
  };

  const bandObj = expectObjectField(unsigned, "length_band", what);
  const lengthBand: LengthBand = {
    min_prompt_tokens: expectNumberField(bandObj, "min_prompt_tokens", "bid.length_band"),
    max_prompt_tokens: expectNumberField(bandObj, "max_prompt_tokens", "bid.length_band"),
    max_output_tokens: expectNumberField(bandObj, "max_output_tokens", "bid.length_band"),
  };

  const serviceObj = expectObjectField(unsigned, "service_class", what);
  const serviceClass: ServiceClass = {
    ...serviceObj,
    ttft_ms: expectNumberField(serviceObj, "ttft_ms", "bid.service_class"),
    completion_ms: expectNumberField(serviceObj, "completion_ms", "bid.service_class"),
    tps_target: expectNumberField(serviceObj, "tps_target", "bid.service_class"),
  };

  const capacityObj = expectObjectField(unsigned, "capacity", what);
  const capacity: Capacity = {
    max_concurrent_streams: expectNumberField(capacityObj, "max_concurrent_streams", "bid.capacity"),
    max_tps: expectNumberField(capacityObj, "max_tps", "bid.capacity"),
  };

  const supportedFeatures = expectArray(unsigned["supported_features"], "bid.supported_features").map(
    (item, index) => {
      if (typeof item !== "string") {
        throw new MalibuError("invalid_payload", `bid.supported_features[${index}] must be a string`);
      }
      return item;
    },
  );
  const reasoningEfforts = expectArray(unsigned["reasoning_efforts"], "bid.reasoning_efforts").map(
    (item, index) => {
      if (typeof item !== "string") {
        throw new MalibuError("invalid_payload", `bid.reasoning_efforts[${index}] must be a string`);
      }
      return item;
    },
  );

  let promo: PromoTerms | null = null;
  if (unsigned["promo"] !== null && unsigned["promo"] !== undefined) {
    const promoObj = expectObject(unsigned["promo"], "bid.promo");
    promo = {
      sponsor: expectStringField(promoObj, "sponsor", "bid.promo"),
      promo_id: expectStringField(promoObj, "promo_id", "bid.promo"),
      shared_quota_pool_id: expectStringField(promoObj, "shared_quota_pool_id", "bid.promo"),
      total_requests_remaining: expectNumberField(promoObj, "total_requests_remaining", "bid.promo"),
      per_buyer_daily_requests: expectNumberField(promoObj, "per_buyer_daily_requests", "bid.promo"),
      quota_reset_at_ms: expectNumberField(promoObj, "quota_reset_at_ms", "bid.promo"),
    };
  }

  return {
    schema,
    provider_id: expectStringField(unsigned, "provider_id", what),
    offer_id: expectStringField(unsigned, "offer_id", what),
    model_id: expectStringField(unsigned, "model_id", what),
    served_model: expectStringField(unsigned, "served_model", what),
    metering_profile_id: expectStringField(unsigned, "metering_profile_id", what),
    supply_class: expectStringField(unsigned, "supply_class", what),
    publisher_mode: expectStringField(unsigned, "publisher_mode", what),
    session_nonce: expectStringField(unsigned, "session_nonce", what),
    seq_epoch: expectNumberField(unsigned, "seq_epoch", what),
    revision: expectNumberField(unsigned, "revision", what),
    issued_at_ms: expectNumberField(unsigned, "issued_at_ms", what),
    valid_for_ms: expectNumberField(unsigned, "valid_for_ms", what),
    pricing,
    media_token_cost: media,
    length_band: lengthBand,
    supported_features: supportedFeatures,
    reasoning_efforts: reasoningEfforts,
    precision: expectStringField(unsigned, "precision", what),
    region: expectStringField(unsigned, "region", what),
    data_collection: expectStringField(unsigned, "data_collection", what),
    firm_cap_enforced: expectBooleanField(unsigned, "firm_cap_enforced", what),
    service_class: serviceClass,
    capacity,
    promo,
  };
}

/**
 * Verify an embedded `ce-bid/v1` bid against `ring` at `refTimeMs`.
 *
 * The `signing` field is removed, the remaining object is serialized with
 * canonical JCS, and the signature is checked over
 * `"ce-bid/v1\n" || canonical_jcs_bytes` with the provider key named by
 * `signing.kid`.
 */
export function verifySignedBid(
  ring: KeyRing,
  signedBid: unknown,
  refTimeMs: number = Date.now(),
): VerifiedBid {
  const object = expectObject(signedBid, "signed bid");
  const signingValue = object["signing"];
  if (!isPlainObject(signingValue)) {
    throw new MalibuError("invalid_bid", "missing or invalid signing field");
  }
  const signingKid = signingValue["kid"];
  const signingSig = signingValue["sig_b64"];
  if (typeof signingKid !== "string" || signingKid.length === 0) {
    throw new MalibuError("invalid_bid", "empty signing.kid");
  }
  if (typeof signingSig !== "string") {
    throw new MalibuError("invalid_bid", "signing.sig_b64 must be a string");
  }
  const signing: BidSigning = { kid: signingKid, sig_b64: signingSig };

  if (Object.hasOwn(object, "exchange_sig")) {
    throw new MalibuError("forbidden_exchange_sig", "exchange_sig is forbidden inside the signed payload");
  }

  const unsigned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    if (key !== "signing") {
      unsigned[key] = value;
    }
  }

  const schema = unsigned["schema"];
  if (schema !== BID_SCHEMA) {
    throw new MalibuError(
      "schema_mismatch",
      `schema mismatch: expected ${BID_SCHEMA}, got ${typeof schema === "string" ? schema : typeof schema}`,
    );
  }

  const canonical = canonicalizeJCS(unsigned);
  const canonicalBytes = new TextEncoder().encode(canonical);

  const sigBytes = decodeStrict(signing.sig_b64);
  if (sigBytes.length !== 64) {
    throw new MalibuError("invalid_bid", `signature must be 64 bytes, got ${sigBytes.length}`);
  }

  const verifyingKey = ring.verifyingKeyFor(signing.kid, "bid", refTimeMs);
  const message = Buffer.concat([Buffer.from(`${BID_SCHEMA}\n`, "utf8"), Buffer.from(canonicalBytes)]);

  let valid: boolean;
  try {
    valid = ed25519Verify(null, message, verifyingKey, Buffer.from(sigBytes));
  } catch (error) {
    throw new MalibuError(
      "invalid_key",
      `invalid public key ${signing.kid}: ${(error as Error).message}`,
    );
  }
  if (!valid) {
    throw new MalibuError("bad_signature", `signature verification failed for ${BID_SCHEMA} with ${signing.kid}`);
  }

  const bid = decodeBid(unsigned);
  return { bid, signing, canonicalBytes };
}

/** Parse a JSON string and verify the embedded `ce-bid/v1` bid. */
export function verifySignedBidStr(
  ring: KeyRing,
  json: string,
  refTimeMs: number = Date.now(),
): VerifiedBid {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    throw new MalibuError("json", `invalid JSON: ${(error as Error).message}`);
  }
  return verifySignedBid(ring, parsed, refTimeMs);
}
