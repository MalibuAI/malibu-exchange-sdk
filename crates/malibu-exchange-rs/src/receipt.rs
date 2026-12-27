//! Receipt bundle verification: binding, arithmetic and role isolation.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::envelope::{verify_detached_envelope, DetachedEnvelope};
use crate::keys::KeyRing;
use crate::Error;

/// Schema of the core receipt envelope.
pub const CORE_SCHEMA: &str = "ce-receipt-core/v1";
/// Schema of the buyer receipt envelope.
pub const BUYER_SCHEMA: &str = "ce-receipt-buyer/v1";
/// Schema of the provider receipt envelope.
pub const PROVIDER_SCHEMA: &str = "ce-receipt-provider/v1";
/// Schema of an adjustment envelope.
pub const ADJUSTMENT_SCHEMA: &str = "ce-receipt-adjustment/v1";

/// Three detached envelopes of a settled request (OpenAPI `ReceiptBundle`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptBundle {
    /// Core receipt envelope (`ce-receipt-core/v1`).
    pub core_env: DetachedEnvelope,
    /// Buyer receipt envelope (`ce-receipt-buyer/v1`).
    pub buyer_env: DetachedEnvelope,
    /// Provider receipt envelope (`ce-receipt-provider/v1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_env: Option<DetachedEnvelope>,
}

/// Token usage counters (OpenAPI `ReceiptUsage`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptUsage {
    /// Prompt tokens reported by the provider.
    pub prompt_tokens: u64,
    /// Uncached input tokens.
    pub uncached_input_tokens: u64,
    /// Cache-read tokens.
    pub cache_read_tokens: u64,
    /// Short cache-write tokens.
    pub cache_write_short_tokens: u64,
    /// Long cache-write tokens.
    pub cache_write_long_tokens: u64,
    /// Visible output tokens.
    pub visible_output_tokens: u64,
    /// Reasoning output tokens.
    pub reasoning_output_tokens: u64,
    /// Clamped uncached input tokens.
    pub clamped_uncached_input_tokens: u64,
    /// Clamped cache-read tokens.
    pub clamped_cache_read_tokens: u64,
    /// Clamped short cache-write tokens.
    pub clamped_cache_write_short_tokens: u64,
    /// Clamped long cache-write tokens.
    pub clamped_cache_write_long_tokens: u64,
    /// Clamped visible output tokens.
    pub clamped_visible_output_tokens: u64,
    /// Clamped reasoning output tokens.
    pub clamped_reasoning_output_tokens: u64,
}

/// Supplier split amounts in nanos (OpenAPI `ReceiptSplit`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptSplit {
    /// Input nanos.
    pub input_nanos: u64,
    /// Cache-read nanos.
    pub cache_read_nanos: u64,
    /// Short cache-write nanos.
    pub cache_write_short_nanos: u64,
    /// Long cache-write nanos.
    pub cache_write_long_nanos: u64,
    /// Output nanos.
    pub output_nanos: u64,
    /// Fixed fee nanos.
    pub fixed_fee_nanos: u64,
}

/// Settlement charge breakdown (OpenAPI `ReceiptCharge`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptCharge {
    /// Funding source (`BUYER_HOLD`, `EXCHANGE_FUNDED`, `PROMO_ZERO`, `WAIVED`).
    pub funding_source: String,
    /// Exchange fee in basis points.
    pub fee_bps: u64,
    /// Raw supplier amount.
    pub raw_supplier_nanos: u64,
    /// Raw fee amount.
    pub raw_fee_nanos: u64,
    /// Raw total amount.
    pub raw_total_nanos: u64,
    /// Amount debited from the buyer hold.
    pub buyer_debit_nanos: u64,
    /// Amount funded by the exchange.
    pub exchange_funding_nanos: u64,
    /// Amount credited to the supplier.
    pub supplier_credit_nanos: u64,
    /// Final fee amount.
    pub fee_nanos: u64,
    /// Cap held for the request.
    pub cap_held_nanos: u64,
}

/// Service timings (OpenAPI `ReceiptService`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptService {
    /// Time to first token (ms).
    pub ttft_ms: Option<u64>,
    /// Total time (ms).
    pub total_ms: u64,
    /// Observed tokens per second, milli-units.
    pub tps_observed_milli: Option<u64>,
}

