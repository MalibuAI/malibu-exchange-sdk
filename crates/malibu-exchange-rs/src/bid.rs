//! Embedded Ed25519 verification for provider bids (`ce-bid/v1`).

use ed25519_dalek::Signature;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::base64url;
use crate::jcs;
use crate::keys::{KeyPurpose, KeyRing};
use crate::Error;

/// Per-million-token prices and fixed fee of a bid.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Pricing {
    /// Input price in micro-USD per million tokens.
    pub input_micro_usd_per_mtok: u64,
    /// Cache-read price.
    pub cache_read_micro_usd_per_mtok: u64,
    /// Short cache-write price.
    pub cache_write_short_micro_usd_per_mtok: u64,
    /// Long cache-write price.
    pub cache_write_long_micro_usd_per_mtok: u64,
    /// Output price.
    pub output_micro_usd_per_mtok: u64,
    /// Fixed fee in nanos.
    pub fixed_fee_nanos: u64,
    /// Upstream fee basis points already included.
    pub upstream_fee_bps_included: u64,
}

/// Media token cost limits.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MediaTokenCost {
    /// Max tokens charged per image item.
    pub image_max_tokens_per_item: u64,
}

/// Prompt/output token length band.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LengthBand {
    /// Minimum prompt tokens.
    pub min_prompt_tokens: u64,
    /// Maximum prompt tokens.
    pub max_prompt_tokens: u64,
    /// Maximum output tokens.
    pub max_output_tokens: u64,
}

/// Service-level quality promises.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServiceClass {
    /// Time to first token target (ms).
    pub ttft_ms: u64,
    /// Completion time target (ms).
    pub completion_ms: u64,
    /// Tokens-per-second target.
    pub tps_target: u64,
}

/// Capacity limits.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Capacity {
    /// Maximum concurrent streams.
    pub max_concurrent_streams: u64,
    /// Maximum tokens per second.
    pub max_tps: u64,
}

/// Promotional quota terms attached to a bid.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PromoTerms {
    /// Sponsor of the promotion (currently `"provider"`).
    pub sponsor: String,
    /// Promotion identifier.
    pub promo_id: String,
    /// Shared quota pool identifier.
    pub shared_quota_pool_id: String,
    /// Total requests remaining in the pool.
    pub total_requests_remaining: u64,
    /// Per-buyer daily request allowance.
    pub per_buyer_daily_requests: u64,
    /// Quota reset timestamp (ms).
    pub quota_reset_at_ms: u64,
}

/// Unsigned body of a `ce-bid/v1` bid (OpenAPI `BidV1` without `signing`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BidV1 {
    /// Always `"ce-bid/v1"`.
    pub schema: String,
    /// Provider UUID.
    pub provider_id: String,
    /// Offer identifier.
    pub offer_id: String,
    /// Model identifier.
    pub model_id: String,
    /// Served model identifier.
    pub served_model: String,
    /// Metering profile identifier.
    pub metering_profile_id: String,
    /// Supply class (`promo`, `spot`, `fallback`).
    pub supply_class: String,
    /// Publisher mode (`push`, `pull`, `hosted`).
    pub publisher_mode: String,
    /// Session nonce.
    pub session_nonce: String,
    /// Sequence epoch.
    pub seq_epoch: u64,
    /// Revision number.
    pub revision: u64,
    /// Issue timestamp (ms).
    pub issued_at_ms: u64,
    /// Validity duration (ms).
    pub valid_for_ms: u64,
    /// Pricing.
    pub pricing: Pricing,
    /// Media token cost.
    pub media_token_cost: MediaTokenCost,
    /// Length band.
    pub length_band: LengthBand,
    /// Supported feature flags.
    pub supported_features: Vec<String>,
    /// Supported reasoning efforts.
    pub reasoning_efforts: Vec<String>,
    /// Numeric precision.
    pub precision: String,
    /// Region.
    pub region: String,
    /// `"allow"` or `"deny"`.
    pub data_collection: String,
    /// Whether the provider enforces the firm cap.
    pub firm_cap_enforced: bool,
    /// Service class.
    pub service_class: ServiceClass,
    /// Capacity.
    pub capacity: Capacity,
    /// Optional promotion terms.
    pub promo: Option<PromoTerms>,
}