/// Answer quality checks (OpenAPI `ReceiptAnswerChecks`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptAnswerChecks {
    /// Whether the answer was empty.
    pub empty_answer: bool,
    /// `"ok"`, `"failed"` or `"na"`.
    pub tool_call_status: String,
    /// `"ok"`, `"failed"` or `"na"`.
    pub structured_output_status: String,
    /// Whether reasoning was dropped.
    pub reasoning_dropped: bool,
}

/// Core receipt payload (`ce-receipt-core/v1`, OpenAPI `ReceiptCoreV1`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReceiptCoreV1 {
    /// Job UUID.
    pub job_id: String,
    /// Award UUID.
    pub award_id: String,
    /// Operation group UUID.
    pub operation_group_id: String,
    /// Settlement timestamp (ms).
    pub settled_at_ms: u64,
    /// Execution epoch.
    pub execution_epoch: u64,
    /// Exchange sequence number.
    pub exchange_seq: u64,
    /// Opaque buyer reference.
    pub buyer_ref: String,
    /// Provider UUID.
    pub provider_id: String,
    /// Provider slug.
    pub provider_slug: String,
    /// Offer id.
    pub offer_id: String,
    /// Metering profile id.
    pub metering_profile_id: String,
    /// SHA-256 of the winning bid signature.
    pub bid_sig_sha256: String,
    /// SHA-256 of the request metadata.
    pub request_meta_sha256: String,
    /// SHA-256 of the match audit record.
    pub match_audit_sha256: String,
    /// Effective max tokens.
    pub effective_max_tokens: u64,
    /// Model id.
    pub model_id: String,
    /// Served model id.
    pub served_model: String,
    /// Supply class.
    pub supply_class: String,
    /// Whether the firm cap was enforced.
    pub firm_cap_enforced: bool,
    /// Terminal state.
    pub terminal_state: String,
    /// Charge source.
    pub charge_source: String,
    /// Token usage.
    pub usage: ReceiptUsage,
    /// Supplier split.
    pub split: ReceiptSplit,
    /// Charge breakdown.
    pub charge: ReceiptCharge,
    /// Service timings.
    pub service: ReceiptService,
    /// Answer checks.
    pub answer_checks: ReceiptAnswerChecks,
}

/// Display price arithmetic (OpenAPI `BuyerPrice`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BuyerPrice {
    /// Input display nanos.
    pub input_display_nanos: u64,
    /// Cache-read display nanos.
    pub cache_read_display_nanos: u64,
    /// Short cache-write display nanos.
    pub cache_write_short_display_nanos: u64,
    /// Long cache-write display nanos.
    pub cache_write_long_display_nanos: u64,
    /// Output display nanos.
    pub output_display_nanos: u64,
    /// Fixed fee display nanos.
    pub fixed_fee_display_nanos: u64,
    /// Cap reduction nanos.
    pub cap_reduction_nanos: u64,
    /// Fee rounding nanos.
    pub fee_rounding_nanos: u64,
    /// Total nanos.
    pub total_nanos: u64,
}

/// Buyer receipt payload (`ce-receipt-buyer/v1`, OpenAPI `ReceiptBuyerV1`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptBuyerV1 {
    /// Hex SHA-256 of the core envelope's signed bytes.
    pub core_sha256: String,
    /// Buyer account UUID.
    pub buyer_account_id: String,
    /// Optional buyer tag.
    pub tag: Option<String>,
    /// Buyer limit in nanos.
    pub buyer_limit_nanos: u64,
    /// Authorized amount in nanos.
    pub authorized_nanos: u64,
    /// Display price breakdown.
    pub buyer_price: BuyerPrice,
}

/// Provider receipt payload (`ce-receipt-provider/v1`, OpenAPI `ReceiptProviderV1`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptProviderV1 {
    /// Hex SHA-256 of the core envelope's signed bytes.
    pub core_sha256: String,
    /// Upstream offer id, when resold.
    pub upstream_offer_id: Option<String>,
    /// Notice epoch.
    pub notice_epoch: u64,
    /// Notice sequence.
    pub notice_seq: u64,
    /// Settlement mode.
    pub settlement_mode: String,
    /// Sub-provider slug, when resold.
    pub sub_provider_slug: Option<String>,
    /// Upstream fee basis points included.
    pub upstream_fee_bps_included: u64,
}

/// Adjustment payload (`ce-receipt-adjustment/v1`, OpenAPI `ReceiptAdjustmentV1`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptAdjustmentV1 {
    /// Adjustment UUID.
    pub adjustment_id: String,
    /// Operation group UUID.
    pub operation_group_id: String,
    /// Creation timestamp (ms).
    pub created_at_ms: u64,
    /// Original job UUID.
    pub original_job_id: String,
    /// Core SHA-256 of the original receipt.
    pub original_core_sha256: String,
    /// `credit_buyer`, `clawback_provider` or `credit_provider`.
    pub direction: String,
    /// Adjusted amount in nanos.
    pub amount_nanos: u64,
    /// Reason code.
    pub reason_code: String,
    /// Optional ticket reference.
    pub ticket_ref: Option<String>,
}

/// A fully verified receipt bundle.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedReceipt {
    /// Verified core payload.
    pub core: ReceiptCoreV1,
    /// Verified buyer payload.
    pub buyer: ReceiptBuyerV1,
    /// Verified provider payload.
    pub provider: ReceiptProviderV1,
    /// Hex SHA-256 of the core envelope's signed bytes.
    pub core_sha256: String,
}

/// A verified adjustment envelope.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedAdjustment {
    /// Parsed adjustment payload.
    pub adjustment: ReceiptAdjustmentV1,
    /// Exact signed canonical JCS bytes.
    pub raw_bytes: Vec<u8>,
}

fn hex_encode(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Hex SHA-256 of arbitrary bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_encode(&digest)
}

fn decode_payload<T: DeserializeOwned>(value: serde_json::Value, what: &str) -> Result<T, Error> {
    serde_json::from_value(value).map_err(|e| Error::InvalidPayload(format!("{what}: {e}")))
}

fn checked_sum(parts: &[u64], what: &str) -> Result<u64, Error> {
    parts
        .iter()
        .try_fold(0u64, |acc, part| acc.checked_add(*part))
        .ok_or_else(|| Error::ArithmeticCheck(format!("{what} overflows u64")))
}