/// Embedded signing object of a bid.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BidSigning {
    /// Provider key identifier.
    pub kid: String,
    /// Unpadded base64url Ed25519 signature (64 bytes).
    pub sig_b64: String,
}

/// A verified `ce-bid/v1` bid.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedBid {
    /// Parsed unsigned bid body.
    pub bid: BidV1,
    /// Embedded signing object.
    pub signing: BidSigning,
    /// Canonical JCS bytes over which the signature was verified.
    pub canonical_bytes: Vec<u8>,
}

/// Verify an embedded `ce-bid/v1` bid against `ring` at `ref_time_ms`.
///
/// The `signing` field is removed, the remaining object is serialized with
/// canonical JCS, and the signature is checked over
/// `"ce-bid/v1\n" || canonical_jcs_bytes` with the provider key named by
/// `signing.kid`.
pub fn verify_signed_bid(
    ring: &KeyRing,
    signed_bid: &Value,
    ref_time_ms: u64,
) -> Result<VerifiedBid, Error> {
    let object = signed_bid.as_object().ok_or(Error::NotAnObject)?;
    let signing_value = object
        .get("signing")
        .ok_or_else(|| Error::InvalidBid("missing signing field".to_owned()))?;
    let signing: BidSigning = serde_json::from_value(signing_value.clone())
        .map_err(|e| Error::InvalidBid(format!("signing: {e}")))?;
    if signing.kid.is_empty() {
        return Err(Error::InvalidBid("empty signing.kid".to_owned()));
    }
    if object.contains_key("exchange_sig") {
        return Err(Error::ForbiddenExchangeSig);
    }

    let unsigned: serde_json::Map<String, Value> = object
        .iter()
        .filter(|(key, _)| key.as_str() != "signing")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let unsigned_value = Value::Object(unsigned);

    let schema = unsigned_value
        .get("schema")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::InvalidBid("missing schema field".to_owned()))?;
    if schema != "ce-bid/v1" {
        return Err(Error::SchemaMismatch {
            expected: "ce-bid/v1".to_owned(),
            actual: schema.to_owned(),
        });
    }

    let canonical = jcs::canonicalize(&unsigned_value)?;
    let canonical_bytes = canonical.into_bytes();

    let sig_bytes = base64url::decode_strict(&signing.sig_b64)?;
    let sig_array: [u8; 64] = sig_bytes.try_into().map_err(|v: Vec<u8>| {
        Error::InvalidBid(format!("signature must be 64 bytes, got {}", v.len()))
    })?;
    let signature = Signature::from_bytes(&sig_array);

    let verifying_key = ring.verifying_key_for(&signing.kid, KeyPurpose::Bid, ref_time_ms)?;

    let mut message = Vec::with_capacity(10 + canonical_bytes.len());
    message.extend_from_slice(b"ce-bid/v1\n");
    message.extend_from_slice(&canonical_bytes);

    verifying_key
        .verify_strict(&message, &signature)
        .map_err(|_| Error::BadSignature {
            schema: "ce-bid/v1".to_owned(),
            kid: signing.kid.clone(),
        })?;

    let bid: BidV1 =
        serde_json::from_value(unsigned_value).map_err(|e| Error::InvalidPayload(e.to_string()))?;

    Ok(VerifiedBid {
        bid,
        signing,
        canonical_bytes,
    })
}

/// Parse a JSON string and verify the embedded `ce-bid/v1` bid.
pub fn verify_signed_bid_str(
    ring: &KeyRing,
    json: &str,
    ref_time_ms: u64,
) -> Result<VerifiedBid, Error> {
    let value: Value = serde_json::from_str(json).map_err(|e| Error::Json(e.to_string()))?;
    verify_signed_bid(ring, &value, ref_time_ms)
}