/// Verify a receipt bundle against `ring` at `ref_time_ms`.
///
/// Enforces every rule in `spec/receipt-verification.md` section 5:
/// 1. `buyer.core_sha256 == hex(SHA256(core_raw_jcs_bytes))`
/// 2. `provider.core_sha256 == hex(SHA256(core_raw_jcs_bytes))`
/// 3. split sum equals `core.charge.raw_supplier_nanos`
/// 4. buyer display sum plus rounding equals `total_nanos` and matches
///    `core.charge.buyer_debit_nanos`
/// 5. `total_nanos <= buyer.authorized_nanos`
/// 6. role isolation (no buyer fields in core, no upstream fields in buyer)
pub fn verify_receipt_bundle(
    ring: &KeyRing,
    bundle: &ReceiptBundle,
    ref_time_ms: u64,
) -> Result<VerifiedReceipt, Error> {
    let core_env = verify_detached_envelope(ring, &bundle.core_env, CORE_SCHEMA, ref_time_ms)?;
    let buyer_env = verify_detached_envelope(ring, &bundle.buyer_env, BUYER_SCHEMA, ref_time_ms)?;
    let provider_envelope = bundle
        .provider_env
        .as_ref()
        .ok_or(Error::MissingProviderEnvelope)?;
    let provider_env =
        verify_detached_envelope(ring, provider_envelope, PROVIDER_SCHEMA, ref_time_ms)?;

    // Role isolation is checked on the raw signed JSON objects, before typed decoding.
    let core_obj = core_env.parsed.as_object().ok_or(Error::NotAnObject)?;
    for field in ["buyer_account_id", "tag"] {
        if core_obj.contains_key(field) {
            return Err(Error::RoleIsolation(format!(
                "core payload must not contain `{field}`"
            )));
        }
    }
    let buyer_obj = buyer_env.parsed.as_object().ok_or(Error::NotAnObject)?;
    for field in [
        "upstream_offer_id",
        "sub_provider_slug",
        "upstream_fee_bps_included",
    ] {
        if buyer_obj.contains_key(field) {
            return Err(Error::RoleIsolation(format!(
                "buyer payload must not contain `{field}`"
            )));
        }
    }

    let core: ReceiptCoreV1 = decode_payload(core_env.parsed, "core_env")?;
    let buyer: ReceiptBuyerV1 = decode_payload(buyer_env.parsed, "buyer_env")?;
    let provider: ReceiptProviderV1 = decode_payload(provider_env.parsed, "provider_env")?;

    let core_sha256 = sha256_hex(&core_env.raw_bytes);
    if buyer.core_sha256 != core_sha256 {
        return Err(Error::CoreShaMismatch(format!(
            "buyer.core_sha256 {} != sha256(core) {}",
            buyer.core_sha256, core_sha256
        )));
    }
    if provider.core_sha256 != core_sha256 {
        return Err(Error::CoreShaMismatch(format!(
            "provider.core_sha256 {} != sha256(core) {}",
            provider.core_sha256, core_sha256
        )));
    }

    let split = &core.split;
    let split_sum = checked_sum(
        &[
            split.input_nanos,
            split.cache_read_nanos,
            split.cache_write_short_nanos,
            split.cache_write_long_nanos,
            split.output_nanos,
            split.fixed_fee_nanos,
        ],
        "split sum",
    )?;
    if split_sum != core.charge.raw_supplier_nanos {
        return Err(Error::ArithmeticCheck(format!(
            "split sum {split_sum} != charge.raw_supplier_nanos {}",
            core.charge.raw_supplier_nanos
        )));
    }

    let price = &buyer.buyer_price;
    let display_base = checked_sum(
        &[
            price.input_display_nanos,
            price.cache_read_display_nanos,
            price.cache_write_short_display_nanos,
            price.cache_write_long_display_nanos,
            price.output_display_nanos,
            price.fixed_fee_display_nanos,
        ],
        "display sum",
    )?;
    let display_total = display_base
        .checked_add(price.fee_rounding_nanos)
        .ok_or_else(|| Error::ArithmeticCheck("display total overflows u64".to_owned()))?;
    if display_total != price.total_nanos {
        return Err(Error::ArithmeticCheck(format!(
            "display sum + fee_rounding_nanos {display_total} != buyer_price.total_nanos {}",
            price.total_nanos
        )));
    }
    if price.total_nanos != core.charge.buyer_debit_nanos {
        return Err(Error::ArithmeticCheck(format!(
            "buyer_price.total_nanos {} != charge.buyer_debit_nanos {}",
            price.total_nanos, core.charge.buyer_debit_nanos
        )));
    }
    if price.total_nanos > buyer.authorized_nanos {
        return Err(Error::ArithmeticCheck(format!(
            "buyer_price.total_nanos {} > buyer.authorized_nanos {}",
            price.total_nanos, buyer.authorized_nanos
        )));
    }

    Ok(VerifiedReceipt {
        core,
        buyer,
        provider,
        core_sha256,
    })
}

/// Verify a single adjustment envelope against `ring` at `ref_time_ms`.
pub fn verify_adjustment(
    ring: &KeyRing,
    envelope: &DetachedEnvelope,
    ref_time_ms: u64,
) -> Result<VerifiedAdjustment, Error> {
    let verified = verify_detached_envelope(ring, envelope, ADJUSTMENT_SCHEMA, ref_time_ms)?;
    let adjustment: ReceiptAdjustmentV1 = decode_payload(verified.parsed, "adjustment")?;
    Ok(VerifiedAdjustment {
        adjustment,
        raw_bytes: verified.raw_bytes,
    })
}

/// Verify a list of adjustment envelopes, rejecting duplicate `adjustment_id`s.
pub fn verify_adjustments(
    ring: &KeyRing,
    envelopes: &[DetachedEnvelope],
    ref_time_ms: u64,
) -> Result<Vec<VerifiedAdjustment>, Error> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(envelopes.len());
    for envelope in envelopes {
        let verified = verify_adjustment(ring, envelope, ref_time_ms)?;
        if !seen.insert(verified.adjustment.adjustment_id.clone()) {
            return Err(Error::InvalidPayload(format!(
                "duplicate adjustment_id {}",
                verified.adjustment.adjustment_id
            )));
        }
        out.push(verified);
    }
    Ok(out)
}
